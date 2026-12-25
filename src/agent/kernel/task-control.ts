import { defineMessage, type InputSubmitter } from '../../event/message.js';
import { z } from 'zod';
import { id } from '../../shared/model.js';
import type { Task, TaskRecord } from '../task/model.js';
import type { Run } from '../worker/model.js';
import type { approvalRequest } from '../../interaction/model.js';
import type { StopInboxStore } from './stop-inbox.js';
import { defineInput, type InputInboxStore } from './input-inbox.js';
import { applyTaskLifecycle, type TaskLifecycleStore } from './task-lifecycle.js';

const localTaskKind = 'task_command';
const localTaskInput = z.strictObject({ kind: z.enum(['retry', 'resume', 'confirm_termination']),
  taskId: id, actorId: id, expectedVersion: z.number().int().positive(), idempotencyKey: id.max(200), reason: id.max(2000) });
type LocalTaskInput = z.infer<typeof localTaskInput>;
const localTaskMessage = defineMessage('command', localTaskKind, z.object({ command: localTaskInput }));

export interface TaskControlStore extends InputInboxStore, TaskLifecycleStore, Pick<StopInboxStore,
  'getTask' | 'taskVersion' | 'stopWorkByKey' | 'taskCommandReceipt' | 'hasInFlightStop' | 'activeTaskRun' |
  'taskRunAwaitingTermination' | 'hasOpenHumanRequest' | 'saveTaskCommandReceipt'> {
  latestTaskRun(taskId: string): Run | undefined;
  latestReview(taskId: string): Extract<TaskRecord, { kind: 'review' }> | undefined;
  hasActiveRun(taskId: string): boolean;
  hasRetryableFunctionalResult(taskId: string, runId: string): boolean;
  hasSuccessfulRun(taskId: string, stage: Run['stage'], sha: string, runId?: string, iteration?: number): boolean;
  hasRunRecord(taskId: string, runId: string, kind: TaskRecord['kind']): boolean;
  verifiedDevelopment(taskId: string, sha: string): Extract<TaskRecord, { kind: 'development' }> | undefined;
  functionalReviewReady(taskId: string, runId: string, iteration: number, sha: string): boolean;
  saveApprovalRequest(request: z.infer<typeof approvalRequest>): void;
}

export function submitLocalTaskCommand(submit: InputSubmitter, input: LocalTaskInput) {
  return submit(localTaskMessage.create<ReturnType<typeof applyLocalTaskCommand>>({ command: input }, input.actorId));
}

export function localTaskHandler(store: TaskControlStore) {
  return defineInput(localTaskMessage, ({ command }) => applyLocalTaskCommand(store, command));
}

