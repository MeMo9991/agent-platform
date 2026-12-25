import { createInput } from '../src/event/message.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStore } from '../src/storage/sqlite/store.js';
import { approvalRequest } from '../src/interaction/model.js';
import { recordApproval } from '../src/authorization/human-approval.js';
import { createStage5OpenChange } from '../src/authorization/stage5-open-change.js';
import { createDeliveryRuntime } from '../src/authorization/delivery-runtime.js';
import { gitDelivery } from '../src/repository-ci/providers/git-delivery.js';
import { createDeliveryRequests, deliveryScheduleIntervalMs, scheduledApprovalEligible } from '../src/authorization/scheduled-delivery.js';
import { createKernelCoordinator } from './kernel-fixture.js';
import { claimOpenDispatch, deliveryFactKind, submitDeliveryCommand } from '../src/agent/kernel/delivery-input.js';

import { startLocalApi } from '../src/api/local.js';
import type { CodeHost } from '../src/repository-ci/model.js';

test('scheduled delivery is independent of source and skips rejected or started effects', async () => {
  const store = new SqliteStore(':memory:', { scheduled: [] });
  try {
    const at = new Date().toISOString();
    const sourceSha = 'a'.repeat(40);
    store.registerSource('scheduled', 'devops-defect', 'fixture', true);
    const { eventId } = store.accept({ sourceId: 'scheduled', externalId: '1', revision: '1', kind: 'bug',
      title: 'Defect', body: 'Repair', attachments: [], metaData: {} });
    const mandate = { sourceEventId: eventId, repoKey: 'repo', goal: 'Repair',
      allowedActions: ['investigate'] as ['investigate'], maxAutoRisk: 'low' as const,
      policyVersion: 'v1', authority: { kind: 'trusted_rule' as const, ruleRef: 'fixture' } };
    const actor = { kind: 'human' as const, id: 'owner' };
    store.saveTask({ id: 'task', repoKey: 'repo', title: 'Defect', scope: 'Repair',
      mandate, baseRef: 'b'.repeat(40), state: 'waiting_human', iteration: 1, priority: 0, createdAt: at, updatedAt: at });
    store.saveApprovalRequest({ kind: 'scope_change', id: 'edit-approval', taskId: 'task', iteration: 1,
      sourceSha: 'b'.repeat(40), policyVersion: 'v1', proposedMandate: { ...mandate,
        allowedActions: ['investigate', 'edit'], maxAutoRisk: 'high',
        authority: { kind: 'human_approval', approvalRef: 'edit-approval' } } });
    recordApproval(store, { requestId: 'edit-approval', decision: 'approve', actor, at, idempotencyKey: 'approve-edit' });
    assert.equal(store.getTask('task')?.state, 'waiting_human');
    store.saveRecord({ id: 'review', taskId: 'task', runId: 'review-run', kind: 'review',
      iteration: 1, subjectSha: sourceSha, verdict: 'pass', findings: [], at });
    const candidate = store.deliveryCandidates()[0]!;
    const eligible = () => scheduledApprovalEligible(store, candidate);
    const version = Number(store.db.prepare("SELECT version FROM task WHERE id='task'").get()?.version);
    assert.equal(eligible(), true);
    const calls: string[] = [];
    const delivery = {
      async prepare(taskId: string, expectedVersion: number) {
        assert.equal(taskId, 'task'); assert.equal(expectedVersion, version);
        calls.push('prepare'); return { kind: 'ready' as const, sourceSha, targetSha: sourceSha };
      },
      async submitOpen(_taskId: string, _version: number, retry?: boolean) {
        assert.equal(retry, false);
        calls.push('submit'); return { kind: 'queued' as const };
      },
      async status(): Promise<never> { throw new Error('No open effect'); },
      async reconcileOpen(): Promise<never> { throw new Error('No reconciliation expected'); },
      async prepareMerge(): Promise<never> { throw new Error('No merge preflight'); },
      async observeManualMerge(): Promise<never> { throw new Error('No merge effect'); },
    };
    const onError = (_taskId: string, error: unknown) => { throw error; };
    const writable = new Set<string>();
    let autoPrEnabled = false;
    const coordinator = createKernelCoordinator(store, {}, 'v1', 'fixture', 'qoder', ['repo']);
    const requests = createDeliveryRequests(store, coordinator.submitInput, delivery,
      { autoPrEnabled: () => autoPrEnabled, readableRepos: () => writable, writableRepos: writable }, onError);
    coordinator.registerInputGroup(requests.handlers);
    requests.schedule(at);
    coordinator.processPending();
    assert.equal(await requests.processNext(), false);
    assert.deepEqual(calls, []);
    writable.add('repo');
    requests.schedule(new Date(Date.parse(at) - 2 * deliveryScheduleIntervalMs).toISOString());
    coordinator.processPending();
    assert.equal(await requests.processNext(), false);
    assert.throws(() => requests.requestDelivery('task', version, 'prepare', 'owner'), /disabled.*manually/);
    assert.throws(() => requests.requestDelivery('task', version, 'open', 'owner'), /unavailable for delivery/);
    assert.deepEqual(calls, []);
    autoPrEnabled = true;
    const slotStart = Math.floor(Date.parse(at) / deliveryScheduleIntervalMs) * deliveryScheduleIntervalMs + deliveryScheduleIntervalMs;
    const scheduledAt = new Date(slotStart).toISOString();
    assert.throws(() => coordinator.submitInput(createInput('delivery_scheduled', { scheduledAt }, 'test')),
      /must be queued/);
    requests.schedule(new Date(slotStart + 1).toISOString());
    requests.schedule(scheduledAt);
    assert.deepEqual(calls, []);
    assert.equal(coordinator.processPending(), 1);
    assert.deepEqual(calls, []);
    assert.equal(await requests.processNext(), true);
    assert.equal(await requests.processNext(), false);
    assert.deepEqual(calls, ['prepare', 'submit']);
    store.enqueueDeliveryWork({ id: 'disabled-pending', taskId: 'task', expectedVersion: version, operation: 'scheduled_open' });
    autoPrEnabled = false;
    await assert.rejects(requests.processNext(), /disabled.*manually/);
    assert.deepEqual(calls, ['prepare', 'submit']);
    autoPrEnabled = true;
    requests.schedule(new Date(Date.parse(scheduledAt) + 30_000).toISOString());
    coordinator.processPending();
    const interrupted = store.claimDeliveryWork()!;
    store.enqueueInput(createInput('delivery_work_result', { workId: interrupted.id, result: 'ready' }, 'test'));
    requests.recover();
    assert.equal(await requests.processNext(), false);
    coordinator.processPending();
    assert.equal(store.latestDeliveryWork('task')?.status, 'done');
    coordinator.submitInput(createInput('delivery_work_result', { workId: interrupted.id, result: 'ready' }, 'test'));
    assert.throws(() => coordinator.submitInput(createInput('delivery_work_result', { workId: interrupted.id, result: 'failed' }, 'test')),
      /different result/);
    assert.equal(store.latestDeliveryWork('task')?.result, 'ready');
    assert.deepEqual(calls, ['prepare', 'submit']);

    store.saveRecord({ id: 'scope', taskId: 'task', kind: 'approval_request', status: 'approved',
      request: { kind: 'scope_change', sourceSha }, at });
    assert.equal(eligible(), true);
    const request = { kind: 'action', action: 'open_pr', reviewRecordId: 'review', sourceSha };
    store.saveRecord({ id: 'action', taskId: 'task', kind: 'approval_request', status: 'approved',
      request, at });
    assert.equal(eligible(), true);
    store.saveRecord({ id: 'rejected-action', taskId: 'task', kind: 'approval_request', status: 'rejected', request, at });
    assert.equal(eligible(), false);
    store.saveRecord({ id: 'later-approved', taskId: 'task', kind: 'approval_request', status: 'approved', request, at });
    assert.equal(eligible(), true);
    const repo = { repoKey: 'repo', provider: 'gitlab', hostUrl: 'https://gitlab.example', projectRef: 'team/repo',
      targetBranch: 'main', credentialsRef: 'env:TEST_TOKEN', localChecks: [],
      autoPr: { enabled: true } };
    const deliveryKernel = createKernelCoordinator(store, {}, 'v1', 'fixture', 'qoder', ['repo']);
    const runtime = createDeliveryRuntime({ store, kernel: deliveryKernel, repositories: { repo }, hosts: {},
      workspace: { async prepare() { throw new Error('No clone expected'); }, async verifyAfterChecks() {} },
      git: gitDelivery, policyVersion: 'v1', writableRepos: writable, reposWithCredentials: () => [] });
    runtime.schedule(new Date(slotStart + 2 * deliveryScheduleIntervalMs).toISOString());
    deliveryKernel.processPending();
    assert.equal(store.claimDeliveryWork()?.operation, 'scheduled_open');
    store.saveRecord({ id: 'effect', taskId: 'task', kind: 'effect', action: 'open_pr',
      idempotencyKey: 'create-mr', status: 'pending', subjectSha: sourceSha, at });
    assert.equal(eligible(), false);
    store.settleEffect('effect', 'uncertain');
    assert.equal(eligible(), false);
  } finally { store.close(); }
});

