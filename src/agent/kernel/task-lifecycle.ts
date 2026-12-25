import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import type { actorRef } from '../../shared/model.js';
import type { approvalRequest } from '../../interaction/model.js';
import { investigationMandate } from '../../authorization/model.js';
import type { Task, TaskState } from '../task/model.js';
import { canTransitionTask, continuationReopenStates, reopenTask } from '../task/transition.js';
import type { WorkflowDecision } from '../task/workflow.js';
import type { AgentEvent, Run } from '../worker/model.js';

type Actor = z.infer<typeof actorRef>;
type Transition = { state: TaskState; reason: string };
type RunQueue = { stage: Run['stage']; agentKind: string; requestKey: string; commitSha?: string; attempt?: number; priority?: number };
type Plan = { transitions?: readonly Transition[]; run?: Run; replace?: { before: Run; after: Run } };
type Context = { at: string; actor: Actor; reason?: string; expectedVersion?: number };
type StopAction = 'pause' | 'cancel' | 'complete' | 'takeover';

export interface TaskLifecycleStore {
  getTask(taskId: string): Task | undefined;
  taskVersion(taskId: string): number | undefined;
  getRun(runId: string): Run | undefined;
  transaction<T>(apply: () => T): T;
  saveTransition(taskId: string, to: TaskState, reason: string, at: string, recordId: string,
    actor: Actor, action?: string): unknown;
  saveRun(run: Run): void;
  replaceRun(run: Run, expectedStatus: Run['status']): void;
}

export interface TaskDeletionStore {
  transaction<T>(apply: () => T): T;
  taskVersion(taskId: string): number | undefined;
  deleteInactiveTask(taskId: string): boolean;
}

function queueRun(task: Task, queue: RunQueue, at: string): Run {
  return { id: randomUUID(), taskId: task.id, iteration: task.iteration, status: 'queued',
    stage: queue.stage, requestKey: queue.requestKey, agentKind: queue.agentKind,
    priority: queue.priority ?? task.priority, attempt: queue.attempt ?? 0,
    commitSha: queue.commitSha, createdAt: at };
}

function queueForSignal(task: Task, stage: Run['stage'], signalId: string, agentKind: string, at: string): Run {
  return queueRun(task, { stage, agentKind, requestKey: `${task.id}:${task.iteration}:${stage}:${signalId}` }, at);
}

export function taskIntakeTransitions(approvalRequired: boolean): readonly Transition[] {
  return [{ state: 'triaged', reason: 'Trusted event accepted' }, approvalRequired
    ? { state: 'waiting_human', reason: '等待人工批准开始调查' }
    : { state: 'queued', reason: 'Investigation queued' }];
}

export function planTaskIntake(task: Task, eventId: string, agentKind: string, at: string, approvalRequired: boolean) {
  return { transitions: taskIntakeTransitions(approvalRequired),
    run: approvalRequired ? undefined : queueForSignal(task, 'investigate', eventId, agentKind, at) };
}

export function linkedEventStage(task: Task, busy: boolean): 'investigate' | 'develop' | undefined {
  if (busy) return undefined;
  if (task.state === 'queued' || task.state === 'investigating') return 'investigate';
  if (task.state === 'developing' && task.mandate.allowedActions.includes('edit')) return 'develop';
}

export function planLinkedEventRun(task: Task, eventId: string, busy: boolean, agentKind: string, at: string): Run | undefined {
  const stage = linkedEventStage(task, busy);
  return stage ? queueForSignal(task, stage, eventId, agentKind, at) : undefined;
}

export function planSourceReopen(task: Task, eventId: string, policyVersion: string, agentKind: string, at: string) {
  if (!continuationReopenStates.has(task.state)) throw new Error('Task cannot be reopened from source feedback');
  const next: Task = { ...task, state: 'queued', iteration: task.iteration + 1, baseRef: undefined, updatedAt: at,
    mandate: investigationMandate(eventId, task.repoKey, task.scope, policyVersion, 'source-continuation') };
  return { previous: task, next, run: queueForSignal(next, 'investigate', eventId, agentKind, at) };
}

