import test from 'node:test';
import assert from 'node:assert/strict';
import { SqliteStore } from '../src/storage/sqlite/store.js';
import { EventRevisionConflict } from '../src/event/facts.js';
import { pollSource } from '../src/event/poll.js';
import { createEventIngress } from '../src/event/ingress.js';
import { createTaskCandidateFinder } from '../src/agent/router/candidate-finder.js';
import { normalizeDefect, defectMetadataFields } from '../src/event/sources/devops/defects.js';
import { createEventLoop, createKernelCoordinator } from './kernel-fixture.js';
import { startLocalApi } from '../src/api/local.js';

const sourceId = 'fixture';
const event = { sourceId, externalId: 'A', objectKey: 'A', revision: '1', kind: 'bug',
  title: '编译任务无法启动', body: '依赖解析失败', repoKey: 'repo', attachments: [], metaData: {} };

test('same revision compares stable facts and preserves the original event and inbox on conflict', async () => {
  const store = new SqliteStore(':memory:', { [sourceId]: ['priority', 'environment'] });
  try {
    store.registerSource(sourceId, 'fixture', 'fixture', true);
    const original = { ...event, metaData: { priority: 'high', environment: 'test' }, attachments: [
      { id: 'old', sourceRef: 'file/old', stableKey: 'file', kind: 'image' as const }] };
    const first = store.accept(original);
    assert.deepEqual(store.accept({ ...original, metaData: { environment: 'test', priority: 'high' } }),
      { eventId: first.eventId, duplicate: true });
    for (const changed of [{ body: 'different' }, { title: 'different' }, { objectKey: 'B' },
      { metaData: { priority: 'low', environment: 'test' } },
      { attachments: [{ id: 'new', sourceRef: 'file/new', stableKey: 'other-file', kind: 'image' as const }] }]) {
      assert.throws(() => store.accept({ ...original, ...changed }), error =>
        error instanceof EventRevisionConflict && error.eventId === first.eventId);
    }
    assert.equal(store.get(first.eventId)?.body, original.body);
    assert.equal(store.get(first.eventId)?.attachments[0]?.sourceRef, 'file/old');
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM source_event').get()?.n, 1);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM kernel_inbox').get()?.n, 1);
    assert.deepEqual(store.accept({ ...original, attachments: [
      { id: 'new', sourceRef: 'file/new', stableKey: 'file', kind: 'image' }] }),
      { eventId: first.eventId, duplicate: true });
    assert.equal(store.get(first.eventId)?.attachments[0]?.sourceRef, 'file/new');
    const ingress = createEventIngress(store, { [sourceId]: ['priority', 'environment'] });
    const counts = await pollSource({ async read() { return { events: [original,
      { ...original, body: 'conflicting content' }, { ...event, externalId: 'B', objectKey: 'B' }] }; } }, ingress);
    assert.deepEqual(counts, { scanned: 3, added: 1, duplicates: 1, conflicts: 1 });
    await assert.rejects(pollSource({ async read() { throw new Error('unavailable'); } }, ingress), /unavailable/);
  } finally { store.close(); }
});

test('human association atomically binds only the object, promotes context and indexes linked facts', () => {
  const store = new SqliteStore(':memory:', { [sourceId]: [] });
  try {
    store.registerSource(sourceId, 'fixture', 'fixture', true);
    store.accept(event);
    createEventLoop(store, { [sourceId]: 'repo' }, 'p1', 'fixture', 'qoder').processOne();
    const taskId = String(store.db.prepare('SELECT id FROM task').get()?.id);
    const linked = store.accept({ ...event, externalId: 'B', objectKey: 'B', threadKey: 'discussion',
      title: '产品清单导出缺少颜色配置', body: '选择蓝色车型导出后颜色字段为空' });
    createEventLoop(store, {}, 'p1', 'fixture', 'qoder').processOne();
    store.saveSubscription({ taskId, sourceId, targetKind: 'object', targetKey: 'B', mode: 'context' });
    const coordinator = createKernelCoordinator(store, {}, 'p1', 'fixture', 'qoder', ['repo']);
    const decision = { choice: 'existing_task' as const, eventId: linked.eventId, taskId,
      actor: { kind: 'human' as const, id: 'owner' }, at: new Date().toISOString(),
      idempotencyKey: 'bind-B', reason: 'Confirmed same root cause' };
    store.db.exec(`CREATE TRIGGER fail_audit BEFORE UPDATE OF routing_data ON source_event
      WHEN json_extract(NEW.routing_data,'$.humanDecision') IS NOT NULL
      BEGIN SELECT RAISE(ABORT,'audit failed'); END`);
    assert.throws(() => coordinator.resolveHumanRoute(decision), /audit failed/);
    assert.equal(store.get(linked.eventId)?.status, 'needs_human');
    assert.equal(store.db.prepare("SELECT mode FROM subscription WHERE target_key='B'").get()?.mode, 'context');
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM task_record WHERE event_id=? AND kind='event_link'")
      .get(linked.eventId)?.n, 0);
    store.db.exec('DROP TRIGGER fail_audit');
    assert.equal(coordinator.resolveHumanRoute(decision), taskId);
    assert.equal(coordinator.resolveHumanRoute(decision), taskId);
    assert.equal(store.db.prepare("SELECT mode FROM subscription WHERE target_key='B'").get()?.mode, 'handle');
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM subscription WHERE target_key='discussion'").get()?.n, 0);
    const facts = store.get(linked.eventId)!;
    const candidates = createTaskCandidateFinder(store).find({ ...facts, id: 'C', externalId: 'C', objectKey: 'C' }, 'repo');
    assert.equal(candidates.candidates.length, 1);
    assert.equal(candidates.candidates[0]?.taskId, taskId);
    assert.ok(candidates.candidates[0]?.evidence.some(item => item.sourceRef === linked.eventId));
    const update = store.accept({ ...event, externalId: 'B', objectKey: 'B', revision: '2' });
    createEventLoop(store, { [sourceId]: 'repo' }, 'p1', 'fixture', 'qoder').processOne();
    assert.equal(store.get(update.eventId)?.routingData?.taskId, taskId);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM task').get()?.n, 1);
  } finally { store.close(); }
});