test('scheduled observation keeps running with read access and external writes disabled', async () => {
  const store = new SqliteStore(':memory:');
  try {
    const at = new Date().toISOString();
    const sha = 'a'.repeat(40);
    store.saveTask({ id: 'task', repoKey: 'repo', title: 'Change', scope: 'Change', state: 'waiting_human',
      iteration: 1, priority: 0, createdAt: at, updatedAt: at,
      mandate: { sourceEventId: 'source', repoKey: 'repo', goal: 'Change', allowedActions: ['investigate'],
        maxAutoRisk: 'low', policyVersion: 'v1', authority: { kind: 'trusted_rule', ruleRef: 'fixture' } } });
    store.saveRecord({ id: 'open', taskId: 'task', kind: 'effect', action: 'open_pr', idempotencyKey: 'open',
      status: 'done', subjectSha: sha, at });
    const coordinator = createKernelCoordinator(store, {}, 'v1', 'fixture', 'qoder', ['repo']);
    const readableRepos = new Set<string>();
    const observed: string[] = [];
    const unexpected = async (): Promise<never> => { throw new Error('Only read-only status is expected'); };
    const requests = createDeliveryRequests(store, coordinator.submitInput, {
      async status(taskId) { observed.push(taskId); return { subjectSha: sha, targetSha: sha, changeId: '1',
        state: 'open', gate: 'ready', ready: true }; },
      prepare: unexpected, submitOpen: unexpected, reconcileOpen: unexpected, prepareMerge: unexpected, observeManualMerge: unexpected,
    }, { autoPrEnabled: () => true, readableRepos: () => readableRepos, writableRepos: new Set() },
    (_taskId, error) => { throw error; });
    coordinator.registerInputGroup(requests.handlers);
    requests.schedule(at);
    coordinator.processPending();
    assert.equal(await requests.processNext(), false);

    readableRepos.add('repo');
    requests.schedule(new Date(Date.parse(at) + 30_000).toISOString());
    coordinator.processPending();
    assert.equal(await requests.processNext(), true);
    assert.equal(await requests.processNext(), false);
    assert.deepEqual(observed, ['task']);
  } finally { store.close(); }
});

