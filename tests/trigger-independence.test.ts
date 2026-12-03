import test from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { platformConfig } from '../src/configuration/config.js';
import { scheduleConfig, scheduledTask, type ScheduleConfig } from '../src/configuration/schedules.js';
import { createScheduledRuntime, withScheduledSources } from '../src/bootstrap/schedules/start-schedules.js';
import { sourceAdapters, type SourceAdapter } from '../src/bootstrap/source-adapters.js';
import { createKernelCoordinator } from '../src/agent/kernel/coordinator.js';
import { receivePush } from '../src/event/ingress.js';
import type { NormalizedSourceEvent, PushSource } from '../src/event/model.js';

const platform = () => platformConfig.parse({ agents: [], budget: { maxRunMs: 1000 }, policyRef: 'p1',
  delivery: { scheduleEnabled: false },
  projectGroups: [{ projectKey: 'project', repositories: [{ repoKey: 'repo', provider: 'github',
    hostUrl: 'https://github.com', projectRef: 'test/repo', targetBranch: 'main', credentialsRef: 'unconfigured' }] }] });
const fact = (sourceId: string): NormalizedSourceEvent => ({ sourceId, externalId: sourceId, revision: '1',
  kind: 'issue', title: `Investigate ${sourceId}`, body: 'Evidence', attachments: [], repoKey: 'repo', metaData: {} });
const noAuth = async () => { throw new Error('No credentials should be loaded'); };
const noNetwork: typeof fetch = async () => { throw new Error('No network expected'); };
const kernel = (runtime: ReturnType<typeof createScheduledRuntime>) => createKernelCoordinator(runtime.store,
  { ...runtime.sourceRepoKeys, 'manual:repo': 'repo' }, 'p1', 'fixture', 'qoder', ['repo'], { find: () => ({ candidates: [], complete: true }) });

for (const disabledKind of ['devops-defect-poll', 'github-pr-poll']) {
  test(`disabling ${disabledKind} leaves other polling, manual input and inbox processing active without an API`, async () => {
    const created: string[] = [];
    const adapters = Object.fromEntries(Object.entries(sourceAdapters).map(([kind, adapter]) => [kind, {
      ...adapter, createHandler(_platform, ingress) {
        created.push(adapter.scheduleKind!);
        return async task => { await ingress.accept(fact(task.id)); };
      }, attachmentReader() { throw new Error('Attachment readers must stay lazy'); },
    } satisfies SourceAdapter]));
    const tasks = scheduleConfig.parse({ tasks: [
      { id: 'devops', kind: 'devops-defect-poll', businessProjectId: 1, projectKey: 'project',
        enabled: disabledKind !== 'devops-defect-poll', runOnStart: true, intervalSeconds: 60 },
      { id: 'github', kind: 'github-pr-poll', projectKey: 'project',
        enabled: disabledKind !== 'github-pr-poll', runOnStart: true, intervalSeconds: 60 },
    ] });
    const runtime = createScheduledRuntime(':memory:', platform(), tasks, noAuth,
      (_id, error) => { throw error; }, noNetwork, adapters);
    try {
      runtime.start();
      await new Promise<void>(done => setImmediate(done));
      assert.deepEqual(created, tasks.tasks.filter(task => task.enabled).map(task => task.kind));
      const stopped = tasks.tasks.find(task => !task.enabled)!;
      await assert.rejects(runtime.ingress.accept(fact(stopped.id)), /not registered or enabled/);
      await runtime.ingress.accept({ ...fact('manual:repo'), kind: 'manual_task' });
      assert.equal(kernel(runtime).processPending(), 2);
      assert.equal(runtime.store.db.prepare('SELECT count(*) AS n FROM task').get()?.n, 2);
      assert.equal(runtime.store.db.prepare("SELECT count(*) AS n FROM run WHERE status='queued'").get()?.n, 2);
      assert.equal(runtime.platform.interaction, undefined);
      assert.equal(runtime.platform.delivery.scheduleEnabled, false);
    } finally { await runtime.stop(); }
  });
}

test('a registered test source and verified push reuse ingress and normal routing', async () => {
  const configured = platform();
  configured.sources = [{ id: 'push-test', kind: 'test', configRef: 'test', enabled: true, projectKey: 'project' }];
  const runtime = createScheduledRuntime(':memory:', configured, { tasks: [] }, noAuth,
    (_id, error) => { throw error; }, noNetwork, { test: { metadataFields: [] } });
  try {
    const adapter: PushSource = { async verifyAndNormalize(_raw, headers) {
      if (headers.signature !== 'verified') throw new Error('Invalid signature');
      return [fact('push-test')];
    } };
    await assert.rejects(receivePush('push-test', adapter, new Uint8Array(), {}, runtime.ingress), /signature/);
    await assert.rejects(receivePush('push-test', { async verifyAndNormalize() {
      return [fact('push-test'), fact('manual:repo')];
    } }, new Uint8Array(), {}, runtime.ingress), /identity mismatch/);
    assert.equal(runtime.store.listPending(10).length, 0);
    const accepted = await receivePush('push-test', adapter, new Uint8Array(), { signature: 'verified' }, runtime.ingress);
    assert.equal(kernel(runtime).processPending(), 1);
    const stored = runtime.store.get(accepted[0]!.eventId)!;
    assert.equal(stored.status, 'done');
    assert.equal(runtime.store.db.prepare('SELECT count(*) AS n FROM task').get()?.n, 1);
  } finally { await runtime.stop(); }
  assert.throws(() => createScheduledRuntime(':memory:', configured, { tasks: [] }, noAuth,
    () => {}, noNetwork), /Unknown source kind test/);
});