test('DevOps feedback ignores modification clock but detects same-revision content conflicts', () => {
  const store = new SqliteStore(':memory:', { [sourceId]: defectMetadataFields });
  try {
    store.registerSource(sourceId, 'devops-defect', 'fixture', true);
    const raw = { id: 1, subject: '复测反馈', businessProjectId: 42, type: 'defect' as const, statusId: 3166017,
      description: '', descriptionId: 'description', gmtCreated: '2026-11-01 10:00:00',
      gmtModified: '2026-12-01 10:00:00', priority: 'HIGH', environment: 'test' };
    const config = { sourceId, businessProjectId: 42 };
    const detail = { body: '复测失败', attachments: [] };
    const first = store.accept(normalizeDefect(raw, config, detail));
    const repeat = normalizeDefect({ ...raw, gmtModified: '2026-12-01 11:00:00' }, config, detail);
    assert.deepEqual(store.accept(repeat), { eventId: first.eventId, duplicate: true });
    assert.throws(() => store.accept({ ...repeat, body: 'adapter forgot to advance revision' }), EventRevisionConflict);
  } finally { store.close(); }
});

test('unrouted DevOps updates leave one actionable snapshot and retain the old content', () => {
  const store = new SqliteStore(':memory:', { [sourceId]: defectMetadataFields });
  try {
    store.registerSource(sourceId, 'devops-defect', 'fixture', true);
    const raw = { id: 1, subject: '待路由缺陷', businessProjectId: 42, type: 'defect' as const, statusId: 3166016,
      description: '', descriptionId: 'description', gmtCreated: '2026-11-01 10:00:00',
      gmtModified: '2026-12-01 10:00:00', priority: 'HIGH', environment: 'test' };
    const snapshot = (modified: string, body: string, project = 42) => normalizeDefect(
      { ...raw, businessProjectId: project, gmtModified: modified }, { sourceId, businessProjectId: project },
      { body, attachments: [] });
    const first = store.accept(snapshot('2026-12-01 10:00:00', '描述\n评论一'));
    const loop = createEventLoop(store, {}, 'p1', 'fixture', 'qoder');
    loop.processOne();
    assert.equal(store.get(first.eventId)?.status, 'needs_human');
    const second = store.accept(snapshot('2026-12-01 11:00:00', '描述\n评论一\n评论二'));
    assert.equal(store.get(first.eventId)?.status, 'done');
    assert.equal(store.get(first.eventId)?.routingData?.supersededBy, second.eventId);
    assert.equal(store.get(first.eventId)?.body, '描述\n评论一');
    loop.processOne();
    const coordinator = createKernelCoordinator(store, {}, 'p1', 'fixture', 'qoder', ['repo']);
    assert.throws(() => coordinator.resolveHumanRoute({ choice: 'ignored', eventId: first.eventId,
      actor: { kind: 'human', id: 'owner' }, at: new Date().toISOString(),
      idempotencyKey: 'stale-decision', reason: '旧页面' }), /updated/);
    const delayed = store.accept(snapshot('2026-12-01 10:30:00', '延迟送达的旧评论'));
    assert.equal(store.get(delayed.eventId)?.status, 'done');
    assert.equal(store.get(delayed.eventId)?.routingData?.supersededBy, second.eventId);
    assert.equal(store.get(second.eventId)?.status, 'needs_human');
    const otherProject = store.accept(snapshot('2026-12-01 12:00:00', '另一项目相同编号', 43));
    assert.equal(store.get(otherProject.eventId)?.status, 'pending');
    assert.equal(store.get(second.eventId)?.status, 'needs_human');
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM source_event WHERE status IN ('pending','needs_human')").get()?.n, 2);
    assert.deepEqual(store.accept(snapshot('2026-12-01 11:00:00', '描述\n评论一\n评论二')),
      { eventId: second.eventId, duplicate: true });
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM source_event').get()?.n, 4);
    store.db.prepare("UPDATE source_event SET status='needs_human',routing_data=NULL WHERE id=?").run(first.eventId);
    assert.equal(store.coalesceUnroutedDevopsEvents(), 1);
    assert.equal(store.get(first.eventId)?.routingData?.supersededBy, second.eventId);
    assert.equal(store.coalesceUnroutedDevopsEvents(), 0);
  } finally { store.close(); }
});