export function applyLocalTaskCommand(store: TaskControlStore, input: LocalTaskInput): { taskId: string; version: number } {
  if (store.stopWorkByKey(input.idempotencyKey)) throw new Error('Idempotency key belongs to another command');
  const prior = store.taskCommandReceipt(input.idempotencyKey);
  if (prior) {
    if (prior.taskId === input.taskId && prior.kind === input.kind && prior.actorId === input.actorId && prior.reason === input.reason)
      return { taskId: input.taskId, version: prior.version };
    throw new Error('Idempotency key belongs to another command');
  }
  const task = store.getTask(input.taskId);
  if (!task || store.taskVersion(task.id) !== input.expectedVersion) throw new Error('Task version changed; reload before deciding');
  if (store.hasInFlightStop(task.id)) throw new Error('Task stop command is still processing');
  if (task.owner) throw new Error('Human takeover result is required first');
  if (!input.reason.trim()) throw new Error('Reason is required');
  const latestRunStatus = (taskId: string) => store.latestTaskRun(taskId)?.status;
  const hasOpenHumanRequest = (taskId: string) => store.hasOpenHumanRequest(taskId);
  // Worker 故障（如隔离预检失败）会把任务停在 waiting_human、Run 停在 paused；
  // 只要没有待人工请求，就允许直接重试，不必先手动暂停再重试。
  const retryWorkerPause = (candidate: { id: string; state: string } | undefined) => Boolean(candidate) &&
    candidate!.state === 'waiting_human' && !hasOpenHumanRequest(candidate!.id) &&
    latestRunStatus(candidate!.id) === 'paused';
  const retryFunctional = (candidate: Task) => {
    if (!['waiting_human', 'blocked'].includes(candidate.state) || hasOpenHumanRequest(candidate.id)) return false;
    const previous = store.latestTaskRun(candidate.id);
    return previous?.stage === 'functional_verify' && previous.status === 'succeeded' &&
      Boolean(previous.commitSha && store.hasRetryableFunctionalResult(candidate.id, previous.id));
  };
  const latestReview = input.kind === 'retry' && task.state === 'waiting_human' ? store.latestReview(task.id) : undefined;
  const retryEmptyReview = latestReview?.verdict === 'block' && latestReview.findings.length === 0;
  if (['resume', 'retry'].includes(input.kind) && !['paused', 'failed', 'blocked'].includes(task.state) &&
      !retryEmptyReview && !retryWorkerPause(task) && !(input.kind === 'retry' && retryFunctional(task)))
    throw new Error('Task is not ready to resume or retry');
  const current = task;
  const now = new Date().toISOString();
  const actor = { kind: 'human' as const, id: input.actorId };
  const context = { at: now, actor, reason: input.reason, expectedVersion: input.expectedVersion };
  if (input.kind === 'confirm_termination') {
    const pausedRun = store.taskRunAwaitingTermination(current.id);
    if (!pausedRun) throw new Error('No paused Run awaits termination confirmation');
    if (pausedRun.iteration < current.iteration) {
      applyTaskLifecycle(store, current, { kind: 'termination_observed', run: pausedRun }, context);
      const version = store.saveTaskCommandReceipt(input.idempotencyKey, input.actorId, current.id, input.kind, input.reason);
      return { taskId: current.id, version };
    }
    if (!['waiting_human', 'paused', 'blocked'].includes(current.state))
      throw new Error('Task is not awaiting termination confirmation');
    if (store.activeTaskRun(current.id)) throw new Error('Another Run is already active');
    applyTaskLifecycle(store, current, { kind: 'termination_observed', run: pausedRun }, context);
    const requestReview = pausedRun.stage === 'functional_verify' && pausedRun.commitSha &&
        store.functionalReviewReady(current.id, pausedRun.id, current.iteration, pausedRun.commitSha) &&
        !store.hasOpenHumanRequest(current.id);
    applyTaskLifecycle(store, current, { kind: 'termination_confirmed', requestReview: Boolean(requestReview) }, context);
    if (requestReview && pausedRun.commitSha) {
      store.saveApprovalRequest({ kind: 'functional_review', id: `functional-review-${pausedRun.id}`,
        taskId: current.id, runId: pausedRun.id, iteration: current.iteration,
        sourceSha: pausedRun.commitSha, policyVersion: current.mandate.policyVersion, reason: input.reason });
    }
  } else {
    if ((!['paused', 'failed', 'blocked'].includes(current.state) && !retryEmptyReview &&
        !retryWorkerPause(current) && !(input.kind === 'retry' && retryFunctional(current))) || store.hasActiveRun(current.id))
      throw new Error('Task is not ready to resume or retry');
    const previous = store.latestTaskRun(current.id);
    if (retryEmptyReview) {
      const review = store.latestReview(current.id);
      if (current.state !== 'waiting_human' || !review || review.verdict !== 'block' || review.findings.length ||
          !previous || previous.id !== review.runId || previous.stage !== 'review' ||
          previous.status !== 'succeeded' || previous.iteration !== current.iteration ||
          previous.commitSha !== review.subjectSha || !previous.agentKind ||
          store.hasOpenHumanRequest(current.id))
        throw new Error('No pinned, empty blocking review is available for retry');
      applyTaskLifecycle(store, current, { kind: 'task_retried', previous, stage: 'review', repeatReview: true,
        idempotencyKey: input.idempotencyKey, commitSha: previous.commitSha }, context);
    } else {
      const retryVerify = previous?.stage === 'verify' && ['failed', 'paused'].includes(previous.status) &&
        previous.commitSha && /^[a-f0-9]{40}$/.test(previous.commitSha) &&
        store.verifiedDevelopment(current.id, previous.commitSha);
      const retryFunctionalRun = previous?.stage === 'functional_verify' &&
        (['failed', 'paused'].includes(previous.status) || retryFunctional(current)) &&
        previous.commitSha && /^[a-f0-9]{40}$/.test(previous.commitSha) &&
        store.hasSuccessfulRun(current.id, 'verify', previous.commitSha);
      const retryReview = previous?.stage === 'review' && ['failed', 'paused'].includes(previous.status) &&
        previous.commitSha && /^[a-f0-9]{40}$/.test(previous.commitSha) &&
        store.hasSuccessfulRun(current.id, 'verify', previous.commitSha) &&
        !store.hasRunRecord(current.id, previous.id, 'review');
      const review = store.latestReview(current.id);
      const retryUnsupportedReview = current.state === 'blocked' && previous?.stage === 'develop' && previous.status === 'failed' &&
        previous.iteration === current.iteration && review?.verdict === 'pass' && review.runId &&
        review.subjectSha === previous.commitSha &&
        review.findings.some(finding => !['low', 'medium', 'high', 'unknown'].includes(finding.severity)) &&
        store.hasSuccessfulRun(current.id, 'review', review.subjectSha, review.runId) &&
        store.hasSuccessfulRun(current.id, 'verify', review.subjectSha) &&
        !store.hasRunRecord(current.id, previous.id, 'development');
      if (!previous || !(['investigate', 'develop'].includes(previous.stage) || retryVerify || retryFunctionalRun || retryReview ||
          retryUnsupportedReview) || !previous.agentKind)
        throw new Error('No safe Run stage is available for retry');
      applyTaskLifecycle(store, current, { kind: 'task_retried', previous, repeatReview: false,
        idempotencyKey: input.idempotencyKey, stage: retryUnsupportedReview ? 'review' : previous.stage,
        commitSha: retryVerify || retryFunctionalRun || retryReview || retryUnsupportedReview ? previous.commitSha : undefined },
      context);
    }
  }
  const version = store.saveTaskCommandReceipt(input.idempotencyKey, input.actorId, current.id, input.kind, input.reason);
  return { taskId: current.id, version };
}