export function planExplicitReopen(task: Task, approvalId: string, agentKind: string,
  { at, reason, actor }: Context & { reason: string }) {
  const next = reopenTask(task, reason, at, randomUUID(), approvalId, actor);
  return { ...next, record: { ...next.record, lifecycleAction: 'task_reopened' },
    run: queueForSignal(next.task, 'investigate', approvalId, agentKind, at) };
}

export function planManualReopen(task: Task, eventId: string, recordId: string, agentKind: string,
  { at, actor }: Context, approvalRequired = false, baseRef?: string) {
  if (task.state !== 'paused' && !continuationReopenStates.has(task.state)) throw new Error('Task cannot start a new investigation now');
  const next: Task = { ...task, state: approvalRequired ? 'waiting_human' : 'queued',
    iteration: task.iteration + 1, baseRef, updatedAt: at,
    mandate: { ...task.mandate, sourceEventId: eventId, allowedActions: ['investigate'], maxAutoRisk: 'low',
      authority: { kind: 'human_approval', approvalRef: recordId } } };
  return { task: next,
    record: { id: randomUUID(), taskId: task.id, kind: 'state_change' as const,
      from: task.state, to: next.state, actor, at, lifecycleAction: 'manual_feedback_reopened',
      reason: `人工补充问题，开启第 ${next.iteration} 轮调查` },
    run: approvalRequired ? undefined : queueForSignal(next, 'investigate', eventId, agentKind, at) };
}

export function taskStopStateReason(state: TaskState, command: StopAction): string | undefined {
  if (command === 'cancel') return canTransitionTask(state, 'cancelled') ? undefined : 'Task cannot be cancelled now';
  if (command === 'complete') return canTransitionTask(state, 'closed') ? undefined : 'Task cannot be marked complete now';
  if (command === 'pause' && ['verifying', 'reviewing', 'submitting_pr', 'submitted', 'blocked', 'failed'].includes(state)) return;
  if (!['queued', 'investigating', 'developing', 'waiting_human'].includes(state))
    return 'Task cannot be paused or taken over now';
}

type LifecycleAction =
  | { kind: 'investigation_decided'; approved: boolean; eventId: string; agentKind: string }
  | { kind: 'approval_granted'; request: Exclude<z.infer<typeof approvalRequest>, { kind: 'investigation' }>;
      idempotencyKey: string; agentKind: string; verificationDisabled?: boolean }
  | { kind: 'answer_saved' | 'question_terminated' | 'worker_started' | 'termination_observed'; run: Run }
  | { kind: 'worker_failed'; run: Run; disposition: 'pause' | 'missing_skill'; terminationUnconfirmed: boolean }
  | { kind: 'worker_policy_wait'; run: Run; denied?: boolean; acceptedResult?: { sourceSha: string; resultRef?: string } }
  | { kind: 'worker_usage'; run: Run; usage: NonNullable<Run['usage']> }
  | { kind: 'worker_advanced'; run: Run; event: AgentEvent; decision: WorkflowDecision; agentKind: string }
  | { kind: 'stop_confirmed'; command: StopAction; run?: Run }
  | { kind: 'termination_confirmed'; requestReview: boolean }
  | { kind: 'task_retried'; previous: Run; idempotencyKey: string; stage: Run['stage']; commitSha?: string; repeatReview: boolean }
  | { kind: 'takeover_completed'; disposition: 'resume' | 'cancel'; idempotencyKey: string; previous?: Run; commitSha?: string }
  | { kind: 'investigation_transferred' | 'delivery_waiting' | 'approval_rejected' |
      'functional_review_requested' | 'pr_submitted' | 'merge_confirmed' | 'external_merge_confirmed' };

