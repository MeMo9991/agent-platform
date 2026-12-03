import test from 'node:test';
import assert from 'node:assert/strict';
import { SqliteStore } from '../src/storage/sqlite/store.js';
import { recordCiObservation } from '../src/agent/kernel/ci-observation.js';
import { createKernelCoordinator } from './kernel-fixture.js';
import type { changeSnapshot } from '../src/repository-ci/model.js';
import type { z } from 'zod';

const sourceSha = 'a'.repeat(40);
const targetSha = 'b'.repeat(40);
const mergedSha = 'c'.repeat(40);
function fixture() {
  const store = new SqliteStore(':memory:');
  const at = new Date().toISOString();
  store.saveTask({ id: 'task', repoKey: 'repo', title: 'Fix', scope: 'Fix', state: 'ready_to_merge',
    iteration: 1, priority: 0, createdAt: at, updatedAt: at,
    mandate: { sourceEventId: 'event', repoKey: 'repo', goal: 'Fix', allowedActions: ['investigate'],
      maxAutoRisk: 'low', policyVersion: 'p1', authority: { kind: 'trusted_rule', ruleRef: 'fixture' } } });
  store.saveRecord({ id: 'review', taskId: 'task', kind: 'review', iteration: 1,
    subjectSha: sourceSha, verdict: 'pass', findings: [], at });
  store.saveRecord({ id: 'open', taskId: 'task', kind: 'effect', action: 'open_pr', status: 'done',
    idempotencyKey: 'open', subjectSha: sourceSha, at,
    request: { repoKey: 'repo', sourceSha, targetSha, targetBranch: 'main', policyVersion: 'p1' },
    receipt: { changeId: '42', observedSourceSha: sourceSha, observedTargetSha: targetSha, merged: false } });
  const coordinator = createKernelCoordinator(store, {}, 'p1', 'fixture', 'qoder', ['repo']);
  const snapshot: z.infer<typeof changeSnapshot> = { change: { provider: 'gitlab', repoKey: 'repo', id: '42',
    sourceSha, targetSha: 'd'.repeat(40) }, state: 'merged', sourceSha, targetSha: 'd'.repeat(40),
    mergedSha, preMergeTargetSha: targetSha, gate: 'ready', observedAt: at };
  const observe = (value = snapshot) => recordCiObservation(coordinator.submitInput, {
    taskId: 'task', effectId: 'open', iteration: 1, policyVersion: 'p1', snapshot: value });
  return { store, observe, snapshot };
}

test('verified external merge syncs task state without fabricating approval or starting release', () => {
  const { store, observe } = fixture();
  try {
    const result = observe();
    assert.equal(result.ready, false);
    assert.equal(result.mergeVerified, true);
    assert.equal(store.latestCi('task')?.mergedSha, mergedSha);
    assert.equal(store.getTask('task')?.state, 'merged');
    observe();
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM task_record WHERE kind='state_change'").get()?.n, 2);
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM task_record WHERE kind='approval'").get()?.n, 0);
    assert.equal(store.latestDeliveryEffect('task', 'merge'), undefined);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM run').get()?.n, 0);
  } finally { store.close(); }
});

for (const scenario of ['source', 'target', 'missing-proof', 'inconsistent-ref'] as const)
  test(`merged snapshot with ${scenario} mismatch stays unverified`, () => {
    const { store, observe, snapshot } = fixture();
    try {
      const value = { ...snapshot };
      if (scenario === 'source') { value.sourceSha = 'e'.repeat(40); value.change = { ...value.change, sourceSha: value.sourceSha }; }
      if (scenario === 'target') value.preMergeTargetSha = 'e'.repeat(40);
      if (scenario === 'missing-proof') value.mergedSha = undefined;
      if (scenario === 'inconsistent-ref') value.change = { ...value.change, sourceSha: 'e'.repeat(40) };
      assert.equal(observe(value).mergeVerified, false);
      assert.equal(store.getTask('task')?.state, 'ready_to_merge');
    } finally { store.close(); }
  });

test('existing platform merge intent keeps its approval and receipt workflow', () => {
  const { store, observe } = fixture();
  try {
    store.saveRecord({ id: 'merge', taskId: 'task', kind: 'effect', action: 'merge', status: 'pending',
      idempotencyKey: 'merge', subjectSha: sourceSha, at: new Date().toISOString(),
      request: { repoKey: 'repo', sourceSha, targetSha, changeId: '42', targetBranch: 'main', policyVersion: 'p1' } });
    assert.equal(observe().mergeVerified, true);
    assert.equal(store.getTask('task')?.state, 'ready_to_merge');
    assert.equal(store.latestDeliveryEffect('task', 'merge')?.status, 'pending');
  } finally { store.close(); }
});


test('legacy CI fields do not affect fresh change readiness or break observation replay', () => {
  const { store } = fixture();
  try {
    const coordinator = createKernelCoordinator(store, {}, 'p1', 'fixture', 'qoder', ['repo']);
    const legacy = { taskId: 'task', effectId: 'open', iteration: 1, policyVersion: 'p1',
      requiredChecks: ['failed-remote-job'],
      snapshot: { change: { provider: 'gitlab', repoKey: 'repo', id: '42', sourceSha, targetSha },
        state: 'open' as const, sourceSha, targetSha, gate: 'ready' as const, observedAt: new Date().toISOString(),
        checks: [{ repoKey: 'repo', commitSha: sourceSha, name: 'failed-remote-job',
          status: 'completed', conclusion: 'failure' }] } };
    const observed = recordCiObservation(coordinator.submitInput, legacy);
    assert.equal(observed.ready, true);
    assert.equal('checks' in observed, false);
    assert.equal('requiredChecks' in observed, false);
    assert.equal(recordCiObservation(coordinator.submitInput, legacy).ready, true);
  } finally { store.close(); }
});
