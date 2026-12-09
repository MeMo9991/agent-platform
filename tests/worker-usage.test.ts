import test from 'node:test';
import assert from 'node:assert/strict';
import { SqliteStore } from '../src/storage/sqlite/store.js';
import { readWorkerUsage } from '../src/api/worker-usage.js';
import type { Run } from '../src/agent/worker/model.js';

test('worker credits sum current-month tasks and group every day in the requested month', t => {
  const store = new SqliteStore(':memory:', { fixture: [] });
  t.after(() => store.close());
  const from = '2026-11-30T16:00:00.000Z';
  const to = '2026-12-31T16:00:00.000Z';
  const task = (id: string, createdAt: string) => store.saveTask({ id, title: id, scope: 'Test', repoKey: 'repo',
    state: 'developing', iteration: 1, priority: 0, createdAt, updatedAt: from,
    mandate: { sourceEventId: 'event', repoKey: 'repo', goal: 'Test', allowedActions: ['investigate'], maxAutoRisk: 'low',
      policyVersion: 'p1', authority: { kind: 'trusted_rule', ruleRef: 'test' } } });
  task('month-task', from);
  task('historical-task', '2026-11-01T00:00:00.000Z');
  task('reopened-task', '2026-11-01T00:00:00.000Z');
  store.saveRecord({ id: 'reopen', taskId: 'reopened-task', eventId: 'feedback-event', kind: 'manual_reopen',
    previousIteration: 1, nextIteration: 2, previousState: 'closed', expectedVersion: 1,
    idempotencyKey: 'reopen', actor: { kind: 'human', id: 'owner' }, reason: 'Regression', at: from });
  const add = (id: string, fields: Partial<Run>) => store.saveRun({ id, taskId: 'month-task', iteration: 1,
    stage: 'develop', status: 'succeeded', priority: 0, attempt: 0, createdAt: from, agentKind: 'qoder', ...fields });
  add('start', { usage: { kind: 'credits', credits: 12.5 }, endedAt: to });
  add('last', { status: 'failed', createdAt: '2026-12-31T15:59:59.999Z', usage: { kind: 'credits', credits: 7.5 } });
  add('missing', { status: 'running' });
  add('started-later', { createdAt: '2026-11-29T00:00:00.000Z', startedAt: from, usage: { kind: 'credits', credits: 5 } });
  add('next', { startedAt: to, usage: { kind: 'credits', credits: 500 } });
  add('before', { createdAt: '2026-11-30T15:59:59.999Z', usage: { kind: 'credits', credits: 500 } });
  add('tokens', { agentKind: 'tokens-only', usage: { kind: 'actual', inputTokens: 10, outputTokens: 20 } });
  add('zero', { agentKind: 'zero', usage: { kind: 'credits', credits: 0 } });
  add('historical', { taskId: 'historical-task', usage: { kind: 'credits', credits: 500 } });
  add('reopened', { taskId: 'reopened-task', usage: { kind: 'credits', credits: 3 } });
  add('old-worker', { agentKind: 'removed', usage: { kind: 'credits', credits: 99 } });
  assert.deepEqual(readWorkerUsage(store, ['qoder', 'tokens-only', 'unused', 'zero'], [from, to]), [
    { kind: 'qoder', credits: 28, totalRuns: 5, reportedRuns: 4, daily: [{ day: 1, credits: 20.5 }, { day: 31, credits: 7.5 }] },
    { kind: 'tokens-only', credits: null, totalRuns: 1, reportedRuns: 0, daily: [{ day: 1, credits: null }] },
    { kind: 'unused', credits: 0, totalRuns: 0, reportedRuns: 0, daily: [] },
    { kind: 'zero', credits: 0, totalRuns: 1, reportedRuns: 1, daily: [{ day: 1, credits: 0 }] },
  ]);
});

test('worker usage reads current database values on every request and switches month', t => {
  const store = new SqliteStore(':memory:', { fixture: [] });
  t.after(() => store.close());
  const period = ['2026-12-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z'];
  store.saveTask({ id: 'task', title: 'Task', scope: 'Test', repoKey: 'repo', state: 'developing',
    iteration: 1, priority: 0, createdAt: period[0]!, updatedAt: period[0]!,
    mandate: { sourceEventId: 'event', repoKey: 'repo', goal: 'Test', allowedActions: ['investigate'], maxAutoRisk: 'low',
      policyVersion: 'p1', authority: { kind: 'trusted_rule', ruleRef: 'test' } } });
  const run: Run = { id: 'run', taskId: 'task', iteration: 1, stage: 'develop', status: 'running', priority: 0,
    attempt: 0, agentKind: 'qoder', createdAt: period[0]!, usage: { kind: 'credits', credits: 10 } };
  store.saveRun(run);
  assert.equal(readWorkerUsage(store, ['qoder'], period)[0]?.credits, 10);
  store.replaceRun({ ...run, usage: { kind: 'credits', credits: 20 } }, 'running');
  assert.equal(readWorkerUsage(store, ['qoder'], period)[0]?.credits, 20);
  assert.equal(readWorkerUsage(store, ['qoder'], ['2027-01-01T00:00:00.000Z', '2027-02-01T00:00:00.000Z'])[0]?.credits, 0);
  assert.deepEqual(readWorkerUsage(store, [], period), []);
});
