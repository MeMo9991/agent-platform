import { defineMessage, type InputSubmitter } from '../../event/message.js';
import { z } from 'zod';
import { id, timestamp } from '../../shared/model.js';
import { approvalRequest } from '../../interaction/model.js';
import { changeRef, changeSnapshot } from '../../repository-ci/model.js';
import { policyEvaluationRecord } from '../task/model.js';
import type { Task, TaskRecord } from '../task/model.js';
import type { OpenPrSource } from '../task/delivery-eligibility.js';
export type { OpenPrSource } from '../task/delivery-eligibility.js';
import { defineInput } from './input-inbox.js';
import { applyTaskLifecycle, type TaskLifecycleStore } from './task-lifecycle.js';

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const deliveryCommandKind = 'delivery_command';
export const deliveryFactKind = 'delivery_fact';
const sourceBinding = { reviewRecordId: id.optional(), developmentRecordId: id.optional() };
const dispatchBase = z.object({ recordId: id, status: z.enum(['queued', 'running']) });
export const deliveryDispatch = z.discriminatedUnion('kind', [
  dispatchBase.extend({ kind: z.literal('open_pr'), expectedVersion: z.number().int().positive(),
    ...sourceBinding, reconcile: z.boolean() }),
  dispatchBase.extend({ kind: z.literal('external_approval') }),
]);
export type DeliveryDispatch = z.infer<typeof deliveryDispatch>;
const request = z.object({ repoKey: id, targetBranch: id, sourceSha: sha, targetSha: sha, policyVersion: id });
const proof = { taskId: id, expectedVersion: z.number().int().positive(), ...sourceBinding, at: timestamp, policyDecision: policyEvaluationRecord.optional() };
export const resolveOpenRequest = z.strictObject({ effectId: id, expectedVersion: proof.expectedVersion,
  reason: id.max(2000), evidence: id.max(2000) });
const deliveryCommand = z.discriminatedUnion('kind', [
  z.object({ ...proof, kind: z.literal('approval'), reason: id, request: approvalRequest }),
  z.object({ ...proof, kind: z.literal('open_intent'), effectId: id, expectedEffectId: id.optional(),
    retry: z.boolean().optional(), request: request.extend({ sourceBranch: id }) }),
  z.object({ ...proof, kind: z.literal('merge_intent'), effectId: id, request: request.extend({ changeId: id }) }),
  z.object({ ...proof, kind: z.literal('open_rearm'), effectId: id, branchSha: sha.optional(), targetSha: sha }),
  resolveOpenRequest.extend({ kind: z.literal('open_abandon'), taskId: id, actorId: id, at: timestamp }),
]);
const deliveryFact = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('policy_evaluated'), taskId: id, record: policyEvaluationRecord }),
  z.object({ kind: z.literal('open_observed'), taskId: id, effectId: id, at: timestamp,
    change: changeRef, approvalId: id.optional() }),
  z.object({ kind: z.literal('open_reconciled'), taskId: id, effectId: id, change: changeRef }),
  z.object({ kind: z.literal('merge_observed'), taskId: id, effectId: id, snapshot: changeSnapshot }),
  z.object({ kind: z.literal('open_uncertain'), taskId: id, effectId: id }),
  z.object({ kind: z.literal('open_not_started'), taskId: id, effectId: id }),
  z.object({ kind: z.literal('external_approval_result'), approvalId: id, status: z.enum(['confirmed', 'uncertain', 'skipped']) }),
  z.object({ kind: z.literal('automatic_preflight_failed'), taskId: id, expectedVersion: z.number().int().positive(), at: timestamp }),
]);
export type DeliveryCommand = z.infer<typeof deliveryCommand>;
export type DeliveryFact = z.infer<typeof deliveryFact>;
const deliveryCommandMessage = defineMessage('command', deliveryCommandKind, z.object({ value: deliveryCommand }));
const deliveryFactMessage = defineMessage('fact', deliveryFactKind, z.object({ value: deliveryFact }));
type Effect = Extract<TaskRecord, { kind: 'effect' }>;
type ApprovalRequest = z.infer<typeof approvalRequest>;

