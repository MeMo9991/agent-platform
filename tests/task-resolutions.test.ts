import test from 'node:test';
import assert from 'node:assert/strict';
import { SqliteStore } from '../src/storage/sqlite/store.js';
import { readTaskResolutions } from '../src/api/task-resolutions.js';

const range = ['2026-11-30T16:00:00.000Z', '2026-12-31T16:00:00.000Z'];
function task(store: SqliteStore, id: string, updatedAt = range[0]!, state: 'closed' | 'blocked' = 'closed') {
  store.saveTask({ id, title: id, scope: 'Test', repoKey: 'repo', state, iteration: 1, priority: 0,
    createdAt: '2026-11-01T00:00:00.000Z', updatedAt,
    mandate: { sourceEventId: 'event', repoKey: 'repo', goal: 'Test', allowedActions: ['investigate'], maxAutoRisk: 'low',
      policyVersion: 'p1', authority: { kind: 'trusted_rule', ruleRef: 'test' } } });
}
function resolved(store: SqliteStore, taskId: string, at: string, to: 'merged' | 'released' | 'closed' = 'merged') {
  store.saveRecord({ id: `${taskId}-${to}`, taskId, kind: 'state_change', from: 'merging', to,
    reason: 'Test', actor: { kind: 'human', id: 'owner' }, at });
}

test('monthly resolutions use completion history, deduplicate milestones, and include older tasks', t => {
  const store = new SqliteStore(':memory:', { fixture: [] });
  t.after(() => store.close());
  task(store, 'first', '2026-12-20T00:00:00.000Z');
  resolved(store, 'first', range[0]!);
  resolved(store, 'first', '2026-12-03T00:00:00.000Z', 'released');
  resolved(store, 'first', '2026-12-04T00:00:00.000Z', 'closed');
  for (const id of ['second', 'third']) { task(store, id); resolved(store, id, '2026-12-01T16:00:00.000Z'); }
  task(store, 'before'); resolved(store, 'before', '2026-11-30T15:59:59.999Z');
  task(store, 'next'); resolved(store, 'next', range[1]!);
  task(store, 'last'); resolved(store, 'last', '2026-12-31T15:59:59.999Z');
  task(store, 'legacy', '2026-12-07T16:00:00.000Z');
  task(store, 'not-done', range[0]!, 'blocked');
  resolved(store, 'not-done', range[0]!);
  task(store, 'reopened'); resolved(store, 'reopened', range[0]!);
  store.saveRecord({ id: 'reopen', taskId: 'reopened', kind: 'manual_reopen', eventId: 'event',
    previousIteration: 1, nextIteration: 2, expectedVersion: 1, previousState: 'closed', idempotencyKey: 'reopen',
    actor: { kind: 'human', id: 'owner' }, reason: 'Test', at: '2026-12-04T16:00:00.000Z' });
  resolved(store, 'reopened', '2026-12-06T16:00:00.000Z', 'closed');
  assert.deepEqual(readTaskResolutions(store, range), [
    { day: 1, count: 1 }, { day: 2, count: 2 }, { day: 7, count: 1 }, { day: 8, count: 1 }, { day: 31, count: 1 },
  ]);
});

test('monthly resolutions read new tasks immediately and switch month without cached results', t => {
  const store = new SqliteStore(':memory:', { fixture: [] });
  t.after(() => store.close());
  assert.deepEqual(readTaskResolutions(store, range), []);
  task(store, 'new');
  assert.deepEqual(readTaskResolutions(store, range), [{ day: 1, count: 1 }]);
  assert.deepEqual(readTaskResolutions(store, ['2026-12-31T16:00:00.000Z', '2027-01-31T16:00:00.000Z']), []);
  assert.deepEqual(readTaskResolutions(store, []), []);
});
