import type { InputSubmitter } from '../event/message.js';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Task, TaskRecord } from '../agent/task/model.js';
import type { Run } from '../agent/worker/model.js';
import type { SourceFact } from '../event/model.js';
import type { WorkspaceManager } from '../agent/worker/model.js';
import type { CodeHost, repositoryConfig } from '../repository-ci/model.js';
import type { z } from 'zod';
import { evaluateStage5Action } from './stage5-policy.js';
import { decide, policyDecisionRecord, policyWarning, shouldWarn } from './policy/evaluate.js';
import type { ResolvedReview } from './policy/config.js';
import { changeRef } from '../repository-ci/model.js';
import { recordCiObservation } from '../agent/kernel/ci-observation.js';

import { claimOpenDispatch, openDeliveryBranch, recordDeliveryFact, submitDeliveryCommand, type DeliveryDispatchStore } from '../agent/kernel/delivery-input.js';

type Repository = z.infer<typeof repositoryConfig>;
type Result = { kind: 'scope_request' | 'action_request' | 'ready'; requestId?: string;
  sourceSha: string; targetSha: string };

export interface DeliveryGit {
  fetchTarget(repo: Repository, cwd: string): Promise<string>;
  verifyTargetDiff(repo: Repository, cwd: string, baseSha: string, sourceSha: string, targetSha: string): Promise<void>;
  readDiff(cwd: string, baseSha: string, sourceSha: string): Promise<{ changed: string[]; diff: string }>;
  pushBranch(repo: Repository, cwd: string, sourceSha: string, branch: string, previousSha?: string): Promise<void>;
}

export interface DeliveryStore extends DeliveryDispatchStore {
  actionApproval(input: Parameters<DeliveryStore['hasActionApproval']>[0]): Extract<TaskRecord, { kind: 'approval' }> | undefined;
  approvedPolicyEvidence(taskId: string): import('./policy/model.js').PolicyApproval[];
  getRun(id: string): Run | undefined;
  hasPolicyWarning(taskId: string, ruleId: string, gate: string): boolean;
  verifiedDevelopment(taskId: string, sha: string): Extract<TaskRecord, { kind: 'development' }> | undefined;
  pausedFeedbackSource(taskId: string, iteration: number): Run | undefined;
  firstDevelopmentBase(taskId: string): string | undefined;
  carriedPrVerificationChecks(review: Run): Extract<TaskRecord, { kind: 'check' }>[];
  verificationChecks(taskId: string, iteration: number, sha: string): Extract<TaskRecord, { kind: 'check' }>[];
  get(id: string): SourceFact | undefined;
}

async function verifyOpenChange(host: CodeHost, change: z.infer<typeof changeRef>,
  sourceSha: string, targetSha: string): Promise<void> {
  if (change.provider !== host.provider || change.repoKey !== host.repoKey ||
      change.sourceSha !== sourceSha || change.targetSha !== targetSha)
    throw new Error('Change differs from approved source or target');
  const snapshot = await host.readChange(change);
  if (snapshot.state !== 'open' || snapshot.change.id !== change.id ||
      snapshot.change.provider !== host.provider || snapshot.change.repoKey !== host.repoKey ||
      snapshot.sourceSha !== sourceSha || snapshot.targetSha !== targetSha ||
      snapshot.change.sourceSha !== sourceSha || snapshot.change.targetSha !== targetSha)
    throw new Error('Latest change snapshot differs from approved source or target');
}

