import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStore } from '../src/storage/sqlite/store.js';
import { createKernelCoordinator } from '../src/agent/kernel/coordinator.js';
import { createTaskCandidateFinder } from '../src/agent/router/candidate-finder.js';
import { startLocalApi } from '../src/api/local.js';
import { createManualAttachmentReader } from '../src/event/sources/manual/attachment.js';
import { completeTakeover } from '../src/interaction/task-use-cases.js';
import { deleteTask } from '../src/agent/kernel/task-decisions.js';
import { submitLocalTaskCommand } from '../src/agent/kernel/task-control.js';
import { submitStopCommand } from '../src/agent/kernel/stop-inbox.js';
import { createStopWorker, processStopInbox } from './kernel-fixture.js';
import { createGitWorkspaceManager } from '../src/agent/worker/workspace.js';

test('task deletion keeps live Runs and external delivery evidence', () => {
  const store = new SqliteStore(':memory:');
  try {
    const at = new Date().toISOString();
    store.saveTask({ id: 'task', repoKey: 'repo', title: 'Task', scope: 'Task', state: 'blocked', iteration: 1,
      priority: 0, createdAt: at, updatedAt: at, mandate: { sourceEventId: 'event', repoKey: 'repo', goal: 'Task',
        allowedActions: ['investigate'], maxAutoRisk: 'low', policyVersion: 'p1',
        authority: { kind: 'trusted_rule', ruleRef: 'test' } } });
    const run = { id: 'run', taskId: 'task', iteration: 1, stage: 'investigate' as const, status: 'running' as const,
      priority: 0, attempt: 1, createdAt: at };
    store.saveRun(run);
    const coordinator = createKernelCoordinator(store, {}, 'p1', 'test', 'qoder', ['repo'], createTaskCandidateFinder(store));
    assert.throws(() => deleteTask(store, coordinator.submitInput, 'task', 'owner'), /active Run/);
    assert.ok(store.getRun('run'));
    store.replaceRun({ ...run, status: 'failed', endedAt: at }, 'running');
    store.saveRecord({ id: 'effect', taskId: 'task', kind: 'effect', action: 'open_pr', idempotencyKey: 'effect',
      status: 'uncertain', subjectSha: 'a'.repeat(40), at });
    assert.throws(() => deleteTask(store, coordinator.submitInput, 'task', 'owner'), /delivery records/);
    assert.ok(store.getRecord('effect'));
  } finally { store.close(); }
});

