import { defineMessage, type InputSubmitter } from '../../event/message.js';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { id } from '../../shared/model.js';
import { takeoverResultCommand } from '../../interaction/task-command.js';
import { reviewResolutionRecord, type TaskRecord } from '../task/model.js';
import { developmentEvidence, run } from '../worker/model.js';
import { defineInput, type InputInboxStore } from './input-inbox.js';
import type { TaskControlStore } from './task-control.js';
import type { StopInboxStore } from './stop-inbox.js';
import { applyTaskDeletion, applyTaskLifecycle, type TaskDeletionStore, type TaskLifecycleStore } from './task-lifecycle.js';

const reviewResolutionKind = 'review_resolution';
const takeoverResultKind = 'takeover_result';
const taskDeletionKind = 'delete_task';
const reviewResolution = z.object({ expectedVersion: z.number().int().positive(), record: reviewResolutionRecord });
const takeoverResult = z.object({ actorId: id, command: takeoverResultCommand,
  previous: run.optional(), evidence: developmentEvidence.optional() });
const taskDeletion = z.object({ taskId: id, actorId: id, expectedVersion: z.number().int().positive() });
const reviewResolutionMessage = defineMessage('command', reviewResolutionKind, reviewResolution);
const takeoverResultMessage = defineMessage('command', takeoverResultKind, takeoverResult);
const taskDeletionMessage = defineMessage('command', taskDeletionKind, taskDeletion);
type ReviewResolution = z.infer<typeof reviewResolution>;
type TakeoverResult = z.infer<typeof takeoverResult>;
export interface TaskDecisionStore extends InputInboxStore, TaskDeletionStore, TaskLifecycleStore, Pick<TaskControlStore,
  'getTask' | 'taskVersion' | 'stopWorkByKey' | 'taskCommandReceipt' | 'saveTaskCommandReceipt' |
  'hasInFlightStop' | 'hasActiveRun' | 'latestTaskRun'>, Pick<StopInboxStore, 'setTaskOwner'> {
  saveRecord(record: TaskRecord): void;
  hasReviewResolutionKey(key: string): boolean;
  saveReviewResolution(record: ReviewResolution['record']): boolean;
}

export function deleteTask(store: Pick<TaskDeletionStore, 'taskVersion'>, submit: InputSubmitter,
  taskId: string, actorId: string): boolean {
  const expectedVersion = store.taskVersion(taskId);
  if (expectedVersion === undefined) return false;
  return submit(taskDeletionMessage.create<boolean>({ taskId, actorId, expectedVersion }, actorId));
}

export function taskDeletionHandler(store: TaskDeletionStore) {
  return defineInput(taskDeletionMessage, ({ taskId, expectedVersion }) =>
    applyTaskDeletion(store, taskId, expectedVersion));
}

export function resolveReviewFinding(submit: InputSubmitter,
  input: Omit<ReviewResolution['record'], 'id' | 'kind' | 'at'> & { expectedVersion: number }): boolean {
  const { expectedVersion, ...resolution } = input;
  const record: ReviewResolution['record'] = { ...resolution, id: randomUUID(), kind: 'review_resolution', at: new Date().toISOString() };
  return submit(reviewResolutionMessage.create<boolean>({ expectedVersion, record }, record.actor.id));
}

export function reviewResolutionHandler(store: TaskDecisionStore) {
  return defineInput(reviewResolutionMessage, input => applyReviewResolution(store, input));
}

function applyReviewResolution(store: TaskDecisionStore, { expectedVersion, record }: ReviewResolution): boolean {
  const replay = store.hasReviewResolutionKey(record.idempotencyKey);
  if (!replay) {
    if (store.taskVersion(record.taskId) !== expectedVersion) throw new Error('Task version changed; reload before deciding');
    if (store.hasInFlightStop(record.taskId)) throw new Error('Task stop command is still processing');
  }
  const complete = store.saveReviewResolution(record);
  const current = complete && !replay ? store.getTask(record.taskId) : undefined;
  if (current?.state === 'waiting_human')
    applyTaskLifecycle(store, current, { kind: 'review_resolved' }, { at: record.at, actor: record.actor, expectedVersion });
  return complete;
}