function planLifecycle(task: Task, action: LifecycleAction, { at, reason }: Context): Plan {
  const transition = (state: TaskState, fallback: string): readonly Transition[] =>
    [{ state, reason: reason ?? fallback }];
  const changeRun = (before: Run, change: Partial<Run>): Plan['replace'] =>
    ({ before, after: { ...before, ...change } });
  const release = { leaseUntil: undefined, workerId: undefined };
  switch (action.kind) {
    case 'investigation_decided':
      if (task.state !== 'waiting_human') throw new Error('Investigation is not waiting for approval');
      return { transitions: action.approved ? transition('queued', '人工批准开始调查') : transition('cancelled', '人工驳回调查'),
        run: action.approved ? queueForSignal(task, 'investigate', action.eventId, action.agentKind, at) : undefined };
    case 'approval_granted': {
      if (task.state !== 'waiting_human') throw new Error('Task is not waiting for approval');
      const { request, agentKind, idempotencyKey } = action;
      if (request.kind === 'manual_delivery') return {};
      if (request.kind === 'action') return { transitions: transition(request.action === 'open_pr' ? 'submitting_pr' : 'submitted', 'Approved code-host action') };
      if (request.kind === 'edit_policy') return { transitions: transition('developing', '开发前策略审批通过'),
        run: queueForSignal(task, 'develop', request.id, agentKind, at) };
      if (request.kind === 'continue' || request.kind === 'functional_review') {
        const verify = request.kind === 'continue' && !action.verificationDisabled;
        return { transitions: verify ? transition('verifying', '策略审批通过，继续验证')
          : transition('reviewing', request.kind === 'continue' ? '策略审批通过，已关闭验证，继续审查' : 'Approved review after interrupted functional verification'),
        run: queueRun(task, { stage: verify ? 'verify' : 'review', agentKind, commitSha: request.sourceSha,
          requestKey: `${request.kind === 'continue' ? 'policy' : 'functional-review'}:${idempotencyKey}` }, at) };
      }
      if (request.proposedMandate.allowedActions.some(value => value === 'open_pr' || value === 'merge'))
        return request.proposedMandate.allowedActions.includes('merge')
          ? { transitions: transition('submitted', 'Approved code-host scope') } : {};
      return { transitions: transition('developing', 'Approved edit scope'),
        run: queueForSignal(task, 'develop', request.id, agentKind, at) };
    }
    case 'approval_rejected':
      if (task.state !== 'waiting_human') throw new Error('Task is not waiting for approval');
      return { transitions: transition('blocked', '审批被驳回') };
    case 'answer_saved': {
      const { run } = action;
      if (run.status !== 'waiting_human' || (run.stage !== 'investigate' && run.stage !== 'develop'))
        throw new Error('Run stage cannot resume from an answer');
      return { transitions: transition(run.stage === 'investigate' ? 'investigating' : 'developing', 'Human answered worker'),
        replace: changeRun(run, { status: 'queued', queueClass: 'human_resume' }) };
    }
    case 'question_terminated':
      return { transitions: transition('waiting_human', 'Agent process ended after asking a question'),
        replace: changeRun(action.run, { ...release, status: 'waiting_human', questionTerminationVerified: true }) };
    case 'worker_started':
      return task.state === 'queued' && action.run.stage === 'investigate'
        ? { transitions: transition('investigating', 'Worker started') } : {};
    case 'worker_failed': {
      const { run, disposition, terminationUnconfirmed } = action;
      const pause = disposition === 'pause';
      const blocked = !pause || ['verify', 'functional_verify', 'review'].includes(run.stage);
      const waitingAlready = task.state === 'waiting_human' || task.state === 'paused';
      return { transitions: pause && waitingAlready ? undefined : transition(blocked ? 'blocked' : 'waiting_human', 'Worker failed'),
        replace: changeRun(run, pause ? { ...release, status: 'paused', processTerminationUnconfirmed: terminationUnconfirmed }
          : { ...release, status: 'failed', endedAt: at }) };
    }
    case 'worker_policy_wait':
      return { transitions: action.denied ? transition('blocked', 'Worker policy denied')
          : task.state === 'waiting_human' ? undefined : transition('waiting_human', 'Worker policy decision'),
        replace: changeRun(action.run, action.acceptedResult
          ? { ...release, status: 'succeeded', endedAt: at, commitSha: action.acceptedResult.sourceSha,
              resultRef: action.acceptedResult.resultRef }
          : { ...release, status: 'paused', endedAt: at }) };
    case 'worker_usage':
      return { replace: changeRun(action.run, { usage: action.usage }) };
    case 'worker_advanced': {
      const { run, event, decision, agentKind } = action;
      const { state, queueStage } = decision;
      const result = event.kind === 'result' ? event : undefined;
      const commitSha = result?.development?.commitSha ?? result?.verification?.subjectSha ??
        result?.functionalVerification?.subjectSha ?? (queueStage === 'develop' ? result?.review?.subjectSha : undefined);
      return {
        transitions: state && state !== task.state ? transition(state, decision.reason ?? `Agent ${event.kind}`) : undefined,
        replace: result && changeRun(run, { ...release, status: state === 'failed' || state === 'blocked' ? 'failed' : result.status,
          resultRef: result.resultRef, investigationVerdict: run.stage === 'investigate' ? result.investigationVerdict : undefined,
          commitSha: result.development?.commitSha ?? run.commitSha, endedAt: at }),
        run: queueStage ? queueRun(task, { stage: queueStage, agentKind, priority: run.priority, commitSha,
          requestKey: `${task.id}:${task.iteration}:${queueStage}:${run.id}` }, at) : undefined,
      };
    }
    case 'termination_observed':
      return { replace: changeRun(action.run, { processTerminationUnconfirmed: false }) };
    case 'termination_confirmed': {
      const target = action.requestReview ? 'waiting_human' : 'paused';
      return { transitions: task.state !== target ? transition(target, 'Run termination confirmed') : undefined };
    }
    case 'stop_confirmed': {
      const { command, run } = action;
      const blocked = taskStopStateReason(task.state, command);
      if (blocked) throw new Error(blocked);
      const stop = command === 'cancel' || command === 'complete';
      const transitions = stop ? transition(command === 'cancel' ? 'cancelled' : 'closed', 'Task stopped')
        : [...(task.state === 'queued' || task.state === 'waiting_human' ? [] :
          [{ state: 'waiting_human' as const, reason: 'Agent stopped for human command' }]),
          ...transition('paused', 'Task paused')];
      return { transitions, replace: run && changeRun(run,
        { ...release, status: command === 'complete' ? 'completed' : 'cancelled', endedAt: at }) };
    }
    case 'task_retried':
      if (!action.previous.agentKind) throw new Error('Retry needs an Agent');
      return { transitions: transition(action.repeatReview ? 'reviewing' : 'queued', 'Task retried'),
        run: queueRun(task, { stage: action.stage, agentKind: action.previous.agentKind, commitSha: action.commitSha,
          attempt: action.previous.attempt + 1, requestKey: `command:${action.idempotencyKey}` }, at) };
    case 'takeover_completed': {
      if (task.state !== 'paused') throw new Error('Task is not paused for takeover');
      if (action.disposition === 'cancel') return { transitions: transition('cancelled', 'Human takeover completed') };
      const previous = action.previous;
      if (!previous?.agentKind) throw new Error('Takeover resumption needs a previous Agent');
      return { transitions: transition(action.commitSha ? 'verifying' : 'queued', 'Human takeover completed'),
        run: queueRun(task, { stage: action.commitSha ? 'verify' : previous.stage, agentKind: previous.agentKind,
          commitSha: action.commitSha, attempt: previous.attempt + 1, requestKey: `takeover:${action.idempotencyKey}` }, at) };
    }
    case 'investigation_transferred':
      return { transitions: transition('cancelled', 'Investigation transferred') };
    case 'functional_review_requested':
      return task.state !== 'waiting_human' ? { transitions: transition('waiting_human', 'Functional review requested') } : {};
    case 'delivery_waiting':
      if (!['submitting_pr', 'submitted', 'waiting_human', 'paused', 'blocked'].includes(task.state)) throw new Error('Task is not ready for delivery');
      return task.state === 'waiting_human' ? {} : { transitions: transition('waiting_human', 'Delivery requires a human decision') };
    case 'pr_submitted':
      if (task.state !== 'submitting_pr') throw new Error('Task is not submitting a PR/MR');
      return { transitions: transition('submitted', 'PR/MR 提交成功') };
    case 'external_merge_confirmed':
      if (task.state !== 'submitted') throw new Error('Task is not ready for the external merge observation');
      return { transitions: [
        { state: 'merging', reason: 'Code-host merge evidence verified' },
        { state: 'merged', reason: 'Merge outside the platform confirmed; no release authorized' },
      ] };
    case 'merge_confirmed':
      if (task.state !== 'submitted') throw new Error('Task is not ready for the merge receipt');
      return { transitions: [
        { state: 'merging', reason: 'Platform merge receipt verified' },
        { state: 'merged', reason: 'Platform confirmed merged commit' },
        { state: 'release_pending', reason: 'Merge completed; release remains pending' },
      ] };
  }
}

