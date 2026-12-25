import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import type { Task, TaskRecord } from '../agent/task/model.js';
import type { Run } from '../agent/worker/model.js';
import { approvalDecision, approvalRequest } from '../interaction/model.js';

type Approval = Extract<TaskRecord, { kind: 'approval' }>;
export interface ApprovalPlan {
  approval: Approval;
  status: 'approved' | 'rejected';
  nextMandate?: Task['mandate'];
}

export interface ApprovalStore {
  transaction<T>(apply: () => T): T;
  getTask(id: string): Task | undefined;
  getRecord(id: string): TaskRecord | undefined;
  approvalByKey(key: string): TaskRecord | undefined;
  openPrSource(taskId: string): import('../agent/task/delivery-eligibility.js').OpenPrSource | undefined;
  latestReviewedSha(taskId: string): string | undefined;
  latestReview(taskId: string): Extract<TaskRecord, { kind: 'review' }> | undefined;
  latestTaskRun(taskId: string): Run | undefined;
  functionalReviewReady(taskId: string, runId: string, iteration: number, sha: string): boolean;
  hasSuccessfulRun(taskId: string, stage: Run['stage'], sha: string, runId?: string, iteration?: number): boolean;
  approvedPolicyEvidence(taskId: string): import('./policy/model.js').PolicyApproval[];
  commitApproval(plan: ApprovalPlan): void;
}

function canApproveInvestigation(task: Task, eventId: string, latestRun: Run | undefined, reopening: TaskRecord | undefined): boolean {
  const newInvestigation = task.iteration === 1 || (reopening?.kind === 'manual_reopen' &&
    reopening.taskId === task.id && reopening.nextIteration === task.iteration && reopening.eventId === eventId);
  return newInvestigation && task.mandate.sourceEventId === eventId &&
    task.mandate.allowedActions.includes('investigate') && latestRun?.iteration !== task.iteration;
}

type Request = z.infer<typeof approvalRequest>;
type ApprovalFacts = Pick<ApprovalStore, 'getTask' | 'getRecord' | 'latestTaskRun' | 'functionalReviewReady' | 'hasSuccessfulRun' |
  'latestReviewedSha' | 'latestReview' | 'openPrSource'>;

function currentApprovalTask(store: ApprovalFacts, request: Request, taskId: string): Task | undefined {
  const current = store.getTask(taskId);
  const delivery = request.kind === 'action' || (request.kind === 'scope_change' &&
    request.proposedMandate.allowedActions.some(action => action === 'open_pr' || action === 'merge'));
  if (!current || current.state !== 'waiting_human' || request.taskId !== taskId ||
      ('iteration' in request && request.iteration !== undefined && current.iteration !== request.iteration) ||
      current.mandate.policyVersion !== request.policyVersion) return undefined;
  if ('policy' in request && request.policy && (request.policy.repoKey !== current.repoKey ||
      request.policy.iteration !== current.iteration || request.policy.policyVersion !== current.mandate.policyVersion ||
      (request.policy.expiresAt && Date.parse(request.policy.expiresAt) <= Date.now()))) return undefined;
  if ('policy' in request && request.policy) {
    const gate = request.kind === 'edit_policy' ? 'edit' : request.kind === 'investigation' ? 'intake'
      : request.kind === 'action' ? request.action === 'merge' ? 'merge' : 'openPr' : 'develop-complete';
    if (request.policy.gate !== gate) return undefined;
  }
  if ('policyFacts' in request && request.policyFacts && (request.policyFacts.taskId !== current.id ||
      request.policyFacts.repoKey !== current.repoKey || request.policyFacts.iteration !== current.iteration ||
      request.policyFacts.policyVersion !== current.mandate.policyVersion ||
      request.policyFacts.commitSha !== request.sourceSha || request.policyFacts.baseSha !== current.baseRef)) return undefined;
  const ready = request.kind === 'investigation'
    ? canApproveInvestigation(current, request.eventId, store.latestTaskRun(current.id),
      current.mandate.authority.kind === 'human_approval' ? store.getRecord(current.mandate.authority.approvalRef) : undefined)
    : request.kind === 'functional_review'
      ? store.functionalReviewReady(taskId, request.runId, request.iteration, request.sourceSha)
      : request.kind === 'edit_policy' ? current.baseRef === request.sourceSha
      : request.kind === 'continue' || request.kind === 'manual_delivery'
        ? store.hasSuccessfulRun(taskId, 'develop', request.sourceSha, undefined, request.iteration)
        : request.kind === 'action' && request.action === 'open_pr'
          ? store.openPrSource(taskId)?.subjectSha === request.sourceSha
          : (delivery ? store.latestReviewedSha(taskId) : current.baseRef) === request.sourceSha;
  return ready ? current : undefined;
}

