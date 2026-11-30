import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { id, timestamp } from '../shared/model.js';
import type { SourceEvent } from '../event/model.js';
import type { SqliteStore } from '../storage/sqlite/store.js';
import type { createStage5OpenChange } from './stage5-open-change.js';
import { defineInput, type InputSubmitter } from '../agent/kernel/input-inbox.js';
import { applyDeliveryInput, type DeliveryInputStore } from '../agent/kernel/delivery-input.js';

type Delivery = Pick<ReturnType<typeof createStage5OpenChange>,
  'prepare' | 'submitOpen' | 'reconcileOpen' | 'status' | 'prepareMerge' | 'observeManualMerge'>;
export type ScheduledDeliveryStore = DeliveryInputStore & Pick<SqliteStore,
  'enqueueInput' | 'getKernelInput' | 'transaction' |
  'deliveryCandidates' | 'get' | 'hasOpenHumanRequest' | 'scheduledApprovalOutstanding' | 'hasPendingMerge' |
  'enqueueDeliveryWork' | 'claimDeliveryWork' | 'settleDeliveryWork' | 'recoverDeliveryWork'>;
type ScheduledApprovalPolicy = (repoKey: string, event: SourceEvent) => boolean;

const version = z.number().int().positive();
export const deliveryScheduleIntervalMs = 30_000;
const requestOperation = z.enum(['prepare', 'open', 'open_reconcile', 'merge_prepare', 'merge_observe', 'ci_refresh']);
export type DeliveryRequestOperation = z.infer<typeof requestOperation>;
const request = z.object({ taskId: id, expectedVersion: version, operation: requestOperation });
export const deliveryWork = request.extend({ id, effectId: id.optional(), operation: requestOperation.or(z.enum(['scheduled_open', 'observe'])) });
export type DeliveryWork = z.infer<typeof deliveryWork>;
const result = z.enum(['scope_request', 'action_request', 'ready', 'queued', 'opened', 'uncertain',
  'manual_ready', 'pending', 'merged', 'observed', 'failed']);
export type DeliveryWorkResult = z.infer<typeof result>;

export function scheduledApprovalEligible(store: ScheduledDeliveryStore,
  candidate: ReturnType<SqliteStore['deliveryCandidates']>[number], allows: ScheduledApprovalPolicy): boolean {
  if (candidate.authority !== 'human_approval' || !candidate.originEventId) return false;
  const event = store.get(candidate.originEventId);
  if (!event || !allows(candidate.repoKey, event) ||
      !store.getTask(candidate.taskId)?.mandate.allowedActions.includes('edit')) return false;
  const review = store.latestReview(candidate.taskId);
  return Boolean(review && store.latestReviewedSha(candidate.taskId) === review.subjectSha &&
    !store.hasOpenHumanRequest(candidate.taskId) &&
    store.scheduledApprovalOutstanding(candidate.taskId, review.id, review.subjectSha));
}