export function applyTaskLifecycle(store: TaskLifecycleStore, expected: Task, action: LifecycleAction, context: Context): void {
  store.transaction(() => {
    const task = store.getTask(expected.id);
    if (!task || task.state !== expected.state || task.iteration !== expected.iteration ||
        (context.expectedVersion !== undefined && store.taskVersion(task.id) !== context.expectedVersion))
      throw new Error('Task state, iteration or version changed before applying the lifecycle action');
    const { transitions = [], replace, run } = planLifecycle(task, action, context);
    const lifecycleAction = action.kind === 'worker_advanced' && action.decision.investigationNoChange
      ? 'investigation_no_change' : action.kind;
    let state = task.state;
    for (const step of transitions) {
      if (!canTransitionTask(state, step.state, lifecycleAction)) throw new Error(`Invalid task transition ${state} -> ${step.state}`);
      state = step.state;
    }
    if ('run' in action && action.run) {
      const expectedRun = action.run;
      const current = store.getRun(expectedRun.id);
      const priorTermination = action.kind === 'termination_observed' && current?.status === 'paused' &&
        current.processTerminationUnconfirmed && current.iteration < task.iteration;
      if (!current || current.taskId !== task.id || (current.iteration !== task.iteration && !priorTermination) ||
          current.stage !== expectedRun.stage || current.status !== expectedRun.status || current.attempt !== expectedRun.attempt ||
          current.workerId !== expectedRun.workerId || current.sessionId !== expectedRun.sessionId)
        throw new Error('Run changed before applying the lifecycle action');
    }
    if (replace) store.replaceRun(replace.after, replace.before.status);
    for (const step of transitions)
      store.saveTransition(task.id, step.state, step.reason, context.at, randomUUID(), context.actor, lifecycleAction);
    if (run) store.saveRun(run);
  });
}