test('DevOps updates after routing remain followups on the existing task', () => {
  const store = new SqliteStore(':memory:', { [sourceId]: defectMetadataFields });
  try {
    store.registerSource(sourceId, 'devops-defect', 'fixture', true);
    const raw = { id: 2, subject: '路线保存异常', businessProjectId: 42, type: 'defect' as const, statusId: 3166016,
      description: '', descriptionId: 'description', gmtCreated: '2026-11-01 10:00:00',
      gmtModified: '2026-12-01 10:00:00', priority: 'HIGH', environment: 'test' };
    const normalized = normalizeDefect(raw, { sourceId, businessProjectId: 42 },
      { body: '保存时报错', attachments: [] }, { repoKey: 'repo', reason: 'repository-name' });
    const first = store.accept(normalized);
    const loop = createEventLoop(store, { [sourceId]: 'repo' }, 'p1', 'fixture', 'qoder');
    loop.processOne();
    const taskId = store.db.prepare('SELECT id FROM task WHERE origin_event_id=?').get(first.eventId)?.id;
    assert.ok(taskId);
    const update = store.accept(normalizeDefect({ ...raw, gmtModified: '2026-12-01 11:00:00' },
      { sourceId, businessProjectId: 42 }, { body: '保存时报错\n评论：补充重现步骤', attachments: [] },
      { repoKey: 'repo', reason: 'repository-name' }));
    assert.equal(store.get(first.eventId)?.routingData?.supersededBy, undefined);
    loop.processOne();
    assert.equal(store.get(update.eventId)?.routingData?.taskId, taskId);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM task').get()?.n, 1);
  } finally { store.close(); }
});

test('inbox exposes only the latest DevOps snapshot and old event pages link to it', async () => {
  const store = new SqliteStore(':memory:', { [sourceId]: defectMetadataFields });
  let server: Awaited<ReturnType<typeof startLocalApi>> | undefined;
  try {
    store.registerSource(sourceId, 'devops-defect', 'fixture', true);
    const loop = createEventLoop(store, {}, 'p1', 'fixture', 'qoder');
    const accept = (revision: string) => {
      const result = store.accept({ ...event, revision, body: `描述\n评论版本 ${revision}`,
        metaData: { businessProjectId: 42, gmtModified: `2026-12-01 10:0${revision}:00` } });
      loop.processOne();
      return result.eventId;
    };
    const first = accept('1');
    accept('2');
    const latest = accept('3');
    server = await startLocalApi(store, createKernelCoordinator(store, {}, 'p1', 'fixture', 'qoder', ['repo']),
      { actorId: 'owner', dashboard: { actorId: 'owner', repoKeys: ['repo'] } });
    const root = `http://127.0.0.1:${server.port}`;
    const inbox = await (await fetch(`${root}/api/inbox`)).json();
    assert.deepEqual(inbox.events.map((item: { id: string }) => item.id), [latest]);
    const old = await (await fetch(`${root}/api/events/${first}`)).json();
    assert.equal(old.supersededBy, latest);
    assert.equal(old.body, '描述\n评论版本 1');
    const stale = await fetch(`${root}/api/events/${first}/routes`, { method: 'POST',
      headers: { 'content-type': 'application/json' }, body: JSON.stringify({ choice: 'ignored',
        idempotencyKey: 'stale-http', reason: '基于旧页面的决定' }) });
    assert.equal(stale.status, 409);
    assert.match((await stale.json()).error, /updated/);
    assert.equal(store.get(latest)?.status, 'needs_human');
  } finally { await server?.stop(); store.close(); }
});