function takeoverReason(input: TakeoverResult['command']) {
  return JSON.stringify({ summary: input.summary, disposition: input.disposition,
    codeChange: input.codeChange, commitSha: input.commitSha ?? null });
}

export function existingTakeoverResult(store: TaskDecisionStore, actorId: string, input: TakeoverResult['command']) {
  if (store.stopWorkByKey(input.idempotencyKey)) throw new Error('Idempotency key belongs to another command');
  const reason = takeoverReason(input);
  const prior = store.taskCommandReceipt(input.idempotencyKey);
  if (prior) {
    if (prior.actorId === actorId && prior.taskId === input.taskId && prior.kind === `takeover_${input.disposition}` &&
        (prior.reason === reason || (input.codeChange === 'none' && !input.commitSha && prior.reason === input.summary)))
      return { taskId: input.taskId, version: prior.version };
    throw new Error('Idempotency key belongs to another command');
  }
}

export function takeoverResultHandler(store: TaskDecisionStore) {
  return defineInput(takeoverResultMessage, input => applyTakeoverResult(store, input));
}

export function submitTakeoverResult(submit: InputSubmitter, input: TakeoverResult) {
  return submit(takeoverResultMessage.create<ReturnType<typeof applyTakeoverResult>>(input, input.actorId));
}

function applyTakeoverResult(store: TaskDecisionStore, { actorId, command: input, previous, evidence }: TakeoverResult) {
  const prior = existingTakeoverResult(store, actorId, input);
  if (prior) return prior;
  const task = store.getTask(input.taskId);
  if (!task || store.taskVersion(task.id) !== input.expectedVersion || task.state !== 'paused' ||
      task.owner !== actorId || store.hasActiveRun(task.id) || store.hasInFlightStop(task.id) ||
      !isDeepStrictEqual(previous, store.latestTaskRun(task.id)))
    throw new Error('Takeover facts changed during validation; reload before deciding');
  if (input.disposition === 'resume' && (!previous || !['investigate', 'develop'].includes(previous.stage) ||
      !previous.agentKind || previous.iteration !== task.iteration || !previous.commitSha || task.baseRef !== previous.commitSha))
    throw new Error('No safe Run stage is available after takeover');
  if (input.codeChange === 'committed'
    ? input.disposition !== 'resume' || !evidence || !input.commitSha || evidence.commitSha !== input.commitSha ||
      evidence.baseSha !== task.baseRef || previous?.stage !== 'develop' || !task.mandate.allowedActions.includes('edit') ||
      !evidence.postCheckVerified || !evidence.checks.length ||
      evidence.checks.some(check => check.result !== 'passed' || check.exitCode !== 0 || !check.terminationConfirmed)
    : evidence || input.commitSha)
    throw new Error('Takeover code evidence does not match the Task and command');
  const at = new Date().toISOString();
  const actor = { kind: 'human' as const, id: actorId };
  let developmentRecordId: string | undefined;
  if (evidence) {
    developmentRecordId = randomUUID();
    store.saveRecord({ id: developmentRecordId, taskId: task.id, runId: previous!.id, kind: 'development',
      baseSha: evidence.baseSha, commitSha: evidence.commitSha, diffRef: evidence.diffRef,
      postCheckVerified: true, at });
    for (const check of evidence.checks) store.saveRecord({ id: randomUUID(), taskId: task.id,
      runId: previous!.id, kind: 'check', subjectSha: evidence.commitSha, ...check, at });
  }
  store.saveRecord({ id: randomUUID(), taskId: task.id, kind: 'human_result', actor,
    summary: input.summary, disposition: input.disposition, idempotencyKey: input.idempotencyKey,
    codeChange: input.codeChange, commitSha: evidence?.commitSha, developmentRecordId, at });
  applyTaskLifecycle(store, task, { kind: 'takeover_completed', disposition: input.disposition,
    idempotencyKey: input.idempotencyKey, previous, commitSha: evidence?.commitSha },
    { at, actor, expectedVersion: input.expectedVersion });
  store.setTaskOwner(task.id, actorId, undefined);
  const nextVersion = store.saveTaskCommandReceipt(input.idempotencyKey, actorId, task.id, `takeover_${input.disposition}`, takeoverReason(input));
  return { taskId: task.id, version: nextVersion };
}
