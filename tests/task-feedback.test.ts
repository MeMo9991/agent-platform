import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SqliteStore } from '../src/storage/sqlite/store.js';
import { startLocalApi } from '../src/api/local.js';
import { createKernelCoordinator } from './kernel-fixture.js';
import { createManualAttachmentReader } from '../src/event/sources/manual/attachment.js';
import type { Task, TaskRecord } from '../src/agent/task/model.js';
import { createKernelCoordinator as createCoordinator } from '../src/agent/kernel/coordinator.js';
import { createTaskCandidateFinder } from '../src/agent/router/candidate-finder.js';
import { submitTaskFeedback } from '../src/agent/kernel/task-feedback.js';
import { createWorkerManager } from '../src/agent/worker/manager.js';
import { openDeliveryBranch } from '../src/agent/kernel/delivery-input.js';
import { resolveReview } from '../src/authorization/policy/config.js';

function addTask(store: SqliteStore, id = 'old-task', state: Task['state'] = 'closed') {
  store.saveTask({ id, repoKey: 'repo', title: 'Original task', scope: 'Original scope', state, iteration: 1,
    priority: 0, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z', baseRef: 'a'.repeat(40),
    mandate: { sourceEventId: 'original-event', repoKey: 'repo', goal: 'Original goal',
      allowedActions: ['investigate'], maxAutoRisk: 'low', policyVersion: 'p1',
      authority: { kind: 'trusted_rule', ruleRef: 'test' } } });
}
const png = { mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWQAAAABJRU5ErkJggg==' };

test('manual feedback reopens the same task, carries images, replays safely and appears this month', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'task-feedback-'));
  const images = join(directory, 'images');
  const store = new SqliteStore(':memory:', { 'manual:repo': ['contentDigest'] });
  let server: Awaited<ReturnType<typeof startLocalApi>> | undefined;
  try {
    store.registerSource('manual:repo', 'manual', 'repo', true);
    addTask(store);
    store.saveRecord({ id: 'old-development', taskId: 'old-task', runId: 'old-run', kind: 'development',
      baseSha: 'a'.repeat(40), commitSha: 'b'.repeat(40), diffRef: 'old-diff', postCheckVerified: true, at: '2026-01-02T00:00:00.000Z' });
    const coordinator = createKernelCoordinator(store, {}, 'p1', 'test', 'qoder', ['repo']);
    server = await startLocalApi(store, coordinator, { actorId: 'owner', dashboard: {
      actorId: 'owner', repoKeys: ['repo'], projectGroups: { project: { repoKeys: ['repo'], defaultRepoKey: 'repo' } },
      imageDirectory: images, attachmentReaders: { 'manual:repo': createManualAttachmentReader('manual:repo', images) } } });
    const root = `http://127.0.0.1:${server.port}`;
    const input = { projectKey: 'project', repoKey: 'repo', body: 'Regression\nSteps to reproduce', images: [png],
      expectedVersion: store.taskVersion('old-task'), idempotencyKey: 'feedback-one' };
    const post = (value = input, id = 'old-task') => fetch(`${root}/api/tasks/${id}/reopen`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value) });
    const response = await post();
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    assert.equal(result.taskId, 'old-task');
    assert.equal(result.iteration, 2);
    const task = store.getTask('old-task')!;
    assert.equal(task.state, 'queued');
    assert.equal(task.baseRef, undefined);
    assert.equal(task.createdAt, '2026-01-01T00:00:00.000Z');
    assert.deepEqual(task.mandate.allowedActions, ['investigate']);
    assert.equal(store.firstDevelopmentBase(task.id), undefined);
    assert.ok(store.getRecord('old-development'));
    const run = store.db.prepare('SELECT id FROM run WHERE task_id=?').get(task.id)!;
    assert.equal(store.getRun(String(run.id))?.iteration, 2);
    assert.equal(store.getRun(String(run.id))?.stage, 'investigate');
    assert.equal(store.getRun(String(run.id))?.status, 'queued');
    assert.ok(store.workerEventLinks(task.id).some(link => link.eventId === result.eventId && link.status === 'pending'));
    assert.equal(store.get(result.eventId)?.body, input.body);
    assert.equal(store.get(result.eventId)?.status, 'done');
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM kernel_inbox WHERE kind='source_event'").get()?.n, 0);
    assert.equal(store.db.prepare("SELECT status FROM kernel_inbox WHERE kind='task_feedback_requested'").get()?.status, 'done');
    const image = await fetch(`${root}/api/events/${result.eventId}/images/${store.get(result.eventId)!.attachments[0]!.id}`);
    assert.equal(image.status, 200);
    assert.equal(Buffer.from(await image.arrayBuffer()).toString('base64'), png.data);
    const replay = await post();
    assert.equal(replay.status, 200);
    assert.equal((await replay.json()).duplicate, true);
    assert.equal(readdirSync(images).length, 1);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM run').get()?.n, 1);
    const conflict = await post({ ...input, body: 'Changed feedback' });
    assert.equal(conflict.status, 409);
    assert.equal(readdirSync(images).length, 1);
    assert.equal((await post({ ...input, idempotencyKey: 'stale' })).status, 409);
    assert.equal(readdirSync(images).length, 1);
    const detail = await (await fetch(`${root}/api/tasks/old-task`)).json();
    assert.equal(detail.events[0].body, input.body);
    assert.ok(detail.records.some((record: { kind: string }) => record.kind === 'manual_reopen'));
    store.saveRecord({ id: 'new-request', taskId: task.id, kind: 'question', prompt: 'More details?', status: 'open', at: new Date().toISOString() });
    const now = new Date();
    const period = new URLSearchParams({ from: new Date(now.getFullYear(), now.getMonth(), 1).toISOString(),
      to: new Date(now.getFullYear(), now.getMonth() + 1, 1).toISOString() });
    const inbox = await (await fetch(`${root}/api/inbox?${period}`)).json();
    assert.equal(inbox.requests[0]?.taskId, task.id);
    const ordinary = await fetch(`${root}/api/events`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ projectKey: 'project', repoKey: 'repo', body: 'Ordinary new task', idempotencyKey: 'ordinary' }) });
    assert.equal(ordinary.status, 202);
  } finally { await server?.stop(); store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('manual feedback validates terminal states, versions, repository, busy work and rolls back atomically', () => {
  const store = new SqliteStore(':memory:', { 'manual:repo': ['contentDigest'] });
  try {
    store.registerSource('manual:repo', 'manual', 'repo', true);
    const coordinator = createKernelCoordinator(store, {}, 'p1', 'test', 'qoder', ['repo']);
    const command = (taskId: string) => ({ taskId, expectedVersion: store.taskVersion(taskId)!, actorId: 'owner', idempotencyKey: taskId,
      event: { sourceId: 'manual:repo', externalId: `owner:${taskId}`, revision: '1', kind: 'manual_task_feedback', title: 'Regression',
        body: 'Regression steps', repoKey: 'repo', attachments: [], metaData: { contentDigest: 'digest' } } });
    for (const state of ['closed', 'merged', 'released'] as const) {
      addTask(store, state, state);
      assert.equal(submitTaskFeedback(coordinator.submitInput, command(state)).iteration, 2);
    }
    addTask(store, 'active', 'developing');
    assert.throws(() => submitTaskFeedback(coordinator.submitInput, command('active')), /cannot start/);
    addTask(store, 'wrong-repo');
    const wrong = command('wrong-repo');
    assert.throws(() => submitTaskFeedback(coordinator.submitInput, { ...wrong, event: { ...wrong.event, repoKey: 'other' } }), /repository/);
    addTask(store, 'busy');
    store.saveRun({ id: 'busy-run', taskId: 'busy', iteration: 1, stage: 'investigate', status: 'running', priority: 0,
      attempt: 0, createdAt: new Date().toISOString() });
    assert.throws(() => submitTaskFeedback(coordinator.submitInput, command('busy')), /unfinished work/);
    addTask(store, 'rollback');
    store.db.exec("CREATE TRIGGER reject_feedback_run BEFORE INSERT ON run WHEN NEW.task_id='rollback' BEGIN SELECT RAISE(ABORT,'test rollback'); END");
    assert.throws(() => submitTaskFeedback(coordinator.submitInput, command('rollback')), /test rollback/);
    assert.equal(store.getTask('rollback')?.state, 'closed');
    assert.equal(store.getTaskFeedbackByKey('rollback'), undefined);
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM source_event WHERE external_id='owner:rollback'").get()?.n, 0);
  } finally { store.close(); }
});

test('manual feedback respects intake policy and queues only after current approval', async () => {
  for (const effect of ['deny', 'require-approval'] as const) {
    const store = new SqliteStore(':memory:');
    try {
      store.registerSource('manual:repo', 'manual', 'repo', true);
      addTask(store);
      const policy = resolveReview({ mode: 'enforce' }, 'p1')!;
      policy.hooks = [{ id: 'manual-intake', gates: ['intake'], evaluate: () => ({ effect, ruleId: 'manual-intake', reason: 'Review feedback first' }) }];
      const coordinator = createCoordinator(store, {}, 'p1', 'test', 'qoder', ['repo'], createTaskCandidateFinder(store), undefined, {}, policy);
      const input = { taskId: 'old-task', expectedVersion: store.taskVersion('old-task')!, actorId: 'owner', idempotencyKey: 'policy-feedback',
        event: { sourceId: 'manual:repo', externalId: 'owner:policy-feedback', revision: '1', kind: 'manual_task_feedback',
          title: 'Regression', body: 'Reproduce it', repoKey: 'repo', attachments: [], metaData: { contentDigest: 'digest' } } };
      if (effect === 'deny') {
        assert.throws(() => submitTaskFeedback(coordinator.submitInput, input), /Review feedback first/);
        assert.equal(store.getTask('old-task')?.state, 'closed');
        assert.equal(store.db.prepare('SELECT count(*) AS n FROM source_event').get()?.n, 0);
      } else {
        store.saveRun({ id: 'previous-round', taskId: 'old-task', iteration: 1, stage: 'investigate', status: 'succeeded',
          priority: 0, attempt: 0, createdAt: '2026-01-02T00:00:00.000Z' });
        submitTaskFeedback(coordinator.submitInput, input);
        assert.equal(store.getTask('old-task')?.state, 'waiting_human');
        assert.equal(store.db.prepare('SELECT count(*) AS n FROM run WHERE iteration=2').get()?.n, 0);
        const request = store.db.prepare("SELECT id FROM task_record WHERE kind='approval_request'").get()!;
        await coordinator.onSignal({ kind: 'human_response', response: { kind: 'approval_decision', value: {
          requestId: String(request.id), actor: { kind: 'human', id: 'owner' }, decision: 'approve',
          at: new Date().toISOString(), idempotencyKey: 'policy-approved' } } });
        assert.equal(store.getTask('old-task')?.state, 'queued');
        assert.equal(store.db.prepare('SELECT count(*) AS n FROM run WHERE iteration=2').get()?.n, 1);
      }
    } finally { store.close(); }
  }
});

for (const historyImages of [0, 8]) test(`the new investigation starts with ${historyImages} historical images and two current images`, async () => {
  const root = mkdtempSync(join(tmpdir(), 'feedback-images-'));
  const clone = join(root, 'clone');
  mkdirSync(join(clone, '.git'), { recursive: true });
  const image = Buffer.from(png.data, 'base64');
  const loaded: string[] = [];
  const store = new SqliteStore(':memory:');
  try {
    store.registerSource('manual:repo', 'manual', 'repo', true);
    addTask(store);
    if (historyImages) {
      store.saveTaskFeedbackEvent('history-event', { sourceId: 'manual:repo', externalId: 'history', revision: '1', kind: 'manual_task',
        title: 'Historical description', body: 'Original defect context', repoKey: 'repo', metaData: { contentDigest: 'historical' },
        attachments: Array.from({ length: historyImages }, (_, index) => ({ id: `history-${index}`, kind: 'image', sourceRef: `history/${index}` })) },
        'old-task', '2026-01-01T00:00:00.000Z');
      store.setEventLinkStatus('old-task', 'history-event', 'pending', 'delivered');
      store.setEventLinkStatus('old-task', 'history-event', 'delivered', 'handled');
    }
    const coordinator = createKernelCoordinator(store, {}, 'p1', 'test', 'qoder', ['repo']);
    const receipt = submitTaskFeedback(coordinator.submitInput, { taskId: 'old-task', expectedVersion: store.taskVersion('old-task')!,
      actorId: 'owner', idempotencyKey: 'worker-feedback', event: { sourceId: 'manual:repo', externalId: 'owner:worker-feedback',
        revision: '1', kind: 'manual_task_feedback', title: 'New regression', body: 'The fix fails with empty input',
        repoKey: 'repo', attachments: [0, 1].map(index => ({ id: `current-${index}`, kind: 'image', sourceRef: `current/${index}` })), metaData: { contentDigest: 'digest' } } });
    let started = false;
    const manager = createWorkerManager({ store, coordinator, enabledAgents: ['qoder'], runners: { qoder: {
      capabilities: () => ({ start: 'supported', attachments: 'supported' }),
      async start(request) {
        started = true;
        const facts = JSON.parse(request.input.kind === 'task' ? request.input.prompt : '{}');
        assert.equal(facts.iteration, 2);
        assert.equal(facts.baseSha, 'c'.repeat(40));
        const current = facts.events.find((event: { eventId: string }) => event.eventId === receipt.eventId);
        assert.equal(current.body, 'The fix fails with empty input');
        assert.equal(request.attachmentPaths?.length, 2);
        for (const path of request.attachmentPaths ?? []) assert.deepEqual(readFileSync(path), image);
        if (historyImages) {
          const historical = facts.events.find((event: { eventId: string }) => event.eventId === 'history-event');
          assert.equal(historical.body, 'Original defect context');
          assert.equal(historical.omittedHistoricalImages, historyImages);
          assert.deepEqual(historical.attachmentRefs, []);
        }
        assert.equal(facts.reopenEvidence, undefined);
        assert.deepEqual(request.mandate.allowedActions, ['investigate']);
        return { sessionId: 'feedback-session' };
      }, async resume() { return { kind: 'unsupported' }; }, async send() { return { kind: 'unsupported' }; },
      async read() { return { kind: 'running', runId: 'unused' }; }, async cancel() { return { kind: 'accepted' }; },
    } }, workspace: { async prepare() { return { repoKey: 'repo', path: clone, baseSha: 'c'.repeat(40) }; } },
      skills: { async load(ref) { return { ref, content: 'Investigate feedback' }; } },
      boundary: { async attest(value) { return { verified: true, runId: value.runId, repoKey: value.repoKey,
        workspacePath: value.workspacePath, mode: 'read', adapterVersion: 'test', configDigest: 'test' }; } },
      attachmentReaders: { 'manual:repo': { async open(_source, ref) {
        loaded.push(ref.id);
        assert.ok(ref.id.startsWith('current-'), 'Historical images must not be loaded into the new cycle');
        return new ReadableStream({ start(controller) { controller.enqueue(image); controller.close(); } });
      } } },
      skillRepoPath: 'repo', skillCommitSha: 'c'.repeat(40), maxRunMs: 60_000,
      limits: { maxConcurrentRuns: 1, perRepoConcurrentRuns: 1, perAgentConcurrentRuns: 1, reservedHumanResume: 0 } });
    assert.equal(await manager.tick(), true);
    const failure = store.db.prepare("SELECT payload_json FROM task_record WHERE task_id='old-task' AND kind='agent_report' AND status='failed' ORDER BY rowid DESC LIMIT 1").get();
    assert.equal(started, true, failure ? JSON.parse(String(failure.payload_json)).summary : 'CLI did not start');
    assert.deepEqual(loaded, ['current-0', 'current-1']);
    store.setEventLinkStatus('old-task', receipt.eventId, 'delivered', 'handled');
    assert.equal(store.workerEventLinks('old-task').find(link => link.eventId === receipt.eventId)?.includeAttachments, true);
    if (historyImages) {
      assert.equal(store.get('history-event')?.attachments.length, 8);
      assert.equal(store.workerEventLinks('old-task').find(link => link.eventId === 'history-event')?.includeAttachments, false);
    }
    assert.equal(store.getTask('old-task')?.state, 'investigating');
    assert.equal(store.getTask('old-task')?.baseRef, 'c'.repeat(40));
  } finally { store.close(); rmSync(root, { recursive: true, force: true }); }
});

test('pending feedback survives restart and replays without creating a second investigation', () => {
  const directory = mkdtempSync(join(tmpdir(), 'task-feedback-recovery-'));
  const database = join(directory, 'tasks.sqlite');
  let store = new SqliteStore(database);
  const input = { taskId: 'old-task', expectedVersion: 1, actorId: 'owner', idempotencyKey: 'restart-feedback',
    event: { sourceId: 'manual:repo', externalId: 'owner:restart-feedback', revision: '1', kind: 'manual_task_feedback',
      title: 'Regression', body: 'Restart preserves this feedback', repoKey: 'repo', attachments: [], metaData: { contentDigest: 'digest' } } };
  try {
    store.registerSource('manual:repo', 'manual', 'repo', true);
    addTask(store);
    assert.throws(() => submitTaskFeedback(event => {
      store.enqueueInput(event);
      throw new Error('Simulated process exit before consumption');
    }, input), /Simulated process exit/);
    assert.equal(store.getTask('old-task')?.iteration, 1);
    store.close();
    store = new SqliteStore(database);
    const coordinator = createKernelCoordinator(store, {}, 'p1', 'test', 'qoder', ['repo']);
    assert.equal(coordinator.processPending(), 1);
    assert.equal(store.getTask('old-task')?.iteration, 2);
    assert.equal(submitTaskFeedback(coordinator.submitInput, input).duplicate, true);
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM run').get()?.n, 1);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});


test('manual reopen branches are stable per cycle, distinct across cycles and preserve uncertain intents', () => {
  const first = openDeliveryBranch('task', undefined, 'cycle-one');
  assert.equal(first, 'agent-platform/task-reopen-cycle-one');
  assert.notEqual(openDeliveryBranch('task', undefined, 'cycle-two'), first);
  assert.equal(openDeliveryBranch('task', undefined), 'agent-platform/task');
  const previous: Extract<TaskRecord, { kind: 'effect' }> = { id: 'effect-one', taskId: 'task', kind: 'effect',
    action: 'open_pr', idempotencyKey: 'effect-one', status: 'pending', at: new Date().toISOString(),
    request: { repoKey: 'repo', sourceBranch: first, sourceSha: 'a'.repeat(40), targetSha: 'b'.repeat(40),
      targetBranch: 'main', policyVersion: 'p1' } };
  assert.equal(openDeliveryBranch('task', previous, 'cycle-one'), first);
  assert.equal(openDeliveryBranch('task', { ...previous, status: 'failed' }, 'cycle-one'), first);
  assert.equal(openDeliveryBranch('task', { ...previous, status: 'abandoned' }, 'cycle-one'), `${first}-effect-one`);
  const legacy = { ...previous, request: { ...previous.request!, sourceBranch: 'agent-platform/task' } };
  assert.equal(openDeliveryBranch('task', { ...legacy, status: 'failed' }, 'cycle-one'), first);
  assert.equal(openDeliveryBranch('task', { ...legacy, status: 'uncertain' }, 'cycle-one'), 'agent-platform/task');
});
