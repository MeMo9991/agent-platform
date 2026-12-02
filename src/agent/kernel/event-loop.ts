import type { ResolvedReview } from '../../authorization/policy/config.js';
import type { SourceFact } from '../../event/model.js';
import { sourceEventMessage, type SourceEvent } from './source-event.js';
import type { Subscription, Task } from '../task/model.js';
import type { TaskMandate } from '../task/model.js';
import type { RouteDecision, TaskCandidateFinder } from '../router/model.js';
import { routeEvent } from '../router/route-event.js';
import { continuationReopenStates } from '../task/transition.js';
import { planContinuation, planRoute, type RoutePlan } from './task-loop.js';
import { defineInput } from './input-inbox.js';

export interface EventLoopStore {
  claimEvent(at: string, leaseUntil: string, eventId?: string): SourceEvent | undefined;
  subscriptionMatches(event: SourceEvent): Array<{ subscription: Subscription; task: Task }>;
  getTask(id: string): Task | undefined;
  hasActiveRun(taskId: string): boolean;
  hasOpenHumanRequest(taskId: string): boolean;
  hasBusyRun(taskId: string, iteration: number): boolean;
  commitRoute(eventId: string, plan: RoutePlan, at: string): string | undefined;
}

export function createEventLoop(store: EventLoopStore, trustedRepoBySource: Readonly<Record<string, string | readonly string[]>>,
  policyVersion: string, ruleRef: string, agentKind: string, finder: TaskCandidateFinder, leaseMs = 60_000,
  autoMandate?: (event: SourceFact) => TaskMandate | undefined,
  investigationApprovalSources: ReadonlySet<string> = new Set(), reviewPolicy?: ResolvedReview) {
  function commitRoute(eventId: string, plan: RoutePlan, at: string): void {
    store.commitRoute(eventId, plan, at);
    if (plan.decision.kind === 'needs_human')
      console.info('Source routing needs human', { eventId, reason: plan.decision.reason });
  }
  function routeOne(eventId: string): void {
    const now = new Date();
    const event = store.claimEvent(now.toISOString(), new Date(now.getTime() + leaseMs).toISOString(), eventId);
    if (!event) return;
    const excludedTaskId = event.routingData?.excludedTaskId;
    const matches = store.subscriptionMatches(event);
    if (event.associationCycleId) {
      const candidates = [...new Map(matches.filter(match => match.subscription.mode === 'handle')
        .map(match => [match.task.id, match])).values()];
      const owner = candidates.length === 1 ? candidates[0]?.task : undefined;
      const repos = trustedRepoBySource[event.sourceId];
      if (!owner || owner.id === excludedTaskId || owner.state === 'cancelled' ||
          (typeof repos === 'string' ? repos !== owner.repoKey : !repos?.includes(owner.repoKey)) ||
          (event.repoKey && event.repoKey !== owner.repoKey) || owner.mandate.policyVersion !== policyVersion ||
          !owner.mandate.allowedActions.includes('investigate') ||
          (continuationReopenStates.has(owner.state) && (store.hasActiveRun(owner.id) || store.hasOpenHumanRequest(owner.id)))) {
        commitRoute(event.id, { decision: { kind: 'needs_human',
          candidates: candidates.map(match => ({ taskId: match.task.id, evidence: [] })),
          reason: '来源反馈需要确认原任务的归属或当前状态' } }, now.toISOString());
      } else {
        const plan = planRoute(event, { kind: 'existing_task', taskId: owner.id, contextTaskIds: [],
          evidence: [{ kind: 'subscription', sourceRef: event.externalId, details: '来源反馈关联到原任务' }] },
          owner, store.hasBusyRun(owner.id, owner.iteration), agentKind, now.toISOString());
        commitRoute(event.id, { ...plan, continuation: planContinuation(event, owner, policyVersion, agentKind,
          now.toISOString()) }, now.toISOString());
      }
      return;
    }
    const decision = routeEvent(event, matches, trustedRepoBySource[event.sourceId],
      policyVersion, ruleRef, finder.find, excludedTaskId, autoMandate);
    const owner = decision.kind === 'existing_task' ? store.getTask(decision.taskId) : undefined;
    const plan = planRoute(event, decision, owner, owner ? store.hasBusyRun(owner.id, owner.iteration) : false,
      agentKind, now.toISOString(), investigationApprovalSources.has(event.sourceId), reviewPolicy);
    commitRoute(event.id, plan, now.toISOString());
  }
  function deferRejected(input: { eventId: string }): void {
    const now = new Date();
    const event = store.claimEvent(now.toISOString(), new Date(now.getTime() + leaseMs).toISOString(), input.eventId);
    if (event) commitRoute(event.id, { decision: { kind: 'needs_human', candidates: [],
      reason: 'Automatic routing failed; inspect the event and choose a route' } }, now.toISOString());
  }
  return defineInput(sourceEventMessage,
    ({ eventId }) => routeOne(eventId), { onRejected: deferRejected });
}
