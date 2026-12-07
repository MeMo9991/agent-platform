import { decide, intakePolicyContext, policyDecisionRecord } from '../../authorization/policy/evaluate.js';
import type { ResolvedReview } from '../../authorization/policy/config.js';
import type { Subscription, Task, TaskState, TaskRecord } from '../task/model.js';
import type { Run } from '../worker/model.js';
import type { SourceEvent } from './source-event.js';
import type { RouteDecision } from '../router/model.js';
import { randomUUID } from 'node:crypto';
import { investigationMandate } from '../../authorization/model.js';
import { continuationReopenStates } from '../task/transition.js';
import type { approvalRequest, routeReviewDecision } from '../../interaction/model.js';
import type { z } from 'zod';
import { planLinkedEventRun, planSourceReopen, planTaskIntake } from './task-lifecycle.js';

export function newTaskFromRoute(event: SourceEvent, decision: Extract<RouteDecision, { kind: 'new_task' }>,
  taskId: string, at: string): Task {
  return { id: taskId, originEventId: event.id, repoKey: decision.repoKey, title: event.title,
    scope: event.title, mandate: decision.mandate, state: 'new', iteration: 1, priority: 0,
    parentTaskId: decision.parentTaskId, createdAt: at, updatedAt: at };
}

export interface RoutePlan {
  decision: RouteDecision;
  task?: Task;
  policyDecision?: TaskRecord;
  run?: Run;
  taskId?: string;
  transitions?: readonly { state: TaskState; reason: string }[];
  subscriptions?: readonly Subscription[];
  investigationApproval?: Extract<z.infer<typeof approvalRequest>, { kind: 'investigation' }>;
  continuation?: { policyVersion: string; reopen?: { previous: Task; next: Task; run: Run } };
}

export function planContinuation(event: SourceEvent, owner: Task, policyVersion: string, agentKind: string,
  at: string): NonNullable<RoutePlan['continuation']> {
  if (event.associationCycleId !== event.id || !continuationReopenStates.has(owner.state)) return { policyVersion };
  return { policyVersion, reopen: planSourceReopen(owner, event.id, policyVersion, agentKind, at) };
}

export function planRoute(event: SourceEvent, decision: RouteDecision, owner: Task | undefined,
  busy: boolean, agentKind: string, at: string, investigationApproval = false, reviewPolicy?: ResolvedReview): RoutePlan {
  if (decision.kind === 'new_task') {
    const task = newTaskFromRoute(event, decision, randomUUID(), at);
    const policy = decide(intakePolicyContext(task), reviewPolicy);
    if (policy?.enforced && policy.decision.effect === 'deny') throw new Error(policy.decision.reason);
    investigationApproval ||= Boolean(policy?.enforced && policy.decision.effect === 'require-approval');
    const subscriptions: Subscription[] = [];
    if (event.objectKey) subscriptions.push({ taskId: task.id, sourceId: event.sourceId,
      targetKind: 'object', targetKey: event.objectKey, mode: 'handle' });
    if (event.threadKey) subscriptions.push({ taskId: task.id, sourceId: event.sourceId,
      targetKind: 'thread', targetKey: event.threadKey, mode: 'handle' });
    return { decision, task, taskId: task.id, subscriptions,
      policyDecision: policy ? policyDecisionRecord(intakePolicyContext(task), policy, randomUUID(), at) : undefined,
      investigationApproval: investigationApproval ? { kind: 'investigation', id: randomUUID(),
        taskId: task.id, eventId: event.id, iteration: task.iteration, policyVersion: task.mandate.policyVersion,
        reason: policy?.enforced && policy.decision.effect === 'require-approval'
          ? policy.decision.reason : '定时扫描发现此事件，请确认是否开始调查。',
        ...(policy?.approval.ruleIds.length ? { policy: policy.approval } : {}) } : undefined,
      ...planTaskIntake(task, event.id, agentKind, at, investigationApproval) };
  }
  if (decision.kind === 'existing_task') {
    if (!owner || owner.id !== decision.taskId) throw new Error('Route owner is missing');
    return { decision, taskId: owner.id,
      run: planLinkedEventRun(owner, event.id, busy, agentKind, at) };
  }
  return { decision };
}

export function decideHumanRoute(value: z.infer<typeof routeReviewDecision>, event: SourceEvent,
  owner: Task | undefined, allowedRepos: readonly string[], policyVersion: string): RouteDecision {
  if (value.choice === 'ignored') return { kind: 'ignored', reason: value.reason };
  if (value.choice === 'new_task') {
    if (!allowedRepos.includes(value.repoKey) ||
        (event.repoKey && event.repoKey !== value.repoKey && event.metaData.repositorySelection !== 'default'))
      throw new Error('Repository is not permitted for this event');
    if (value.parentTaskId && (!owner || owner.id !== value.parentTaskId || owner.repoKey !== value.repoKey))
      throw new Error('Related Task must exist in the selected repository');
    return { kind: 'new_task', repoKey: value.repoKey, parentTaskId: value.parentTaskId, contextTaskIds: [],
      mandate: investigationMandate(event.id, value.repoKey, event.title, policyVersion,
        `human-route:${value.idempotencyKey}`) };
  }
  if (!owner || !allowedRepos.includes(owner.repoKey) || (event.repoKey && event.repoKey !== owner.repoKey))
    throw new Error('Route owner is not permitted');
  return { kind: 'existing_task', taskId: owner.id, contextTaskIds: [],
    evidence: [{ kind: 'human_review', sourceRef: value.idempotencyKey, details: value.reason }] };
}