export interface DeliveryInputStore extends TaskLifecycleStore {
  getTask(taskId: string): Task | undefined;
  taskVersion(taskId: string): number | undefined;
  openPrSource(taskId: string): OpenPrSource | undefined;
  latestReview(taskId: string): Extract<TaskRecord, { kind: 'review' }> | undefined;
  canPrepareManualPr(taskId: string): boolean;
  closeFunctionalReviewForPr(taskId: string, sourceSha: string): void;
  latestReviewedSha(taskId: string): string | undefined;
  latestTaskFeedback(taskId: string): Extract<TaskRecord, { kind: 'manual_reopen' }> | undefined;
  latestDeliveryEffect(taskId: string, action: 'open_pr' | 'merge', doneOnly?: boolean): Effect | undefined;
  getRecord(id: string): TaskRecord | undefined;
  hasActionApproval(input: { taskId: string; action: 'open_pr' | 'merge'; sourceSha: string;
    targetBranch: string; targetSha: string; changeRef?: string; policyVersion: string }): boolean;
  saveApprovalRequest(input: ApprovalRequest): void;
  saveEffectIntent(input: Effect & { request: NonNullable<Effect['request']> }): Effect;
  getDeliveryDispatch(recordId: string): DeliveryDispatch | undefined;
  enqueueDeliveryDispatch(work: DeliveryDispatch): void;
  settleEffect(effectId: string, status: 'done' | 'uncertain' | 'failed', receipt?: Effect['receipt']): void;
  rearmOpenEffect(effectId: string): void;
  abandonOpenEffect(effectId: string, expectedVersion: number, resolution: NonNullable<Effect['resolution']>): void;
  saveRecord(record: TaskRecord): void;
  settleExternalApproval(id: string, status: 'confirmed' | 'uncertain' | 'skipped'): void;
}

export interface DeliveryDispatchStore extends DeliveryInputStore {
  transaction<T>(apply: () => T): T;
  nextDeliveryDispatch(kind: DeliveryDispatch['kind'], status: DeliveryDispatch['status']): DeliveryDispatch | undefined;
  claimDeliveryDispatch(kind: DeliveryDispatch['kind']): DeliveryDispatch | undefined;
}

export function claimOpenDispatch(store: DeliveryDispatchStore) {
  return store.transaction(() => {
    const work = store.claimDeliveryDispatch('open_pr');
    if (!work) return undefined;
    const effect = store.getRecord(work.recordId);
    if (work.kind !== 'open_pr' || effect?.kind !== 'effect' || effect.action !== 'open_pr')
      throw new Error('Open delivery work has no matching effect');
    return { effect, work };
  });
}

export function deliveryHandlers(store: DeliveryInputStore, policyVersion: string, canWrite: (repoKey: string) => boolean) {
  const apply = ({ value }: { value: DeliveryCommand | DeliveryFact }) => applyDeliveryInput(store, value, policyVersion, canWrite);
  return [
    defineInput(deliveryCommandMessage, apply),
    defineInput(deliveryFactMessage, apply),
    defineInput(defineMessage('legacy', 'delivery', z.object({ value: z.union([deliveryCommand, deliveryFact]) })), apply),
  ];
}

export function submitDeliveryCommand(submit: InputSubmitter, value: DeliveryCommand) {
  return submit(deliveryCommandMessage.create<Effect | undefined>({ value }, 'delivery'));
}

export function recordDeliveryFact(submit: InputSubmitter, value: DeliveryFact): void {
  submit(deliveryFactMessage.create({ value }, 'delivery'));
}

export function openDeliveryBranch(taskId: string, previous: Effect | undefined, feedbackId?: string): string {
  const base = `agent-platform/${taskId}${feedbackId ? `-reopen-${feedbackId}` : ''}`;
  if (previous?.status === 'abandoned') return `${base}-${previous.id}`;
  // A failed legacy intent proves no write began; unknown outcomes must keep their original branch.
  if (feedbackId && previous?.status === 'failed' && previous.request?.sourceBranch === `agent-platform/${taskId}`) return base;
  return previous?.request?.sourceBranch ?? base;
}