test('disabled sources finish accepted messages and retain history after adapter removal', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-platform-source-history-'));
  const configured = platform();
  configured.sources = [{ id: 'test-source', kind: 'test', configRef: 'test', enabled: true, projectKey: 'project' }];
  const database = join(directory, 'state.sqlite3');
  let readersCreated = 0;
  const adapters: Record<string, SourceAdapter> = { test: { metadataFields: [], attachmentReader(sourceId) {
    readersCreated++;
    return { async open(requestedId) { assert.equal(requestedId, sourceId); return new ReadableStream(); } };
  } } };
  let runtime = createScheduledRuntime(database, configured, { tasks: [] }, noAuth, () => {}, noNetwork, adapters);
  try {
    const accepted = await runtime.ingress.accept(fact('test-source'));
    assert.equal(readersCreated, 0);
    await runtime.stop();
    configured.sources[0]!.enabled = false;
    runtime = createScheduledRuntime(database, configured, { tasks: [] }, noAuth, () => {}, noNetwork, adapters);
    runtime.start();
    await assert.rejects(runtime.ingress.accept(fact('test-source')), /not registered or enabled/);
    assert.equal(kernel(runtime).processPending(), 1);
    const taskId = String(runtime.store.db.prepare('SELECT id FROM task').get()?.id);
    assert.equal(runtime.store.getTask(taskId)?.state, 'queued');
    assert.equal(readersCreated, 0);
    await runtime.attachmentReaders['test-source']!.open('test-source', { id: 'file', kind: 'file', sourceRef: 'file' });
    assert.equal(readersCreated, 1);
    await runtime.stop();
    configured.sources = [];
    runtime = createScheduledRuntime(database, configured, { tasks: [] }, noAuth, () => {}, noNetwork, {});
    assert.equal(runtime.store.get(accepted.eventId)?.sourceId, 'test-source');
    assert.equal(runtime.store.getTask(taskId)?.state, 'queued');
    assert.ok(Number(runtime.store.db.prepare('SELECT count(*) AS n FROM task_record WHERE task_id=?').get(taskId)?.n) > 0);
    assert.equal(runtime.attachmentReaders['test-source'], undefined);
  } finally { await runtime.stop(); rmSync(directory, { recursive: true, force: true }); }
});

test('registered non-GitHub polling passes shared validation while GitHub retains its repository restriction', () => {
  const configured = platform();
  const repo = configured.projectGroups[0]!.repositories[0]!;
  repo.provider = 'gitlab';
  repo.hostUrl = 'https://gitlab.example';
  const base = { id: 'gitlab-scan', projectKey: 'project', enabled: true, runOnStart: false, intervalSeconds: 60 };
  // Simulate adding a typed polling schema and registration without adding a production provider.
  const testTask = scheduledTask.options[1].extend({ kind: z.literal('gitlab-test-poll') })
    .parse({ ...base, kind: 'gitlab-test-poll' });
  const schedule = { tasks: [testTask] } as unknown as ScheduleConfig;
  const adapters = { 'gitlab-test': { metadataFields: [], scheduleKind: 'gitlab-test-poll' } };
  assert.deepEqual(withScheduledSources(configured, schedule, adapters).sources, [{
    id: base.id, kind: 'gitlab-test', configRef: base.id, enabled: true, projectKey: 'project',
  }]);
  const github = scheduleConfig.parse({ tasks: [{ ...base, kind: 'github-pr-poll' }] });
  assert.throws(() => withScheduledSources(configured, github), /GitHub PR scan requires GitHub repositories/);
  configured.projectGroups[0]!.repositories = [];
  assert.throws(() => withScheduledSources(configured, github), /GitHub PR scan requires GitHub repositories/);
});

test('stopping scans drains accepted input and keeps storage open for final executor results', async () => {
  const entered = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const tasks = scheduleConfig.parse({ tasks: [{ id: 'scan', kind: 'github-pr-poll', projectKey: 'project',
    enabled: true, runOnStart: true, intervalSeconds: 60 }] });
  const runtime = createScheduledRuntime(':memory:', platform(), tasks, noAuth,
    (_id, error) => { throw error; }, noNetwork, {
      'github-pr': { ...sourceAdapters['github-pr']!, createHandler(_platform, ingress) {
        return async task => { entered.resolve(); await finish.promise; await ingress.accept(fact(task.id)); };
      } },
    });
  try {
    runtime.start();
    await entered.promise;
    const first = runtime.stopScanning();
    assert.equal(runtime.stopScanning(), first);
    let stopped = false;
    void first.then(() => { stopped = true; });
    await Promise.resolve();
    assert.equal(stopped, false);
    finish.resolve();
    await first;
    assert.equal(runtime.store.listPending(10).length, 1);
    assert.equal(kernel(runtime).processPending(), 1);
    assert.equal(runtime.store.db.prepare('SELECT count(*) AS n FROM task').get()?.n, 1);
    assert.throws(() => runtime.start(), /already started or stopped/);
    runtime.closeStore();
    runtime.closeStore();
    assert.throws(() => runtime.store.listPending(10), /not open|closed/);
  } finally { finish.resolve(); await runtime.stop(); }
});
