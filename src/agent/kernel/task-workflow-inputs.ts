import { defineMessage } from '../../event/message.js';
import type { SourceFact } from '../../event/model.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { id } from '../../shared/model.js';
import type { KernelCoordinator, SubmittedKernelSignal } from './model.js';
import { agentReport, kernelSignal, runRecovery } from './model.js';
import type { EventLoopStore } from './event-loop.js';
import type { Task, TaskRecord } from '../task/model.js';
import { bindingOfRun, runBinding, type Run, type RunBinding } from '../worker/model.js';
import { decideAgentEvent, decideRunRecovery } from '../task/workflow.js';
import { authorizationFingerprint, decide, editPolicyContext, intakePolicyContext, policyDecisionRecord, policyWarning, shouldWarn } from '../../authorization/policy/evaluate.js';
import type { ResolvedReview } from '../../authorization/policy/config.js';
import type { approvalRequest, routeReviewDecision } from '../../interaction/model.js';
import { answer, approvalDecision, routeReviewDecision as routeReviewDecisionSchema, reopenTaskCommand } from '../../interaction/model.js';
import { decideHumanRoute, planRoute } from './task-loop.js';
import { applyTaskLifecycle, applyTaskReopen, planExplicitReopen, type TaskLifecycleStore } from './task-lifecycle.js';
import type { SourceEvent } from './source-event.js';
import type { RouteDecision } from '../router/model.js';
import { recordApproval, type ApprovalStore } from '../../authorization/human-approval.js';
import { defineInput } from './input-inbox.js';

export const editPolicyCheck = defineMessage('fact', 'edit_policy_check', z.object({ runId: id, binding: runBinding,
  risk: z.enum(['low', 'medium', 'high', 'unknown']) }));

export interface TaskWorkflowStore extends Pick<EventLoopStore, 'commitRoute' | 'hasBusyRun'>, ApprovalStore, TaskLifecycleStore {
  transaction<T>(action: () => T): T;
  getTask(id: string): Task | undefined;
  getRun(id: string): Run | undefined;
  saveRecord(record: TaskRecord): void;
  setEventLinkStatus(taskId: string, eventId: string, from: 'pending' | 'delivered' | 'uncertain',
    to: 'delivered' | 'handled' | 'uncertain' | 'handback'): void;
  handbackEvent(taskId: string, eventId: string, reason: string): void;
  saveApprovalRequest(input: z.infer<typeof approvalRequest>): void;
  enqueueApprovedPr(taskId: string, expectedVersion: number): string | undefined;
  recordAnswer(input: z.infer<typeof answer>): { task: Task; run: Run } | undefined;
  get(id: string): SourceEvent | undefined;
  claimHumanRoute(eventId: string): void;
  auditHumanRoute(eventId: string, decision: RouteDecision,
    value: z.infer<typeof routeReviewDecision>, taskId: string | undefined): void;
  manualFeedbackForIteration(taskId: string, iteration: number): Extract<TaskRecord, { kind: 'manual_reopen' }> | undefined;
  getRecord(id: string): TaskRecord | undefined;
  openQuestionForRun(runId: string): TaskRecord | undefined;
  hasPendingInput(taskId: string): boolean;
  countReviewBlocks(taskId: string, iteration: number): number;
  countFunctionalFailures(taskId: string, iteration: number): number;
  setRepairBaseRef(taskId: string, sourceSha: string): void;
  hasActiveRun(taskId: string): boolean;
  hasOpenHumanRequest(taskId: string): boolean;
  functionalReviewReady(taskId: string, runId: string, iteration: number, sha: string): boolean;
  getReopenByKey(key: string): Extract<TaskRecord, { kind: 'reopen' }> | undefined;
  saveReopenedTask(previous: Task, next: Task, reopeningRecordId: string): void;
  transferInvestigation(relatedTaskId: string, targetTaskId: string, at: string): void;
  invalidateOpenApprovals(taskId: string, reopeningRecordId: string): void;
}