test('task detail explains a stored verify check failure', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-platform-check-reason-'));
  const store = new SqliteStore(':memory:');
  let server: Awaited<ReturnType<typeof startLocalApi>> | undefined;
  try {
    const at = new Date().toISOString();
    const sha = 'a'.repeat(40);
    store.saveTask({ id: 'task', repoKey: 'repo', title: 'Task', scope: 'Task',
      mandate: { sourceEventId: 'event', repoKey: 'repo', goal: 'Task', allowedActions: ['investigate'],
        maxAutoRisk: 'low', policyVersion: 'p1', authority: { kind: 'trusted_rule', ruleRef: 'test' } },
      state: 'blocked', iteration: 1, priority: 0, baseRef: sha, createdAt: at, updatedAt: at });
    store.saveRun({ id: 'verify', taskId: 'task', iteration: 1, stage: 'verify', status: 'failed',
      priority: 0, attempt: 0, commitSha: sha, createdAt: at });
    store.saveRecord({ id: 'report', taskId: 'task', runId: 'verify', kind: 'agent_report',
      status: 'failed', summary: 'Fixed-SHA verification lacks passing command evidence', at });
    store.saveRecord({ id: 'check', taskId: 'task', runId: 'verify', kind: 'check', subjectSha: sha,
      command: 'mvn', args: ['verify'], timeoutMs: 1000, startedAt: at, endedAt: at,
      result: 'failed', exitCode: 1, logRef: join(directory, 'check.log'), terminationConfirmed: true, at });
    const coordinator = createKernelCoordinator(store, {}, 'p1', 'manual', 'qoder', ['repo']);
    server = await startLocalApi(store, coordinator, { credentialFile: join(directory, 'token'),
      actorId: 'owner', roles: ['command'], dashboard: { actorId: 'owner', repoKeys: ['repo'] } });
    assert.equal((await fetch(`http://127.0.0.1:${server.port}/inbox`)).status, 401);
    assert.equal((await fetch(`http://127.0.0.1:${server.port}/api/config`,
      { headers: { origin: `http://127.0.0.1:${server.port}` } })).status, 200);
    const response = await fetch(`http://127.0.0.1:${server.port}/api/tasks/task`);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).runs[0].reason,
      'Fixed-SHA check mvn failed (exit 1); inspect its check log');
    store.db.prepare(`INSERT INTO dashboard_command
      (idempotency_key,actor_id,task_id,kind,reason,task_version) VALUES (?,?,?,?,?,?)`)
      .run('old-command', 'owner', 'task', 'retry', 'old', 1);
    store.db.prepare(`INSERT INTO subscription (task_id,source_id,target_kind,target_key,mode)
      VALUES (?,?,?,?,?)`).run('task', 'manual:repo', 'thread', 'thread', 'handle');
    const denied = await fetch(`http://127.0.0.1:${server.port}/api/tasks/task`,
      { method: 'DELETE', headers: { origin: 'https://example.com' } });
    assert.equal(denied.status, 403);
    assert.ok(store.getTask('task'));
    const deleted = await fetch(`http://127.0.0.1:${server.port}/api/tasks/task`,
      { method: 'DELETE' });
    assert.equal(deleted.status, 200);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM dashboard_command WHERE task_id=?').get('task')?.n, 0);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM subscription WHERE task_id=?').get('task')?.n, 0);
  } finally { await server?.stop(); store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('stage four accepts one image task, routes it and versions commands', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-platform-stage4-'));
  const images = join(directory, 'images');
  const store = new SqliteStore(':memory:', { 'manual:repo': ['contentDigest'] });
  store.registerSource('manual:repo', 'manual', 'repo', true);
  const coordinator = createKernelCoordinator(store, { 'manual:repo': 'repo' }, 'p1', 'manual',
    'qoder', ['repo'], createTaskCandidateFinder(store));
  let server: Awaited<ReturnType<typeof startLocalApi>> | undefined;
  try {
    server = await startLocalApi(store, coordinator, { credentialFile: join(directory, 'token'),
      actorId: 'owner', roles: ['route', 'submit', 'command'], dashboard: { actorId: 'owner',
        repoKeys: ['repo'], imageDirectory: images,
        attachmentReaders: { 'manual:repo': createManualAttachmentReader('manual:repo', images) } } });
    const token = readFileSync(join(directory, 'token'), 'utf8');
    const request = async (path: string, body?: unknown) => {
      const response = await fetch(`http://127.0.0.1:${server!.port}${path}`, {
        method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${token}`,
          ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
      return { status: response.status, body: await response.json() as Record<string, any> };
    };
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO/a6p0AAAAASUVORK5CYII=';
    const input = { repoKey: 'repo', body: '修复中文截图中的问题', idempotencyKey: 'submit-1',
      images: [{ data: png, mimeType: 'image/png' }] };
    const first = await request('/api/events', input);
    assert.equal(first.status, 202, JSON.stringify(first.body));
    const second = await request('/api/events', input);
    assert.equal(second.status, 202);
    assert.equal(second.body.eventId, first.body.eventId);
    assert.equal(second.body.duplicate, true);
    assert.equal((await request('/api/events', { ...input, body: 'different' })).status, 409);
    assert.equal((await request('/api/events', { ...input, repoKey: 'unknown' })).status, 409);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM source_event').get()?.n, 1);
    coordinator.processPending();
    assert.equal(store.get(String(first.body.eventId))?.status, 'needs_human');
    const route = await request(`/api/events/${first.body.eventId}/routes`, { choice: 'new_task',
      repoKey: 'repo', reason: '独立任务', idempotencyKey: 'route-1' });
    assert.equal(route.status, 200, JSON.stringify(route.body));
    const taskId = String(route.body.taskId);
    const detail = await request(`/api/tasks/${taskId}`);
    assert.equal(detail.status, 200);
    assert.ok(detail.body.task.version >= 2);
    assert.equal(JSON.stringify(detail.body).includes(directory), false);
    const image = await fetch(`http://127.0.0.1:${server.port}/api/events/${first.body.eventId}/images/${detail.body.events[0].attachments[0].id}`,
      { headers: { authorization: `Bearer ${token}` } });
    assert.equal(image.status, 200);
    assert.equal(image.headers.get('content-type'), 'image/png');
    assert.equal((await fetch(`http://127.0.0.1:${server.port}/api/events/${first.body.eventId}/images/${detail.body.events[0].attachments[0].id}`)).status, 200);
    assert.equal((await request(`/api/tasks/${taskId}/commands`, { kind: 'pause', expectedVersion: 1,
      idempotencyKey: 'pause-old', reason: 'review' })).status, 202);
    assert.equal(processStopInbox(store), true);
    assert.equal((await request(`/api/tasks/${taskId}`)).body.stopCommand.status, 'rejected');
    const version = Number(detail.body.task.version);
    const paused = await request(`/api/tasks/${taskId}/commands`, { kind: 'pause', expectedVersion: version,
      idempotencyKey: 'pause-1', reason: '' });
    assert.equal(paused.status, 202, JSON.stringify(paused.body));
    assert.equal(paused.body.status, 'pending');
    assert.equal(store.getTask(taskId)?.state, 'queued');
    assert.equal(processStopInbox(store), true);
    assert.equal(store.getTask(taskId)?.state, 'paused');
    const replay = await request(`/api/tasks/${taskId}/commands`, { kind: 'pause', expectedVersion: version,
      idempotencyKey: 'pause-1' });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.status, 'done');
    assert.equal(replay.body.commandId, paused.body.commandId);
    assert.equal((await request(`/api/tasks/${taskId}/commands`, { kind: 'takeover',
      expectedVersion: replay.body.version, idempotencyKey: 'takeover-disabled' })).status, 410);
    assert.equal(store.getTask(taskId)?.owner, undefined);
    assert.equal(store.db.prepare('SELECT reason FROM dashboard_command WHERE idempotency_key=?').get('pause-1')?.reason,
      '操作人未填写原因');
    const split = await request(`/api/tasks/${taskId}/split`, { expectedVersion: paused.body.version,
      description: '独立的新增问题，需要单独调查', idempotencyKey: 'split-1' });
    assert.equal(split.status, 410);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM source_event WHERE external_id LIKE ?').get('%:split:%')?.n, 0);
  } finally { await server?.stop(); store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('an answer-only operator cannot submit or command through the dashboard', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-platform-stage4-role-'));
  const store = new SqliteStore(':memory:');
  const coordinator = createKernelCoordinator(store, {}, 'p1', 'test', 'qoder', ['repo'], createTaskCandidateFinder(store));
  let server: Awaited<ReturnType<typeof startLocalApi>> | undefined;
  try {
    server = await startLocalApi(store, coordinator, { credentialFile: join(directory, 'token'),
      actorId: 'owner', roles: ['answer'], dashboard: { actorId: 'owner', repoKeys: ['repo'],
        imageDirectory: join(directory, 'images'), attachmentReaders: {} } });
    const headers = { 'content-type': 'application/json' };
    const base = `http://127.0.0.1:${server.port}`;
    const config = await (await fetch(`${base}/api/config`, { headers })).json();
    assert.deepEqual(config.roles, ['answer']);
    assert.equal((await fetch(`${base}/api/events`, { method: 'POST', headers,
      body: JSON.stringify({ repoKey: 'repo', body: 'work', idempotencyKey: 'one' }) })).status, 409);
    assert.equal((await fetch(`${base}/api/tasks/any/commands`, { method: 'POST', headers,
      body: JSON.stringify({ kind: 'cancel', expectedVersion: 1, idempotencyKey: 'one', reason: 'test' }) })).status, 409);
    assert.equal((await fetch(`${base}/api/tasks/any`, { method: 'DELETE', headers })).status, 403);
    assert.equal((await fetch(`${base}/api/tasks/any/content-reviews`, { method: 'POST', headers,
      body: JSON.stringify({ expectedVersion: 1, targetKind: 'result', targetId: 'run',
        text: '未经授权的结论', idempotencyKey: 'review-one' }) })).status, 400);
    assert.equal((await fetch(`${base}/api/tasks/any/review-findings`, { method: 'POST', headers,
      body: JSON.stringify({}) })).status, 409);
    assert.equal((await fetch(`${base}/api/tasks/any/reviews/any/draft-findings`, { headers })).status, 403);
    assert.equal((await fetch(`${base}/api/tasks/any/developments/any/diff`, { headers })).status, 403);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM source_event').get()?.n, 0);
  } finally { await server?.stop(); store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('historical development preview includes all changes since the first task base', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-platform-cumulative-diff-'));
  const clone = join(directory, 'clones', 'develop-two');
  mkdirSync(clone, { recursive: true });
  mkdirSync(join(directory, 'evidence'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: clone, encoding: 'utf8' }).trim();
  const store = new SqliteStore(':memory:');
  let server: Awaited<ReturnType<typeof startLocalApi>> | undefined;
  try {
    git('init', '-q'); git('config', 'user.email', 'test@example.test'); git('config', 'user.name', 'Test');
    writeFileSync(join(clone, 'file.txt'), 'before\n'); git('add', '.'); git('commit', '-qm', 'base');
    const base = git('rev-parse', 'HEAD');
    writeFileSync(join(clone, 'file.txt'), 'middle\n'); git('add', '.'); git('commit', '-qm', 'first');
    const first = git('rev-parse', 'HEAD');
    writeFileSync(join(clone, 'file.txt'), 'final\n'); git('add', '.'); git('commit', '-qm', 'second');
    const second = git('rev-parse', 'HEAD');
    const firstPatch = join(directory, 'evidence', 'first.patch');
    const secondPatch = join(directory, 'evidence', 'second.patch');
    writeFileSync(firstPatch, git('diff', base, first), { mode: 0o600 });
    writeFileSync(secondPatch, git('diff', first, second), { mode: 0o600 });
    const at = new Date().toISOString();
    store.saveTask({ id: 'task', repoKey: 'repo', title: 'Work', scope: 'Work',
      mandate: { sourceEventId: 'event', repoKey: 'repo', goal: 'Work', allowedActions: ['investigate'],
        maxAutoRisk: 'low', policyVersion: 'p1', authority: { kind: 'trusted_rule', ruleRef: 'test' } },
      state: 'waiting_human', iteration: 1, priority: 0, createdAt: at, updatedAt: at });
    for (const [id, baseSha, commitSha, diffRef] of [
      ['develop-one', base, first, firstPatch], ['develop-two', first, second, secondPatch],
    ]) {
      store.saveRun({ id, taskId: 'task', iteration: 1, stage: 'develop', status: 'succeeded',
        priority: 0, attempt: 1, commitSha, workspaceRef: clone, createdAt: at });
      store.saveRecord({ id, taskId: 'task', runId: id, kind: 'development', baseSha, commitSha,
        diffRef, postCheckVerified: true, at });
    }
    const coordinator = createKernelCoordinator(store, {}, 'p1', 'manual', 'qoder', ['repo']);
    server = await startLocalApi(store, coordinator, { credentialFile: join(directory, 'token'),
      actorId: 'owner', roles: ['command'], dashboard: { actorId: 'owner', repoKeys: ['repo'],
        evidenceRoot: directory } });
    const response = await fetch(`http://127.0.0.1:${server.port}/api/tasks/task/developments/develop-two/diff`,
      { headers: { authorization: `Bearer ${readFileSync(join(directory, 'token'), 'utf8')}` } });
    assert.equal(response.status, 200);
    const preview = await response.json() as { content: string; baseSha: string; commitSha: string };
    assert.equal(preview.baseSha, base);
    assert.equal(preview.commitSha, second);
    assert.match(preview.content, /-before/);
    assert.match(preview.content, /\+final/);
    assert.doesNotMatch(preview.content, /middle/);
  } finally { await server?.stop(); store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('automatically routed submission exposes its Task through the event link', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-platform-stage4-route-link-'));
  const store = new SqliteStore(':memory:', { 'manual:repo': ['contentDigest'] });
  store.registerSource('manual:repo', 'manual', 'repo', true);
  const coordinator = createKernelCoordinator(store, { 'manual:repo': 'repo' }, 'p1', 'manual',
    'qoder', ['repo'], createTaskCandidateFinder(store));
  let server: Awaited<ReturnType<typeof startLocalApi>> | undefined;
  try {
    server = await startLocalApi(store, coordinator, { credentialFile: join(directory, 'token'),
      actorId: 'owner', roles: ['submit', 'command'], dashboard: { actorId: 'owner', repoKeys: ['repo'],
        imageDirectory: join(directory, 'images'), attachmentReaders: {} } });
    const headers = { authorization: `Bearer ${readFileSync(join(directory, 'token'), 'utf8')}`,
      'content-type': 'application/json' };
    const base = `http://127.0.0.1:${server.port}`;
    const submission = { repoKey: 'repo', body: '调查独立的服务启动错误并给出修复建议', idempotencyKey: 'automatic-1' };
    const first = await (await fetch(`${base}/api/events`, { method: 'POST', headers,
      body: JSON.stringify(submission) })).json();
    assert.equal(first.taskId, undefined);
    coordinator.processPending();
    const event = await (await fetch(`${base}/api/events/${first.eventId}`, { headers })).json();
    assert.equal(event.status, 'done');
    assert.equal(typeof event.taskId, 'string');
    assert.equal(store.getTask(event.taskId)?.originEventId, first.eventId);
    const repeated = await (await fetch(`${base}/api/events`, { method: 'POST', headers,
      body: JSON.stringify(submission) })).json();
    assert.equal(repeated.taskId, event.taskId);
    store.handbackEvent(event.taskId, first.eventId, 'Needs another owner');
    const handedBack = await (await fetch(`${base}/api/events/${first.eventId}`, { headers })).json();
    assert.equal(handedBack.taskId, undefined);
    assert.equal((await fetch(`${base}/api/tasks/${event.taskId}`, { method: 'DELETE', headers })).status, 409);
    const cancel = await fetch(`${base}/api/tasks/${event.taskId}/commands`, { method: 'POST', headers,
      body: JSON.stringify({ kind: 'cancel', expectedVersion: store.taskVersion(event.taskId)!,
        reason: 'Handed back', idempotencyKey: 'cancel-handback' }) });
    assert.equal(cancel.status, 202);
    assert.equal((await cancel.json()).status, 'pending');
    assert.equal(processStopInbox(store), true);
    assert.equal((await fetch(`${base}/api/tasks/${event.taskId}`, { method: 'DELETE', headers })).status, 200);
    assert.equal((await fetch(`${base}/api/tasks/${event.taskId}`, { headers })).status, 404);
  } finally { await server?.stop(); store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('human route can create a related Task from a closed candidate', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-platform-stage4-parent-'));
  const store = new SqliteStore(':memory:', { 'manual:repo': ['contentDigest'] });
  store.registerSource('manual:repo', 'manual', 'repo', true);
  const at = new Date().toISOString();
  store.saveTask({ id: 'closed-parent', repoKey: 'repo', title: '数据库启动故障调查', scope: '数据库启动故障调查',
    mandate: { sourceEventId: 'old-event', repoKey: 'repo', goal: '调查故障',
      allowedActions: ['investigate'], maxAutoRisk: 'low', policyVersion: 'p1',
      authority: { kind: 'trusted_rule', ruleRef: 'test' } },
    state: 'closed', iteration: 1, priority: 0, createdAt: at, updatedAt: at });
  const coordinator = createKernelCoordinator(store, { 'manual:repo': 'repo' }, 'p1', 'manual',
    'qoder', ['repo'], createTaskCandidateFinder(store));
  let server: Awaited<ReturnType<typeof startLocalApi>> | undefined;
  try {
    server = await startLocalApi(store, coordinator, { credentialFile: join(directory, 'token'),
      actorId: 'owner', roles: ['submit', 'route'], dashboard: { actorId: 'owner', repoKeys: ['repo'],
        imageDirectory: join(directory, 'images'), attachmentReaders: {} } });
    const headers = { authorization: `Bearer ${readFileSync(join(directory, 'token'), 'utf8')}`,
      'content-type': 'application/json' };
    const base = `http://127.0.0.1:${server.port}`;
    const accepted = await (await fetch(`${base}/api/events`, { method: 'POST', headers,
      body: JSON.stringify({ repoKey: 'repo', body: '数据库启动故障调查，发现新的相关症状', idempotencyKey: 'related' }) })).json();
    coordinator.processPending();
    const event = await (await fetch(`${base}/api/events/${accepted.eventId}`, { headers })).json();
    assert.equal(event.status, 'needs_human');
    assert.ok(event.routing.candidates.some((candidate: { taskId: string }) => candidate.taskId === 'closed-parent'));
    const routed = await (await fetch(`${base}/api/events/${accepted.eventId}/routes`, { method: 'POST', headers,
      body: JSON.stringify({ choice: 'new_task', repoKey: 'repo', parentTaskId: 'closed-parent',
        reason: '旧故障的新症状', idempotencyKey: 'parent-route' }) })).json();
    assert.equal(store.getTask(routed.taskId)?.parentTaskId, 'closed-parent');
    assert.notDeepEqual(store.getTask(routed.taskId)?.mandate, store.getTask('closed-parent')?.mandate);
  } finally { await server?.stop(); store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('scheduled human routing can approve investigation once and requires both roles', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-platform-route-approval-'));
  const sourceId = 'scheduled';
  const store = new SqliteStore(':memory:', { [sourceId]: [] });
  store.registerSource(sourceId, 'fixture', 'fixture', true);
  const sources = new Set([sourceId]);
  const coordinator = createKernelCoordinator(store, {}, 'p1', 'fixture', 'qoder', ['repo'],
    createTaskCandidateFinder(store), undefined, undefined, undefined, undefined, undefined, undefined, undefined, sources);
  try {
    for (const canApprove of [false, true]) {
      const server = await startLocalApi(store, coordinator, {
        credentialFile: join(directory, 'token'), actorId: 'owner',
        roles: canApprove ? ['route', 'approve'] : ['route'],
        dashboard: { actorId: 'owner', repoKeys: ['repo'], investigationApprovalSources: sources,
          imageDirectory: join(directory, 'images'), attachmentReaders: {} },
      });
      try {
        const { eventId } = store.accept({ sourceId, externalId: String(canApprove), revision: '1',
          kind: 'bug', title: 'Scheduled defect', body: '', attachments: [], metaData: {} });
        coordinator.processPending();
        const base = `http://127.0.0.1:${server.port}`;
        const headers = { authorization: `Bearer ${readFileSync(join(directory, 'token'), 'utf8')}`,
          'content-type': 'application/json' };
        const event = await (await fetch(`${base}/api/events/${eventId}`, { headers })).json();
        assert.equal(event.investigationApprovalRequired, true);
        const decision = { eventId, choice: 'new_task', repoKey: 'repo', reason: 'Human routing',
          idempotencyKey: `route-${canApprove}`, approveInvestigation: true };
        const route = (path: string, approveInvestigation: boolean) =>
          fetch(`${base}${path}`, { method: 'POST', headers, body: JSON.stringify({ ...decision, approveInvestigation }) });
        const path = `/api/events/${eventId}/routes`;
        if (!canApprove) {
          assert.equal((await route('/routes', true)).status, 403);
          const forbidden = await route(path, true);
          assert.equal(forbidden.ok, false);
          assert.equal((await forbidden.json()).error, 'Approve role required');
          assert.equal(store.get(eventId)?.status, 'needs_human');
        }
        const response = await route(path, canApprove);
        assert.equal(response.status, 200);
        const { taskId } = await response.json();
        assert.equal(store.getTask(taskId)?.state, canApprove ? 'queued' : 'waiting_human');
        assert.equal((await (await route(path, canApprove)).json()).taskId, taskId);
        assert.equal(store.db.prepare('SELECT count(*) AS n FROM run WHERE task_id=?').get(taskId)?.n, canApprove ? 1 : 0);
        assert.equal(store.db.prepare("SELECT status FROM task_record WHERE task_id=? AND kind='approval_request'")
          .get(taskId)?.status, canApprove ? 'approved' : 'open');
        assert.equal(store.db.prepare("SELECT count(*) AS n FROM task_record WHERE task_id=? AND kind='approval'")
          .get(taskId)?.n, canApprove ? 1 : 0);
      } finally { await server.stop(); }
    }
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('task detail exposes sanitized questions, withholds other unreviewed text and returns path-free evidence', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-platform-stage4-evidence-'));
  const store = new SqliteStore(':memory:');
  const coordinator = createKernelCoordinator(store, {}, 'p1', 'test', 'qoder', ['repo'], createTaskCandidateFinder(store));
  let server: Awaited<ReturnType<typeof startLocalApi>> | undefined;
  try {
    const at = new Date().toISOString();
    const log = join(directory, `run-${createHash('sha256').update('session').digest('hex')}.json`);
    const conclusion = '调查完成，文件 /Users/test/private.js 已核查；token: Bearer demo-secret\nAuthorization: Bearer super-secret';
    const stdout = JSON.stringify({ type: 'result', session_id: 'session', subtype: 'success',
      is_error: false, result: conclusion });
    writeFileSync(log, JSON.stringify({ runId: 'run', nativeSessionId: 'session', exitCode: 0,
      closedAt: at, terminationConfirmed: true, stdout }), { mode: 0o600 });
    mkdirSync(join(directory, 'evidence'));
    mkdirSync(join(directory, 'check-logs'));
    const diff = join(directory, 'evidence', 'change.patch');
    const checkLog = join(directory, 'check-logs', 'check.log');
    writeFileSync(diff, 'diff --git a/a.ts b/a.ts\n+safe change\n', { mode: 0o600 });
    writeFileSync(checkLog, 'passed', { mode: 0o600 });
    store.saveTask({ id: 'task', repoKey: 'repo', title: 'Work', scope: 'Investigate',
      mandate: { sourceEventId: 'event', repoKey: 'repo', goal: 'Investigate', allowedActions: ['investigate'],
        maxAutoRisk: 'low', policyVersion: 'p1', authority: { kind: 'trusted_rule', ruleRef: 'test' } },
      state: 'queued', iteration: 1, priority: 0, createdAt: at, updatedAt: at });
    store.saveRun({ id: 'run', taskId: 'task', iteration: 1, stage: 'develop', status: 'failed',
      priority: 0, attempt: 1, agentKind: 'qoder', sessionId: 'session', resultRef: log, createdAt: at });
    store.saveRecord({ id: 'old-result-publication', taskId: 'task', kind: 'content_review',
      targetKind: 'result', targetId: 'run', text: '历史 Run 结论', status: 'published',
      actor: { kind: 'human', id: 'owner' }, idempotencyKey: 'old-result', at });
    store.saveRecord({ id: 'report', taskId: 'task', runId: 'run', kind: 'agent_report',
      status: 'succeeded', summary: log, at });
    store.saveRecord({ id: 'secret-progress', taskId: 'task', runId: 'run', kind: 'agent_report',
      status: 'progress', summary: 'Authorization: Bearer progress-secret', at });
    store.saveRecord({ id: 'secret-question', taskId: 'task', runId: 'run', kind: 'question',
      status: 'open', prompt: 'Can you check token: Bearer question-secret?', at });
    store.saveRecord({ id: 'development', taskId: 'task', runId: 'run', kind: 'development',
      baseSha: 'a'.repeat(40), commitSha: 'b'.repeat(40), diffRef: diff, postCheckVerified: true,
      postCheckError: 'token: Bearer error-secret', at });
    const unrelated = join(directory, 'unrelated.txt');
    writeFileSync(unrelated, 'private', { mode: 0o600 });
    store.saveRecord({ id: 'unrelated', taskId: 'task', runId: 'run', kind: 'development',
      baseSha: 'a'.repeat(40), commitSha: 'b'.repeat(40), diffRef: unrelated, postCheckVerified: false, at });
    store.saveRecord({ id: 'check', taskId: 'task', kind: 'check', subjectSha: 'b'.repeat(40),
      command: 'npm', args: ['--config=/Users/test/config', 'token: Bearer check-secret'], timeoutMs: 1000, startedAt: at, endedAt: at,
      result: 'passed', exitCode: 0, logRef: checkLog, terminationConfirmed: true, at });
    store.saveRecord({ id: 'review-secret', taskId: 'task', kind: 'review', subjectSha: 'b'.repeat(40),
      verdict: 'block', findings: [{ file: '/Users/test/private.js', severity: 'high',
        evidence: 'token: Bearer sensitive-review-value', impact: 'Sensitive output' }], at });
    server = await startLocalApi(store, coordinator, { credentialFile: join(directory, 'token'),
      actorId: 'owner', roles: ['answer', 'command'], dashboard: { actorId: 'owner', repoKeys: ['repo'],
        imageDirectory: join(directory, 'images'), attachmentReaders: {}, evidenceRoot: directory } });
    const response = await fetch(`http://127.0.0.1:${server.port}/api/tasks/task`,
      { headers: { authorization: `Bearer ${readFileSync(join(directory, 'token'), 'utf8')}` } });
    assert.equal(response.status, 200);
    const detail = await response.json() as Record<string, any>;
    assert.equal(detail.runs[0].conclusion, undefined);
    assert.equal(detail.runs[0].hasResult, undefined);
    assert.doesNotMatch(JSON.stringify(detail), /历史 Run 结论/);
    assert.equal(detail.records.find((item: any) => item.id === 'secret-progress').summary, 'Agent 记录待审查');
    assert.match(detail.records.find((item: any) => item.id === 'secret-question').prompt, /Can you check/);
    assert.doesNotMatch(JSON.stringify(detail), /\/Users\/test|demo-secret|super-secret|progress-secret|question-secret|error-secret|check-secret|sensitive-review-value/);
    assert.equal(detail.records.find((item: any) => item.id === 'review-secret').findingCount, 1);
    assert.equal(detail.records.find((item: any) => item.id === 'review-secret').findings, undefined);
    const draftResponse = await fetch(`http://127.0.0.1:${server.port}/api/tasks/task/reviews/review-secret/draft-findings`,
      { headers: { authorization: `Bearer ${readFileSync(join(directory, 'token'), 'utf8')}` } });
    assert.equal(draftResponse.status, 200);
    const draft = await draftResponse.json() as { findings: { evidence: string }[] };
    assert.equal(draft.findings.length, 1);
    assert.equal(draft.findings[0]?.evidence, 'token=[已隐藏]');
    assert.doesNotMatch(JSON.stringify(draft), /sensitive-review-value/);
    assert.equal(JSON.stringify(detail).includes(directory), false);
    assert.equal(detail.records.find((item: any) => item.id === 'development').commitSha, 'b'.repeat(40));
    assert.equal(detail.records.find((item: any) => item.id === 'development').diff.sha256,
      createHash('sha256').update(readFileSync(diff)).digest('hex'));
    assert.equal(detail.records.find((item: any) => item.id === 'unrelated').diff.available, false);
    const preview = await fetch(`http://127.0.0.1:${server.port}/api/tasks/task/developments/development/diff`,
      { headers: { authorization: `Bearer ${readFileSync(join(directory, 'token'), 'utf8')}` } });
    assert.equal(preview.status, 200);
    assert.equal((await preview.json() as { content: string }).content, readFileSync(diff, 'utf8'));
    const wrongTask = await fetch(`http://127.0.0.1:${server.port}/api/tasks/other/developments/development/diff`,
      { headers: { authorization: `Bearer ${readFileSync(join(directory, 'token'), 'utf8')}` } });
    assert.equal(wrongTask.status, 404);
    const invalidEvidence = await fetch(`http://127.0.0.1:${server.port}/api/tasks/task/developments/unrelated/diff`,
      { headers: { authorization: `Bearer ${readFileSync(join(directory, 'token'), 'utf8')}` } });
    assert.equal(invalidEvidence.status, 404);
    assert.equal(detail.records.find((item: any) => item.id === 'check').result, 'passed');
    assert.equal(detail.records.find((item: any) => item.id === 'check').log.recordId, 'check');
    const inbox = await fetch(`http://127.0.0.1:${server.port}/api/inbox`,
      { headers: { authorization: `Bearer ${readFileSync(join(directory, 'token'), 'utf8')}` } });
    assert.equal(inbox.status, 200);
    assert.doesNotMatch(JSON.stringify(await inbox.json()), /question-secret/);
    for (const path of ['/inbox', '/tasks/task', '/events/event']) {
      const legacy = await fetch(`http://127.0.0.1:${server.port}${path}`,
        { headers: { authorization: `Bearer ${readFileSync(join(directory, 'token'), 'utf8')}` } });
      assert.doesNotMatch(await legacy.text(), /\/Users\/test|demo-secret|super-secret|progress-secret|question-secret|error-secret|check-secret|"resultRef"|"workspaceRef"/);
    }
    const headers = { authorization: `Bearer ${readFileSync(join(directory, 'token'), 'utf8')}`,
      'content-type': 'application/json' };
    const review = async (targetKind: 'question', targetId: string, text: string) => {
      const response = await fetch(`http://127.0.0.1:${server!.port}/api/tasks/task/content-reviews`,
        { method: 'POST', headers, body: JSON.stringify({ expectedVersion: detail.task.version,
          targetKind, targetId, text, idempotencyKey: `review-${targetId}` }) });
      assert.equal(response.status, 200, await response.text());
    };
    await review('question', 'secret-question', '请确认复现步骤与预期行为');
    const reviewText = await fetch(`http://127.0.0.1:${server.port}/api/tasks/task/content-reviews`,
      { method: 'POST', headers, body: JSON.stringify({ expectedVersion: detail.task.version,
        targetKind: 'review', targetId: 'review-secret', text: '审查意见已人工核对', idempotencyKey: 'review-finding' }) });
    assert.equal(reviewText.status, 200);
    const removedResultReview = await fetch(`http://127.0.0.1:${server.port}/api/tasks/task/content-reviews`,
      { method: 'POST', headers, body: JSON.stringify({ expectedVersion: detail.task.version,
        targetKind: 'result', targetId: 'run', text: '调查完成，已核对代码证据', idempotencyKey: 'review-run' }) });
    assert.equal(removedResultReview.status, 400);
    const published = await (await fetch(`http://127.0.0.1:${server.port}/api/tasks/task`, { headers })).json() as Record<string, any>;
    assert.equal(published.records.find((item: any) => item.id === 'secret-question').prompt, '请确认复现步骤与预期行为');
    assert.equal(published.runs[0].conclusion, undefined);
    assert.equal(published.records.find((item: any) => item.id === 'review-secret').summary, '审查意见已人工核对');
    assert.doesNotMatch(JSON.stringify(published), /sensitive-review-value/);
    assert.doesNotMatch(JSON.stringify(published), /demo-secret|super-secret|question-secret|"resultRef"/);
  } finally { await server?.stop(); store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('inbox separates human requests, active runs, abnormal stops and completed tasks', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-platform-inbox-lanes-'));
  const store = new SqliteStore(':memory:');
  const coordinator = createKernelCoordinator(store, {}, 'p1', 'test', 'qoder', ['repo'], createTaskCandidateFinder(store));
  let server: Awaited<ReturnType<typeof startLocalApi>> | undefined;
  try {
    const at = new Date().toISOString();
    const cases = [
      { id: 'question', state: 'waiting_human', run: 'waiting_human' },
      { id: 'approval', state: 'blocked', run: 'failed' },
      { id: 'abnormal', state: 'waiting_human', run: 'paused' },
      { id: 'manual-pause', state: 'paused', run: 'paused' },
      { id: 'running', state: 'investigating', run: 'running' },
      { id: 'queued', state: 'queued', run: 'queued' },
      { id: 'closed', state: 'closed', run: 'completed' },
      { id: 'merged', state: 'merged', run: 'succeeded' },
      { id: 'released', state: 'released', run: 'succeeded' },
      { id: 'cancelled', state: 'cancelled', run: 'cancelled' },
    ] as const;
    for (const entry of cases) {
      store.saveTask({ id: entry.id, title: `Title ${entry.id}`, scope: 'Investigate', repoKey: 'repo',
        mandate: { sourceEventId: 'event', repoKey: 'repo', goal: 'Investigate', allowedActions: ['investigate'],
          maxAutoRisk: 'low', policyVersion: 'p1', authority: { kind: 'trusted_rule', ruleRef: 'test' } },
        state: entry.state, iteration: 1, priority: 0, createdAt: at, updatedAt: at });
      store.saveRun({ id: `run-${entry.id}`, taskId: entry.id, iteration: 1, stage: 'investigate',
        status: entry.run, priority: 0, attempt: 0, createdAt: at, model: 'Auto',
        usage: entry.id === 'running' || entry.id === 'closed' ? { kind: 'actual', inputTokens: 100, outputTokens: 50 }
          : entry.id === 'merged' ? { kind: 'actual', inputTokens: 0, outputTokens: 0 } : { kind: 'unknown' } });
    }
    store.saveRun({ id: 'earlier-run', taskId: 'running', iteration: 1, stage: 'investigate',
      status: 'succeeded', priority: 0, attempt: 0, createdAt: at, model: 'Other',
      usage: { kind: 'actual', inputTokens: 10, outputTokens: 15 } });
    store.saveRun({ id: 'unknown-run', taskId: 'closed', iteration: 1, stage: 'investigate',
      status: 'completed', priority: 0, attempt: 0, createdAt: at });
    store.saveRecord({ id: 'request-question', taskId: 'question', runId: 'run-question', kind: 'question',
      status: 'open', prompt: 'token: question-secret', at });
    store.saveRecord({ id: 'request-approval', taskId: 'approval', kind: 'approval_request',
      status: 'open', request: { kind: 'scope_change' }, at });
    store.saveRecord({ id: 'failure', taskId: 'abnormal', runId: 'run-abnormal', kind: 'agent_report',
      status: 'failed', summary: 'Preflight failed', at });
    server = await startLocalApi(store, coordinator, { credentialFile: join(directory, 'token'),
      actorId: 'owner', roles: ['route'], dashboard: { actorId: 'owner', repoKeys: ['repo'],
        imageDirectory: join(directory, 'images'), attachmentReaders: {} } });
    const response = await fetch(`http://127.0.0.1:${server.port}/api/inbox`);
    assert.equal(response.status, 200);
    const inbox = await response.json();
    assert.deepEqual(inbox.requests.map((row: { taskTitle: string }) => row.taskTitle).sort(),
      ['Title approval', 'Title question']);
    assert.deepEqual(inbox.requests.map((row: { repoKey: string }) => row.repoKey), ['repo', 'repo']);
    assert.doesNotMatch(JSON.stringify(inbox), /question-secret/);
    assert.deepEqual(inbox.tasks.map((row: { id: string }) => row.id), ['abnormal']);
    assert.deepEqual(inbox.running.map((row: { taskId: string }) => row.taskId), ['running']);
    assert.deepEqual(inbox.queued.map((row: { taskId: string }) => row.taskId), ['queued']);
    assert.deepEqual(inbox.completed.map((row: { id: string }) => row.id), ['closed', 'merged', 'released']);
    assert.equal(inbox.taskTokens.running, 175);
    assert.equal(inbox.taskTokens.merged, 0);
    assert.equal(inbox.taskTokens.abnormal, null);
    assert.equal(inbox.taskTokens.closed, null);
    assert.equal(inbox.taskModels.running, 'Auto/Other');
    assert.equal(inbox.taskModels.abnormal, 'Auto');
  } finally { await server?.stop(); store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('cancelling a human-waiting Task closes the request and Run', async () => {
  const store = new SqliteStore(':memory:');
  try {
    const at = new Date().toISOString();
    store.saveTask({ id: 'waiting', repoKey: 'repo', title: 'Question', scope: 'Investigate',
      mandate: { sourceEventId: 'event', repoKey: 'repo', goal: 'Investigate',
        allowedActions: ['investigate'], maxAutoRisk: 'low', policyVersion: 'p1',
        authority: { kind: 'trusted_rule', ruleRef: 'test' } },
      state: 'waiting_human', iteration: 1, priority: 0, createdAt: at, updatedAt: at });
    store.saveRun({ id: 'run', taskId: 'waiting', iteration: 1, stage: 'investigate',
      status: 'waiting_human', priority: 0, attempt: 1, agentKind: 'qoder', createdAt: at });
    store.saveRecord({ id: 'question', taskId: 'waiting', runId: 'run', kind: 'question',
      prompt: 'Need details?', status: 'open', at });
    const version = Number(store.db.prepare('SELECT version FROM task WHERE id=?').get('waiting')?.version);
    submitStopCommand(store, { actorId: 'owner', kind: 'cancel', taskId: 'waiting', expectedVersion: version,
      idempotencyKey: 'cancel-waiting', reason: 'No longer needed' });
    assert.equal(processStopInbox(store), true);
    assert.equal(store.getTask('waiting')?.state, 'cancelled');
    assert.equal(store.getRun('run')?.status, 'cancelled');
    assert.equal(store.getRecord('question')?.kind === 'question' && store.getRecord('question')?.status, 'dismissed');
  } finally { store.close(); }
});

test('marking a task complete closes the Task and marks its active Run completed', async () => {
  const store = new SqliteStore(':memory:');
  try {
    const at = new Date().toISOString();
    store.saveTask({ id: 'complete-task', repoKey: 'repo', title: 'Question', scope: 'Investigate',
      mandate: { sourceEventId: 'event', repoKey: 'repo', goal: 'Investigate',
        allowedActions: ['investigate'], maxAutoRisk: 'low', policyVersion: 'p1',
        authority: { kind: 'trusted_rule', ruleRef: 'test' } },
      state: 'waiting_human', iteration: 1, priority: 0, createdAt: at, updatedAt: at });
    store.saveRun({ id: 'complete-run', taskId: 'complete-task', iteration: 1, stage: 'investigate',
      status: 'waiting_human', priority: 0, attempt: 1, agentKind: 'qoder', createdAt: at });
    store.saveRecord({ id: 'complete-question', taskId: 'complete-task', runId: 'complete-run',
      kind: 'question', prompt: 'Need details?', status: 'open', at });
    const version = Number(store.db.prepare('SELECT version FROM task WHERE id=?').get('complete-task')?.version);
    submitStopCommand(store, { actorId: 'owner', kind: 'complete', taskId: 'complete-task',
      expectedVersion: version, idempotencyKey: 'complete-task', reason: '手动完成' });
    assert.equal(processStopInbox(store), true);
    assert.equal(store.getTask('complete-task')?.state, 'closed');
    assert.equal(store.getRun('complete-run')?.status, 'completed');
    assert.equal(store.getRecord('complete-question')?.kind === 'question' &&
      store.getRecord('complete-question')?.status, 'dismissed');
  } finally { store.close(); }
});

test('running Task takeover waits for confirmed termination and records human result before resume', async () => {
  const store = new SqliteStore(':memory:');
  try {
    const at = new Date().toISOString();
    store.saveTask({ id: 'task-1', repoKey: 'repo', title: 'Investigate', scope: 'Investigate',
      mandate: { sourceEventId: 'event-1', repoKey: 'repo', goal: 'Investigate',
        allowedActions: ['investigate'], maxAutoRisk: 'low', policyVersion: 'p1',
        authority: { kind: 'trusted_rule', ruleRef: 'test' } },
      state: 'new', iteration: 1, priority: 0, baseRef: 'a'.repeat(40), createdAt: at, updatedAt: at });
    for (const state of ['triaged', 'queued', 'investigating'] as const)
      store.saveTransition('task-1', state, 'test', at, crypto.randomUUID(), { kind: 'system', id: 'test' });
    store.saveRun({ id: 'run-1', taskId: 'task-1', iteration: 1, stage: 'investigate',
      status: 'running', priority: 0, attempt: 1, agentKind: 'qoder', sessionId: 'session-1',
      workspaceRef: '/tmp/takeover-run', commitSha: 'a'.repeat(40), createdAt: at });
    const version = Number(store.db.prepare('SELECT version FROM task WHERE id=?').get('task-1')?.version);
    let accepted = false;
    const worker = createStopWorker(store, 'qoder', async () => ({ kind: accepted ? 'accepted' : 'unsupported' }));
    const input = { kind: 'takeover' as const, taskId: 'task-1', expectedVersion: version,
      idempotencyKey: 'takeover-1', reason: 'Human review' };
    submitStopCommand(store, { ...input, actorId: 'owner' });
    processStopInbox(store);
    await worker.processStop();
    processStopInbox(store);
    assert.equal(store.latestStopCommand('task-1')?.status, 'uncertain');
    assert.equal(store.getRun('run-1')?.status, 'running');
    assert.equal(store.getTask('task-1')?.state, 'investigating');
    submitStopCommand(store, { ...input, actorId: 'owner', idempotencyKey: 'takeover-2' });
    processStopInbox(store);
    accepted = true;
    await worker.processStop();
    processStopInbox(store);
    assert.equal(store.getRun('run-1')?.status, 'cancelled');
    assert.equal(store.getTask('task-1')?.state, 'paused');
    assert.equal(store.getTask('task-1')?.owner, 'owner');
    const pausedVersion = Number(store.db.prepare('SELECT version FROM task WHERE id=?').get('task-1')?.version);
    const coordinator = createKernelCoordinator(store, {}, 'p1', 'test', 'qoder', ['repo'], createTaskCandidateFinder(store));
    assert.throws(() => submitLocalTaskCommand(coordinator.submitInput, { actorId: 'owner',
      kind: 'resume', taskId: 'task-1', expectedVersion: pausedVersion,
      idempotencyKey: 'skip-result', reason: 'resume' }), /result is required/);
    const noChanges = { workspace: { async prepare() { return { repoKey: 'repo', path: '/tmp/takeover-run',
      baseSha: 'a'.repeat(40) }; } }, boundary: { async attest() { return undefined; } },
      localChecks: {}, policyVersion: 'p1' };
    const result = await completeTakeover(store, coordinator.submitInput, 'owner', { kind: 'takeover_result', taskId: 'task-1', expectedVersion: pausedVersion,
      idempotencyKey: 'result-1', summary: 'Checked the repository; investigation can continue',
      disposition: 'resume', codeChange: 'none' }, noChanges);
    assert.equal(store.getTask('task-1')?.state, 'queued');
    assert.equal(store.getTask('task-1')?.owner, undefined);
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM task_record WHERE kind='human_result'").get()?.n, 1);
    assert.equal((await completeTakeover(store, coordinator.submitInput, 'owner', { kind: 'takeover_result', taskId: 'task-1', expectedVersion: pausedVersion,
      idempotencyKey: 'result-1', summary: 'Checked the repository; investigation can continue',
      disposition: 'resume', codeChange: 'none' }, noChanges)).version, result.version);
  } finally { store.close(); }
});

test('human committed code needs verified diff and isolated passing checks before handoff', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-platform-takeover-code-'));
  const repo = join(directory, 'repo');
  mkdirSync(repo);
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const store = new SqliteStore(':memory:');
  try {
    git(repo, 'init', '-q');
    git(repo, 'config', 'user.email', 'test@example.test');
    git(repo, 'config', 'user.name', 'Test');
    git(repo, 'remote', 'add', 'origin', 'https://github.com/example/repo.git');
    writeFileSync(join(repo, 'file.txt'), 'before\n');
    git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'base');
    const at = new Date().toISOString();
    const prior = { id: 'human-run', taskId: 'human-task', iteration: 1, stage: 'develop' as const,
      status: 'cancelled' as const, priority: 0, attempt: 1, agentKind: 'qoder', createdAt: at };
    const workspace = createGitWorkspaceManager({ repo: { path: repo,
      remote: 'https://github.com/example/repo.git', fetchTarget: async cwd => git(cwd, 'rev-parse', 'HEAD') } }, join(directory, 'runtime'), () => 'repo');
    const clone = await workspace.prepare(prior);
    git(clone.path, 'config', 'user.email', 'test@example.test');
    git(clone.path, 'config', 'user.name', 'Test');
    writeFileSync(join(clone.path, 'file.txt'), 'after\n');
    git(clone.path, 'add', '.'); git(clone.path, 'commit', '-qm', 'human fix');
    const commitSha = git(clone.path, 'rev-parse', 'HEAD');
    store.saveTask({ id: prior.taskId, repoKey: 'repo', title: 'Human fix', scope: 'Fix',
      mandate: { sourceEventId: 'event', repoKey: 'repo', goal: 'Fix',
        allowedActions: ['investigate'], maxAutoRisk: 'low', policyVersion: 'p1',
        authority: { kind: 'trusted_rule', ruleRef: 'test' } },
      state: 'paused', owner: 'owner', iteration: 1, priority: 0, baseRef: clone.baseSha,
      createdAt: at, updatedAt: at });
    // The approval path has its own tests; this fixture starts after that approval was recorded.
    const approved = { ...store.getTask(prior.taskId)!, mandate: { sourceEventId: 'event', repoKey: 'repo', goal: 'Fix',
      allowedActions: ['investigate', 'edit'], maxAutoRisk: 'low', policyVersion: 'p1',
      authority: { kind: 'human_approval', approvalRef: 'approval' } } };
    store.db.prepare('UPDATE task SET mandate=?,payload_json=? WHERE id=?')
      .run(JSON.stringify(approved.mandate), JSON.stringify(approved), prior.taskId);
    const proof = { verified: true as const, runId: prior.id, repoKey: 'repo', workspacePath: clone.path,
      mode: 'write' as const, adapterVersion: 'test', configDigest: 'test' };
    store.saveRun({ ...prior, workspaceRef: clone.path, commitSha: clone.baseSha, execution: proof });
    const log = join(directory, 'check.log');
    writeFileSync(log, 'check output', { mode: 0o600 });
    let passed = false;
    let mutate = false;
    const ports = { workspace, policyVersion: 'p1', localChecks: { repo: [{ command: 'npm', args: ['test'], timeoutMs: 1000 }] },
      boundary: { async attest() { return undefined; }, runCheck(input: { proof: typeof proof; command: string;
        args: readonly string[]; cwd: string }) {
        assert.equal(input.proof.runId, prior.id);
        assert.equal(input.command, 'npm');
        assert.deepEqual(input.args, ['test']);
        assert.equal(input.cwd, clone.path);
        if (mutate) writeFileSync(join(clone.path, 'file.txt'), 'changed by check\n');
        return { completion: Promise.resolve({ result: passed ? 'passed' as const : 'failed' as const,
          exitCode: passed ? 0 : 1, logRef: log, terminationConfirmed: true }),
          async terminate() { return { terminated: true, logRef: log }; } };
      } } };
    const version = Number(store.db.prepare('SELECT version FROM task WHERE id=?').get(prior.taskId)?.version);
    const input = { kind: 'takeover_result' as const, taskId: prior.taskId, expectedVersion: version,
      idempotencyKey: 'human-code', summary: 'Fixed the issue', disposition: 'resume' as const,
      codeChange: 'committed' as const, commitSha };
    const coordinator = createKernelCoordinator(store, {}, 'p1', 'test', 'qoder', ['repo'], createTaskCandidateFinder(store));
    await assert.rejects(completeTakeover(store, coordinator.submitInput, 'owner', { ...input, codeChange: 'none', commitSha: undefined }, ports),
      /HEAD changed before reuse/);
    await assert.rejects(completeTakeover(store, coordinator.submitInput, 'owner', { ...input, commitSha: '0'.repeat(40) }, ports),
      /Submitted commit SHA/);
    await assert.rejects(completeTakeover(store, coordinator.submitInput, 'owner', input, ports), /passing, terminated evidence/);
    assert.equal(store.getTask(prior.taskId)?.state, 'paused');
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM task_record WHERE kind='development'").get()?.n, 0);
    passed = true;
    mutate = true;
    await assert.rejects(completeTakeover(store, coordinator.submitInput, 'owner', input, ports), /changed during local checks/);
    assert.equal(store.getTask(prior.taskId)?.state, 'paused');
    git(clone.path, 'checkout', '--', 'file.txt');
    mutate = false;
    const api = await startLocalApi(store, coordinator, { credentialFile: join(directory, 'token'),
      actorId: 'owner', roles: ['command'], dashboard: { actorId: 'owner', repoKeys: ['repo'],
        imageDirectory: join(directory, 'images'), attachmentReaders: {}, takeoverEvidence: ports } });
    let result: { version: number };
    try {
      const response = await fetch(`http://127.0.0.1:${api.port}/api/tasks/${prior.taskId}/takeover-result`, {
        method: 'POST', headers: { authorization: `Bearer ${readFileSync(join(directory, 'token'), 'utf8')}`,
          'content-type': 'application/json' }, body: JSON.stringify(input) });
      result = await response.json() as { version: number };
      assert.equal(response.status, 200, JSON.stringify(result));
    } finally { await api.stop(); }
    assert.ok(result.version > version);
    assert.equal(store.getTask(prior.taskId)?.state, 'verifying');
    assert.equal(store.getTask(prior.taskId)?.owner, undefined);
    const next = store.getRun(String(store.db.prepare("SELECT id FROM run WHERE stage='verify'").get()?.id));
    assert.equal(next?.commitSha, commitSha);
    assert.equal(next?.status, 'queued');
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM task_record WHERE kind='development'").get()?.n, 1);
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM task_record WHERE kind='check'").get()?.n, 1);
    await assert.rejects(completeTakeover(store, coordinator.submitInput, 'owner', { ...input, commitSha: '0'.repeat(40) }, ports),
      /Idempotency key belongs/);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('dashboard ignores pending events in a batch and audits the reason', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-platform-ignore-'));
  const images = join(directory, 'images');
  const store = new SqliteStore(':memory:', { 'manual:repo': ['contentDigest'] });
  store.registerSource('manual:repo', 'manual', 'repo', true);
  const coordinator = createKernelCoordinator(store, { 'manual:repo': 'repo' }, 'p1', 'manual',
    'qoder', ['repo'], createTaskCandidateFinder(store));
  const dashboard = { actorId: 'owner', repoKeys: ['repo'], imageDirectory: images,
    attachmentReaders: { 'manual:repo': createManualAttachmentReader('manual:repo', images) } };
  let server: Awaited<ReturnType<typeof startLocalApi>> | undefined;
  let guest: Awaited<ReturnType<typeof startLocalApi>> | undefined;
  try {
    server = await startLocalApi(store, coordinator, { credentialFile: join(directory, 'token'),
      actorId: 'owner', roles: ['route', 'submit'], dashboard });
    guest = await startLocalApi(store, coordinator, { credentialFile: join(directory, 'guest-token'),
      actorId: 'guest', roles: ['submit'], dashboard: { ...dashboard, actorId: 'guest' } });
    const token = readFileSync(join(directory, 'token'), 'utf8');
    const post = async (path: string, body: unknown) => {
      const response = await fetch(`http://127.0.0.1:${server!.port}${path}`, { method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body) });
      return { status: response.status, body: await response.json() as Record<string, any> };
    };
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO/a6p0AAAAASUVORK5CYII=';
    const eventId = async (key: string, body: string) =>
      String((await post('/api/events', { repoKey: 'repo', body, idempotencyKey: key,
        images: [{ data: png, mimeType: 'image/png' }] })).body.eventId);
    const first = await eventId('ignore-1', '重复缺陷 A');
    const second = await eventId('ignore-2', '重复缺陷 B');
    coordinator.processPending();
    assert.equal(store.get(first)?.status, 'needs_human');
    assert.equal(store.get(second)?.status, 'needs_human');
    const ignored = await post('/api/events/ignore', { eventIds: [first, second],
      reason: '重复缺陷，无需建单', batchKey: 'batch-1' });
    assert.equal(ignored.status, 200, JSON.stringify(ignored.body));
    assert.deepEqual(ignored.body.ignored, [first, second]);
    assert.deepEqual(ignored.body.failed, []);
    for (const id of [first, second]) {
      assert.equal(store.get(id)?.status, 'done');
      assert.equal((store.get(id)?.routingData as { humanDecision?: { reason?: string } }).humanDecision?.reason,
        '重复缺陷，无需建单');
    }
    const repeated = await post('/api/events/ignore', { eventIds: [first, second],
      reason: '重复缺陷，无需建单', batchKey: 'batch-1' });
    assert.equal(repeated.status, 200);
    assert.deepEqual(repeated.body.failed, []);
    const conflict = await post('/api/events/ignore', { eventIds: [first], reason: '另一个原因', batchKey: 'batch-2' });
    assert.equal(conflict.status, 200);
    assert.equal(conflict.body.failed.length, 1);
    assert.match(String(conflict.body.failed[0].error), /Route review is no longer open/);
    const denied = await fetch(`http://127.0.0.1:${guest.port}/api/events/ignore`, { method: 'POST',
      headers: { authorization: `Bearer ${readFileSync(join(directory, 'guest-token'), 'utf8')}`,
        'content-type': 'application/json' },
      body: JSON.stringify({ eventIds: [first], reason: '无权限', batchKey: 'batch-3' }) });
    assert.equal(denied.status, 409);
    assert.equal(store.get(first)?.status, 'done');
  } finally {
    await server?.stop(); await guest?.stop(); store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a Task paused by a worker failure can retry directly from waiting_human', async () => {
  const store = new SqliteStore(':memory:');
  try {
    const at = new Date().toISOString();
    store.saveTask({ id: 'paused-worker', repoKey: 'repo', title: 'Develop', scope: 'Develop',
      mandate: { sourceEventId: 'event', repoKey: 'repo', goal: 'Develop',
        allowedActions: ['investigate'], maxAutoRisk: 'low', policyVersion: 'p1',
        authority: { kind: 'trusted_rule', ruleRef: 'test' } },
      state: 'waiting_human', iteration: 1, priority: 0, createdAt: at, updatedAt: at });
    store.saveRun({ id: 'worker-run', taskId: 'paused-worker', iteration: 1, stage: 'develop',
      status: 'paused', priority: 0, attempt: 1, agentKind: 'qoder', createdAt: at });
    const version = Number(store.db.prepare('SELECT version FROM task WHERE id=?').get('paused-worker')?.version);
    const coordinator = createKernelCoordinator(store, {}, 'p1', 'test', 'qoder', ['repo'], createTaskCandidateFinder(store));
    submitLocalTaskCommand(coordinator.submitInput, { actorId: 'owner', kind: 'retry', taskId: 'paused-worker',
      expectedVersion: version, idempotencyKey: 'retry-worker-pause', reason: '重新执行 develop' });
    assert.equal(store.getTask('paused-worker')?.state, 'queued');
    const runs = store.db.prepare("SELECT stage, status, attempt FROM run WHERE task_id='paused-worker'")
      .all() as { stage: string; status: string; attempt: number }[];
    assert.equal(runs.length, 2);
    assert.deepEqual(runs.map(run => run.status).sort(), ['paused', 'queued']);
    const queued = runs.find(run => run.status === 'queued');
    assert.equal(queued?.stage, 'develop');
    assert.equal(queued?.attempt, 2);
  } finally { store.close(); }
});

test('retry still requires resolving an open human request', async () => {
  const store = new SqliteStore(':memory:');
  try {
    const at = new Date().toISOString();
    store.saveTask({ id: 'waiting-question', repoKey: 'repo', title: 'Question', scope: 'Investigate',
      mandate: { sourceEventId: 'event', repoKey: 'repo', goal: 'Investigate',
        allowedActions: ['investigate'], maxAutoRisk: 'low', policyVersion: 'p1',
        authority: { kind: 'trusted_rule', ruleRef: 'test' } },
      state: 'waiting_human', iteration: 1, priority: 0, createdAt: at, updatedAt: at });
    store.saveRun({ id: 'question-run', taskId: 'waiting-question', iteration: 1, stage: 'investigate',
      status: 'waiting_human', priority: 0, attempt: 1, agentKind: 'qoder', createdAt: at });
    store.saveRecord({ id: 'open-question', taskId: 'waiting-question', runId: 'question-run',
      kind: 'question', prompt: 'Need details?', status: 'open', at });
    const version = Number(store.db.prepare('SELECT version FROM task WHERE id=?').get('waiting-question')?.version);
    const coordinator = createKernelCoordinator(store, {}, 'p1', 'test', 'qoder', ['repo'], createTaskCandidateFinder(store));
    assert.throws(() => submitLocalTaskCommand(coordinator.submitInput, { actorId: 'owner', kind: 'retry', taskId: 'waiting-question',
      expectedVersion: version, idempotencyKey: 'retry-question', reason: '跳过问题' }),
      /not ready to resume or retry/);
    assert.equal(store.getTask('waiting-question')?.state, 'waiting_human');
  } finally { store.close(); }
});

test('终止未确认的暂停 Run 需要先确认进程终止才能重试', async () => {
  const store = new SqliteStore(':memory:');
  try {
    const at = new Date().toISOString();
    store.saveTask({ id: 'unconfirmed', repoKey: 'repo', title: 'Develop', scope: 'Develop',
      mandate: { sourceEventId: 'event', repoKey: 'repo', goal: 'Develop',
        allowedActions: ['investigate'], maxAutoRisk: 'low', policyVersion: 'p1',
        authority: { kind: 'trusted_rule', ruleRef: 'test' } },
      state: 'waiting_human', iteration: 1, priority: 0, createdAt: at, updatedAt: at });
    store.saveRun({ id: 'unconfirmed-run', taskId: 'unconfirmed', iteration: 1, stage: 'develop',
      status: 'paused', priority: 0, attempt: 1, agentKind: 'qoder', processTerminationUnconfirmed: true,
      createdAt: at });
    const version = Number(store.db.prepare('SELECT version FROM task WHERE id=?').get('unconfirmed')?.version);
    const coordinator = createKernelCoordinator(store, {}, 'p1', 'test', 'qoder', ['repo'], createTaskCandidateFinder(store));
    assert.throws(() => submitLocalTaskCommand(coordinator.submitInput, { actorId: 'owner', kind: 'retry', taskId: 'unconfirmed',
      expectedVersion: version, idempotencyKey: 'retry-blocked', reason: '重试' }), /not ready/);
    const confirmed = submitLocalTaskCommand(coordinator.submitInput, { actorId: 'owner', kind: 'confirm_termination',
      taskId: 'unconfirmed', expectedVersion: version, idempotencyKey: 'confirm-1', reason: '进程已终止' });
    assert.equal(store.getRun('unconfirmed-run')?.processTerminationUnconfirmed, false);
    assert.equal(store.getTask('unconfirmed')?.state, 'paused');
    submitLocalTaskCommand(coordinator.submitInput, { actorId: 'owner', kind: 'retry', taskId: 'unconfirmed',
      expectedVersion: confirmed.version, idempotencyKey: 'retry-ok', reason: '重试' });
    assert.equal(store.getTask('unconfirmed')?.state, 'queued');
  } finally { store.close(); }
});
