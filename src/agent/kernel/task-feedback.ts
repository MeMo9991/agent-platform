import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { defineMessage, type InputSubmitter } from '../../event/message.js';
import { selectedSkills, normalizedSourceEvent, type NormalizedSourceEvent } from '../../event/model.js';
import { businessFacts } from '../../event/facts.js';
import { id } from '../../shared/model.js';
import type { Task, TaskRecord } from '../task/model.js';
import { continuationReopenStates } from '../task/transition.js';
import type { Run } from '../worker/model.js';
import { decide, intakePolicyContext, policyDecisionRecord } from '../../authorization/policy/evaluate.js';
import type { ResolvedReview } from '../../authorization/policy/config.js';
import type { approvalRequest } from '../../interaction/model.js';
import { defineInput } from './input-inbox.js';
import { applyManualReopen, planManualReopen, type TaskLifecycleStore } from './task-lifecycle.js';

const feedback = z.strictObject({ taskId: id, expectedVersion: z.number().int().positive(),
  actorId: id, idempotencyKey: id.max(200), event: normalizedSourceEvent });
const feedbackMessage = defineMessage('command', 'task_feedback_requested', feedback);
type FeedbackRecord = Extract<TaskRecord, { kind: 'manual_reopen' }>;
export interface TaskFeedbackStore extends TaskLifecycleStore {
  getTaskFeedbackByKey(key: string): FeedbackRecord | undefined;
  get(id: string): NormalizedSourceEvent | undefined;
  activeTaskRun(taskId: string): Run | undefined;
  feedbackSourceRun(taskId: string, iteration: number): Run | undefined;
  closeHumanRequests(taskId: string): void;
  hasInFlightStop(taskId: string): boolean;
  hasOpenHumanRequest(taskId: string): boolean;
  taskRunAwaitingTermination(taskId: string): Run | undefined;
  hasPendingTaskDelivery(taskId: string): boolean;
  saveRecord(record: TaskRecord): void;
  saveTaskFeedbackEvent(eventId: string, event: NormalizedSourceEvent, taskId: string, at: string): void;
  saveManualReopenedTask(previous: Task, next: Task, recordId: string): void;
  saveApprovalRequest(request: z.infer<typeof approvalRequest>): void;
}
export function submitTaskFeedback(submit: InputSubmitter, input: z.infer<typeof feedback>) {
  return submit(feedbackMessage.create<{ taskId: string; eventId: string; iteration: number; duplicate: boolean }>(input, input.actorId));
}
export function taskFeedbackHandler(store: TaskFeedbackStore, allowedRepos: readonly string[],
  policyVersion: string, agentKind: string, reviewPolicy?: ResolvedReview) {
  return defineInput(feedbackMessage, input => {
    const { taskId, expectedVersion, actorId, idempotencyKey, event } = input;
    const prior = store.getTaskFeedbackByKey(idempotencyKey);
    if (prior) {
      const saved = store.get(prior.eventId);
      if (prior.taskId !== taskId || prior.actor.id !== actorId || prior.expectedVersion !== expectedVersion || !saved ||
          saved.sourceId !== event.sourceId || saved.externalId !== event.externalId ||
          !isDeepStrictEqual(businessFacts(saved, 'manual'), businessFacts(event, 'manual')))
        throw new Error('Idempotency key belongs to another submission');
      return { taskId, eventId: prior.eventId, iteration: prior.nextIteration, duplicate: true };
    }
    const task = store.getTask(taskId);
    if (!task || store.taskVersion(taskId) !== expectedVersion) throw new Error('Task version changed; reload before submitting');
    const paused = task.state === 'paused';
    if ((!paused && !continuationReopenStates.has(task.state)) || task.owner || store.activeTaskRun(taskId) ||
        store.hasInFlightStop(taskId) || store.hasPendingTaskDelivery(taskId) ||
        (!paused && (store.taskRunAwaitingTermination(taskId) || store.hasOpenHumanRequest(taskId))))
      throw new Error('Task has unfinished work or cannot start a new investigation');
    if (!allowedRepos.includes(task.repoKey) || task.mandate.policyVersion !== policyVersion ||
        !task.mandate.allowedActions.includes('investigate') || event.repoKey !== task.repoKey ||
        event.sourceId !== `manual:${task.repoKey}` || event.externalId !== `${actorId}:${idempotencyKey}` ||
        event.kind !== 'manual_task_feedback' || event.revision !== '1' || !event.body.trim() || event.body.length > 20_000 ||
        event.attachments.length > 2 || event.attachments.some(ref => ref.kind !== 'image') ||
        typeof event.metaData.contentDigest !== 'string' || Object.keys(event.metaData).some(key => !['contentDigest', 'skills'].includes(key)) ||
        (event.metaData.skills !== undefined && !selectedSkills.safeParse(event.metaData.skills).success))
      throw new Error('Feedback does not match the Task repository or authorization');
    const at = new Date().toISOString();
    const actor = { kind: 'human' as const, id: actorId };
    const eventId = randomUUID();
    const recordId = randomUUID();
    const source = paused ? store.feedbackSourceRun(taskId, task.iteration) : undefined;
    const baseRef = paused ? source?.commitSha ?? task.baseRef : undefined;
    let plan = planManualReopen(task, eventId, recordId, agentKind, { at, actor }, false, baseRef);
    const context = intakePolicyContext(plan.task);
    const policy = decide(context, reviewPolicy);
    if (policy?.enforced && policy.decision.effect === 'deny') throw new Error(policy.decision.reason);
    const approvalRequired = Boolean(policy?.enforced && policy.decision.effect === 'require-approval');
    if (approvalRequired) plan = planManualReopen(task, eventId, recordId, agentKind, { at, actor }, true, baseRef);
    if (paused) store.closeHumanRequests(taskId);
    store.saveTaskFeedbackEvent(eventId, event, taskId, at);
    store.saveRecord({ id: recordId, taskId, eventId, kind: 'manual_reopen', previousState: task.state,
      sourceRunId: source?.id, previousIteration: task.iteration, nextIteration: plan.task.iteration, expectedVersion,
      idempotencyKey, actor, at, reason: plan.record.reason });
    applyManualReopen(store, task, plan, recordId);
    if (policy) store.saveRecord(policyDecisionRecord(context, policy, randomUUID(), at));
    if (approvalRequired) store.saveApprovalRequest({ kind: 'investigation', id: randomUUID(), taskId,
      eventId, iteration: plan.task.iteration, policyVersion, reason: policy!.decision.reason,
      ...(policy!.approval.ruleIds.length ? { policy: policy!.approval } : {}) });
    return { taskId, eventId, iteration: plan.task.iteration, duplicate: false };
  });
}
