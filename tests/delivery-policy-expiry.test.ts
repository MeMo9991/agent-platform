import test from 'node:test';
import assert from 'node:assert/strict';
import { SqliteStore } from '../src/storage/sqlite/store.js';
import { createKernelCoordinator } from '../src/agent/kernel/coordinator.js';
import { createStage5OpenChange } from '../src/authorization/stage5-open-change.js';
import type { CodeHost } from '../src/repository-ci/model.js';

for (const expiresBefore of ['push', 'create', 'external-approval', 'never'] as const)
  test(`delivery rechecks expiring policy evidence before ${expiresBefore}`, async t => {
    const now = Date.parse('2026-11-30T00:00:00.000Z');
    t.mock.timers.enable({ apis: ['Date'], now });
    const at = new Date().toISOString();
    const baseSha = 'a'.repeat(40);
    const sourceSha = 'b'.repeat(40);
    const targetSha = 'c'.repeat(40);
    const store = new SqliteStore(':memory:');
    let pushes = 0;
    let creates = 0;
    let approvals = 0;
    let checkingExternalApproval = false;
    try {
      store.saveTask({ id: 'task', repoKey: 'repo', title: 'Fix', scope: 'Fix', state: 'ready_to_merge',
        iteration: 1, priority: 0, baseRef: baseSha, createdAt: at, updatedAt: at,
        mandate: { sourceEventId: 'event', repoKey: 'repo', goal: 'Fix', allowedActions: ['investigate'],
          maxAutoRisk: 'low', policyVersion: 'p1', authority: { kind: 'trusted_rule', ruleRef: 'test' } } });
      const task = store.getTask('task')!;
      const mandate = { ...task.mandate, allowedActions: ['investigate', 'edit', 'open_pr'], maxAutoRisk: 'high',
        authority: { kind: 'human_approval', approvalRef: 'scope' } };
      store.db.prepare('UPDATE task SET mandate=?,payload_json=? WHERE id=?')
        .run(JSON.stringify(mandate), JSON.stringify({ ...task, mandate }), task.id);
      for (const stage of ['develop', 'verify', 'review'] as const) store.saveRun({ id: stage,
        taskId: task.id, iteration: 1, stage, status: 'succeeded', priority: 0, attempt: 0,
        commitSha: sourceSha, workspaceRef: '/tmp/delivery-policy-expiry', createdAt: at });
      store.saveRecord({ id: 'development', taskId: task.id, runId: 'develop', kind: 'development',
        baseSha, commitSha: sourceSha, diffRef: 'diff', postCheckVerified: true, at });
      store.saveRecord({ id: 'check', taskId: task.id, runId: 'verify', kind: 'check', subjectSha: sourceSha,
        command: 'npm', args: ['test'], timeoutMs: 1000, startedAt: at, endedAt: at,
        result: 'passed', exitCode: 0, logRef: 'log', terminationConfirmed: true, at });
      store.saveRecord({ id: 'review-record', taskId: task.id, runId: 'review', kind: 'review',
        iteration: 1, subjectSha: sourceSha, verdict: 'pass', findings: [], at });
      const repo = { repoKey: 'repo', provider: 'github', hostUrl: 'https://github.com',
        projectRef: 'team/repo', targetBranch: 'main', requiredChecks: [], credentialsRef: 'env:TOKEN', localChecks: [] };
      const host: CodeHost = { repoKey: repo.repoKey, provider: repo.provider,
        async readTarget() { return targetSha; }, async readChecks() { return []; },
        async readRequiredChecks() { return []; }, async findChangeByBranch() { return undefined; },
        async readBranch() { if (expiresBefore === 'push') t.mock.timers.tick(1000); return undefined; },
        async openChange() { creates++; return { provider: 'github', repoKey: 'repo', id: '1', sourceSha, targetSha }; },
        async readChange(change) {
          if (checkingExternalApproval && expiresBefore === 'external-approval') t.mock.timers.tick(1000);
          return { change, state: 'open', sourceSha, targetSha, gate: 'ready', checks: [], observedAt: new Date().toISOString() };
        },
        async approveChange() { approvals++; }, async merge() { throw new Error('Unexpected merge'); } };
      const coordinator = createKernelCoordinator(store, {}, 'p1', 'test', 'qoder', ['repo'],
        { find: () => ({ candidates: [], complete: true }) });
      const service = createStage5OpenChange(store, coordinator.submitInput, { repo }, { repo: host },
        { async prepare() { throw new Error('Unexpected workspace'); }, async verifyAfterChecks() {} }, 'p1', {
          async verifyTargetDiff() {},
          async readDiff() { return { changed: ['src/a.ts'], diff: 'diff --git a/src/a.ts b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n' }; },
          async pushBranch() { pushes++; if (expiresBefore === 'create') t.mock.timers.tick(1000); },
        }, new Set(['repo']));
      const request = await service.prepare(task.id, store.taskVersion(task.id)!);
      const record = store.getRecord(request.requestId!)!;
      assert.equal(record.kind, 'approval_request');
      const payload = JSON.parse(JSON.stringify(record));
      payload.request.policy.expiresAt = new Date(now + 1000).toISOString();
      store.db.prepare('UPDATE task_record SET payload_json=? WHERE id=?').run(JSON.stringify(payload), record.id);
      await coordinator.onSignal({ kind: 'human_response', response: { kind: 'approval_decision', value: {
        requestId: record.id, actor: { kind: 'human', id: 'owner' }, decision: 'approve', at, idempotencyKey: 'approve' } } });
      await service.submitOpen(task.id, store.taskVersion(task.id)!);
      if (expiresBefore === 'push') {
        await assert.rejects(service.processNextOpen());
        assert.equal(pushes, 0);
        assert.equal(creates, 0);
        assert.equal(store.latestDeliveryEffect(task.id, 'open_pr')?.status, 'failed');
      } else if (expiresBefore === 'create') {
        assert.deepEqual(await service.processNextOpen(), { kind: 'uncertain' });
        assert.equal(pushes, 1);
        assert.equal(creates, 0);
        assert.equal(store.latestDeliveryEffect(task.id, 'open_pr')?.status, 'uncertain');
      } else {
        assert.deepEqual(await service.processNextOpen(), { kind: 'opened', changeId: '1' });
        checkingExternalApproval = true;
        await service.processNextApproval();
        assert.equal(approvals, expiresBefore === 'never' ? 1 : 0);
        assert.equal(store.db.prepare("SELECT status FROM task_record WHERE kind='external_approval'").get()?.status,
          expiresBefore === 'never' ? 'confirmed' : 'skipped');
      }
    } finally { store.close(); }
  });