export function validateApprovalRequest(store: ApprovalFacts, request: Request): void {
  const current = currentApprovalTask(store, request, request.taskId);
  if (!current) throw new Error('Approval request does not match current Task, policy and SHA');
  validateApprovalAuthority(store, request, current);
}

function validateApprovalAuthority(store: ApprovalFacts, request: Request, current: Task): void {
  const proposed = request.kind === 'scope_change' || request.kind === 'action' ? request.proposedMandate : undefined;
  if (proposed && (proposed.repoKey !== current.repoKey ||
      proposed.sourceEventId !== current.mandate.sourceEventId ||
      proposed.policyVersion !== current.mandate.policyVersion ||
      proposed.goal !== current.mandate.goal ||
      proposed.allowedActions.some(action => !['investigate', 'edit', 'open_pr', 'merge'].includes(action)) ||
      current.mandate.allowedActions.some(action => !proposed.allowedActions.includes(action)) ||
      !proposed.allowedActions.includes('investigate') ||
      proposed.authority.kind !== 'human_approval' ||
      proposed.authority.approvalRef !== request.id ||
      (request.kind === 'action' && (request.action !== 'open_pr' || !proposed.allowedActions.includes('open_pr') ||
        proposed.allowedActions.some(action => action !== 'open_pr' && !current.mandate.allowedActions.includes(action))))))
    throw new Error('Scope request is outside supported authority');
  if (request.kind !== 'action') return;
  const source = request.action === 'open_pr' ? store.openPrSource(current.id)
    : { reviewRecordId: store.latestReview(current.id)?.id, developmentRecordId: undefined };
  if (!['open_pr', 'merge'].includes(request.action) ||
      !(proposed ?? current.mandate).allowedActions.includes(request.action) || !source ||
      source.reviewRecordId !== request.reviewRecordId || source.developmentRecordId !== request.developmentRecordId)
    throw new Error('Action request is stale or outside the current Task Mandate');
}

export function recordApproval(store: ApprovalStore, input: z.infer<typeof approvalDecision>): Task | undefined {
  const value = approvalDecision.parse(input);
  return store.transaction(() => {
    const prior = store.approvalByKey(value.idempotencyKey);
    if (prior) {
      if (prior.kind === 'approval' && prior.requestId === value.requestId &&
          prior.actor.id === value.actor.id && prior.decision === value.decision &&
          prior.changeTitle === value.changeTitle) return undefined;
      throw new Error('Idempotency key conflicts with another decision');
    }
    const record = store.getRecord(value.requestId);
    if (!record) throw new Error('Approval request is missing');
    if (record.kind !== 'approval_request' || record.status !== 'open') throw new Error('Approval request is closed');
    const request = approvalRequest.parse(record.request);
    const current = currentApprovalTask(store, request, record.taskId);
    if (!current) throw new Error('Approval request is stale');
    validateApprovalAuthority(store, request, current);
    const accepted = value.decision === 'approve';
    if (value.changeTitle !== undefined && !(accepted && request.kind === 'action' && request.action === 'open_pr'))
      throw new Error('A custom PR/MR title is only allowed when approving open_pr');
    const nextMandate = accepted && (request.kind === 'scope_change' || request.kind === 'action') ? request.proposedMandate : undefined;
    store.commitApproval({
      approval: { id: randomUUID(), taskId: current.id, kind: 'approval', requestId: request.id,
        action: request.kind === 'investigation' ? 'investigate' : request.kind === 'functional_review' ? 'review'
          : request.kind === 'action' ? request.action : 'edit',
        ...(request.kind === 'investigation' ? { eventId: request.eventId } : { subjectSha: request.sourceSha }),
        policyVersion: request.policyVersion, actor: value.actor, decision: value.decision,
        idempotencyKey: value.idempotencyKey, at: value.at,
        ...(value.changeTitle ? { changeTitle: value.changeTitle } : {}) },
      status: accepted ? 'approved' : 'rejected', nextMandate,
    });
    return nextMandate ? { ...current, mandate: nextMandate } : accepted || request.kind === 'investigation' ? current : undefined;
  });
}