export function applyTaskReopen(store: Pick<TaskLifecycleStore, 'transaction' | 'saveRun'> & {
  saveReopenedTask(previous: Task, next: Task, reopeningRecordId: string): void;
  saveRecord(record: ReturnType<typeof planExplicitReopen>['record']): void;
}, previous: Task, plan: ReturnType<typeof planExplicitReopen>, recordId: string): void {
  store.transaction(() => {
    store.saveReopenedTask(previous, plan.task, recordId);
    store.saveRecord(plan.record);
    store.saveRun(plan.run);
  });
}

export function applyManualReopen(store: Pick<TaskLifecycleStore, 'transaction' | 'saveRun'> & {
  saveManualReopenedTask(previous: Task, next: Task, recordId: string): void;
  saveRecord(record: import('../task/model.js').TaskRecord): void;
}, previous: Task, plan: ReturnType<typeof planManualReopen>, recordId: string): void {
  store.transaction(() => {
    store.saveManualReopenedTask(previous, plan.task, recordId);
    store.saveRecord(plan.record);
    if (plan.run) store.saveRun(plan.run);
  });
}

export function applyTaskDeletion(store: TaskDeletionStore, taskId: string, expectedVersion: number): boolean {
  return store.transaction(() => {
    const version = store.taskVersion(taskId);
    if (version === undefined) return false;
    if (version !== expectedVersion) throw new Error('Task version changed; reload before deleting');
    return store.deleteInactiveTask(taskId);
  });
}
