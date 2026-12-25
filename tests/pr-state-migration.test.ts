import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SqliteStore } from '../src/storage/sqlite/store.js';
import { taskState } from '../src/agent/task/model.js';

for (const scenario of ['created', 'pending', 'uncertain', 'unapproved', 'approved', 'other-source', 'old-cycle', 'missing-receipt'] as const) {
  test(`legacy PR state migrates ${scenario} evidence without losing history or queued work`, () => {
    const root = mkdtempSync(join(tmpdir(), 'agent-pr-state-'));
    const path = join(root, 'store.db');
    const sha = 'a'.repeat(40);
    const targetSha = 'b'.repeat(40);
    const at = '2026-12-25T00:00:00.000Z';
    const actor = { kind: 'human' as const, id: 'owner' };
    let store = new SqliteStore(path);
    try {
      store.saveTask({ id: 'task', repoKey: 'repo', title: 'Fix', scope: 'Fix', state: 'waiting_human',
        iteration: scenario === 'old-cycle' ? 2 : 1, priority: 0, baseRef: targetSha, createdAt: at, updatedAt: at,
        mandate: { sourceEventId: 'event', repoKey: 'repo', goal: 'Fix', allowedActions: ['investigate'],
          maxAutoRisk: 'low', policyVersion: 'v1', authority: { kind: 'trusted_rule', ruleRef: 'fixture' } } });
      store.saveRun({ id: 'review', taskId: 'task', iteration: scenario === 'old-cycle' ? 2 : 1, stage: 'review', status: 'succeeded',
        priority: 0, attempt: 0, commitSha: sha, createdAt: at });
      store.saveRecord({ id: 'history', taskId: 'task', kind: 'state_change', from: 'reviewing',
        to: 'ready_to_merge', reason: 'Legacy review complete', actor, at });
      if (!['unapproved', 'approved'].includes(scenario)) {
        const sourceSha = scenario === 'other-source' ? 'c'.repeat(40) : sha;
        store.saveRecord({ id: 'effect', taskId: 'task', kind: 'effect', action: 'open_pr', idempotencyKey: 'effect',
          status: scenario === 'pending' || scenario === 'uncertain' ? scenario : 'done', subjectSha: sourceSha, at,
          request: { repoKey: 'repo', sourceSha, targetSha, targetBranch: 'main', policyVersion: 'v1' },
          ...(scenario === 'missing-receipt' ? {} : { receipt: { changeId: '42', observedSourceSha: sourceSha,
            observedTargetSha: targetSha, merged: false } }) });
      }
      if (scenario === 'approved' || scenario === 'old-cycle') store.saveRecord({ id: 'approval', taskId: 'task', kind: 'approval_request',
        status: 'approved', at, request: { kind: 'action', action: 'open_pr', taskId: 'task', id: 'approval',
          ...(scenario === 'approved' ? { iteration: 1 } : {}), sourceSha: sha, reviewRecordId: 'review', targetSha, targetBranch: 'main', policyVersion: 'v1' } });
      if (scenario === 'old-cycle') store.saveRecord({ id: 'reopen', taskId: 'task', kind: 'manual_reopen', eventId: 'event',
        previousState: 'closed', previousIteration: 1, nextIteration: 2, expectedVersion: 1,
        idempotencyKey: 'reopen', reason: 'New delivery cycle', actor, at });
      store.db.exec("UPDATE task SET state='ready_to_merge',payload_json=json_set(payload_json,'$.state','ready_to_merge')");
      const version = store.taskVersion('task')!;
      store.enqueueDeliveryWork({ id: 'queued', taskId: 'task', operation: 'observe', expectedVersion: version });
      store.db.exec('PRAGMA user_version=15');
      store.close();
      store = new SqliteStore(path);
      const expected = scenario === 'created' ? 'submitted'
        : ['approved', 'pending', 'uncertain'].includes(scenario) ? 'submitting_pr' : 'waiting_human';
      assert.equal(store.getTask('task')?.state, expected);
      assert.equal(store.db.prepare('SELECT state FROM task').get()?.state, expected);
      assert.equal(store.taskVersion('task'), version);
      assert.equal(store.getRecord('history')?.kind, 'state_change');
      assert.equal(store.db.prepare("SELECT status FROM delivery_work WHERE id='queued'").get()?.status, 'queued');
      assert.equal(store.db.prepare("SELECT expected_version FROM delivery_work WHERE id='queued'").get()?.expected_version, version);
      assert.equal(taskState.safeParse('ready_to_merge').success, false);
      store.db.exec("UPDATE task SET priority=priority+1 WHERE id='task'");
      assert.equal(store.taskVersion('task'), version + 1, 'Version trigger remains active after migration');
    } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
  });
}