export function createStage5OpenChange(store: DeliveryStore, submit: InputSubmitter, repositories: Readonly<Record<string, Repository>>,
  hosts: Readonly<Record<string, CodeHost>>, workspace: WorkspaceManager, policyVersion: string,
  git: DeliveryGit, writableRepos: ReadonlySet<string>, reviewPolicy?: ResolvedReview, verificationDisabledRepos: ReadonlySet<string> = new Set()) {
  function evaluateDelivery(current: Awaited<ReturnType<typeof facts>>, action: 'open_pr' | 'merge', changeRef?: string, proposedMandate?: Task['mandate']) {
    const { repo, review, sourceBinding, sourceSha, targetSha, changed, diff, checks } = current;
    const task = store.getTask(current.task.id);
    if (!task || task.repoKey !== repo.repoKey || task.iteration !== current.task.iteration)
      throw new Error('Task changed before delivery authorization');
    const approvalValid = store.hasActionApproval({ taskId: task.id, action, sourceSha,
      targetBranch: repo.targetBranch, targetSha, changeRef, policyVersion });
    const delivery = { mandate: proposedMandate ?? task.mandate, repository: repo, action, sourceSha, targetSha,
      targetBranch: repo.targetBranch, changedPaths: changed, diff, approvalValid };
    const context = { gate: action === 'merge' ? 'merge' as const : 'openPr' as const,
      repoKey: repo.repoKey, taskId: task.id, iteration: task.iteration, policyVersion,
      baseSha: sourceSha, commitSha: sourceSha, paths: changed, diff, checks,
      targetBranch: repo.targetBranch, targetSha, ...sourceBinding, changeRef, delivery,
      ...(review ? { review: { verdict: review.verdict, findingsLength: review.findings.length } } : {}),
      ...(action === 'open_pr' && task.mandate.authority.kind === 'auto_pr'
        ? { automatic: { event: store.get(task.mandate.sourceEventId) } } : {}) };
    const policy = decide({ ...context, approvals: store.approvedPolicyEvidence(task.id) }, reviewPolicy);
    if (!policy?.enforced) throw new Error('Delivery authorization did not return an enforced decision');
    const policyRecord = policyDecisionRecord(context, policy, randomUUID(), new Date().toISOString());
    if (shouldWarn(policy)) {
      const warning = policyWarning(context, policy);
      if (!store.hasPolicyWarning(task.id, warning.ruleId, context.gate))
        store.saveRecord({ id: randomUUID(), taskId: task.id, at: new Date().toISOString(), kind: 'policy_warning', ...warning });
    }
    const kind = policy.decision.effect === 'deny' ? 'deny' as const
      : policy.decision.effect === 'allow' ? 'allow' as const
        : policy.requirements.some(item => item.approvalKind === 'scope_change') ? 'needs_scope' as const : 'needs_approval' as const;
    return { kind, reason: policy.decision.reason, policy, policyRecord };
  }
  function requireAutomaticCreation(repoKey: string) {
    if (!repositories[repoKey]?.autoPr?.enabled)
      throw new Error('Automatic PR/MR creation is disabled; create it manually');
  }
  async function facts(taskId: string, operation: 'merge' | 'write' | 'prepare' = 'merge') {
    const task = store.getTask(taskId);
    if (operation === 'write' && task && !writableRepos.has(task.repoKey))
      throw new Error('External code-host writes are not enabled for this repository');
    const repo = task && repositories[task.repoKey];
    const host = task && hosts[task.repoKey];
    const review = store.latestReview(taskId);
    const source = operation === 'merge'
      ? review && store.latestReviewedSha(taskId) === review.subjectSha
        ? { reviewRecordId: review.id, developmentRecordId: undefined, subjectSha: review.subjectSha } : undefined
      : store.openPrSource(taskId);
    const sourceSha = source?.subjectSha;
    if (!task || (operation === 'merge' ? task.state !== 'submitted'
        : !['submitting_pr', 'submitted'].includes(task.state) && !(operation === 'prepare' && store.canPrepareManualPr(taskId))) ||
        task.mandate.policyVersion !== policyVersion ||
        !repo || !host || host.repoKey !== repo.repoKey || host.provider !== repo.provider ||
        !host.readTarget ||
        !source || !sourceSha)
      throw new Error('Task, repository, review or policy is unavailable for opening a change');
    const sourceBinding = { reviewRecordId: source.reviewRecordId, developmentRecordId: source.developmentRecordId };
    const development = store.verifiedDevelopment(taskId, sourceSha);
    const run = development?.runId && store.getRun(development.runId);
    if (!development || !run || run.taskId !== taskId || run.stage !== 'develop' || run.status !== 'succeeded' ||
        (source.developmentRecordId && source.developmentRecordId !== development.id) ||
        run.commitSha !== sourceSha || !run.workspaceRef || !workspace.verifyAfterChecks)
      throw new Error('Verified development workspace is unavailable');
    await workspace.verifyAfterChecks(run, sourceSha);
    let checks;
    if (source.reviewRecordId) {
      if (review?.id !== source.reviewRecordId || review.subjectSha !== sourceSha)
        throw new Error('Review changed before delivery preflight');
      const evidenceIteration = review.iteration ?? task.iteration;
      const reverified = task.baseRef === sourceSha && !verificationDisabledRepos.has(task.repoKey);
      if (run.iteration !== evidenceIteration && !(reverified && run.iteration < evidenceIteration))
        throw new Error('Verified development workspace is unavailable');
      const reviewRun = review.runId && store.getRun(review.runId);
      if (!reviewRun || reviewRun.stage !== 'review' || reviewRun.status !== 'succeeded' ||
          reviewRun.iteration !== evidenceIteration || reviewRun.commitSha !== sourceSha)
        throw new Error('Independent review Run is incomplete');
      if (!verificationDisabledRepos.has(task.repoKey)) {
        checks = store.verificationChecks(taskId, evidenceIteration, sourceSha);
        if (!checks.length && run.iteration < evidenceIteration) checks = store.carriedPrVerificationChecks(reviewRun);
        if (!checks.length || checks.some(check => check.result !== 'passed' || check.exitCode !== 0 ||
            !check.terminationConfirmed)) throw new Error('Fixed-SHA verification is incomplete');
      }
    }
    const baseSha = store.firstDevelopmentBase(taskId) ?? task.baseRef;
    if (!baseSha) throw new Error('Task has no reviewed base SHA');
    const { changed, diff } = await git.readDiff(run.workspaceRef, baseSha, sourceSha);
    if (!changed.length) throw new Error('Development diff is empty');
    const targetSha = await host.readTarget(repo.targetBranch);
    await git.verifyTargetDiff(repo, run.workspaceRef, baseSha, sourceSha, targetSha);
    return { task, repo, host, review: source.reviewRecordId ? review : undefined, sourceBinding, sourceSha, targetSha, changed, diff, checks, sourcePath: run.workspaceRef };
  }
  async function writableFacts(taskId: string) {
    const current = await facts(taskId, 'write');
    requireAutomaticCreation(current.repo.repoKey);
    const { host } = current;
    const decision = evaluateDelivery(current, 'open_pr');
    if (decision.kind !== 'allow' || !host.findChangeByBranch || !host.readBranch) {
      if (decision.policyRecord) recordDeliveryFact(submit, { kind: 'policy_evaluated', taskId, record: decision.policyRecord });
      throw new Error(`Code-host action is blocked: ${decision.reason}`);
    }
    return { ...current, policyDecision: decision.policyRecord, findChangeByBranch: host.findChangeByBranch.bind(host), readBranch: host.readBranch.bind(host) };
  }
  async function submitOpen(taskId: string, expectedVersion: number, retry = true, expectedEffectId?: string) {
    const { repo, sourceBinding, sourceSha, targetSha, policyDecision } = await writableFacts(taskId);
    const branch = openDeliveryBranch(taskId, store.latestDeliveryEffect(taskId, 'open_pr'), store.latestTaskFeedback(taskId)?.id);
    if (!/^agent-platform\/[A-Za-z0-9_-]+$/.test(branch)) throw new Error('Task branch is invalid');
    const intent = submitDeliveryCommand(submit, { kind: 'open_intent', policyDecision, effectId: randomUUID(), taskId, expectedVersion, expectedEffectId, retry,
      ...sourceBinding, at: new Date().toISOString(), request: { repoKey: repo.repoKey,
        sourceBranch: branch, targetBranch: repo.targetBranch, sourceSha, targetSha, policyVersion } });
    if (!intent) throw new Error('Open-change intent is unavailable');
    if (intent.status === 'done') return { kind: 'opened' as const, changeId: intent.receipt?.changeId };
    return { kind: store.getDeliveryDispatch(intent.id) ? 'queued' as const : 'uncertain' as const };
  }
  async function executeClaimedOpen({ effect: intent, work }: NonNullable<ReturnType<typeof claimOpenDispatch>>,
    onWriteAttempt: () => void) {
    const { taskId, request } = intent;
    if (!request?.sourceBranch || work.status !== 'running') throw new Error('Claimed delivery is incomplete');
    const { expectedVersion, reviewRecordId, developmentRecordId, reconcile } = work;
    const current = await writableFacts(taskId);
    const { task, repo, host, sourceBinding, sourceSha, targetSha, sourcePath, policyDecision, findChangeByBranch, readBranch } = current;
    if (policyDecision) recordDeliveryFact(submit, { kind: 'policy_evaluated', taskId, record: policyDecision });
    const branch = request.sourceBranch;
    if (sourceBinding.reviewRecordId !== reviewRecordId || sourceBinding.developmentRecordId !== developmentRecordId ||
        !/^agent-platform\/[A-Za-z0-9_-]+$/.test(branch) ||
        !isDeepStrictEqual(request, { repoKey: repo.repoKey, sourceBranch: branch, targetBranch: repo.targetBranch,
          sourceSha, targetSha, policyVersion }))
      throw new Error('Delivery facts changed after the request was queued');
    const approvalId = repo.syncExternalApproval !== false && host.approveChange ? randomUUID() : undefined;
    const checkWrite = () => {
      const source = store.openPrSource(taskId);
      if (!writableRepos.has(repo.repoKey) || store.taskVersion(taskId) !== expectedVersion ||
          source?.subjectSha !== sourceSha || source.reviewRecordId !== reviewRecordId ||
          source.developmentRecordId !== developmentRecordId ||
          !store.hasActionApproval({ taskId, action: 'open_pr', sourceSha,
            targetBranch: repo.targetBranch, targetSha, policyVersion }))
        throw new Error('Task or approval changed before external action');
      const decision = evaluateDelivery(current, 'open_pr');
      recordDeliveryFact(submit, { kind: 'policy_evaluated', taskId, record: decision.policyRecord });
      if (decision.kind !== 'allow') throw new Error(`Code-host action is blocked: ${decision.reason}`);
    };
    checkWrite();
    const existing = await findChangeByBranch(branch);
    if (existing && existing.sourceSha !== sourceSha && store.pausedFeedbackSource(taskId, task.iteration)) {
      const prior = store.latestDeliveryEffect(taskId, 'open_pr', true);
      if (prior?.receipt?.changeId !== existing.id || prior.request?.sourceBranch !== branch ||
          prior.request.sourceSha !== existing.sourceSha || prior.request.repoKey !== repo.repoKey ||
          prior.request.targetBranch !== repo.targetBranch || await readBranch(branch) !== existing.sourceSha)
        throw new Error('Existing change no longer matches the recorded task branch');
      await verifyOpenChange(host, existing, existing.sourceSha, targetSha);
      if (await host.readTarget?.(repo.targetBranch) !== targetSha) throw new Error('Target branch changed before push');
      checkWrite();
      onWriteAttempt();
      await git.pushBranch(repo, sourcePath, sourceSha, branch, existing.sourceSha);
      const updated = await findChangeByBranch(branch);
      if (updated?.id !== existing.id) throw new Error('Updated task change could not be confirmed');
      await verifyOpenChange(host, updated, sourceSha, targetSha);
      return { change: updated, approvalId };
    }
    if (existing) {
      await verifyOpenChange(host, existing, sourceSha, targetSha);
      return { change: existing, approvalId };
    }
    const branchSha = await readBranch(branch);
    if (branchSha && branchSha !== sourceSha) throw new Error('Task branch differs from approved source SHA');
    if (reconcile) {
      const observedTarget = await host.readTarget?.(repo.targetBranch);
      if (observedTarget !== targetSha)
        throw new Error('Target branch changed before effect recovery');
      submitDeliveryCommand(submit, { kind: 'open_rearm', taskId, effectId: intent.id, at: new Date().toISOString(),
        expectedVersion, ...sourceBinding, branchSha, targetSha: observedTarget });
    }
    try {
      if (await host.readTarget?.(repo.targetBranch) !== targetSha)
        throw new Error('Target branch changed before push');
      checkWrite();
      if (branchSha !== sourceSha) {
        onWriteAttempt();
        await git.pushBranch(repo, sourcePath, sourceSha, branch);
      }
      if (await host.readTarget?.(repo.targetBranch) !== targetSha)
        throw new Error('Target branch changed after push');
      checkWrite();
      onWriteAttempt();
      const change = await host.openChange({ sourceSha, sourceBranch: branch,
        targetBranch: repo.targetBranch, targetSha, title: store.actionApproval({ taskId, action: 'open_pr', sourceSha,
          targetBranch: repo.targetBranch, targetSha, policyVersion })?.changeTitle ?? task.title });
      await verifyOpenChange(host, change, sourceSha, targetSha);
      return { change, approvalId };
    } catch {
      try {
        const found = await findChangeByBranch(branch);
        if (found) {
          await verifyOpenChange(host, found, sourceSha, targetSha);
          return { change: found, approvalId };
        }
      } catch { /* External state remains uncertain. */ }
    }
  }
  async function processNextApproval(): Promise<void> {
    const work = store.claimDeliveryDispatch('external_approval');
    if (!work) return;
    const approval = store.getRecord(work.recordId);
    if (approval?.kind !== 'external_approval' || approval.status !== 'pending')
      throw new Error('Approval work has no matching pending intent');
    const effect = store.getRecord(approval.effectId);
    const request = effect?.kind === 'effect' ? effect.request : undefined;
    const repo = request && repositories[request.repoKey];
    const host = repo && hosts[repo.repoKey];
    const stillAuthorized = () => {
      const task = store.getTask(approval.taskId);
      return Boolean(task && repo && request && task.repoKey === repo.repoKey && writableRepos.has(repo.repoKey) &&
        task.mandate.policyVersion === policyVersion && task.mandate.allowedActions.includes('open_pr') &&
        store.latestDeliveryEffect(task.id, 'open_pr', true)?.id === approval.effectId &&
        store.openPrSource(task.id)?.subjectSha === request.sourceSha &&
        store.hasActionApproval({ taskId: task.id, action: 'open_pr', sourceSha: request.sourceSha,
          targetBranch: request.targetBranch, targetSha: request.targetSha, policyVersion }));
    };
    let status: 'skipped' | 'confirmed' | 'uncertain' = 'skipped';
    if (effect?.kind === 'effect' && effect.action === 'open_pr' && effect.status === 'done' &&
        effect.receipt?.changeId === approval.changeId && request?.sourceSha === approval.subjectSha &&
        request.targetSha === approval.targetSha && request.policyVersion === policyVersion &&
        repo && repo.syncExternalApproval !== false && repo.targetBranch === request.targetBranch &&
        host?.repoKey === repo.repoKey && host.provider === repo.provider && host.approveChange && stillAuthorized()) {
      const change = changeRef.parse({ provider: host.provider, repoKey: repo.repoKey, id: approval.changeId,
        sourceSha: request.sourceSha, targetSha: request.targetSha });
      const authorized = await writableFacts(approval.taskId).then(current => {
        if (current.policyDecision) recordDeliveryFact(submit, { kind: 'policy_evaluated', taskId: approval.taskId, record: current.policyDecision });
        return current.sourceSha === request.sourceSha && current.targetSha === request.targetSha ? current : undefined;
      }, () => undefined);
      const verified = authorized && await verifyOpenChange(host, change, request.sourceSha, request.targetSha)
        .then(() => true, () => false);
      if (authorized && verified && stillAuthorized()) {
        const decision = evaluateDelivery(authorized, 'open_pr');
        recordDeliveryFact(submit, { kind: 'policy_evaluated', taskId: approval.taskId, record: decision.policyRecord });
        if (decision.kind === 'allow') {
          status = 'uncertain';
          try { await host.approveChange(change); status = 'confirmed'; }
          catch { /* The remote approval result is unknown. */ }
        }
      }
    }
    recordDeliveryFact(submit, { kind: 'external_approval_result', approvalId: approval.id, status });
  }
  return {
    async prepare(taskId: string, expectedVersion: number): Promise<Result> {
      requireAutomaticCreation(store.getTask(taskId)?.repoKey ?? '');
      const current = await facts(taskId, 'prepare');
      const { task, repo, sourceBinding, sourceSha, targetSha, changed, diff } = current;
      let decision = evaluateDelivery(current, 'open_pr');
      const requestId = randomUUID();
      let proposedMandate: Task['mandate'] | undefined;
      if (decision.kind === 'needs_scope') {
        const provisional = evaluateStage5Action({ mandate: { ...task.mandate,
          allowedActions: [...new Set(task.mandate.allowedActions).add('open_pr')], maxAutoRisk: 'high' },
          repository: repo, action: 'open_pr', sourceSha, targetSha,
          targetBranch: repo.targetBranch, changedPaths: changed, diff, approvalValid: false });
        if (provisional.kind === 'deny' || provisional.risk === 'unknown') throw new Error(provisional.reason);
        const maxAutoRisk = task.mandate.maxAutoRisk === 'high' || provisional.risk === 'high'
          ? 'high' : task.mandate.maxAutoRisk === 'medium' || provisional.risk === 'medium' ? 'medium' : 'low';
        proposedMandate = { ...task.mandate,
          allowedActions: [...new Set(task.mandate.allowedActions).add('open_pr')], maxAutoRisk,
          authority: { kind: 'human_approval', approvalRef: requestId } };
        decision = evaluateDelivery(current, 'open_pr', undefined, proposedMandate);
        if (decision.kind !== 'deny' && decision.kind !== 'needs_approval')
          throw new Error('Combined delivery approval requires an action approval');
      }
      if (decision.kind === 'deny') {
        if (decision.policyRecord) recordDeliveryFact(submit, { kind: 'policy_evaluated', taskId, record: decision.policyRecord });
        throw new Error(decision.reason);
      }
      if (store.taskVersion(taskId) !== expectedVersion) throw new Error('Task version changed before action preflight');
      if (decision.kind === 'allow') {
        if (decision.policyRecord) recordDeliveryFact(submit, { kind: 'policy_evaluated', taskId, record: decision.policyRecord });
        return { kind: 'ready', sourceSha, targetSha };
      }
      submitDeliveryCommand(submit, { kind: 'approval', policyDecision: decision.policyRecord, taskId, expectedVersion,
        ...sourceBinding, reason: decision.reason, at: new Date().toISOString(),
        request: { kind: 'action', id: requestId, taskId, action: 'open_pr', proposedMandate,
          sourceSha, ...sourceBinding, iteration: task.iteration,
          ...(decision.policy?.approval.ruleIds.length ? { policy: decision.policy.approval } : {}),
          targetBranch: repo.targetBranch, targetSha, policyVersion } });
      return { kind: 'action_request', requestId, sourceSha, targetSha };
    },
    submitOpen,
    async processNextOpen() {
      const claimed = claimOpenDispatch(store);
      if (!claimed) return;
      const { id: effectId, taskId } = claimed.effect;
      let mayHaveWritten = claimed.work.reconcile;
      const reportIncomplete = () => recordDeliveryFact(submit,
        { kind: mayHaveWritten ? 'open_uncertain' : 'open_not_started', taskId, effectId });
      let observed: Awaited<ReturnType<typeof executeClaimedOpen>>;
      try { observed = await executeClaimedOpen(claimed, () => { mayHaveWritten = true; }); }
      catch (error) {
        reportIncomplete();
        throw error;
      }
      if (!observed) {
        reportIncomplete();
        if (!mayHaveWritten) throw new Error('PR/MR execution stopped before any external write');
        return { kind: 'uncertain' as const };
      }
      recordDeliveryFact(submit, { kind: 'open_observed', taskId, effectId, ...observed, at: new Date().toISOString() });
      return { kind: 'opened' as const, changeId: observed.change.id };
    },
    async reconcileOpen(taskId: string, effectId?: string): Promise<'opened' | 'uncertain'> {
      const effect = store.latestDeliveryEffect(taskId, 'open_pr');
      if (effectId && effect?.id !== effectId) throw new Error('PR/MR reconciliation intent has changed');
      if (effect?.status === 'done') return 'opened';
      if (!effect || (effect.status !== 'pending' && effect.status !== 'uncertain') || store.getDeliveryDispatch(effect.id))
        throw new Error('No idle PR/MR intent is available for reconciliation');
      const task = store.getTask(taskId);
      const request = effect.request;
      const repo = task && repositories[task.repoKey];
      const host = repo && hosts[repo.repoKey];
      if (!request?.sourceBranch || !repo || !host?.findChangeByBranch || host.repoKey !== request.repoKey ||
          host.repoKey !== repo.repoKey || host.provider !== repo.provider || request.targetBranch !== repo.targetBranch)
        throw new Error('Stored PR/MR intent cannot be checked with the current code host');
      const found = await host.findChangeByBranch(request.sourceBranch);
      if (!found) return 'uncertain';
      await verifyOpenChange(host, found, request.sourceSha, request.targetSha);
      recordDeliveryFact(submit, { kind: 'open_reconciled', taskId, effectId: effect.id, change: found });
      return 'opened';
    },
    processNextApproval,
    recoverOpenDispatches() {
      for (let work = store.nextDeliveryDispatch('open_pr', 'running'); work; work = store.nextDeliveryDispatch('open_pr', 'running')) {
        const effect = store.getRecord(work.recordId);
        if (effect?.kind !== 'effect') throw new Error('Interrupted open work has no effect');
        recordDeliveryFact(submit, { kind: 'open_uncertain', taskId: effect.taskId, effectId: effect.id });
      }
      for (let work = store.nextDeliveryDispatch('external_approval', 'running'); work;
        work = store.nextDeliveryDispatch('external_approval', 'running'))
        recordDeliveryFact(submit, { kind: 'external_approval_result', approvalId: work.recordId, status: 'uncertain' });
    },
    async status(taskId: string, expectedEffectId?: string) {
      const task = store.getTask(taskId);
      const repo = task && repositories[task.repoKey];
      const host = task && hosts[task.repoKey];
      const effect = store.latestDeliveryEffect(taskId, 'open_pr', true);
      if (!task || !repo || !host || host.repoKey !== repo.repoKey ||
          host.provider !== repo.provider ||
          effect?.kind !== 'effect' || (expectedEffectId !== undefined && effect.id !== expectedEffectId) ||
          !effect.request || !effect.receipt ||
          effect.request.repoKey !== repo.repoKey || effect.request.targetBranch !== repo.targetBranch)
        throw new Error('Code-host change is unavailable');
      const change = changeRef.parse({ provider: repo.provider, repoKey: repo.repoKey,
        id: effect.receipt.changeId, sourceSha: effect.request.sourceSha,
        targetSha: effect.request.targetSha });
      const snapshot = await host.readChange(change);
      if (snapshot.change.provider !== change.provider)
        throw new Error('Change observation belongs to another provider');
      return recordCiObservation(submit, { taskId, effectId: effect.id, iteration: task.iteration,
        policyVersion: task.mandate.policyVersion, snapshot,
      });
    },
    async prepareMerge(taskId: string, expectedVersion: number): Promise<{
      kind: 'scope_request' | 'action_request' | 'manual_ready'; requestId?: string;
      sourceSha: string; targetSha: string; changeId: string }> {
      const ci = await this.status(taskId);
      if (!ci.ready || ci.state !== 'open') throw new Error('Current source, target or change is not ready');
      const current = await facts(taskId);
      const { task, repo, review, sourceSha, targetSha } = current;
      if (!review) throw new Error('Manual merge requires an independent review');
      if (ci.subjectSha !== sourceSha || ci.targetSha !== targetSha)
        throw new Error('Merge target changed during preflight');
      const decision = evaluateDelivery(current, 'merge', ci.changeId);
      if (decision.kind === 'deny') {
        if (decision.policyRecord) recordDeliveryFact(submit, { kind: 'policy_evaluated', taskId, record: decision.policyRecord });
        throw new Error(decision.reason);
      }
      if (store.taskVersion(taskId) !== expectedVersion) throw new Error('Task version changed before merge preflight');
      if (decision.kind === 'allow') {
        submitDeliveryCommand(submit, { kind: 'merge_intent', policyDecision: decision.policyRecord, effectId: randomUUID(), taskId, expectedVersion,
          reviewRecordId: review.id, at: new Date().toISOString(),
          request: { repoKey: repo.repoKey, targetBranch: repo.targetBranch, sourceSha,
            targetSha, changeId: ci.changeId, policyVersion } });
        return { kind: 'manual_ready', sourceSha, targetSha, changeId: ci.changeId };
      }
      const requestId = randomUUID();
      submitDeliveryCommand(submit, { kind: 'approval', policyDecision: decision.policyRecord, taskId, expectedVersion, reviewRecordId: review.id,
        reason: decision.reason, at: new Date().toISOString(), request: decision.kind === 'needs_scope' ? { kind: 'scope_change',
          id: requestId, taskId, iteration: task.iteration, sourceSha, policyVersion,
          proposedMandate: { ...task.mandate,
            allowedActions: [...new Set(task.mandate.allowedActions).add('merge')],
            maxAutoRisk: 'high', authority: { kind: 'human_approval', approvalRef: requestId } } }
        : { kind: 'action', id: requestId, taskId,
          action: 'merge', sourceSha, reviewRecordId: review.id, changeRef: ci.changeId, iteration: task.iteration,
          ...(decision.policy?.approval.ruleIds.length ? { policy: decision.policy.approval } : {}),
          targetBranch: repo.targetBranch, targetSha, policyVersion } });
      return { kind: decision.kind === 'needs_scope' ? 'scope_request' : 'action_request',
        requestId, sourceSha, targetSha, changeId: ci.changeId };
    },
    async observeManualMerge(taskId: string, effectId?: string): Promise<'pending' | 'merged'> {
      const task = store.getTask(taskId);
      const repo = task && repositories[task.repoKey];
      const host = task && hosts[task.repoKey];
      const effect = store.latestDeliveryEffect(taskId, 'merge');
      if (effectId && effect?.id !== effectId) throw new Error('Manual merge observation intent has changed');
      if (!task || !repo || !host || host.repoKey !== repo.repoKey ||
          host.provider !== repo.provider || effect?.kind !== 'effect' ||
          !effect.request?.changeId || effect.request.repoKey !== repo.repoKey ||
          effect.request.targetBranch !== repo.targetBranch)
        throw new Error('Manual merge intent is unavailable');
      if (effect.status === 'done') {
        if (task.state !== 'release_pending') throw new Error('Merge receipt and Task state disagree');
        return 'merged';
      }
      if (!['pending', 'uncertain'].includes(effect.status) || task.state !== 'submitted' ||
          !store.hasActionApproval({ taskId, action: 'merge', sourceSha: effect.request.sourceSha,
            targetBranch: repo.targetBranch, targetSha: effect.request.targetSha,
            changeRef: effect.request.changeId, policyVersion: effect.request.policyVersion }))
        throw new Error('Manual merge approval is stale');
      const snapshot = await host.readChange(changeRef.parse({ provider: repo.provider,
        repoKey: repo.repoKey, id: effect.request.changeId,
        sourceSha: effect.request.sourceSha, targetSha: effect.request.targetSha }));
      if (snapshot.state !== 'merged') return 'pending';
      if (snapshot.change.provider !== repo.provider || snapshot.change.repoKey !== repo.repoKey ||
          snapshot.change.id !== effect.request.changeId ||
          snapshot.sourceSha !== effect.request.sourceSha ||
          snapshot.preMergeTargetSha !== effect.request.targetSha ||
          !snapshot.mergedSha || !/^[a-f0-9]{40}$/.test(snapshot.mergedSha))
        throw new Error('Merged commit does not prove the approved source and target');
      recordDeliveryFact(submit, { kind: 'merge_observed', taskId, effectId: effect.id, snapshot });
      return 'merged';
    },
  };
}
