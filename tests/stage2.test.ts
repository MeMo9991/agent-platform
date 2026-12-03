import { stringify } from 'yaml';
import { createConfigFixture } from './config-fixture.js';
import { readConfigDocuments } from '../src/configuration/documents.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStore } from '../src/storage/sqlite/store.js';
import { createEventIngress } from '../src/event/ingress.js';
import { createDefectSource, defectMetadataFields, normalizeDefect, parseDefectComments, parseDefectDetail, parseDescription } from '../src/event/sources/devops/defects.js';
import { createDefectApiReaders } from '../src/event/sources/devops/client.js';
import { createDevopsAttachmentReader } from '../src/event/sources/devops/attachment.js';
import { pollSource } from '../src/event/poll.js';
import { createScheduledRuntime } from '../src/bootstrap/schedules/start-schedules.js';

const config = { sourceId: 'devops-assigned', businessProjectId: 4655971863, pageSize: 2 };
const item = (id: number) => ({ id, subject: `缺陷 ${id}`, businessProjectId: config.businessProjectId,
  type: 'defect', statusId: 3166016, description: null, descriptionId: `description-${id}`,
  gmtCreated: '2026-11-04 18:43:27', gmtModified: '2026-11-04 18:43:27', priority: 'HIGH', environment: 'uat' });
const imageUrl = 'https://devops.faw.cn/api/document/fileRelation/getRelatedFile/0390cd20012045eabb6f934eb3bb5432/f2588fdaaacd4f7d975e615e64ec03d0';
const description = JSON.stringify(['root', {},
  ['p', {}, ['span', {}, '[缺陷描述]：'], ['span', {}, '中文详情']],
  ['p', {}, ['img', { src: imageUrl }]],
  ['p', {}, ['span', {}, '[重现步骤]：'], ['span', {}, '点击按钮']]]);
const page = (pageNum: number, list: ReturnType<typeof item>[], total = 3) => ({ code: '200', success: true,
  data: { pageNum, pageSize: 2, total, list } });
const detail = (id: number) => ({ code: '200', success: true, data: { ...item(id), description } });

test('detail adapter extracts visible text and opaque image reference', () => {
  const parsed = parseDefectDetail(detail(1), 1, config.businessProjectId);
  const event = normalizeDefect(parsed.item, config, parsed.description);
  assert.equal(event.title, '缺陷 1');
  assert.equal(event.body, '[缺陷描述]：中文详情\n[重现步骤]：点击按钮');
  assert.deepEqual(event.attachments, [{ id: 'f2588fdaaacd4f7d975e615e64ec03d0', kind: 'image',
    sourceRef: 'devops-file/0390cd20012045eabb6f934eb3bb5432/f2588fdaaacd4f7d975e615e64ec03d0',
    stableKey: 'devops-file/0390cd20012045eabb6f934eb3bb5432' }]);
  assert.equal(event.repoKey, undefined);
  assert.equal(event.metaData.descriptionId, 'description-1');
  assert.equal(event.revision, normalizeDefect(parsed.item, config, parsed.description).revision);
  assert.notEqual(event.revision, normalizeDefect({ ...parsed.item, subject: '修改后的缺陷' }, config, parsed.description).revision);
  assert.notEqual(event.revision, normalizeDefect(parsed.item, config,
    parseDescription(description.replace('0390cd20012045eabb6f934eb3bb5432', 'a'.repeat(32)))).revision);
  assert.throws(() => parseDefectDetail(detail(1), 2, config.businessProjectId));
  assert.throws(() => parseDescription(JSON.stringify(['img', { src: 'https://evil.example/file' }])));
});