export function createTaskWorkflowInputs(store: TaskWorkflowStore, policyVersion: string, agentKind: string,
  allowedRepos: readonly string[], autoMandate: ((event: SourceFact) => Task['mandate'] | undefined) | undefined,
  sourceRepoKeys: Readonly<Record<string, readonly string[]>>, reviewPolicy: ResolvedReview | undefined,
  verificationConfigured: (repoKey: string) => boolean, developmentChecksRequired: (repoKey: string) => boolean,
  automaticDeliveryConfigured: (repoKey: string) => boolean, functionalVerificationConfigured: (repoKey: string) => boolean,
  investigationApprovalSources: ReadonlySet<string>, verificationDisabled: (repoKey: string) => boolean) {
  const actor = { kind: 'system' as const, id: 'kernel' };
  const riskRank = { low: 0, medium: 1, high: 2 } as const;
  function finishInvestigationApproval(task: Task, eventId: string, value: z.infer<typeof approvalDecision>): void {
    if (value.decision === 'approve') {
      const outcome = decide({ ...intakePolicyContext(task), policyVersion, approvals: store.approvedPolicyEvidence(task.id) }, reviewPolicy);
      if (outcome) store.saveRecord(policyDecisionRecord(intakePolicyContext(task), outcome, randomUUID(), value.at));
      if (outcome?.enforced && outcome.decision.effect !== 'allow')
        throw new Error(`Intake policy requires a current approval: ${outcome.decision.reason}`);
    }
    applyTaskLifecycle(store, task, { kind: 'investigation_decided', approved: value.decision === 'approve', eventId, agentKind },
      { at: value.at, actor: value.actor });
  }
  function offerFunctionalReview(runId: string, reason: string): void {
    store.transaction(() => {
      const run = store.getRun(runId);
      const task = run && store.getTask(run.taskId);
      const requestId = `functional-review-${runId}`;
      if (!run?.commitSha || !task || !['blocked', 'failed', 'paused', 'waiting_human'].includes(task.state) ||
          store.getRecord(requestId) || store.hasOpenHumanRequest(task.id) ||
          !store.functionalReviewReady(task.id, runId, task.iteration, run.commitSha)) return;
      const at = new Date().toISOString();
      applyTaskLifecycle(store, task, { kind: 'functional_review_requested' }, { at, reason, actor });
      store.saveApprovalRequest({ kind: 'functional_review', id: requestId, taskId: task.id,
        runId, iteration: task.iteration, sourceSha: run.commitSha,
        policyVersion: task.mandate.policyVersion, reason });
    });
  }
  const handlers: Pick<KernelCoordinator, 'reopenTask'> & {
    onQuestionProcessEnded(runId: string, sessionId: string): void;
    onWorkerFailure(runId: string, reason: string, kind: 'pause' | 'missing_skill',
      processTerminationUnconfirmed?: boolean): void;
    recoverRun(signal: z.infer<typeof runRecovery>): void;
    reportAgent(signal: z.infer<typeof agentReport>): void;
    answerQuestion(taskId: string | undefined, value: z.infer<typeof answer>): void;
    decideApproval(taskId: string | undefined, value: z.infer<typeof approvalDecision>): void;
    decideRoute(taskId: string | undefined, value: z.infer<typeof routeReviewDecision>): void;
    resolveHumanRoute(value: z.infer<typeof routeReviewDecision>): string | undefined;
  } = {
    onQuestionProcessEnded(runId, sessionId) {
      store.transaction(() => {
        const run = store.getRun(runId);
        const task = run && store.getTask(run.taskId);
        const question = store.openQuestionForRun(runId);
        if (!run || run.status !== 'running' || run.sessionId !== sessionId ||
            !task || task.iteration !== run.iteration || !question || question.taskId !== task.id)
          throw new Error('Question handoff does not match the active Run and Session');
        const at = new Date().toISOString();
        applyTaskLifecycle(store, task, { kind: 'question_terminated', run }, { at, actor });
        store.saveRecord({ id: randomUUID(), taskId: task.id, runId, kind: 'agent_report', status: 'progress',
          summary: 'Question process termination verified; waiting for a human answer', at });
      });
    },
    onWorkerFailure(runId, reason, kind, processTerminationUnconfirmed = false) {
      store.transaction(() => {
        const run = store.getRun(runId);
        const owner = run && store.getTask(run.taskId);
        if (!run || run.status !== 'running' || !owner || owner.iteration !== run.iteration)
          throw new Error('Run is no longer active');
        const at = new Date().toISOString();
        applyTaskLifecycle(store, owner, { kind: 'worker_failed', run, disposition: kind,
          terminationUnconfirmed: processTerminationUnconfirmed }, { at, reason,
          actor: { kind: 'system', id: kind === 'pause' ? 'worker-manager' : 'skill-loader' } });
        store.saveRecord({ id: randomUUID(), taskId: owner.id, runId, kind: 'agent_report', status: 'failed',
          summary: reason, at });
        if (run.stage === 'functional_verify' && !processTerminationUnconfirmed)
          offerFunctionalReview(runId, reason);
      });
    },
    resolveHumanRoute(value) {
      value = routeReviewDecisionSchema.parse(value);
      return store.transaction(() => {
        const event = store.get(value.eventId);
        if (!event) throw new Error('Event is missing');
        if (event.routingData?.supersededBy) throw new Error('Event has been updated; open the latest version before routing');
        const audit = event.routingData;
        if (event.status !== 'needs_human') {
          const prior = audit?.humanDecision;
          if (prior?.idempotencyKey === value.idempotencyKey && prior.actor.id === value.actor.id &&
              prior.choice === value.choice && prior.reason === value.reason &&
              (prior.choice !== 'new_task' || (value.choice === 'new_task' && prior.repoKey === value.repoKey &&
                prior.parentTaskId === value.parentTaskId &&
                Boolean(prior.approveInvestigation) === Boolean(value.approveInvestigation))) &&
              (prior.choice !== 'existing_task' || (value.choice === 'existing_task' && prior.taskId === value.taskId)))
            return event.status === 'done' ? audit?.taskId : undefined;
          throw new Error('Route review is no longer open');
        }
        const owner = value.choice === 'existing_task' ? store.getTask(value.taskId)
          : value.choice === 'new_task' && value.parentTaskId ? store.getTask(value.parentTaskId) : undefined;
        const routed = decideHumanRoute(value, event, owner, sourceRepoKeys[event.sourceId] ?? allowedRepos, policyVersion);
        const automatic = routed.kind === 'new_task' ? autoMandate?.(event) : undefined;
        const decision = automatic && routed.kind === 'new_task' && automatic.repoKey === routed.repoKey
          ? { ...routed, mandate: automatic } : routed;
        const plan = planRoute(event, decision, owner, owner ? store.hasBusyRun(owner.id, owner.iteration) : false,
          agentKind, value.at, investigationApprovalSources.has(event.sourceId), reviewPolicy);
        const approveInvestigation = value.choice === 'new_task' && value.approveInvestigation;
        if (approveInvestigation && !plan.investigationApproval)
          throw new Error('This route does not require investigation approval');
        store.claimHumanRoute(event.id);
        const taskId = store.commitRoute(event.id, plan, value.at);
        store.auditHumanRoute(event.id, decision, value, taskId);
        if (approveInvestigation && plan.investigationApproval) {
          const approval = { requestId: plan.investigationApproval.id, actor: value.actor, decision: 'approve' as const,
            at: value.at, idempotencyKey: `route-investigation:${plan.investigationApproval.id}` };
          const approved = recordApproval(store, approval);
          if (!approved) throw new Error('Investigation approval was not recorded');
          finishInvestigationApproval(approved, event.id, approval);
        }
        return taskId;
      });
    },
    reopenTask(value) {
      value = reopenTaskCommand.parse(value);
      return store.transaction(() => {
        const prior = store.getReopenByKey(value.idempotencyKey);
        if (prior) {
          if (prior.taskId !== value.taskId || prior.relatedTaskId !== value.relatedTaskId ||
              prior.evidenceRunId !== value.evidenceRunId || prior.evidenceRecordId !== value.evidenceRecordId ||
              prior.finding !== value.finding || prior.reviewedSha !== value.reviewedSha ||
              prior.previousIteration !== value.expectedIteration || prior.previousUpdatedAt !== value.expectedUpdatedAt ||
              prior.actor.id !== value.actor.id || prior.reason !== value.reason)
            throw new Error('Idempotency key conflicts with another reopen decision');
          return { taskId: prior.taskId, iteration: prior.nextIteration };
        }
        const previous = store.getTask(value.taskId);
        const related = store.getTask(value.relatedTaskId);
        const run = store.getRun(value.evidenceRunId);
        const evidence = store.getRecord(value.evidenceRecordId);
        if (!previous || !related || !run || !evidence ||
            previous.iteration !== value.expectedIteration || previous.updatedAt !== value.expectedUpdatedAt ||
            !['released', 'closed'].includes(previous.state) || !allowedRepos.includes(previous.repoKey) ||
            previous.mandate.policyVersion !== policyVersion ||
            !previous.mandate.allowedActions.includes('investigate') ||
            related.parentTaskId !== previous.id || related.repoKey !== previous.repoKey ||
            related.state !== 'waiting_human' || related.iteration !== run.iteration ||
            related.baseRef !== value.reviewedSha || run.commitSha !== value.reviewedSha ||
            run.taskId !== related.id || run.stage !== 'investigate' || run.status !== 'succeeded' ||
            !run.resultRef || evidence.kind !== 'agent_report' || evidence.status !== 'succeeded' ||
            evidence.taskId !== related.id || evidence.runId !== run.id ||
            store.hasActiveRun(previous.id) || store.hasActiveRun(related.id) ||
            store.hasPendingInput(related.id))
          throw new Error('Reopen evidence, authorization or Task version is invalid');
        const reopenId = randomUUID();
        const context = { at: value.at, actor: value.actor, reason: value.reason };
        const next = planExplicitReopen(previous, reopenId, agentKind, context);
        store.saveRecord({ id: reopenId, taskId: previous.id, kind: 'reopen',
          relatedTaskId: related.id, evidenceRunId: run.id, evidenceRecordId: evidence.id,
          finding: value.finding, reviewedSha: value.reviewedSha, previousIteration: previous.iteration,
          nextIteration: next.task.iteration, previousState: previous.state,
          previousUpdatedAt: previous.updatedAt, previousBaseSha: previous.baseRef,
          idempotencyKey: value.idempotencyKey, actor: value.actor, reason: value.reason, at: value.at });
        applyTaskReopen(store, previous, next, reopenId);
        applyTaskLifecycle(store, related, { kind: 'investigation_transferred' },
          { ...context, reason: `Investigation transferred to ${previous.id}` });
        store.invalidateOpenApprovals(related.id, reopenId);
        store.saveRecord({ id: randomUUID(), taskId: related.id, kind: 'reopen_transfer',
          targetTaskId: previous.id, reopeningRecordId: reopenId, evidenceRunId: run.id, at: value.at });
        store.transferInvestigation(related.id, previous.id, value.at);
        return { taskId: previous.id, iteration: next.task.iteration };
      });
    },
    recoverRun(signal) {
      if (!signal.runId || !signal.observation) throw new Error('Run recovery needs an observed process result');
      const run = store.getRun(signal.runId);
      const task = store.getTask(signal.taskId);
      if (!run || !task) throw new Error('Recovery Task or Run is missing');
      if (run.taskId === task.id && run.iteration < task.iteration && run.status === 'paused' && run.processTerminationUnconfirmed) {
        if (signal.observation.kind === 'unknown') return;
        if (!run.sessionId || run.sessionId !== signal.observation.sessionId) throw new Error('Recovery Session does not match the Run');
        applyTaskLifecycle(store, task, { kind: 'termination_observed', run }, { at: new Date().toISOString(), actor });
        return;
      }
      const decision = decideRunRecovery(task, run, signal.observation, !!store.openQuestionForRun(run.id));
      if (decision === 'keep_paused') return;
      if (decision === 'pause') {
        this.onWorkerFailure(run.id, signal.observation.kind === 'unknown'
          ? signal.observation.reason : 'Question process exited unsuccessfully',
        'pause', signal.observation.kind === 'unknown');
        return;
      }
      if (signal.observation.kind !== 'finished') throw new Error('Recovery has no finished process evidence');
      if (decision === 'confirm_termination') {
        const sessionId = signal.observation.sessionId;
        store.transaction(() => {
          const current = store.getRun(run.id);
          if (!current || current.status !== 'paused' || !current.processTerminationUnconfirmed ||
              current.sessionId !== sessionId)
            throw new Error('Run termination confirmation is stale');
          const at = new Date().toISOString();
          applyTaskLifecycle(store, task, { kind: 'termination_observed', run: current }, { at, actor });
          store.saveRecord({ id: randomUUID(), taskId: task.id, runId: run.id, kind: 'agent_report',
            status: 'progress', summary: 'Durable process termination evidence verified; automatic dispatch unblocked',
            at });
          if (run.stage === 'functional_verify')
            offerFunctionalReview(run.id, 'Functional verification stopped without a valid result');
        });
        return;
      }
      if (decision === 'question_wait') { this.onQuestionProcessEnded(run.id, signal.observation.sessionId); return; }
      this.reportAgent({ taskId: task.id,
        event: { kind: 'result', runId: run.id, status: signal.observation.workerStatus ?? (signal.observation.exitCode === 0 ? 'succeeded' : 'failed'),
          exitCode: signal.observation.exitCode, resultRef: signal.observation.resultRef,
          error: signal.observation.error,
          development: signal.observation.development, verification: signal.observation.verification,
          functionalVerification: signal.observation.functionalVerification,
          investigationVerdict: signal.observation.investigationVerdict,
          review: signal.observation.review } });
    },
    answerQuestion(taskId, value) {
      const question = store.getRecord(value.questionId);
      if (taskId && question?.taskId !== taskId) throw new Error('Question belongs to another Task');
      if (!question || store.getTask(question.taskId)?.mandate.policyVersion !== policyVersion)
        throw new Error('Question policy is stale');
      store.transaction(() => {
        const resumed = store.recordAnswer(value);
        if (!resumed) return;
        applyTaskLifecycle(store, resumed.task, { kind: 'answer_saved', run: resumed.run },
          { at: new Date().toISOString(), actor: value.actor });
      });
    },
    decideApproval(taskId, value) {
      const request = store.getRecord(value.requestId);
      if (taskId && request?.taskId !== taskId) throw new Error('Approval belongs to another Task');
      if (!request || store.getTask(request.taskId)?.mandate.policyVersion !== policyVersion)
        throw new Error('Approval policy is stale');
      store.transaction(() => {
        const prior = store.approvalByKey(value.idempotencyKey);
        if (!prior && request.kind === 'approval_request') {
          const pending = request.request as z.infer<typeof approvalRequest>;
          const currentPolicy = reviewPolicy?.repositories?.[store.getTask(request.taskId)!.repoKey] ?? reviewPolicy;
          if (value.decision === 'approve' && pending.kind === 'continue' && !pending.policyFacts &&
              currentPolicy?.config.mode === 'enforce')
            throw new Error('Legacy continuation approval requires a fresh policy preflight');
          if (value.decision === 'approve' && 'policy' in pending && pending.policy &&
              pending.policy.fingerprint !== ((reviewPolicy?.repositories?.[pending.policy.repoKey] ?? reviewPolicy)?.fingerprint
                ?? authorizationFingerprint(policyVersion)))
            throw new Error('Approval policy configuration is stale');
        }
        const approved = recordApproval(store, value);
        if (!approved) {
          if (!prior && value.decision === 'reject' && request.kind === 'approval_request')
            applyTaskLifecycle(store, store.getTask(request.taskId)!, { kind: 'approval_rejected' },
              { at: value.at, actor: value.actor });
          return;
        }
        if (request.kind !== 'approval_request') throw new Error('Approval request changed');
        const approvedRequest = request.request as z.infer<typeof approvalRequest>;
        if (approvedRequest.kind === 'investigation') {
          finishInvestigationApproval(approved, approvedRequest.eventId, value);
        } else {
          if (approvedRequest.kind === 'edit_policy') {
            const context = editPolicyContext(approved, approvedRequest.risk, policyVersion);
            const outcome = decide({ ...context, approvals: store.approvedPolicyEvidence(approved.id) }, reviewPolicy);
            if (outcome) store.saveRecord(policyDecisionRecord(context, outcome, randomUUID(), value.at));
            if (outcome?.enforced && outcome.decision.effect !== 'allow')
              throw new Error(`Edit policy approval is stale: ${outcome.decision.reason}`);
          }
          if ((approvedRequest.kind === 'continue' || approvedRequest.kind === 'manual_delivery') && approvedRequest.policyFacts) {
            const outcome = decide({ ...approvedRequest.policyFacts, approvals: store.approvedPolicyEvidence(approved.id) }, reviewPolicy);
            if (outcome) store.saveRecord(policyDecisionRecord(approvedRequest.policyFacts, outcome, randomUUID(), value.at));
            if (outcome?.enforced && outcome.decision.effect !== 'allow')
              throw new Error(`Continuation policy approval is stale: ${outcome.decision.reason}`);
          }
          applyTaskLifecycle(store, approved, { kind: 'approval_granted', request: approvedRequest,
            verificationDisabled: verificationDisabled(approved.repoKey),
            idempotencyKey: value.idempotencyKey, agentKind }, { at: value.at, actor: value.actor });
          if (approvedRequest.kind === 'action' && approvedRequest.action === 'open_pr' &&
              automaticDeliveryConfigured(approved.repoKey)) {
            const version = store.taskVersion(approved.id);
            if (!version || !store.enqueueApprovedPr(approved.id, version))
              throw new Error('Approved PR/MR could not be queued');
          }
        }
      });
    },
    decideRoute(taskId, value) {
      if (taskId && value.choice === 'existing_task' && taskId !== value.taskId)
        throw new Error('Route decision belongs to another Task');
      this.resolveHumanRoute(value);
    },
    reportAgent(signal) {
      store.transaction(() => {
        const event = signal.event;
        const run = store.getRun(event.runId);
        let task = store.getTask(signal.taskId);
        if (!run || !task) throw new Error('Task or Run is missing');
        const taskId = task.id;
        const previousReviewBlocks = event.kind === 'result' && run.stage === 'review'
          ? store.countReviewBlocks(task.id, task.iteration) : 0;
        const saveDevelopmentEvidence = (at: string) => {
          const development = event.kind === 'result' ? event.development : undefined;
          if (!development) return;
          store.saveRecord({ id: randomUUID(), taskId, runId: run.id, kind: 'development',
            baseSha: development.baseSha, commitSha: development.commitSha, diffRef: development.diffRef,
            cumulativeDiffRef: development.cumulativeDiffRef, changedPaths: development.changedPaths,
            postCheckVerified: development.postCheckVerified, postCheckError: development.postCheckError, at });
          for (const check of development.checks) store.saveRecord({ id: randomUUID(), taskId,
            runId: run.id, kind: 'check', subjectSha: development.commitSha, ...check, at });
        };
        if (event.kind === 'result' && run.stage === 'develop' && event.status === 'succeeded' &&
            event.exitCode === 0 && event.development &&
            decideAgentEvent(task, run, event, store.hasPendingInput(task.id), 0,
            verificationConfigured(task.repoKey), developmentChecksRequired(task.repoKey),
            functionalVerificationConfigured(task.repoKey), verificationDisabled(task.repoKey)).state !== 'blocked') {
          const context = { gate: 'develop-complete' as const, repoKey: task.repoKey, taskId: task.id, runId: run.id,
            baseSha: event.development.baseSha, commitSha: event.development.commitSha,
            authorization: { mandate: task.mandate, risk: 'low' as const },
            paths: event.development.changedPaths ?? [], diff: event.development.diff, iteration: task.iteration, policyVersion,
            checks: event.development.checks.length ? event.development.checks.map(check => ({
              result: check.result, exitCode: check.exitCode, terminationConfirmed: check.terminationConfirmed })) : undefined };
          const policy = decide({ ...context, approvals: store.approvedPolicyEvidence(task.id) }, reviewPolicy);
          if (policy) store.saveRecord(policyDecisionRecord(context, policy, randomUUID(), new Date().toISOString()));
          if (shouldWarn(policy) && policy) {
            store.saveRecord({ id: randomUUID(), taskId: task.id, runId: run.id,
              at: new Date().toISOString(), kind: 'policy_warning', ...policyWarning(context, policy) });
          }
          if (policy?.enforced && policy.decision.effect === 'deny') {
            const at = new Date().toISOString();
            const reason = `策略拒绝：${policy.decision.reason}`;
            store.saveRecord({ id: randomUUID(), taskId: task.id, runId: run.id, kind: 'agent_report',
              status: 'failed', summary: reason, at });
            saveDevelopmentEvidence(at);
            applyTaskLifecycle(store, task, { kind: 'worker_policy_wait', run, denied: true }, { at, reason, actor });
            return;
          }
          if (policy?.enforced && policy.decision.effect === 'require-approval') {
            const at = new Date().toISOString();
            const reason = `策略要求审批：${policy.decision.reason}`;
            applyTaskLifecycle(store, task, { kind: 'worker_policy_wait', run,
              acceptedResult: { sourceSha: event.development.commitSha, resultRef: event.resultRef } }, { at, reason, actor });
            saveDevelopmentEvidence(at);
            store.saveApprovalRequest({ kind: verificationConfigured(task.repoKey) || verificationDisabled(task.repoKey) ? 'continue' : 'manual_delivery',
              id: `policy-${run.id}`, taskId: task.id,
              iteration: task.iteration, sourceSha: event.development.commitSha,
              verificationSkipped: !verificationConfigured(task.repoKey),
              policyVersion: task.mandate.policyVersion, policy: policy.approval, policyFacts: context, reason: verificationConfigured(task.repoKey) || verificationDisabled(task.repoKey)
                ? policy.decision.reason
                : `${policy.decision.reason}; verification is not configured, manual delivery only` });
            return;
          }
        }
        let decision = decideAgentEvent(task, run, event, store.hasPendingInput(task.id), previousReviewBlocks,
          verificationConfigured(task.repoKey), developmentChecksRequired(task.repoKey),
          functionalVerificationConfigured(task.repoKey), verificationDisabled(task.repoKey));
        if (decision.investigationNoChange) {
          const previousState = store.manualFeedbackForIteration(task.id, task.iteration)?.previousState;
          if (previousState === 'paused' || previousState === 'merged' || previousState === 'released')
            decision = { ...decision, state: previousState };
        }
        if (run.stage === 'functional_verify' && event.kind === 'result' &&
            event.functionalVerification?.verdict === 'fail' &&
            store.countFunctionalFailures(task.id, task.iteration) >= 2)
          decision = { state: 'waiting_human', reason: 'Functional verification failed after two repair attempts' };
        if (decision.reviewPassed && !automaticDeliveryConfigured(task.repoKey))
          decision = { state: 'waiting_human', needsManualDeliveryApproval: true,
            reason: 'Automatic code-host delivery is not configured; human approval is required for manual delivery' };
        const at = new Date().toISOString();
        if (event.kind === 'input_handled') {
          store.setEventLinkStatus(task.id, event.eventId, 'delivered', 'handled');
          return;
        }
        if (event.kind === 'handback') {
          store.handbackEvent(task.id, event.eventId, event.reason);
          return;
        }
        if (event.kind === 'usage') {
          applyTaskLifecycle(store, task, { kind: 'worker_usage', run, usage: event.usage }, { at, actor });
          return;
        }
        if (task.state === 'queued' && run.stage === 'investigate') {
          applyTaskLifecycle(store, task, { kind: 'worker_started', run }, { at, actor });
          task = store.getTask(task.id)!;
        }
        if (event.kind === 'progress')
          store.saveRecord({ id: randomUUID(), taskId: task.id, runId: run.id, kind: 'agent_report', status: 'progress',
            summary: event.text.trim() || 'Worker progress', at });
        if (event.kind === 'question') {
          store.saveRecord({ id: event.questionId, taskId: task.id, runId: run.id, kind: 'question',
            prompt: event.prompt, status: 'open', at });
        }
        if (event.kind === 'result') {
          if (run.stage === 'functional_verify' && event.functionalVerification)
            store.saveRecord({ id: randomUUID(), taskId: task.id, runId: run.id,
              kind: 'functional_verification', ...event.functionalVerification, at });
          store.saveRecord({ id: randomUUID(), taskId: task.id, runId: run.id, kind: 'agent_report',
            status: decision.state === 'blocked' ? 'failed' : event.status,
            summary: decision.reason ?? event.error ?? event.resultRef ?? `Exit code ${event.exitCode ?? 'unknown'}`,
            at });
          saveDevelopmentEvidence(at);
          if (event.verification) for (const check of event.verification.checks)
            store.saveRecord({ id: randomUUID(), taskId: task.id, runId: run.id, kind: 'check',
              subjectSha: event.verification.subjectSha, ...check, at });
          if (event.verification?.groupManifest && decision.state !== 'blocked')
            store.saveRecord({ id: randomUUID(), taskId: task.id, runId: run.id, kind: 'group_verification',
              subjectSha: event.verification.subjectSha, ...event.verification.groupManifest, at });
          if (event.review) store.saveRecord({ id: randomUUID(), taskId: task.id, runId: run.id,
            kind: 'review', iteration: task.iteration, ...event.review, at });
        }
        if (event.kind === 'result' || decision.state || decision.queueStage)
          applyTaskLifecycle(store, task, { kind: 'worker_advanced', run, event, decision, agentKind }, { at, actor });
        if (event.kind === 'result' && run.stage === 'functional_verify' &&
            ['blocked', 'failed', 'waiting_human'].includes(decision.state ?? ''))
          offerFunctionalReview(run.id, event.functionalVerification?.reason ?? decision.reason ?? event.error ??
            'Functional verification stopped without a valid result');
        if (event.kind === 'result' && run.stage === 'review' && decision.queueStage === 'develop' && event.review)
          store.setRepairBaseRef(task.id, event.review.subjectSha);
        if (event.kind === 'result' && run.stage === 'functional_verify' &&
            decision.queueStage === 'develop' && event.functionalVerification)
          store.setRepairBaseRef(task.id, event.functionalVerification.subjectSha);
        if (decision.needsScopeApproval) {
          if (!task.baseRef) throw new Error('Cannot request edit scope without a verified base SHA');
          const requestId = `scope-${run.id}`;
          store.saveApprovalRequest({ kind: 'scope_change', id: requestId, taskId: task.id,
            iteration: task.iteration, sourceSha: task.baseRef, policyVersion: task.mandate.policyVersion,
            proposedMandate: { ...task.mandate, allowedActions: ['investigate', 'edit'],
              maxAutoRisk: 'high',
              authority: { kind: 'human_approval', approvalRef: requestId } } });
        }
        if (decision.needsManualDeliveryApproval && event.kind === 'result' &&
            (event.development || event.review))
          store.saveApprovalRequest({ kind: 'manual_delivery', id: `manual-delivery-${run.id}`,
            taskId: task.id, iteration: task.iteration,
            sourceSha: event.development?.commitSha ?? event.review!.subjectSha,
            policyVersion: task.mandate.policyVersion,
            verificationSkipped: !verificationConfigured(task.repoKey),
            reason: verificationConfigured(task.repoKey)
              ? 'Local verification and review passed; approve manual push and PR/MR creation outside the platform'
              : 'Verification was skipped; approve only manual push and PR/MR creation outside the platform' });
      });
    },
  };
  function bindingFor(runId: string | undefined) {
    const run = runId ? store.getRun(runId) : undefined;
    return run && bindingOfRun(run);
  }
  const bound = { runId: id, binding: runBinding };
  function checkBinding(runId: string | undefined, binding: RunBinding | undefined) {
    if (!binding) throw new Error('Worker input has no Run execution binding');
    const current = bindingFor(runId);
    if (!current || current.iteration !== binding.iteration || current.attempt !== binding.attempt ||
        current.sessionId !== binding.sessionId || current.workerId !== binding.workerId)
      throw new Error('Worker input is stale: Run ownership or Session changed');
  }
  const humanRoute = defineInput(defineMessage('command', 'human_route_decided', z.object({ taskId: id.optional(), value: routeReviewDecisionSchema })),
    ({ taskId, value }) => handlers.decideRoute(taskId, value));
  const humanAnswer = defineInput(defineMessage('command', 'human_answered', z.object({ taskId: id.optional(), value: answer })),
    ({ taskId, value }) => handlers.answerQuestion(taskId, value));
  const humanApproval = defineInput(defineMessage('command', 'human_approval_decided', z.object({ taskId: id.optional(), value: approvalDecision })),
    ({ taskId, value }) => handlers.decideApproval(taskId, value));
  const agentInput = defineInput(defineMessage('fact', 'agent_event', agentReport.extend({ binding: runBinding })),
    ({ binding, ...report }) => {
      checkBinding(report.event.runId, binding);
      handlers.reportAgent(report);
    });
  const recoveryInput = defineInput(defineMessage('fact', 'run_recovered', runRecovery.extend({ binding: runBinding })),
    ({ binding, ...report }) => {
      checkBinding(report.runId, binding);
      handlers.recoverRun(report);
    });

  const legacySignal = defineInput(defineMessage('legacy', 'signal', z.object({ signal: kernelSignal, binding: runBinding.optional() })),
    ({ signal, binding }) => {
      if (signal.kind === 'agent_event') {
        checkBinding(signal.event.runId, binding);
        return handlers.reportAgent(signal);
      }
      if (signal.kind === 'recovery') {
        checkBinding(signal.runId, binding);
        return handlers.recoverRun(signal);
      }
      if (binding) checkBinding(undefined, binding);
      if (signal.kind !== 'human_response') throw new Error(`Kernel signal ${signal.kind} is not yet handled`);
      const { taskId, response } = signal;
      if (response.kind === 'route_decision') return handlers.decideRoute(taskId, response.value);
      if (response.kind === 'answer') return handlers.answerQuestion(taskId, response.value);
      return handlers.decideApproval(taskId, response.value);
    });

  function eventForSignal(signal: Exclude<SubmittedKernelSignal, { kind: 'source_event' }>) {
    if (signal.kind === 'agent_event') {
      const { taskId, event, binding } = signal;
      return agentInput.create({ taskId, event, binding }, 'worker');
    }
    if (signal.kind === 'recovery') {
      const { kind, ...report } = signal;
      return recoveryInput.create(report, 'worker');
    }
    if (signal.kind !== 'human_response') throw new Error(`Kernel signal ${signal.kind} is not yet handled`);
    const { taskId, response } = signal;
    const source = response.value.actor.id;
    if (response.kind === 'route_decision') return humanRoute.create({ taskId, value: response.value }, source);
    if (response.kind === 'answer') return humanAnswer.create({ taskId, value: response.value }, source);
    return humanApproval.create({ taskId, value: response.value }, source);
  }
  const questionEnded = defineInput(defineMessage('fact', 'question_process_ended', z.object({ ...bound, sessionId: id })),
    ({ runId, sessionId, binding }) => {
      checkBinding(runId, binding);
      handlers.onQuestionProcessEnded(runId, sessionId);
    });
  const workerFailure = defineInput(defineMessage('fact', 'worker_failure', z.object({ ...bound, reason: id,
    disposition: z.enum(['pause', 'missing_skill']), terminationUnconfirmed: z.boolean() })),
    ({ runId, reason, disposition, terminationUnconfirmed, binding }) => {
      checkBinding(runId, binding);
      handlers.onWorkerFailure(runId, reason, disposition, terminationUnconfirmed);
    });
  const editCheck = defineInput(editPolicyCheck, ({ runId, binding, risk }) => {
    checkBinding(runId, binding);
    const run = store.getRun(runId);
    const task = run && store.getTask(run.taskId);
    if (!run || run.stage !== 'develop' || run.status !== 'running' || !task || task.iteration !== run.iteration)
      throw new Error('Edit policy check has no active development Run');
    const context = editPolicyContext(task, risk, policyVersion);
    const outcome = decide({ ...context, approvals: store.approvedPolicyEvidence(task.id) }, reviewPolicy);
    if (outcome) store.saveRecord(policyDecisionRecord({ ...context, runId }, outcome, randomUUID(), new Date().toISOString()));
    if (shouldWarn(outcome) && outcome)
      store.saveRecord({ id: randomUUID(), taskId: task.id, runId, kind: 'policy_warning',
        at: new Date().toISOString(), ...policyWarning(context, outcome) });
    if (!outcome?.enforced || outcome.decision.effect === 'allow') return true;
    const at = new Date().toISOString();
    const reason = outcome.decision.reason;
    applyTaskLifecycle(store, task, { kind: 'worker_policy_wait', run, denied: outcome.decision.effect === 'deny' }, { at, reason, actor });
    if (outcome.decision.effect === 'deny' || !task.baseRef || risk === 'unknown') {
      store.saveRecord({ id: randomUUID(), taskId: task.id, runId, kind: 'agent_report', status: 'failed', summary: reason, at });
      return false;
    }
    if (store.hasOpenHumanRequest(task.id)) return false;
    const requestId = randomUUID();
    if (outcome.requirements.some(item => item.approvalKind === 'scope_change')) {
      store.saveApprovalRequest({ kind: 'scope_change', id: requestId, taskId: task.id,
        iteration: task.iteration, sourceSha: task.baseRef, policyVersion,
        proposedMandate: { ...task.mandate, allowedActions: [...new Set(task.mandate.allowedActions).add('edit')],
          maxAutoRisk: riskRank[risk] > riskRank[task.mandate.maxAutoRisk] ? risk : task.mandate.maxAutoRisk,
          authority: { kind: 'human_approval', approvalRef: requestId } } });
    } else store.saveApprovalRequest({ kind: 'edit_policy', id: requestId, taskId: task.id,
      iteration: task.iteration, sourceSha: task.baseRef, policyVersion, reason, risk, policy: outcome.approval });
    return false;
  });
  const functionalRecovery = defineInput(defineMessage('command', 'functional_review_recovery', z.object({ ...bound, binding: runBinding.optional(), reason: id })),
    ({ runId, reason, binding }) => {
      if (binding) checkBinding(runId, binding);
      offerFunctionalReview(runId, reason);
    });
  const reopenInput = defineInput(defineMessage('command', 'reopen_task', z.object({ command: reopenTaskCommand })),
    ({ command }) => handlers.reopenTask(command));
  return {
    sourceHandlers: [humanRoute],
    humanHandlers: [humanAnswer, humanApproval],
    taskHandlers: [reopenInput],
    workerHandlers: [editCheck, agentInput, recoveryInput, questionEnded, workerFailure, functionalRecovery],
    legacySignal, bindingFor, eventForSignal, humanRoute, questionEnded, workerFailure, functionalRecovery, reopenInput,
  };
}