for (const mode of ['initial', 'terminal reopen', 'paused correction', 'no-change follow-up', 'reverified follow-up', 'manual version check']) test(`opening a change after ${mode} requests approval for the reviewed SHA and rechecks the target`, async () => {
  const manualReopen = mode === 'terminal reopen';
  const correction = mode === 'paused correction';
  const followup = mode === 'no-change follow-up';
  const reverified = mode === 'reverified follow-up';
  const continued = mode === 'manual version check';
  const iteration = mode === 'initial' ? 1 : 2;
  const directory = mkdtempSync(join(tmpdir(), 'stage5-open-change-'));
  const database = join(directory, 'delivery.sqlite');
  let store = new SqliteStore(database);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: directory, encoding: 'utf8' }).trim();
  const at = new Date().toISOString();
  const target = 'b'.repeat(40);
  try {
    git('init', '-q');
    git('config', 'user.email', 'test@example.test');
    git('config', 'user.name', 'Test');
    writeFileSync(join(directory, 'feature.ts'), 'base\n');
    git('add', 'feature.ts'); git('commit', '-qm', 'base');
    const baseSha = git('rev-parse', 'HEAD');
    if (followup) {
      writeFileSync(join(directory, 'earlier.ts'), 'earlier change\n');
      git('add', 'earlier.ts'); git('commit', '-qm', 'earlier change');
    }
    const previousSha = git('rev-parse', 'HEAD');
    writeFileSync(join(directory, 'feature.ts'), 'changed\n');
    git('add', 'feature.ts'); git('commit', '-qm', 'change');
    const sourceSha = git('rev-parse', 'HEAD');
    store.saveTask({ id: 'task', repoKey: 'repo', title: 'Fix', scope: 'Fix',
      state: continued ? 'blocked' : followup ? 'paused' : 'submitting_pr',
      iteration: followup || continued ? iteration + 1 : iteration,
      priority: 0, baseRef: followup || reverified || continued ? sourceSha : baseSha, createdAt: at, updatedAt: at,
      mandate: { sourceEventId: 'event', repoKey: 'repo', goal: 'Fix', allowedActions: ['investigate'],
        maxAutoRisk: 'low', policyVersion: 'v1', authority: { kind: 'trusted_rule', ruleRef: 'fixture' } } });
    const current = store.getTask('task')!;
    const approved = { ...current, mandate: { ...current.mandate,
      allowedActions: followup || continued ? ['investigate'] as const : ['investigate', 'edit'] as const, maxAutoRisk: 'low' as const,
      authority: { kind: 'human_approval' as const, approvalRef: 'scope' } } };
    store.db.prepare('UPDATE task SET mandate=?,payload_json=? WHERE id=?')
      .run(JSON.stringify(approved.mandate), JSON.stringify(approved), 'task');
    if (manualReopen) store.saveRecord({ id: 'manual-cycle', taskId: 'task', eventId: 'feedback-event', kind: 'manual_reopen',
      previousIteration: 1, nextIteration: 2, previousState: 'closed', expectedVersion: 1,
      idempotencyKey: 'manual-cycle', actor: { kind: 'human', id: 'owner' }, reason: 'Regression', at });
    for (const stage of continued ? ['develop', 'verify', 'functional_verify'] as const : ['develop', 'verify', 'review'] as const) store.saveRun({ id: stage,
      taskId: 'task', iteration: reverified && stage === 'develop' ? iteration - 1 : iteration, stage, status: 'succeeded', priority: 0, attempt: 0,
      commitSha: sourceSha, workspaceRef: directory, agentKind: 'qoder', createdAt: at });
    if (followup || continued) {
      if (followup) store.saveRecord({ id: 'earlier-development', taskId: 'task', runId: 'earlier-develop', kind: 'development',
        baseSha, commitSha: previousSha, diffRef: 'earlier', postCheckVerified: true, at: '2020-01-01T00:00:00.000Z' });
      store.saveRecord({ id: 'confirmation', taskId: 'task', eventId: 'confirmation-event', kind: 'manual_reopen',
        previousIteration: iteration, nextIteration: iteration + 1, previousState: 'paused', sourceRunId: 'develop',
        expectedVersion: 1, idempotencyKey: 'confirmation', actor: { kind: 'human', id: 'owner' }, reason: 'Confirm coverage', at });
      store.saveRun({ id: 'investigate', taskId: 'task', iteration: iteration + 1, stage: 'investigate',
        status: 'succeeded', priority: 0, attempt: 0, commitSha: sourceSha, investigationVerdict: 'no_change_required', createdAt: at });
    }
    store.saveRecord({ id: 'development', taskId: 'task', runId: 'develop', kind: 'development',
      baseSha: previousSha, commitSha: sourceSha, diffRef: 'fixture', postCheckVerified: true, at });
    store.saveRecord({ id: 'check', taskId: 'task', runId: 'verify', kind: 'check', subjectSha: sourceSha,
      command: 'npm', args: ['test'], timeoutMs: 1000, startedAt: at, endedAt: at,
      result: 'passed', exitCode: 0, logRef: 'fixture', terminationConfirmed: true, at });
    if (continued) {
      store.saveRecord({ id: 'functional-result', taskId: 'task', runId: 'functional_verify',
        kind: 'functional_verification', subjectSha: sourceSha, verdict: 'unverifiable', reason: 'Requires manual acceptance', at });
      store.saveRun({ id: 'retry-verify', taskId: 'task', iteration: iteration + 1, stage: 'verify',
        status: 'paused', priority: 0, attempt: 1, commitSha: sourceSha, createdAt: at });
      store.saveRun({ id: 'unused-review', taskId: 'task', iteration: iteration + 1, stage: 'review',
        status: 'cancelled', priority: 0, attempt: 0, commitSha: sourceSha, createdAt: at });
    } else store.saveRecord({ id: 'review-record', taskId: 'task', runId: 'review', kind: 'review',
      iteration, subjectSha: sourceSha, verdict: 'pass', findings: [], at });
    const repo = { repoKey: 'repo', provider: 'github' as const, hostUrl: 'https://github.com',
      projectRef: 'team/repo', targetBranch: 'main',
      credentialsRef: 'env:TEST_TOKEN', localChecks: [], autoPr: { enabled: true }, sensitivePaths: ['private/'] };
    let currentTarget = target;
    let existingChange: Awaited<ReturnType<NonNullable<CodeHost['findChangeByBranch']>>>;
    let pushedSha: string | undefined;
    let failCreate = false;
    let snapshotSource = sourceSha;
    let observedAt: string | undefined;
    let hostReads = 0;
    const approvalIntents: unknown[] = [];
    const host: CodeHost = { repoKey: 'repo', provider: 'github',
      async readTarget() { return currentTarget; },

      async findChangeByBranch(branch) {
        if (manualReopen && branch === 'agent-platform/task')
          return { provider: 'github', repoKey: 'repo', id: 'old-merged', sourceSha: 'd'.repeat(40), targetSha: target };
        return existingChange;
      },
      async readBranch() { return pushedSha; },
      async approveChange() {
        approvalIntents.push(store.db.prepare("SELECT subject_sha FROM task_record WHERE kind='external_approval' AND status='pending'").get()?.subject_sha);
        throw new Error('External approval timed out');
      },
      async openChange() { if (failCreate) throw new Error('Timeout after create request');
        existingChange = { provider: 'github', repoKey: 'repo', id: '42',
        sourceSha, targetSha: currentTarget }; return existingChange; },
      async readChange(change) { hostReads++; return { change: { ...change, sourceSha: snapshotSource, targetSha: currentTarget },
        state: 'open', sourceSha: snapshotSource, targetSha: currentTarget, gate: 'ready',
        observedAt: observedAt ?? new Date().toISOString() }; },
      async merge() { throw new Error('No merge expected'); } };
    let pushes = 0;
    const writableRepos = new Set(['other-repo']);
    const createCoordinator = () => createKernelCoordinator(store, {}, 'v1', 'fixture', 'qoder', ['repo'], {},
      repoKey => writableRepos.has(repoKey));
    let coordinator = createCoordinator();
    const workspace = { async prepare() { throw new Error('No clone expected'); }, async verifyAfterChecks() {} };
    let targetDiffValid = false;
    const deliveryGit = { ...gitDelivery, async readDiff(cwd, base, source) {
      const result = await gitDelivery.readDiff(cwd, base, source);
      if (followup) assert.deepEqual(result.changed, ['earlier.ts', 'feature.ts']);
      return result;
    }, async verifyTargetDiff(_repo, cwd, reviewedBase, reviewedSource, targetHead) {
      assert.equal(cwd, directory);
      assert.equal(reviewedBase, baseSha);
      assert.equal(reviewedSource, sourceSha);
      assert.equal(targetHead, currentTarget);
      if (!targetDiffValid) throw new Error('PR/MR merge base differs from the reviewed base');
    }, async pushBranch(_repo, _cwd, _sha, _branch, previousSha) {
      pushes++; pushedSha = sourceSha;
      if (correction) {
        assert.equal(previousSha, baseSha);
        snapshotSource = sourceSha;
        existingChange = { ...existingChange!, sourceSha };
      }
    } };
    const createService = () => createStage5OpenChange(store, coordinator.submitInput, { repo }, { repo: host },
      workspace, 'v1', deliveryGit, writableRepos);
    const createRuntime = () => createDeliveryRuntime({ store, kernel: coordinator, repositories: { repo }, hosts: { repo: host },
      workspace, git: deliveryGit, policyVersion: 'v1', writableRepos, reposWithCredentials: () => ['repo'] });
    let service = createService();
    const version = () => Number(store.db.prepare('SELECT version FROM task WHERE id=?').get('task')?.version);
    if (continued) {
      assert.equal(store.openPrSource('task')?.developmentRecordId, 'development');
      assert.equal(store.canPrepareManualPr('task'), true);
      assert.equal(store.activeTaskRun('task'), undefined);
      store.saveTransition('task', 'waiting_human', 'Awaiting functional review', at,
        'functional-wait', { kind: 'system', id: 'fixture' });
      store.saveApprovalRequest({ kind: 'functional_review', id: 'previous-functional-review', taskId: 'task',
        runId: 'functional_verify', iteration: iteration + 1, sourceSha, policyVersion: 'v1', reason: 'Prior review path' });
    }
    await assert.rejects(service.prepare('task', version()), /merge base differs from the reviewed base/);
    assert.equal(store.latestDeliveryEffect('task', 'open_pr'), undefined);
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM task_record WHERE kind='approval_request' AND status='open'").get()?.n, continued ? 1 : 0);
    assert.equal(pushes, 0);
    targetDiffValid = true;
    const requests = createRuntime();
    let requestId: string;
    if (followup || continued) {
      if (followup) {
        const investigated = store.getRun('investigate')!;
        store.replaceRun({ ...investigated, investigationVerdict: 'change_required' }, 'succeeded');
        assert.throws(() => requests.requestDelivery('task', version(), 'prepare', 'owner'), /unavailable for delivery/);
        store.replaceRun(investigated, 'succeeded');
      }
      assert.equal(store.canPrepareManualPr('task'), true);
      assert.throws(() => requests.requestDelivery('task', version(), 'open', 'owner'), /unavailable for delivery/);
      const api = await startLocalApi(store, coordinator, { actorId: 'owner', dashboard: { actorId: 'owner',
        repoKeys: ['repo'], imageDirectory: directory, attachmentReaders: {}, requestDelivery: requests.requestDelivery } });
      try {
        const url = `http://127.0.0.1:${api.port}/api/tasks/task`;
        assert.equal((await (await fetch(url)).json()).manualPrApprovalAvailable, true);
        const result = await fetch(`${url}/open-change/prepare`, { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ expectedVersion: version() }) });
        assert.equal(result.status, 202);
        await requests.tick();
      } finally { await api.stop(); }
      requestId = String(store.db.prepare("SELECT id FROM task_record WHERE kind='approval_request' AND status='open'").get()?.id);
      assert.equal(pushes, 0);
    } else {
      const request = await service.prepare('task', version());
      assert.equal(request.kind, 'action_request');
      requestId = request.requestId!;
    }
    const combined = store.getRecord(requestId);
    assert.ok(combined?.kind === 'approval_request');
    const prRequest = approvalRequest.parse(combined.request);
    assert.ok(prRequest.kind === 'action');
    assert.equal(store.getTask('task')?.mandate.allowedActions.includes('open_pr'), false);
    assert.equal(prRequest.sourceSha, sourceSha);
    assert.equal(prRequest.targetSha, target);
    assert.equal(prRequest.iteration, followup || continued ? iteration + 1 : iteration);
    if (continued) {
      assert.equal(prRequest.developmentRecordId, 'development');
      assert.equal(prRequest.reviewRecordId, undefined);
      assert.equal(store.getRecord('previous-functional-review')?.status, 'invalidated');
      assert.equal(store.activeTaskRun('task'), undefined);
      assert.equal(store.latestReview('task'), undefined);
    }
    assert.equal(store.getTask('task')?.state, 'waiting_human');
    if (continued) writableRepos.add(repo.repoKey);
    const approvePr = { kind: 'human_response' as const, response: { kind: 'approval_decision' as const,
      value: { requestId, decision: 'approve' as const, actor: { kind: 'human' as const, id: 'owner' },
        at, idempotencyKey: 'approve', changeTitle: 'Combined delivery approval' } } };
    await coordinator.onSignal(approvePr);
    if (continued) {
      await coordinator.onSignal(approvePr);
      assert.equal(store.db.prepare(`SELECT count(*) AS n FROM delivery_work WHERE task_id='task'
        AND operation='open' AND status='queued' AND expected_version=?`).get(version())?.n, 1);
      assert.equal(pushes, 0);
      await requests.tick();
      assert.equal(store.latestDeliveryEffect('task', 'open_pr')?.receipt?.changeId, '42');
      assert.equal(store.getTask('task')?.state, 'submitted');
      assert.equal(pushes, 1);
      assert.equal(store.getTask('task')?.mandate.allowedActions.includes('merge'), false);
      await assert.rejects(service.prepareMerge('task', version()), /not ready|review/);
      return;
    }
    assert.equal(store.getTask('task')?.mandate.allowedActions.includes('open_pr'), true);
    assert.equal(store.getTask('task')?.mandate.allowedActions.includes('merge'), false);
    assert.equal((await service.prepare('task', version())).kind, 'ready', 'One approval covers scope and submission');
    assert.equal(store.actionApproval({ taskId: 'task', action: 'open_pr', sourceSha, targetBranch: 'main',
      targetSha: target, policyVersion: 'v1' })?.changeTitle, 'Combined delivery approval');
    repo.sensitivePaths = ['protected/'];
    const rebound = await service.prepare('task', version());
    assert.equal(rebound.kind, 'action_request', 'Repository policy changes require a fresh bound approval');
    await coordinator.onSignal({ kind: 'human_response', response: { kind: 'approval_decision',
      value: { requestId: rebound.requestId!, decision: 'approve', actor: { kind: 'human', id: 'owner' },
        at, idempotencyKey: 'approve-rebound' } } });
    assert.equal((await service.prepare('task', version())).kind, 'ready');
    await assert.rejects(service.submitOpen('task', version()), /writes are not enabled for this repository/);
    assert.equal(pushes, 0);
    assert.equal(existingChange, undefined);
    assert.deepEqual(approvalIntents, []);
    assert.equal(store.latestDeliveryEffect('task', 'open_pr'), undefined);
    writableRepos.add(repo.repoKey);
    const createRequests = () => {
      const requests = createDeliveryRequests(store, coordinator.submitInput, service,
        { autoPrEnabled: () => true, readableRepos: () => writableRepos, writableRepos },
        (_taskId, error) => { throw error; });
      coordinator.registerInputGroup(requests.handlers);
      return requests;
    };
    const api = await startLocalApi(store, coordinator, { actorId: 'owner', dashboard: { actorId: 'owner', repoKeys: ['repo'], imageDirectory: directory, attachmentReaders: {},
        requestDelivery: requests.requestDelivery, writableRepoKeys: ['repo'] } });
    try {
      const taskUrl = `http://127.0.0.1:${api.port}/api/tasks/task`;
      const headers = { 'content-type': 'application/json' };
      const [response, repeated] = await Promise.all([
        fetch(`${taskUrl}/open-change/execute`, { headers, method: 'POST',
          body: JSON.stringify({ expectedVersion: version() }) }),
        Promise.resolve(requests.requestDelivery('task', version(), 'open', 'owner')),
      ]);
      assert.equal(response.status, 202);
      assert.deepEqual(await response.json(), { kind: 'queued', requestId: repeated });
      assert.equal(store.latestDeliveryEffect('task', 'open_pr'), undefined);
      const detail = await (await fetch(taskUrl, { headers })).json();
      assert.equal(detail.deliveryWork.status, 'queued');
      const ci = await (await fetch(`${taskUrl}/code-host/status`, { headers })).json();
      assert.equal(ci.state, 'unknown');
      assert.equal(ci.observedAt, null);
    } finally { await api.stop(); }
    assert.equal(pushes, 0);
    assert.equal(existingChange, undefined);
    if (manualReopen) store.saveRecord({ id: 'legacy-failed-open', taskId: 'task', kind: 'effect', action: 'open_pr',
      idempotencyKey: 'legacy-failed-open', status: 'failed', subjectSha: sourceSha, at,
      request: { repoKey: 'repo', sourceBranch: 'agent-platform/task', sourceSha, targetSha: currentTarget,
        targetBranch: 'main', policyVersion: 'v1' } });
    assert.equal(store.claimDeliveryWork()?.operation, 'open');
    store.close();
    store = new SqliteStore(database);
    coordinator = createCoordinator();
    service = createService();
    const recoveredRequests = createRequests();
    recoveredRequests.recover();
    assert.equal(await recoveredRequests.processNext(), true);
    const queuedEffect = store.latestDeliveryEffect('task', 'open_pr')!;
    assert.equal(store.db.prepare("SELECT kind FROM kernel_inbox WHERE kind='delivery_command' AND status='done' LIMIT 1").get()?.kind,
      'delivery_command');
    assert.equal(queuedEffect.receipt, undefined);
    assert.equal(store.getTask('task')?.state, 'submitting_pr');
    assert.equal(store.getDeliveryDispatch(queuedEffect.id)?.status, 'queued');
    assert.equal(store.db.prepare(`SELECT json_type(payload_json,'$.dispatch') AS dispatch
      FROM task_record WHERE id=?`).get(queuedEffect.id)?.dispatch, null);
    assert.equal(pushes, 0);
    store.close();
    store = new SqliteStore(database);
    coordinator = createCoordinator();
    service = createService();
    service.recoverOpenDispatches();
    if (correction) {
      store.saveRun({ id: 'prior-dev', taskId: 'task', iteration: 1, stage: 'develop', status: 'succeeded',
        commitSha: baseSha, workspaceRef: directory, priority: 0, attempt: 1, createdAt: at });
      store.saveRecord({ id: 'correction', taskId: 'task', eventId: 'feedback', kind: 'manual_reopen',
        previousIteration: 1, nextIteration: 2, previousState: 'paused', sourceRunId: 'prior-dev', expectedVersion: 1,
        idempotencyKey: 'correction', actor: { kind: 'human', id: 'owner' }, reason: 'Adjust', at });
      store.saveRecord({ id: 'original-open', taskId: 'task', kind: 'effect', action: 'open_pr',
        status: 'done', idempotencyKey: 'original-open', subjectSha: baseSha, at: '2020-01-01T00:00:00.000Z',
        request: { repoKey: 'repo', sourceBranch: 'agent-platform/task', targetBranch: 'main', sourceSha: baseSha,
          targetSha: currentTarget, policyVersion: 'v1' }, receipt: { changeId: 'original', observedSourceSha: baseSha,
          observedTargetSha: currentTarget, merged: false } });
      snapshotSource = pushedSha = baseSha;
      existingChange = { provider: 'github', repoKey: 'repo', id: 'original', sourceSha: baseSha, targetSha: currentTarget };
      assert.deepEqual(await service.processNextOpen(), { kind: 'opened', changeId: 'original' });
      assert.equal(pushes, 1);
      assert.equal(store.latestDeliveryEffect('task', 'open_pr', true)?.receipt?.observedSourceSha, sourceSha);
      return;
    }
    const [opened, inFlight] = await Promise.all([service.processNextOpen(), service.processNextOpen()]);
    assert.deepEqual(opened, { kind: 'opened', changeId: '42' });
    assert.equal(store.getTask('task')?.state, 'submitted');
    const submittedVersion = version();
    assert.equal(queuedEffect.request?.sourceBranch, manualReopen ? 'agent-platform/task-reopen-manual-cycle' : 'agent-platform/task');
    assert.equal(store.db.prepare("SELECT kind FROM kernel_inbox ORDER BY rowid DESC LIMIT 1").get()?.kind, deliveryFactKind);
    assert.equal(inFlight, undefined);
    assert.deepEqual(await service.submitOpen('task', version()), { kind: 'opened', changeId: '42' });
    assert.equal(store.taskVersion('task'), submittedVersion, 'Receipt replay does not repeat the state transition');
    assert.equal(pushes, 1);
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM task_record WHERE kind='effect'").get()?.n, manualReopen ? 2 : 1);
    const approval = store.db.prepare("SELECT id,status FROM task_record WHERE kind='external_approval'").get()!;
    assert.equal(approval.status, 'pending');
    assert.equal(store.getDeliveryDispatch(queuedEffect.id), undefined);
    assert.equal(store.getDeliveryDispatch(String(approval.id))?.status, 'queued');
    assert.deepEqual(approvalIntents, []);
    store.close();
    store = new SqliteStore(database);
    coordinator = createCoordinator();
    service = createService();
    const approvalRuntime = createRuntime();
    approvalRuntime.recover();
    assert.equal(store.getDeliveryDispatch(String(approval.id))?.status, 'queued');
    await approvalRuntime.tick();
    await service.processNextApproval();
    const approvalResult = store.getRecord(String(approval.id));
    assert.equal(approvalResult?.kind === 'external_approval' && approvalResult.status, 'uncertain');
    assert.equal(store.getDeliveryDispatch(String(approval.id)), undefined);
    assert.deepEqual(approvalIntents, [sourceSha]);
    const firstObservation = Date.now() - 1000;
    observedAt = new Date(firstObservation).toISOString();
    const settleCi = store.settleKernelInput.bind(store);
    store.settleKernelInput = () => { throw new Error('CI receipt interrupted'); };
    await assert.rejects(service.status('task'), /CI receipt interrupted/);
    assert.equal(store.latestCi('task'), undefined);
    store.settleKernelInput = settleCi;
    assert.equal(coordinator.processPending(), 1);
    assert.equal(store.latestCi('task')?.ready, true);
    observedAt = new Date(firstObservation + 500).toISOString();
    assert.equal((await service.status('task')).ready, true);
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM task_record WHERE kind='ci'").get()?.n, 1);
    observedAt = new Date(firstObservation + 250).toISOString();
    await assert.rejects(service.status('task'), /older than the latest snapshot/);
    assert.equal(store.latestCi('task')?.ready, true);
    const ciApi = await startLocalApi(store, coordinator, { actorId: 'owner', dashboard: { actorId: 'owner', repoKeys: ['repo'], imageDirectory: directory, attachmentReaders: {},
        requestDelivery: approvalRuntime.requestDelivery } });
    try {
      const taskUrl = `http://127.0.0.1:${ciApi.port}/api/tasks/task`;
      const headers = { 'content-type': 'application/json' };
      const inbox = await (await fetch(`http://127.0.0.1:${ciApi.port}/api/inbox`)).json();
      assert.equal(inbox.completed.find((task: { id: string }) => task.id === 'task')?.state, 'submitted');
      const readsBefore = hostReads;
      const lastObservation = store.latestCi('task')!.at;
      observedAt = new Date(firstObservation + 750).toISOString();
      const cached = await (await fetch(`${taskUrl}/code-host/status`, { headers })).json();
      assert.equal(cached.observedAt, lastObservation);
      assert.equal(cached.ready, true);
      const refresh = (expectedVersion: number) => fetch(`${taskUrl}/code-host/refresh`,
        { headers, method: 'POST', body: JSON.stringify({ expectedVersion }) });
      assert.equal((await refresh(version() + 1)).status, 409);
      const response = await refresh(version());
      assert.equal(response.status, 202);
      const accepted = await response.json();
      assert.deepEqual(await (await refresh(version())).json(), accepted);
      assert.equal(hostReads, readsBefore);
      assert.equal(store.latestCi('task')?.at, lastObservation);
      await approvalRuntime.tick();
      assert.equal(hostReads, readsBefore + 1);
      const detail = await (await fetch(taskUrl, { headers })).json();
      assert.equal(detail.ciWork.id, accepted.requestId);
      assert.equal(detail.ciWork.status, 'done');
      assert.equal(detail.ciStatus.observedAt, observedAt);
      assert.equal(hostReads, readsBefore + 1);
    } finally { await ciApi.stop(); }
    observedAt = undefined;
    assert.equal((await service.status('task')).ready, true);
    const mergeScope = await service.prepareMerge('task', version());
    assert.equal(mergeScope.kind, 'scope_request');
    await coordinator.onSignal({ kind: 'human_response', response: { kind: 'approval_decision',
      value: { requestId: mergeScope.requestId!, decision: 'approve', actor: { kind: 'human', id: 'owner' },
        at, idempotencyKey: 'merge-scope' } } });
    const mergeAction = await service.prepareMerge('task', version());
    assert.equal(mergeAction.kind, 'action_request');
    await coordinator.onSignal({ kind: 'human_response', response: { kind: 'approval_decision',
      value: { requestId: mergeAction.requestId!, decision: 'approve', actor: { kind: 'human', id: 'owner' },
        at, idempotencyKey: 'merge-action' } } });
    assert.equal((await service.prepareMerge('task', version())).kind, 'manual_ready');
    currentTarget = 'c'.repeat(40);
    assert.equal(store.latestCi('task')?.ready, true);
    await assert.rejects(service.prepareMerge('task', version()), /not ready/);
    assert.equal(store.latestCi('task')?.ready, false);
    const second = await service.prepare('task', version());
    assert.equal(second.kind, 'action_request');
    existingChange = undefined;
    failCreate = true;
    await coordinator.onSignal({ kind: 'human_response', response: { kind: 'approval_decision',
      value: { requestId: second.requestId!, decision: 'approve', actor: { kind: 'human', id: 'owner' },
        at, idempotencyKey: 'approve-second' } } });
    assert.deepEqual(await service.submitOpen('task', version()), { kind: 'queued' });
    currentTarget = 'e'.repeat(40);
    await assert.rejects(service.processNextOpen(), /delivery facts changed|action is blocked/i);
    assert.equal(store.latestDeliveryEffect('task', 'open_pr')?.status, 'failed');
    assert.equal(pushes, 1);
    currentTarget = 'c'.repeat(40);
    pushedSha = undefined;
    assert.deepEqual(await service.submitOpen('task', version()), { kind: 'queued' });
    assert.deepEqual(await service.processNextOpen(), { kind: 'uncertain' });
    assert.deepEqual(await service.submitOpen('task', version(), false), { kind: 'uncertain' });
    assert.equal(await service.processNextOpen(), undefined);
    pushedSha = 'd'.repeat(40);
    await service.submitOpen('task', version());
    await assert.rejects(service.processNextOpen(), /branch differs from approved source SHA/);
    assert.equal(pushes, 2);
    pushedSha = sourceSha;
    existingChange = { provider: 'github', repoKey: 'repo', id: '42', sourceSha, targetSha: currentTarget };
    snapshotSource = 'd'.repeat(40);
    await service.submitOpen('task', version());
    await assert.rejects(service.processNextOpen(), /Latest change snapshot differs/);
    assert.deepEqual(approvalIntents, [sourceSha]);
    assert.equal(pushes, 2);
    existingChange = undefined;
    snapshotSource = sourceSha;
    failCreate = false;
    assert.deepEqual(await service.submitOpen('task', version()), { kind: 'queued' });
    assert.equal(claimOpenDispatch(store)?.work.status, 'running');
    store.close();
    store = new SqliteStore(database);
    coordinator = createCoordinator();
    service = createService();
    const recoveredRuntime = createRuntime();
    recoveredRuntime.recover();
    assert.equal(store.latestDeliveryEffect('task', 'open_pr')?.status, 'uncertain');
    assert.equal(await service.processNextOpen(), undefined);
    assert.equal(pushes, 2);
    assert.deepEqual(await service.submitOpen('task', version()), { kind: 'queued' });
    const settleOpen = store.settleKernelInput.bind(store);
    store.settleKernelInput = (id, ...rest) => {
      const event = store.getKernelInput(id)?.event;
      if (event?.kind === deliveryFactKind && (event.payload as { value: { kind: string } }).value.kind === 'open_observed')
        throw new Error('Open receipt interrupted');
      settleOpen(id, ...rest);
    };
    await assert.rejects(recoveredRuntime.tick(), /Open receipt interrupted/);
    assert.equal(store.latestDeliveryEffect('task', 'open_pr')?.status, 'pending');
    assert.equal(store.getTask('task')?.state, 'submitting_pr');
    store.close();
    store = new SqliteStore(database);
    coordinator = createCoordinator();
    service = createService();
    service.recoverOpenDispatches();
    assert.equal(coordinator.processPending(), 1);
    assert.equal(store.getTask('task')?.state, 'submitted');
    assert.equal(store.latestDeliveryEffect('task', 'open_pr')?.receipt?.changeId, '42');
    assert.equal(pushes, 2);
    const queuedApproval = store.nextDeliveryDispatch('external_approval', 'queued')!;
    writableRepos.delete(repo.repoKey);
    await service.processNextApproval();
    const skipped = store.getRecord(queuedApproval.recordId);
    assert.equal(skipped?.kind === 'external_approval' && skipped.status, 'skipped');
    assert.deepEqual(approvalIntents, [sourceSha]);

    writableRepos.add(repo.repoKey);
    currentTarget = 'f'.repeat(40);
    const third = await service.prepare('task', version());
    await coordinator.onSignal({ kind: 'human_response', response: { kind: 'approval_decision',
      value: { requestId: third.requestId!, decision: 'approve', actor: { kind: 'human', id: 'owner' },
        at, idempotencyKey: 'approve-third' } } });
    const earlierOpen = store.claimDeliveryWork()!;
    assert.equal(earlierOpen.operation, 'open');
    assert.equal(earlierOpen.expectedVersion, version());
    existingChange = undefined;
    failCreate = true;
    assert.equal((await service.submitOpen('task', version())).kind, 'queued');
    assert.equal((await service.processNextOpen())?.kind, 'uncertain');
    const unknown = store.latestDeliveryEffect('task', 'open_pr')!;
    const abandonedAt = new Date().toISOString();
    const expectedVersion = version();
    const abandon = { kind: 'open_abandon' as const, taskId: 'task', effectId: unknown.id, expectedVersion,
      actorId: 'owner', at: abandonedAt, evidence: 'Repository audit #45', reason: 'Previous PR attempt cannot be confirmed' };
    assert.equal(submitDeliveryCommand(coordinator.submitInput, abandon)?.status, 'abandoned');
    assert.equal(submitDeliveryCommand(coordinator.submitInput, abandon)?.status, 'abandoned');
    assert.equal(version(), expectedVersion + 1);
    assert.equal(store.latestDeliveryEffect('task', 'open_pr')?.receipt, undefined);
    await assert.rejects(service.submitOpen('task', version()), /action is blocked/);
    const fresh = await service.prepare('task', version());
    assert.equal(fresh.kind, 'action_request');
    await coordinator.onSignal({ kind: 'human_response', response: { kind: 'approval_decision',
      value: { requestId: fresh.requestId!, decision: 'approve', actor: { kind: 'human', id: 'owner' },
        at: new Date(Date.parse(abandonedAt) + 1).toISOString(), idempotencyKey: 'approve-fresh' } } });
    assert.equal(store.settleDeliveryWork(earlierOpen.id, 'uncertain'), undefined);
    assert.equal(store.latestDeliveryWork('task')?.status, 'queued');
    failCreate = false;
    pushedSha = undefined;
    assert.equal((await service.submitOpen('task', version())).kind, 'queued');
    assert.equal(store.latestDeliveryEffect('task', 'open_pr')?.request?.sourceBranch, `agent-platform/task${manualReopen ? '-reopen-manual-cycle' : ''}-${unknown.id}`);
    assert.equal((await service.processNextOpen())?.kind, 'opened');
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('PR/MR reconciliation through the API uses read access and only accepts the pinned change', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'delivery-reconcile-'));
  const store = new SqliteStore(':memory:');
  const at = new Date().toISOString();
  const sourceSha = 'a'.repeat(40);
  const targetSha = 'b'.repeat(40);
  try {
    store.saveTask({ id: 'task', repoKey: 'repo', title: 'Check delivery', scope: 'Check delivery', state: 'submitting_pr',
      iteration: 1, priority: 0, createdAt: at, updatedAt: at,
      mandate: { sourceEventId: 'event', repoKey: 'repo', goal: 'Check delivery', allowedActions: ['investigate'],
        maxAutoRisk: 'low', policyVersion: 'v1', authority: { kind: 'trusted_rule', ruleRef: 'fixture' } } });
    store.saveRecord({ id: 'effect', taskId: 'task', kind: 'effect', action: 'open_pr', subjectSha: sourceSha,
      status: 'uncertain', idempotencyKey: 'open', at, request: { repoKey: 'repo', sourceSha, targetSha,
        sourceBranch: 'agent-platform/task', targetBranch: 'main', policyVersion: 'v1' } });
    const repo = { repoKey: 'repo', provider: 'github' as const, hostUrl: 'https://github.com',
      projectRef: 'team/repo', targetBranch: 'main',
      credentialsRef: 'env:TEST_TOKEN', localChecks: [] };
    const change = { id: '42', provider: 'github', repoKey: 'repo', sourceSha, targetSha };
    let found: typeof change | undefined;
    const neverCalled = async (): Promise<never> => { throw new Error('Unexpected external action'); };
    const host: CodeHost = { repoKey: 'repo', provider: 'github',
      openChange: neverCalled, approveChange: neverCalled, merge: neverCalled,
      async findChangeByBranch(branch) { assert.equal(branch, 'agent-platform/task'); return found; },
      async readChange(change) { return { change, state: 'open', sourceSha, targetSha,
        gate: 'ready', observedAt: at }; } };
    const coordinator = createKernelCoordinator(store, {}, 'v1', 'fixture', 'qoder', ['repo']);
    const writableRepos = new Set<string>();
    const service = createStage5OpenChange(store, coordinator.submitInput, { repo }, { repo: host },
      { prepare: neverCalled }, 'v1', { readDiff: neverCalled, pushBranch: neverCalled, fetchTarget: neverCalled, verifyTargetDiff: neverCalled }, writableRepos);
    const readableRepos = new Set(['repo']);
    const requests = createDeliveryRequests(store, coordinator.submitInput, service,
      { autoPrEnabled: () => true, readableRepos: () => readableRepos, writableRepos }, (_taskId, error) => { throw error; });
    coordinator.registerInputGroup(requests.handlers);
    assert.equal(await service.reconcileOpen('task'), 'uncertain');
    found = { ...change, targetSha: 'c'.repeat(40) };
    await assert.rejects(service.reconcileOpen('task'), /differs from approved source or target/);
    assert.equal(store.latestDeliveryEffect('task', 'open_pr')?.status, 'uncertain');
    found = change;

    const api = await startLocalApi(store, coordinator, { actorId: 'owner', dashboard: { actorId: 'owner', repoKeys: ['repo'], imageDirectory: directory, attachmentReaders: {},
        requestDelivery: requests.requestDelivery, writableRepoKeys: [] } });
    try {
      const response = await fetch(`http://127.0.0.1:${api.port}/api/tasks/task/open-change/reconcile`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ expectedVersion: store.taskVersion('task') }),
      });
      assert.equal(response.status, 202);
      assert.equal(store.latestDeliveryEffect('task', 'open_pr')?.status, 'uncertain');
      assert.equal(await requests.processNext(), true);
      assert.equal(store.latestDeliveryEffect('task', 'open_pr')?.receipt?.changeId, '42');
      assert.equal(store.latestDeliveryWork('task')?.result, 'opened');
      assert.equal(store.getTask('task')?.state, 'submitted');
      assert.equal(store.nextDeliveryDispatch('external_approval', 'queued'), undefined);

      const next = { ...store.latestDeliveryEffect('task', 'open_pr')!, id: 'unknown', idempotencyKey: 'unknown',
        status: 'uncertain' as const, at: new Date(Date.parse(at) + 1000).toISOString(), receipt: undefined };
      store.saveRecord(next);
      await assert.rejects(service.reconcileOpen('task', 'effect'), /intent has changed/);
      const base = `http://127.0.0.1:${api.port}/api/tasks/task/open-change`;
      const headers = { 'content-type': 'application/json' };
      const expectedVersion = store.taskVersion('task')!;
      const body = { effectId: next.id, expectedVersion, reason: 'Remote PR was closed', evidence: 'PR #43 audit timeline' };
      const stale = await fetch(`${base}/abandon`, { method: 'POST', headers,
        body: JSON.stringify({ ...body, expectedVersion: expectedVersion + 1 }) });
      assert.equal(stale.status, 409);
      const closed = await fetch(`${base}/abandon`, { method: 'POST', headers, body: JSON.stringify(body) });
      assert.equal(closed.status, 200);
      const effect = store.latestDeliveryEffect('task', 'open_pr');
      assert.equal(effect?.resolution?.actorId, 'owner');
      assert.equal(effect?.resolution?.evidence, body.evidence);
      assert.equal(effect?.receipt, undefined);
    } finally { await api.stop(); }
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('delivery work distinguishes version and intent and never retargets legacy observation work', () => {
  const directory = mkdtempSync(join(tmpdir(), 'delivery-v13-'));
  const database = join(directory, 'store.db');
  let store = new SqliteStore(database);
  try {
    const work = { id: 'first', taskId: 'task', expectedVersion: 1, operation: 'open_reconcile' as const, effectId: 'one' };
    assert.equal(store.enqueueDeliveryWork(work), 'first');
    assert.equal(store.enqueueDeliveryWork({ ...work, id: 'duplicate' }), 'first');
    assert.equal(store.enqueueDeliveryWork({ ...work, id: 'new-version', expectedVersion: 2 }), undefined);
    assert.equal(store.enqueueDeliveryWork({ ...work, id: 'new-intent', effectId: 'two' }), undefined);
    assert.deepEqual(store.claimDeliveryWork(), work);
    store.enqueueInput(createInput('delivery_work_result', { workId: work.id, result: 'opened' }, 'test'));
    store.enqueueDeliveryWork({ ...work, id: 'unbound', operation: 'merge_observe' });
    store.db.exec('ALTER TABLE delivery_work DROP COLUMN effect_id; PRAGMA user_version=13');
    store.close();
    store = new SqliteStore(database);
    assert.equal(store.latestDeliveryWork('task', 'merge')?.status, 'failed');
    assert.equal(store.claimDeliveryWork(), undefined);
    assert.equal(store.settleDeliveryWork(work.id, 'opened')?.id, work.id);
    assert.equal(store.latestDeliveryWork('task')?.result, 'opened');
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('version twelve separates delivery work and keeps pending receipts recoverable', () => {
  const directory = mkdtempSync(join(tmpdir(), 'delivery-v12-'));
  const database = join(directory, 'store.db');
  let store = new SqliteStore(database);
  const at = new Date().toISOString();
  const sourceSha = 'a'.repeat(40);
  const targetSha = 'b'.repeat(40);
  try {
    for (const status of ['queued', 'running'] as const) {
      store.saveRecord({ id: status, taskId: 'task', kind: 'effect', action: 'open_pr',
        status: 'pending', idempotencyKey: status, subjectSha: sourceSha, at });
      store.db.prepare("UPDATE task_record SET payload_json=json_set(payload_json,'$.dispatch',json(?)) WHERE id=?")
        .run(JSON.stringify({ status, expectedVersion: 1, reviewRecordId: 'review', reconcile: false }), status);
    }
    for (const id of ['receipt-pending', 'new-receipt', 'interrupted']) {
      store.saveRecord({ id, kind: 'external_approval', taskId: 'task', effectId: 'running',
        changeId: '42', subjectSha: sourceSha, targetSha, status: 'pending', at });
    }
    store.enqueueInput(createInput('delivery', { value: { kind: 'external_approval_result',
      approvalId: 'receipt-pending', status: 'confirmed' } }, 'test'));
    store.db.exec(`DROP TABLE task_stop_work; DROP TABLE delivery_dispatch;
      ALTER TABLE delivery_work DROP COLUMN effect_id; PRAGMA user_version=12`);
    store.close();
    store = new SqliteStore(database);
    assert.equal(store.nextDeliveryDispatch('open_pr', 'queued')?.recordId, 'queued');
    assert.equal(store.nextDeliveryDispatch('open_pr', 'running')?.recordId, 'running');
    const intent = store.getRecord('queued');
    assert.equal(intent?.kind === 'effect' && intent.status, 'pending');
    assert.equal(store.db.prepare("SELECT json_type(payload_json,'$.dispatch') AS dispatch FROM task_record WHERE id='queued'")
      .get()?.dispatch, null);
    const coordinator = createKernelCoordinator(store, {}, 'v1', 'fixture', 'qoder', ['repo']);
    const value = { kind: 'external_approval_result', approvalId: 'new-receipt', status: 'confirmed' };
    assert.throws(() => coordinator.submitInput(createInput('delivery_command', { value }, 'test')));
    store.enqueueInput(createInput(deliveryFactKind, { value }, 'test'));
    assert.equal(store.nextDeliveryDispatch('external_approval', 'running')?.recordId, 'interrupted');
    assert.equal(coordinator.processPending(), 2);
    const result = store.getRecord('receipt-pending');
    assert.equal(result?.kind === 'external_approval' && result.status, 'confirmed');
    assert.equal(store.getDeliveryDispatch('receipt-pending'), undefined);
    assert.equal(store.getDeliveryDispatch('new-receipt'), undefined);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('manual merge advances only after the platform proves the approved target parent', async () => {
  const store = new SqliteStore(':memory:');
  const at = new Date().toISOString();
  const sourceSha = 'a'.repeat(40);
  const targetSha = 'b'.repeat(40);
  const mergedSha = 'c'.repeat(40);
  try {
    store.saveTask({ id: 'task', repoKey: 'repo', title: 'Fix', scope: 'Fix', state: 'waiting_human',
      iteration: 1, priority: 0, createdAt: at, updatedAt: at,
      mandate: { sourceEventId: 'event', repoKey: 'repo', goal: 'Fix', allowedActions: ['investigate'],
        maxAutoRisk: 'low', policyVersion: 'v1', authority: { kind: 'trusted_rule', ruleRef: 'fixture' } } });
    const current = store.getTask('task')!;
    const approved = { ...current, mandate: { ...current.mandate,
      allowedActions: ['investigate', 'edit', 'open_pr', 'merge'] as const, maxAutoRisk: 'high' as const,
      authority: { kind: 'human_approval' as const, approvalRef: 'scope' } } };
    store.db.prepare('UPDATE task SET mandate=?,payload_json=? WHERE id=?')
      .run(JSON.stringify(approved.mandate), JSON.stringify(approved), 'task');
    store.saveRecord({ id: 'review', taskId: 'task', kind: 'review', iteration: 1,
      subjectSha: sourceSha, verdict: 'pass', findings: [], at });
    store.saveApprovalRequest({ kind: 'action', id: 'approval', taskId: 'task', action: 'merge',
      sourceSha, reviewRecordId: 'review', targetBranch: 'main', targetSha,
      changeRef: '42', policyVersion: 'v1' });
    recordApproval(store, { requestId: 'approval', decision: 'approve', actor: { kind: 'human', id: 'owner' },
      at, idempotencyKey: 'approved' });
    store.saveTransition('task', 'submitted', 'Approved merge', at, 'ready', { kind: 'human', id: 'owner' });
    store.saveEffectIntent({ id: 'merge-intent', taskId: 'task', kind: 'effect', action: 'merge',
      idempotencyKey: 'merge-task', status: 'pending', subjectSha: sourceSha, at,
      request: { repoKey: 'repo', targetBranch: 'main', sourceSha, targetSha,
        changeId: '42', policyVersion: 'v1' } });
    const repo = { repoKey: 'repo', provider: 'github' as const, hostUrl: 'https://github.com',
      projectRef: 'team/repo', targetBranch: 'main',
      credentialsRef: 'env:TEST_TOKEN', localChecks: [] };
    let parent = 'd'.repeat(40);
    const host: CodeHost = { repoKey: 'repo', provider: 'github',
      async openChange() { throw new Error('No write expected'); }, async merge() { throw new Error('No merge expected'); },
      async readChange(change) { return { change, state: 'merged', sourceSha,
        targetSha: mergedSha, mergedSha, preMergeTargetSha: parent, gate: 'ready', observedAt: at }; } };
    const coordinator = createKernelCoordinator(store, {}, 'v1', 'fixture', 'qoder', ['repo'], {}, () => false);
    const service = createStage5OpenChange(store, coordinator.submitInput, { repo }, { repo: host },
      { async prepare() { throw new Error('No clone expected'); } }, 'v1', gitDelivery, new Set());
    const requests = createDeliveryRequests(store, coordinator.submitInput, service,
      { autoPrEnabled: () => true, readableRepos: () => new Set(['repo']), writableRepos: new Set() },
      (_taskId, error) => { throw error; });
    coordinator.registerInputGroup(requests.handlers);
    requests.requestDelivery('task', store.taskVersion('task')!, 'merge_observe', 'owner');
    assert.equal(store.latestDeliveryWork('task', 'merge')?.status, 'queued');
    await assert.rejects(requests.processNext(), /does not prove/);
    assert.equal(store.latestDeliveryWork('task', 'merge')?.status, 'failed');
    assert.equal(store.getTask('task')?.state, 'submitted');
    parent = targetSha;
    const settle = store.settleKernelInput.bind(store);
    store.settleKernelInput = () => { throw new Error('Receipt interrupted'); };
    await assert.rejects(service.observeManualMerge('task'), /Receipt interrupted/);
    assert.equal(store.getTask('task')?.state, 'submitted');
    assert.equal(store.latestDeliveryEffect('task', 'merge')?.status, 'pending');
    store.settleKernelInput = settle;
    assert.equal(coordinator.processPending(), 1);
    assert.equal(store.getTask('task')?.state, 'release_pending');
    assert.equal(await service.observeManualMerge('task'), 'merged');
    const transitions = store.db.prepare(`SELECT json_extract(payload_json, '$.to') AS state FROM task_record
      WHERE kind='state_change' AND json_extract(payload_json, '$.lifecycleAction')='merge_confirmed'
      ORDER BY rowid`).all();
    assert.deepEqual(transitions.map(row => row.state), ['merging', 'merged', 'release_pending']);
    const receipt = store.getRecord('merge-intent');
    assert.equal(receipt?.kind === 'effect' && receipt.receipt?.mergedSha, mergedSha);
  } finally { store.close(); }
});