test('two-page scan persists pending events, deduplicates repeats and recovers after a failed page', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-platform-devops-'));
  const path = join(directory, 'events.sqlite3');
  const metadata = { [config.sourceId]: [...defectMetadataFields] };
  let failPageTwo = true;
  let attachmentToken = 'a'.repeat(32);
  try {
    const store = new SqliteStore(path, metadata);
    store.registerSource(config.sourceId, 'devops-defect', 'devops-assigned-config', true);
    const ingress = createEventIngress(store, metadata);
    const source = createDefectSource(config,
      async number => {
        if (number === 2 && failPageTwo) throw new Error('page two failed');
        return number === 1 ? page(1, [item(1), item(2)]) : page(2, [item(3)]);
      }, async id => ({ ...detail(id), data: { ...detail(id).data,
        description: description.replace(/f2588fdaaacd4f7d975e615e64ec03d0/g, attachmentToken) } }),
      undefined, async () => ({ code: '200', success: true, data: [] }));
    await assert.rejects(pollSource(source, ingress), /page two failed/);
    assert.equal(store.listPending(10).length, 2);
    failPageTwo = false;
    assert.deepEqual(await pollSource(source, ingress), { scanned: 3, added: 1, duplicates: 2, conflicts: 0 });
    assert.equal(store.listPending(10).length, 3);
    attachmentToken = 'b'.repeat(32);
    assert.deepEqual(await pollSource(source, ingress), { scanned: 3, added: 0, duplicates: 3, conflicts: 0 });
    assert.equal(store.listPending(10).length, 3);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM task').get()?.n, 0);
    store.close();
    const reopened = new SqliteStore(path, metadata);
    const pending = reopened.listPending(10);
    assert.equal(pending.length, 3);
    assert.equal(reopened.get(pending[0]!.id)?.body, '[缺陷描述]：中文详情\n[重现步骤]：点击按钮');
    assert.equal(reopened.get(pending[0]!.id)?.attachments[0]?.id, attachmentToken);
    reopened.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('version five DevOps duplicates are archived without recreating the routed event', () => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-platform-devops-revision-'));
  const path = join(directory, 'events.sqlite3');
  const metadata = { [config.sourceId]: defectMetadataFields };
  try {
    const store = new SqliteStore(path, metadata);
    store.registerSource(config.sourceId, 'devops-defect', 'fixture', true);
    const parsed = parseDefectDetail(detail(1), 1, config.businessProjectId);
    const event = normalizeDefect(parsed.item, config, parsed.description);
    const { association, ...historicalEvent } = event;
    const historical = { ...historicalEvent,
      attachments: event.attachments.map(({ stableKey, ...ref }) => ref) };
    const first = store.accept({ ...historical, revision: 'old-revision-1' }).eventId;
    const second = store.accept({ ...historical, revision: 'old-revision-2' }).eventId;
    store.db.prepare("UPDATE source_event SET status='done' WHERE id=?").run(first);
    store.db.prepare("UPDATE source_event SET status='needs_human' WHERE id=?").run(second);
    store.db.exec('DROP TABLE kernel_inbox; DROP TABLE task_stop_work; DROP TABLE delivery_dispatch; DROP TABLE delivery_work; PRAGMA user_version=5');
    store.close();

    const upgraded = new SqliteStore(path, metadata);
    try {
      assert.deepEqual(upgraded.get(first)?.association, association);
      assert.equal(upgraded.get(first)?.attachments[0]?.stableKey, event.attachments[0]?.stableKey);
      assert.deepEqual(upgraded.accept(event), { eventId: first, duplicate: true });
      assert.equal(upgraded.get(second)?.status, 'done');
      assert.deepEqual(upgraded.get(second)?.routingData, {
        kind: 'ignored', reason: 'Duplicate DevOps defect snapshot', duplicateOf: first,
      });
      assert.equal(upgraded.db.prepare('SELECT count(*) AS n FROM source_event').get()?.n, 2);
    } finally { upgraded.close(); }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('HTTP readers send list and detail requests without storing credentials', async () => {
  const calls: Array<{ url: string; body: Record<string, unknown>; auth: string | null }> = [];
  const request: typeof fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    calls.push({ url: String(input), body: init?.body ? JSON.parse(String(init.body)) : {}, auth: headers.get('Authorization') });
    return new Response(JSON.stringify({ code: '200', success: true }), { status: 200 });
  };
  const readers = createDefectApiReaders(config, async () => ({ Authorization: 'Bearer test-only' }), request);
  await readers.readPage(1);
  await readers.readDetail(11406133);
  await readers.readComments(11406133);
  assert.deepEqual(calls.map(call => new URL(call.url).pathname.split('/').at(-1)), ['list', 'query', 'treeList']);
  assert.deepEqual(calls[0]?.body.statusIdList, [3166016, 3166017, 3166019]);
  assert.equal(new URL(calls[2]!.url).searchParams.get('itemId'), '11406133');
  assert.equal(new URL(calls[2]!.url).searchParams.get('businessProjectId'), String(config.businessProjectId));
  assert.equal(calls[0]?.body.pageNum, 1);
  assert.equal(calls[1]?.body.itemId, 11406133);
  assert.equal(calls[1]?.body.businessProjectId, String(config.businessProjectId));
  assert.equal(calls[0]?.auth, 'Bearer test-only');
  await assert.rejects(createDefectApiReaders(config, async () => ({}), request).readPage(1), /authorization is unavailable/);
});

test('image reader only opens validated same-source references with bounded image content', async () => {
  const ref = parseDescription(description).attachments[0]!;
  const reader = createDevopsAttachmentReader(config.sourceId, async () => ({ Authorization: 'Bearer test-only' }),
    async (input, init) => {
      assert.equal(String(input), imageUrl);
      assert.equal(init?.redirect, 'manual');
      return new Response(new Uint8Array([1, 2, 3]), { headers: { 'Content-Type': 'image/png' } });
    });
  const stream = await reader.open(config.sourceId, ref);
  const chunks: number[] = [];
  for await (const chunk of stream) chunks.push(...chunk);
  assert.deepEqual(chunks, [1, 2, 3]);
  await assert.rejects(reader.open('other-source', ref));
  await assert.rejects(reader.open(config.sourceId, { ...ref, sourceRef: 'https://evil.example/file' }));
});

test('DevOps image redirects only to its attachment host without forwarding credentials', async () => {
  const ref = parseDescription(description).attachments[0]!;
  let location = 'https://devops-obs.faw.cn/image.png?signature=fixture';
  let downloads = 0;
  const reader = createDevopsAttachmentReader(config.sourceId,
    async () => ({ Authorization: 'Bearer test-only', Cookie: 'session=fixture' }),
    async (input, init) => {
      if (String(input) === imageUrl) {
        assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer test-only');
        assert.equal(init?.redirect, 'manual');
        return new Response(null, { status: 302, headers: { location } });
      }
      downloads++;
      assert.equal(String(input), location);
      assert.equal(init?.headers, undefined);
      assert.equal(init?.credentials, 'omit');
      assert.equal(init?.redirect, 'error');
      return new Response(new Uint8Array([1]), { headers: { 'Content-Type': 'image/png' } });
    });
  const stream = await reader.open(config.sourceId, ref);
  assert.equal((await stream.getReader().read()).value?.[0], 1);
  location = 'https://devops-obs.faw.cn.example.org/image.png';
  await assert.rejects(reader.open(config.sourceId, ref), /Untrusted DevOps attachment redirect/);
  assert.equal(downloads, 1);
});

test('configured DevOps task starts and reads list and detail through the registered handler', async () => {
  const scheduled = { ...createConfigFixture().schedules[0]!, businessProjectId: config.businessProjectId, enabled: true, runOnStart: true };
  assert.equal(scheduled.intervalSeconds, 300);
  const directory = mkdtempSync(join(tmpdir(), 'agent-platform-runtime-'));
  const repoPath = join(directory, 'repo');
  mkdirSync(repoPath);
  execFileSync('git', ['init', '-q', repoPath]);
  execFileSync('git', ['-C', repoPath, 'remote', 'add', 'origin', 'https://github.com/MeMo9991/agent-platform.git']);
  const platform = createConfigFixture().platform;
  const repo = platform.projectGroups[0].repositories.pop();
  repo.localPath = repoPath;
  platform.projectGroups[1] = { projectKey: 'devops-project-cloudbom', repositories: [repo],
    defaultRepoKey: 'agent-platform', searchRoot: directory };
  const local = join(directory, 'local.yaml');
  writeFileSync(local, stringify({ platform, schedules: [scheduled] }));
  const paths: string[] = [];
  const request: typeof fetch = async (input, init) => {
    const path = String(input).split('/').at(-1)!;
    paths.push(path);
    assert.equal(new Headers(init?.headers).get('Authorization'), 'Bearer test-only');
    return Response.json(new URL(String(input)).pathname.endsWith('/treeList')
      ? { code: '200', success: true, data: [] } : path === 'list' ? { code: '200', success: true,
      data: { pageNum: 1, pageSize: 10, total: 1, list: [item(11406133)] } } : detail(11406133));
  };
  try {
    const configured = readConfigDocuments({ local });
    const runtime = createScheduledRuntime(join(directory, 'events.sqlite3'), configured.platform, configured.schedules,
      async () => ({ Authorization: 'Bearer test-only' }), error => { throw error; }, request);
    runtime.start();
    await runtime.stop();
    assert.equal(paths.length, 3);
    assert.deepEqual(paths.slice(0, 2), ['list', 'query']);
    assert.ok(paths[2]?.startsWith('treeList?'));
    const reopened = new SqliteStore(join(directory, 'events.sqlite3'), { [config.sourceId]: defectMetadataFields });
    assert.deepEqual(reopened.listPending(10).map(event => [event.externalId, event.repoKey,
      event.metaData.repositorySelection]), [['11406133', 'agent-platform', 'default']]);
    reopened.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('every supported defect status includes comment threads and fails closed when comments are unavailable', async () => {
  const comment = (id: number, text: string, children: unknown[] | null = null) => ({
    id, itemId: 1, gmtCreated: `2026-11-25T11:34:0${id}.000+00:00`,
    content: JSON.stringify(['root', {}, ['p', {}, ['span', {}, text]]]), children,
  });
  for (const statusId of [3166016, 3166017, 3166019]) {
    let refuse = true;
    let commentText = '可以';
    const source = createDefectSource(config, async () => page(1, [item(1)], 1),
      async () => ({ ...detail(1), data: { ...detail(1).data, statusId } }), undefined, async id => {
        assert.equal(id, 1);
        if (refuse) throw new Error('Comments unavailable');
        return { code: '200', success: true, data: [comment(3, commentText), comment(1, '下周五', [comment(2, '测试')])] };
      });
    await assert.rejects(source.read(), /Comments unavailable/);
    refuse = false;
    const { events: [feedback] } = await source.read();
    assert.equal(feedback?.metaData.statusId, statusId);
    assert.deepEqual(feedback?.association,
      { scope: String(config.businessProjectId), phase: String(statusId), continueTask: statusId !== 3166016 });
    assert.match(feedback!.body, /中文详情[\s\S]+- 下周五\n  - 回复：测试\n- 可以$/);
    assert.equal(feedback?.attachments.length, 1);
    commentText = '评论已补充';
    const changed = (await source.read()).events[0]!;
    assert.notEqual(changed.revision, feedback?.revision);
    assert.match(changed.body, /评论已补充/);
    assert.equal(changed.metaData.gmtModified, feedback?.metaData.gmtModified);
  }
});

test('successful DevOps comment responses can have null data for an empty thread', () => {
  assert.equal(parseDefectComments({ code: '200', success: true, data: null }, 1), '');
  assert.equal(parseDefectComments({ code: '200', success: true, data: [] }, 1), '');
  assert.throws(() => parseDefectComments({ code: '500', success: false, data: null }, 1));
});
