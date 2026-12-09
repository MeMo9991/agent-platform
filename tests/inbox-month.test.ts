import test from 'node:test';
import assert from 'node:assert/strict';
import { SqliteStore } from '../src/storage/sqlite/store.js';
import { startLocalApi } from '../src/api/local.js';
import { createKernelCoordinator } from './kernel-fixture.js';

test('monthly inbox filters every lane before pagination and preserves historical tasks', async () => {
  const store = new SqliteStore(':memory:', { fixture: [] });
  let server: Awaited<ReturnType<typeof startLocalApi>> | undefined;
  try {
    // December in UTC+8 includes the previous UTC day's evening; January is excluded.
    const from = '2026-11-30T16:00:00.000Z';
    const to = '2026-12-31T16:00:00.000Z';
    const periods = [
      ['before', '2026-11-30T15:59:59.999Z'], ['start', from],
      ['last', '2026-12-31T15:59:59.999Z'], ['next', to],
    ] as const;
    store.registerSource('fixture', 'fixture', 'fixture', true);
    for (const [period, at] of periods) {
      for (const state of ['waiting_human', 'investigating', 'blocked', 'closed'] as const) {
        const id = `${period}-${state}`;
        store.saveTask({ id, title: id, scope: 'Test', repoKey: 'repo', state, iteration: 1, priority: 0,
          createdAt: at, updatedAt: to,
          mandate: { sourceEventId: 'event', repoKey: 'repo', goal: 'Test', allowedActions: ['investigate'],
            maxAutoRisk: 'low', policyVersion: 'p1', authority: { kind: 'trusted_rule', ruleRef: 'test' } } });
        if (state === 'waiting_human') store.saveRecord({ id: `question-${id}`, taskId: id, kind: 'question',
          status: 'open', prompt: 'Test', at: to });
        if (state === 'investigating') store.saveRun({ id: `run-${id}`, taskId: id, iteration: 1,
          stage: 'investigate', status: 'running', priority: 0, attempt: 0, createdAt: to });
      }
      const { eventId } = store.accept({ sourceId: 'fixture', externalId: period, objectKey: period,
        revision: '1', kind: 'bug', title: period, body: 'Test', attachments: [], metaData: {} });
      store.db.prepare("UPDATE source_event SET received_at=?,status='needs_human' WHERE id=?").run(at, eventId);
    }
    for (const [id, at] of [['start-closed', from], ['last-closed', '2026-12-31T15:59:59.999Z']]) {
      store.saveRecord({ id: `resolved-${id}`, taskId: id!, kind: 'state_change', from: 'new', to: 'closed',
        reason: 'Test', actor: { kind: 'human', id: 'owner' }, at: at! });
    }
    server = await startLocalApi(store, createKernelCoordinator(store, {}, 'p1', 'test', 'qoder', ['repo']),
      { actorId: 'owner', dashboard: { actorId: 'owner', repoKeys: ['repo'], workerKinds: ['qoder'], agentLinks: periods.map(([period, checkedAt]) =>
        ({ kind: period, linked: false, detail: 'Test', checkedAt })) } });
    const root = `http://127.0.0.1:${server.port}`;
    const query = new URLSearchParams({ from, to });
    const response = await fetch(`${root}/api/inbox?${query}`);
    assert.equal(response.status, 200);
    const inbox = await response.json();
    assert.deepEqual(inbox.taskResolutions, [{ day: 1, count: 1 }, { day: 31, count: 1 }]);
    assert.deepEqual(inbox.workerUsage, [{ kind: 'qoder', credits: 0, totalRuns: 0, reportedRuns: 0, daily: [] }]);
    for (const [lane, field, suffix] of [
      ['requests', 'taskId', 'waiting_human'], ['running', 'taskId', 'investigating'],
      ['tasks', 'id', 'blocked'], ['completed', 'id', 'closed'],
    ] as const) {
      assert.deepEqual(inbox[lane].map((row: Record<string, string>) => row[field]).sort(),
        [`last-${suffix}`, `start-${suffix}`]);
      const paged = await (await fetch(`${root}/api/inbox?${query}&limit=1`)).json();
      assert.equal(paged[lane].length, 1);
      assert.deepEqual(paged.taskResolutions, inbox.taskResolutions);
      assert.match(paged[lane][0][field], /^(start|last)-/);
    }
    assert.ok(inbox.requests.every((row: { taskUpdatedAt: string }) => row.taskUpdatedAt === to));
    assert.ok(inbox.running.every((row: { taskUpdatedAt: string }) => row.taskUpdatedAt === to));
    assert.ok(inbox.tasks.every((row: { updatedAt: string }) => row.updatedAt === to));
    assert.deepEqual(inbox.events.map((row: { title: string }) => row.title).sort(), ['last', 'start']);
    assert.deepEqual(inbox.notices.map((row: { id: string }) => row.id).sort(), ['agent-link:last', 'agent-link:start']);
    assert.equal(Object.keys(inbox.taskCredits).length, 8);
    const unfiltered = await (await fetch(`${root}/api/inbox`)).json();
    assert.equal(unfiltered.completed.length, 4);
    const tasks = await (await fetch(`${root}/api/tasks`)).json();
    assert.equal(tasks.total, 16);
    assert.ok(tasks.items.some((row: { id: string }) => row.id === 'before-closed'));
    for (const invalid of ['from=invalid&to=invalid', `from=${from}`, `from=${to}&to=${from}`]) {
      assert.equal((await fetch(`${root}/api/inbox?${invalid}`)).status, 409);
    }
  } finally { await server?.stop(); store.close(); }
});