export function createDeliveryRequests(store: ScheduledDeliveryStore, submit: InputSubmitter, delivery: Delivery,
  access: { readableRepos: () => ReadonlySet<string>; writableRepos: ReadonlySet<string> },
  allows: ScheduledApprovalPolicy, onError: (taskId: string, error: unknown) => void) {
  const { writableRepos } = access;
  const requested = defineInput('command', 'delivery_requested', request, work => {
    const task = store.getTask(work.taskId);
    const ready = task?.state === 'ready_to_merge' || work.operation === 'open_reconcile' || work.operation === 'ci_refresh' ||
      (work.operation === 'merge_observe' && task?.state === 'release_pending');
    if (!ready || !task || store.taskVersion(work.taskId) !== work.expectedVersion)
      throw new Error('Task or version is unavailable for delivery preflight');
    if (work.operation === 'open' && !writableRepos.has(task.repoKey))
      throw new Error('External code-host writes are not enabled for this repository');
    let effectId: string | undefined;
    if (work.operation === 'open') effectId = store.latestDeliveryEffect(task.id, 'open_pr')?.id;
    if (work.operation === 'ci_refresh') {
      const effect = store.latestDeliveryEffect(task.id, 'open_pr', true);
      if (effect?.request?.repoKey !== task.repoKey || !effect.receipt || !access.readableRepos().has(task.repoKey))
        throw new Error('No readable code-host change is available for CI refresh');
      effectId = effect.id;
    }
    if (work.operation === 'open_reconcile' || work.operation === 'merge_observe') {
      const action = work.operation === 'open_reconcile' ? 'open_pr' : 'merge';
      const effect = store.latestDeliveryEffect(task.id, action);
      if (!effect || !['pending','uncertain','done'].includes(effect.status) || store.getDeliveryDispatch(effect.id) ||
          (action === 'open_pr' && !access.readableRepos().has(task.repoKey)))
        throw new Error('No idle delivery intent is available for observation');
      effectId = effect.id;
    }
    const workId = store.enqueueDeliveryWork({ ...work, id: randomUUID(), effectId });
    if (!workId) throw new Error('Delivery work for another version or intent is still processing');
    return workId;
  });
  const scheduled = defineInput('trigger', 'delivery_scheduled', z.object({ scheduledAt: timestamp }), () => {
    const readable = access.readableRepos();
    for (const candidate of store.deliveryCandidates()) {
      const { taskId, repoKey, authority, opened, readyToDeliver, version: expectedVersion } = candidate;
      if (opened && readable.has(repoKey)) {
        store.enqueueDeliveryWork({ id: randomUUID(), taskId, expectedVersion, operation: 'observe' });
      }
      if (!readyToDeliver || !writableRepos.has(repoKey)) continue;
      const automatic = authority === 'auto_pr' && !opened;
      if (!automatic && !scheduledApprovalEligible(store, candidate, allows)) continue;
      const effect = automatic ? store.latestDeliveryEffect(taskId, 'open_pr') : undefined;
      if (effect && effect.subjectSha === store.latestReviewedSha(taskId)) continue;
      store.enqueueDeliveryWork({ id: randomUUID(), taskId, expectedVersion, operation: 'scheduled_open' });
    }
  });
  const completed = defineInput('fact', 'delivery_work_result', z.object({ workId: id, result }), ({ workId, result }, event) => {
    const work = store.settleDeliveryWork(workId, result);
    if (!work || result !== 'failed' || work.operation !== 'scheduled_open') return;
    const task = store.getTask(work.taskId);
    if (task?.mandate.authority.kind === 'auto_pr') applyDeliveryInput(store, { kind: 'automatic_preflight_failed',
      taskId: task.id, expectedVersion: work.expectedVersion, at: event.receivedAt ?? new Date().toISOString() },
    task.mandate.policyVersion, repoKey => writableRepos.has(repoKey));
  });

  return {
    handlers: [requested, scheduled, completed],
    requestDelivery(taskId: string, expectedVersion: number, operation: DeliveryRequestOperation, actorId: string) {
      return submit(requested.create({ taskId, expectedVersion, operation }, actorId));
    },
    schedule(scheduledAt: string) {
      const time = Date.parse(timestamp.parse(scheduledAt));
      const slot = new Date(Math.floor(time / deliveryScheduleIntervalMs) * deliveryScheduleIntervalMs).toISOString();
      const event = scheduled.create({ scheduledAt: slot }, 'delivery-timer', `delivery-timer:${slot}`);
      store.transaction(() => {
        if (!store.getKernelInput(event.id)) store.enqueueInput(event);
      });
    },
    recover: () => store.recoverDeliveryWork(),
    async processNext(): Promise<boolean> {
      const work = store.claimDeliveryWork();
      if (!work) return false;
      const { id: workId, taskId, expectedVersion, operation, effectId } = work;
      let outcome: DeliveryWorkResult;
      let failure: { error: unknown } | undefined;
      try {
        const task = store.getTask(taskId);
        if (!task || store.taskVersion(taskId) !== expectedVersion)
          throw new Error('Task version changed before delivery preflight');
        if (operation === 'observe' || operation === 'ci_refresh') {
          if (!access.readableRepos().has(task.repoKey) || (operation === 'ci_refresh' && !effectId))
            throw new Error('No readable code-host change is available for CI refresh');
          await delivery.status(taskId, effectId);
          if (operation === 'observe' && store.getTask(taskId)?.state === 'ready_to_merge' && store.hasPendingMerge(taskId))
            await delivery.observeManualMerge(taskId);
          outcome = 'observed';
        } else {
          if (operation === 'merge_prepare') outcome = (await delivery.prepareMerge(taskId, expectedVersion)).kind;
          else if (operation === 'merge_observe' || operation === 'open_reconcile') {
            if (!effectId) throw new Error('Observation work has no bound delivery intent');
            if (operation === 'merge_observe') outcome = await delivery.observeManualMerge(taskId, effectId);
            else {
              if (!access.readableRepos().has(task.repoKey)) throw new Error('Repository is unavailable for reconciliation');
              outcome = await delivery.reconcileOpen(taskId, effectId);
            }
          }
          else {
            if (operation !== 'prepare' && !writableRepos.has(task.repoKey))
              throw new Error('Repository is unavailable for delivery writes');
            const preflight = await delivery.prepare(taskId, expectedVersion);
            outcome = preflight.kind === 'ready' && operation !== 'prepare'
              ? (await delivery.submitOpen(taskId, expectedVersion, operation === 'open', effectId)).kind : preflight.kind;
          }
        }
      } catch (error) {
        outcome = 'failed';
        failure = { error };
      }
      submit(completed.create({ workId, result: outcome }, 'delivery-executor'));
      if (failure) onError(taskId, failure.error);
      return true;
    },
  };
}
