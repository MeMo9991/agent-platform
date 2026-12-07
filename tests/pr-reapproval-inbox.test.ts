import test from 'node:test';
import assert from 'node:assert/strict';
import { SqliteStore } from '../src/storage/sqlite/store.js';
import { startLocalApi } from '../src/api/local.js';
import { createKernelCoordinator } from './kernel-fixture.js';

test('PR reapproval exposes the previous title and target only for the same reviewed change', async () => {
  const store = new SqliteStore(':memory:');
  let server: Awaited<ReturnType<typeof startLocalApi>> | undefined;
  try {
    const at = '2026-12-07T03:00:00.000Z';
    store.saveTask({ id: 'task', repoKey: 'repo', title: 'Task', scope: 'Task', state: 'waiting_human',
      iteration: 1, priority: 0, createdAt: at, updatedAt: at,
      mandate: { sourceEventId: 'event', repoKey: 'repo', goal: 'Task', allowedActions: ['investigate'],
        maxAutoRisk: 'low', policyVersion: 'p1', authority: { kind: 'trusted_rule', ruleRef: 'test' } } });
    const request = { kind: 'action' as const, id: 'previous', taskId: 'task', action: 'open_pr' as const,
      sourceSha: 'a'.repeat(40), targetBranch: 'dev', targetSha: 'b'.repeat(40),
      reviewRecordId: 'review', iteration: 1, policyVersion: 'p1' };
    store.saveRecord({ id: 'previous', taskId: 'task', kind: 'approval_request', status: 'approved', at, request });
    store.saveRecord({ id: 'decision', taskId: 'task', kind: 'approval', requestId: 'previous', action: 'open_pr',
      subjectSha: request.sourceSha, policyVersion: 'p1', changeTitle: 'Task<123> fix: 保留标题',
      idempotencyKey: 'decision', actor: { kind: 'human', id: 'owner' }, decision: 'approve',
      at: '2026-12-07T03:01:00.000Z' });
    const current = { ...request, id: 'current', targetSha: 'c'.repeat(40) };
    const variants = [{ id: 'current' }, { id: 'different-source', sourceSha: 'd'.repeat(40) },
      { id: 'different-review', reviewRecordId: 'review-2' }, { id: 'different-branch', targetBranch: 'main' },
      { id: 'different-iteration', iteration: 2 }, { id: 'different-policy', policyVersion: 'p2' },
      { id: 'same-target', targetSha: request.targetSha }];
    for (const variant of variants) store.saveRecord({ id: variant.id, taskId: 'task', kind: 'approval_request',
      status: 'open', at: '2026-12-07T03:02:00.000Z', request: { ...current, ...variant } });
    server = await startLocalApi(store, createKernelCoordinator(store, {}, 'p1', 'test', 'qoder', ['repo']),
      { actorId: 'owner', dashboard: { actorId: 'owner', repoKeys: ['repo'] } });
    const root = `http://127.0.0.1:${server.port}`;
    const inbox = await (await fetch(`${root}/api/inbox`)).json();
    const expected = { previousTargetSha: request.targetSha, changeTitle: 'Task<123> fix: 保留标题' };
    assert.deepEqual(inbox.requests.find((r: { id: string }) => r.id === 'current')?.reapproval, expected);
    for (const variant of variants.slice(1))
      assert.equal(inbox.requests.find((r: { id: string }) => r.id === variant.id)?.reapproval, undefined);
    const detail = await (await fetch(`${root}/api/tasks/task`)).json();
    assert.deepEqual(detail.records.find((r: { id: string }) => r.id === 'current')?.reapproval, expected);
    assert.equal(store.getRecord('current')?.status, 'open');
    assert.equal(store.getRecord('previous')?.status, 'approved');
  } finally { await server?.stop(); store.close(); }
});