export function applyDeliveryInput(store: DeliveryInputStore, value: DeliveryCommand | DeliveryFact,
  policyVersion: string, canWrite: (repoKey: string) => boolean): Effect | undefined {
  if (value.kind === 'external_approval_result') {
    const record = store.getRecord(value.approvalId);
    if (record?.kind === 'external_approval' && record.status === value.status) return;
    if (store.getDeliveryDispatch(value.approvalId)?.status !== 'running')
      throw new Error('Approval result has no claimed work');
    store.settleExternalApproval(value.approvalId, value.status);
    return;
  }
  const task = store.getTask(value.taskId);
  if (value.kind === 'open_abandon') {
    const effect = store.getRecord(value.effectId);
    if (!task || effect?.kind !== 'effect' || effect.action !== 'open_pr' || effect.taskId !== task.id ||
        (effect.request && effect.request.repoKey !== task.repoKey)) throw new Error('PR/MR intent does not belong to this Task');
    const { actorId, at, reason, evidence } = value;
    if (effect.status === 'abandoned' && effect.resolution?.actorId === actorId &&
        effect.resolution.reason === reason && effect.resolution.evidence === evidence) return effect;
    if (store.latestDeliveryEffect(task.id, 'open_pr')?.id !== effect.id)
      throw new Error('PR/MR intent is no longer current');
    const resolution = { actorId, at, reason, evidence };
    store.abandonOpenEffect(effect.id, value.expectedVersion, resolution);
    return { ...effect, status: 'abandoned', resolution };
  }
  if (value.kind === 'policy_evaluated') {
    if (!task || value.record.taskId !== task.id || !['openPr', 'merge'].includes(value.record.gate))
      throw new Error('Delivery policy decision does not belong to the Task');
    store.saveRecord(value.record);
    return;
  }
  if (value.kind === 'automatic_preflight_failed') {
    if (task?.state === 'submitting_pr' && task.mandate.authority.kind === 'auto_pr' &&
        task.mandate.policyVersion === policyVersion && canWrite(task.repoKey) && store.taskVersion(task.id) === value.expectedVersion)
      applyTaskLifecycle(store, task, { kind: 'delivery_waiting' },
        { reason: 'Automatic PR preflight failed', at: value.at, actor: { kind: 'system', id: 'auto-pr' },
          expectedVersion: value.expectedVersion });
    return;
  }
  if (value.kind === 'approval' || value.kind === 'open_intent' || value.kind === 'merge_intent') {
    const opening = value.kind === 'open_intent' || (value.kind === 'approval' &&
      value.request.kind === 'action' && value.request.action === 'open_pr');
    const manualPrApproval = value.kind === 'approval' && opening && store.canPrepareManualPr(value.taskId);
    const reviewId = !opening && store.latestReview(value.taskId)?.id;
    const source = opening ? store.openPrSource(value.taskId)
      : reviewId ? { reviewRecordId: reviewId, developmentRecordId: undefined, subjectSha: store.latestReviewedSha(value.taskId) } : undefined;
    if (!task || (opening ? !['submitting_pr', 'submitted'].includes(task.state) && !manualPrApproval : task.state !== 'submitted') ||
        store.taskVersion(task.id) !== value.expectedVersion || !source ||
        source.reviewRecordId !== value.reviewRecordId || source.developmentRecordId !== value.developmentRecordId ||
        !('sourceSha' in value.request) || source.subjectSha !== value.request.sourceSha ||
        task.mandate.policyVersion !== policyVersion || value.request.policyVersion !== policyVersion)
      throw new Error('Task, approval or review changed before delivery preflight');
    if (value.policyDecision) {
      const action = value.kind === 'merge_intent' ? 'merge' : value.kind === 'open_intent' ? 'open_pr'
        : value.request.kind === 'action' ? value.request.action : undefined;
      const expectedGate = action === 'merge' ? 'merge' : action === 'open_pr' ? 'openPr' : undefined;
      if (value.policyDecision.taskId !== task.id || !['openPr', 'merge'].includes(value.policyDecision.gate) ||
          (expectedGate && value.policyDecision.gate !== expectedGate) ||
          value.policyDecision.effect !== (value.kind === 'approval' ? 'require-approval' : 'allow'))
        throw new Error('Delivery policy decision does not match its operation');
      store.saveRecord(value.policyDecision);
    }
    if (value.kind === 'approval') {
      if (value.request.taskId !== task.id || !['scope_change', 'action'].includes(value.request.kind))
        throw new Error('Delivery approval request does not match its Task');
      if (manualPrApproval && task.state === 'waiting_human' && source.developmentRecordId && source.subjectSha)
        store.closeFunctionalReviewForPr(task.id, source.subjectSha);
      else applyTaskLifecycle(store, task, { kind: 'delivery_waiting' },
        { reason: value.reason, at: value.at, actor: { kind: 'system', id: 'code-host' }, expectedVersion: value.expectedVersion });
      store.saveApprovalRequest(value.request);
      return;
    }
    const action = value.kind === 'open_intent' ? 'open_pr' : 'merge';
    const { repoKey, sourceSha, targetBranch, targetSha } = value.request;
    const changeId = 'changeId' in value.request ? value.request.changeId : undefined;
    if (repoKey !== task.repoKey || (action === 'open_pr' && !canWrite(repoKey)) ||
        !store.hasActionApproval({ taskId: task.id, action, sourceSha, targetBranch,
          targetSha, changeRef: changeId, policyVersion }))
      throw new Error('Task or approval changed before external action');
    if (value.kind === 'open_intent') {
      const previous = store.latestDeliveryEffect(task.id, 'open_pr');
      if (value.expectedEffectId && previous?.id !== value.expectedEffectId)
        throw new Error('PR/MR execution no longer matches the requested intent');
      const branch = openDeliveryBranch(task.id, previous, store.latestTaskFeedback(task.id)?.id);
      if (value.request.sourceBranch !== branch || !/^agent-platform\/[A-Za-z0-9_-]+$/.test(branch))
        throw new Error('PR/MR source branch does not match the current delivery intent');
      if (previous && (previous.status === 'pending' || previous.status === 'uncertain') &&
          (previous.request?.sourceSha !== sourceSha || previous.request?.targetSha !== targetSha ||
            previous.request?.sourceBranch !== value.request.sourceBranch || previous.request?.targetBranch !== targetBranch))
        throw new Error('Previous PR/MR result must be reconciled before changing the approved source or target');
    }
    const branchSuffix = value.kind === 'open_intent' && value.request.sourceBranch !== `agent-platform/${task.id}`
      ? `:${value.request.sourceBranch}` : '';
    const effect = store.saveEffectIntent({ id: value.effectId, taskId: task.id, kind: 'effect', action,
      idempotencyKey: action === 'open_pr' ? `open-pr:${task.id}:${sourceSha}:${targetSha}${branchSuffix}`
        : `merge:${task.id}:${sourceSha}:${targetSha}:${changeId}`,
      status: 'pending', subjectSha: sourceSha, at: value.at, request: value.request });
    if (value.kind === 'open_intent' && !store.getDeliveryDispatch(effect.id) &&
        (effect.id === value.effectId || value.retry === true) &&
        (effect.status === 'pending' || effect.status === 'uncertain' || effect.status === 'failed')) {
      if (effect.status === 'failed') store.rearmOpenEffect(effect.id);
      store.enqueueDeliveryDispatch({ recordId: effect.id, kind: 'open_pr', status: 'queued', expectedVersion: value.expectedVersion,
        reviewRecordId: value.reviewRecordId, developmentRecordId: value.developmentRecordId, reconcile: effect.status === 'uncertain' ||
          (effect.status === 'pending' && effect.id !== value.effectId) });
    }
    return effect;
  }
  const effect = store.getRecord(value.effectId);
  if (effect?.kind !== 'effect' || effect.taskId !== value.taskId || !effect.request ||
      !task || task.repoKey !== effect.request.repoKey)
    throw new Error('Delivery observation does not match a stored intent');
  const { repoKey, sourceSha, targetBranch, targetSha, changeId } = effect.request;
  if (value.kind === 'open_rearm') {
    const source = store.openPrSource(task.id);
    if (effect.action !== 'open_pr' || !['submitting_pr', 'submitted'].includes(task.state) || !canWrite(repoKey) ||
        store.getDeliveryDispatch(effect.id)?.status !== 'running' ||
        store.taskVersion(task.id) !== value.expectedVersion || source?.subjectSha !== sourceSha ||
        source.reviewRecordId !== value.reviewRecordId || source.developmentRecordId !== value.developmentRecordId ||
        effect.request.policyVersion !== policyVersion || value.targetSha !== targetSha ||
        (value.branchSha !== undefined && value.branchSha !== sourceSha) ||
        !store.hasActionApproval({ taskId: task.id, action: 'open_pr', sourceSha, targetBranch, targetSha, policyVersion }))
      throw new Error('Open-change recovery no longer matches the approved request');
    if (effect.status === 'uncertain') store.rearmOpenEffect(effect.id);
    else if (effect.status !== 'pending') throw new Error('Open-change effect cannot be retried');
    return;
  }
  if (value.kind === 'open_uncertain' || value.kind === 'open_not_started') {
    if (effect.action !== 'open_pr') throw new Error('Expected an open-change intent');
    if (value.kind === 'open_not_started') {
      const work = store.getDeliveryDispatch(effect.id);
      if (effect.status === 'pending' && work?.kind === 'open_pr' && work.status === 'running' && !work.reconcile)
        store.settleEffect(effect.id, 'failed');
    } else if (effect.status === 'pending' || store.getDeliveryDispatch(effect.id)) store.settleEffect(effect.id, 'uncertain');
    return;
  }
  if (value.kind === 'open_observed' || value.kind === 'open_reconciled') {
    const { change } = value;
    if (effect.action !== 'open_pr' || change.repoKey !== repoKey || change.sourceSha !== sourceSha ||
        change.targetSha !== targetSha || (effect.receipt && effect.receipt.changeId !== change.id))
      throw new Error('Change differs from approved source or target');
    if (effect.status === 'done') return;
    if (value.kind === 'open_reconciled' && (store.getDeliveryDispatch(effect.id) ||
        store.latestDeliveryEffect(task.id, 'open_pr')?.id !== effect.id))
      throw new Error('PR/MR reconciliation no longer matches an idle delivery intent');
    store.settleEffect(effect.id, 'done', { changeId: change.id,
      observedSourceSha: sourceSha, observedTargetSha: targetSha, merged: false });
    if (value.kind === 'open_observed' && value.approvalId && canWrite(repoKey) &&
        store.hasActionApproval({ taskId: task.id, action: 'open_pr', sourceSha, targetBranch, targetSha, policyVersion })) {
      store.saveRecord({ id: value.approvalId, kind: 'external_approval', taskId: task.id,
        effectId: effect.id, changeId: change.id, subjectSha: sourceSha, targetSha, status: 'pending', at: value.at });
      store.enqueueDeliveryDispatch({ recordId: value.approvalId, kind: 'external_approval', status: 'queued' });
    }
    if (task.state === 'submitting_pr') applyTaskLifecycle(store, task, { kind: 'pr_submitted' },
      { at: value.kind === 'open_observed' ? value.at : new Date().toISOString(), actor: { kind: 'system', id: 'code-host' } });
    return;
  }
  const { snapshot } = value;
  const mergedSha = snapshot.mergedSha;
  if (effect.action !== 'merge' || !changeId || snapshot.change.id !== changeId || snapshot.change.repoKey !== repoKey ||
      snapshot.state !== 'merged' || snapshot.sourceSha !== sourceSha ||
      snapshot.preMergeTargetSha !== targetSha || !mergedSha || !sha.safeParse(mergedSha).success)
    throw new Error('Merged commit does not prove the approved source and target');
  if (effect.status === 'done' && effect.receipt?.mergedSha === mergedSha && task.state === 'release_pending') return;
  if (task.state !== 'submitted' || effect.request.policyVersion !== policyVersion ||
      store.latestDeliveryEffect(task.id, 'merge')?.id !== effect.id ||
      !store.hasActionApproval({ taskId: task.id, action: 'merge', sourceSha, targetBranch, targetSha, changeRef: changeId, policyVersion }))
    throw new Error('Manual merge approval changed before receipt');
  store.settleEffect(effect.id, 'done', { changeId, observedSourceSha: sourceSha,
    observedTargetSha: targetSha, merged: true, mergedSha });
  applyTaskLifecycle(store, task, { kind: 'merge_confirmed' },
    { at: snapshot.observedAt, actor: { kind: 'system', id: 'code-host' } });
}
