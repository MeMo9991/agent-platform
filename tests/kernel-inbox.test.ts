import { createInput, defineMessage } from '../src/event/message.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStore } from '../src/storage/sqlite/store.js';
import { createKernelCoordinator } from './kernel-fixture.js';
import { createKernelCoordinator as createCoordinatorWithFinder } from '../src/agent/kernel/coordinator.js';
import { defineInput } from '../src/agent/kernel/input-inbox.js';
import { deleteTask } from '../src/agent/kernel/task-decisions.js';
import { publishContentReview } from '../src/agent/kernel/review-publication.js';
import { bindingOfRun } from '../src/agent/worker/model.js';
import { z } from 'zod';

test('one business message definition supplies payload validation, version and envelope for every producer', () => {
  const store = new SqliteStore(':memory:');
  try {
    const coordinator = createKernelCoordinator(store, {}, 'test', 'fixture', 'qoder', []);
    const message = defineMessage('command', 'fixture.declared', z.strictObject({
      text: z.string().trim().min(1), count: z.number().int().positive().default(1),
    }), 2);
    const seen: string[] = [];
    coordinator.registerInput(defineInput(message, ({ text, count }) => {
      seen.push(text);
      return count;
    }));
    assert.throws(() => message.create({ text: ' ' }, 'http'));
    assert.throws(() => message.create({ text: 'valid' }, ' '));
    assert.equal(store.nextKernelInput(), undefined);
    const synchronous = message.create<number>({ text: ' first ' }, 'http', 'declared-http');
    assert.deepEqual(Object.keys(synchronous).sort(),
      ['id', 'idempotencyKey', 'kind', 'payload', 'receivedAt', 'schemaVersion', 'source']);
    assert.deepEqual(synchronous.payload, { text: 'first', count: 1 });
    assert.equal(synchronous.schemaVersion, 2);
    assert.equal(coordinator.submitInput(synchronous), 1);
    const invalid = { ...message.create({ text: 'invalid' }, 'queue'), payload: { text: 'invalid', count: 0 } };
    store.enqueueInput(invalid);
    store.enqueueInput(message.create({ text: 'second', count: 2 }, 'queue'));
    assert.equal(coordinator.processPending(100, () => {}), 2);
    assert.equal(store.getKernelInput(invalid.id)?.status, 'rejected');
    assert.deepEqual(seen, ['first', 'second']);
    assert.throws(() => defineMessage('fact', 'fixture.invalid-version', z.object({}), 0));
  } finally { store.close(); }
});

test('synchronous and queued entries validate and use the normalized envelope identity', () => {
  const store = new SqliteStore(':memory:');
  try {
    const coordinator = createKernelCoordinator(store, {}, 'test', 'fixture', 'qoder', []);
    const message = defineMessage('fact', 'fixture.identity', z.object({}));
    coordinator.registerInput(defineInput(message, () => true));
    const event = message.create<boolean>({}, 'test', 'normalized-id');
    assert.throws(() => coordinator.submitInput({ ...event, source: '' }));
    assert.equal(store.nextKernelInput(), undefined);
    assert.equal(coordinator.submitInput({ ...event, id: ' normalized-id ' }), true);
    assert.equal(store.getKernelInput('normalized-id')?.status, 'done');
    store.enqueueInput({ ...message.create({}, 'queue', 'queued-id'), id: ' queued-id ' });
    assert.equal(coordinator.processPending(), 1);
    assert.equal(store.getKernelInput('queued-id')?.status, 'done');
  } finally { store.close(); }
});

test('source event and inbox entry commit together, and a duplicate does not queue twice', () => {
  const store = new SqliteStore(':memory:', { sample: [] });
  try {
    store.registerSource('sample', 'fixture', 'config', true);
    const event = { sourceId: 'sample', externalId: 'one', revision: '1', kind: 'bug',
      title: 'Unique defect', body: '', attachments: [], metaData: {} };
    const enqueue = store.enqueueInput.bind(store);
    store.enqueueInput = () => { throw new Error('Cannot save input'); };
    assert.throws(() => store.accept(event), /Cannot save input/);
    assert.deepEqual(store.listPending(10), []);
    store.enqueueInput = enqueue;
    const { eventId } = store.accept(event);
    assert.equal(store.accept(event).duplicate, true);
    const entry = store.nextKernelInput()!;
    assert.equal(entry.event.kind, 'source_event');
    assert.deepEqual(entry.event.payload, { eventId });
    const coordinator = createKernelCoordinator(store, { sample: 'repo' }, 'test', 'fixture', 'qoder', ['repo']);
    assert.equal(coordinator.processPending(), 1);
    assert.equal(store.getKernelInput(entry.event.id)?.status, 'done');
    assert.equal(store.get(eventId)?.status, 'done');
    assert.equal(store.nextKernelInput(), undefined);
  } finally { store.close(); }
});

test('migration backfills only outstanding source events and preserves pause receipts', () => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-platform-v8-inbox-'));
  const path = join(directory, 'queue.sqlite3');
  try {
    const previous = new SqliteStore(path, { sample: [] });
    let pendingId: string;
    try {
      previous.registerSource('sample', 'fixture', 'config', true);
      const event = { sourceId: 'sample', externalId: 'one', revision: '1', kind: 'bug',
        title: 'Unique defect', body: '', attachments: [], metaData: {} };
      pendingId = previous.accept(event).eventId;
      const settled = previous.accept({ ...event, externalId: 'two' }).eventId;
      previous.db.prepare("UPDATE source_event SET status='done' WHERE id=?").run(settled);
      previous.enqueueStopWork({ id: 'old-pause', status: 'done', version: 2, command: { kind: 'pause',
        taskId: 'old-task', actorId: 'owner', idempotencyKey: 'pause-key', expectedVersion: 1, reason: 'Check' } });
      previous.db.exec(`INSERT INTO kernel_inbox(id,task_id,idempotency_key,status,payload_json,kind)
        SELECT id,task_id,idempotency_key,status,payload_json,'task_stop' FROM task_stop_work;
        DROP TABLE task_stop_work; DROP TABLE delivery_dispatch; DROP TABLE delivery_work`);
      previous.db.exec("DELETE FROM kernel_inbox WHERE kind<>'task_stop'; DROP INDEX kernel_inbox_kind_status; " +
        'ALTER TABLE kernel_inbox DROP COLUMN kind; PRAGMA user_version=8');
    } finally { previous.close(); }
    const store = new SqliteStore(path, { sample: [] });
    try {
      assert.equal(store.stopWorkByKey('pause-key')?.status, 'done');
      assert.equal(store.latestStopCommand('old-task')?.command.kind, 'pause');
      assert.equal(store.getKernelInput('old-pause'), undefined);
      assert.deepEqual(store.nextKernelInput()?.event.payload, { kind: 'source_event', eventId: pendingId });
      const coordinator = createKernelCoordinator(store, { sample: 'repo' }, 'test', 'fixture', 'qoder', ['repo']);
      assert.equal(coordinator.processPending(), 1);
      assert.equal(store.nextKernelInput(), undefined);
    } finally { store.close(); }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('recovered deletion cannot remove a Task changed after the request', () => {
  const store = new SqliteStore(':memory:');
  try {
    const at = new Date().toISOString();
    store.saveTask({ id: 'task', repoKey: 'repo', state: 'new', iteration: 1, priority: 0,
      title: 'Task', scope: 'Task', createdAt: at, updatedAt: at, mandate: { sourceEventId: 'event', repoKey: 'repo',
        goal: 'Task', allowedActions: ['investigate'], maxAutoRisk: 'low', policyVersion: 'test',
        authority: { kind: 'trusted_rule', ruleRef: 'fixture' } } });
    store.enqueueInput(createInput('delete_task', { taskId: 'task', actorId: 'owner',
      expectedVersion: store.taskVersion('task')! }, 'test', 'delete'));
    store.saveTransition('task', 'triaged', 'fixture', at, 'triage', { kind: 'system', id: 'fixture' });
    const coordinator = createKernelCoordinator(store, {}, 'test', 'fixture', 'qoder', ['repo']);
    assert.equal(coordinator.processPending(100, () => {}), 1);
    assert.equal(store.getKernelInput('delete')?.status, 'rejected');
    assert.equal(store.getTask('task')?.state, 'triaged');
  } finally { store.close(); }
});

test('a rejected routing input leaves its event visible for human handling', () => {
  const store = new SqliteStore(':memory:', { sample: [] });
  try {
    store.registerSource('sample', 'fixture', 'config', true);
    const { eventId } = store.accept({ sourceId: 'sample', externalId: 'one', revision: '1', kind: 'bug',
      title: 'Unique defect', body: '', attachments: [], metaData: {} });
    const entry = store.nextKernelInput()!;
    const coordinator = createCoordinatorWithFinder(store, { sample: 'repo' }, 'test', 'fixture', 'qoder', ['repo'],
      { find() { throw new Error('Candidate failure'); } });
    const reasons: string[] = [];
    assert.equal(coordinator.processPending(100, reason => reasons.push(reason)), 1);
    assert.deepEqual(reasons, ['Candidate failure']);
    assert.equal(store.getKernelInput(entry.event.id)?.status, 'rejected');
    assert.equal(store.get(eventId)?.status, 'needs_human');
    assert.equal(store.nextKernelInput(), undefined);
  } finally { store.close(); }
});

test('a replayed Worker input cannot update a replacement Session', async () => {
  const store = new SqliteStore(':memory:');
  try {
    const at = new Date().toISOString();
    store.saveTask({ id: 'task', repoKey: 'repo', state: 'investigating', iteration: 1, priority: 0,
      title: 'Task', scope: 'Task', createdAt: at, updatedAt: at, mandate: { sourceEventId: 'event', repoKey: 'repo',
        goal: 'Task', allowedActions: ['investigate'], maxAutoRisk: 'low', policyVersion: 'test',
        authority: { kind: 'trusted_rule', ruleRef: 'fixture' } } });
    store.saveRun({ id: 'run', taskId: 'task', iteration: 1, stage: 'investigate', status: 'running',
      priority: 0, attempt: 1, sessionId: 'old', createdAt: at });
    const oldRun = store.getRun('run')!;
    store.replaceRun({ ...oldRun, attempt: 2, sessionId: 'replacement' }, 'running');
    const signal = { kind: 'agent_event' as const, taskId: 'task',
      event: { kind: 'progress' as const, runId: 'run', text: 'Progress', at } };
    store.enqueueInput(createInput('signal', { signal, binding: { iteration: 1, attempt: 1, sessionId: 'old' } }, 'test', 'old'));
    store.enqueueInput(createInput('signal', { signal, binding: { iteration: 1, attempt: 2, sessionId: 'replacement' } }, 'test', 'current'));
    store.enqueueInput(createInput('signal', { signal }, 'test', 'unbound'));
    const coordinator = createKernelCoordinator(store, {}, 'test', 'fixture', 'qoder', ['repo']);
    assert.equal(coordinator.processPending(100, () => {}), 3);
    assert.equal(store.getKernelInput('old')?.status, 'rejected');
    assert.equal(store.getKernelInput('current')?.status, 'done');
    assert.equal(store.getKernelInput('unbound')?.status, 'rejected');
    assert.equal(store.db.prepare("SELECT count(*) AS total FROM task_record WHERE kind='agent_report'").get()?.total, 1);
    await assert.rejects(coordinator.onSignal({ kind: 'agent_event', taskId: 'task', binding: bindingOfRun(oldRun),
      event: { kind: 'result', runId: 'run', status: 'succeeded', exitCode: 0, resultRef: '/old-result' } }), /stale/);
    assert.throws(() => coordinator.onWorkerFailure(oldRun, 'Late failure', 'pause'), /stale/);
    assert.equal(store.getRun('run')?.status, 'running');
    await coordinator.onSignal({ ...signal, binding: bindingOfRun(store.getRun('run')!) });
    const latest = store.db.prepare('SELECT kind, status FROM kernel_inbox ORDER BY rowid DESC LIMIT 1').get();
    assert.equal(latest?.kind, 'agent_event');
    assert.equal(latest?.status, 'done');
    assert.equal(store.db.prepare("SELECT count(*) AS total FROM task_record WHERE kind='agent_report'").get()?.total, 2);
  } finally { store.close(); }
});

test('the inbox records a failed rejection callback without blocking later messages', () => {
  const store = new SqliteStore(':memory:');
  try {
    const coordinator = createKernelCoordinator(store, {}, 'test', 'fixture', 'qoder', []);
    const failure = defineInput(defineMessage('command', 'fixture.failed', z.object({})), () => { throw new Error('Handler failed'); }, {
      onRejected() {
        store.registerSource('partial', 'fixture', 'fixture', true);
        throw new Error('Compensation failed');
      },
    });
    const valid = defineInput(defineMessage('fact', 'fixture.valid', z.object({})), () => true);
    coordinator.registerInputGroup([failure, valid]);
    const failed = failure.create({}, 'test');
    const next = valid.create({}, 'test');
    store.enqueueInput(failed);
    store.enqueueInput(next);
    const reasons: string[] = [];
    assert.equal(coordinator.processPending(10, reason => reasons.push(reason)), 2);
    assert.equal(store.getKernelInput(failed.id)?.status, 'rejected');
    assert.equal(store.getKernelInput(failed.id)?.reason, 'Handler failed');
    assert.equal(store.getKernelInput(failed.id)?.compensationError, 'Compensation failed');
    assert.match(reasons[0]!, /Compensation failed/);
    assert.equal(store.db.prepare("SELECT id FROM event_source WHERE id='partial'").get(), undefined);
    assert.equal(store.getKernelInput(next.id)?.status, 'done');
  } finally { store.close(); }
});

test('the inbox rejects async handlers and rolls back a handler that returns a Promise', () => {
  const store = new SqliteStore(':memory:');
  try {
    const coordinator = createKernelCoordinator(store, {}, 'test', 'fixture', 'qoder', []);
    let called = false;
    coordinator.registerInputGroup([
      { category: 'fact', kind: 'fixture.async', schemaVersion: 1, async apply() { called = true; } },
      { category: 'fact', kind: 'fixture.promise', schemaVersion: 1, apply() {
        store.registerSource('partial', 'fixture', 'fixture', true);
        return Promise.reject(new Error('Late failure'));
      } },
    ]);
    for (const kind of ['fixture.async', 'fixture.promise']) {
      const message = createInput(kind, {}, 'test');
      assert.throws(() => coordinator.submitInput(message), /Inbox handlers must be synchronous/);
      assert.equal(store.getKernelInput(message.id)?.status, 'rejected');
    }
    assert.equal(called, false);
    assert.equal(store.db.prepare("SELECT id FROM event_source WHERE id='partial'").get(), undefined);
  } finally { store.close(); }
});

test('a queued legacy human response still records the routing decision', () => {
  const store = new SqliteStore(':memory:', { sample: [] });
  try {
    store.registerSource('sample', 'fixture', 'config', true);
    const { eventId } = store.accept({ sourceId: 'sample', externalId: 'one', revision: '1', kind: 'bug',
      title: 'Defect to review', body: '', attachments: [], metaData: {} });
    const coordinator = createKernelCoordinator(store, {}, 'test', 'fixture', 'qoder', ['repo']);
    coordinator.processPending();
    assert.equal(store.get(eventId)?.status, 'needs_human');
    const legacy = createInput('signal', { signal: { kind: 'human_response', response: { kind: 'route_decision',
      value: { choice: 'ignored', eventId, actor: { kind: 'human', id: 'owner' }, at: new Date().toISOString(),
        idempotencyKey: 'old-route', reason: 'Out of scope' } } } }, 'test');
    store.enqueueInput(legacy);
    assert.equal(coordinator.processPending(), 1);
    assert.equal(store.getKernelInput(legacy.id)?.status, 'done');
    assert.equal(store.get(eventId)?.status, 'done');
  } finally { store.close(); }
});

test('a registered input validates only its own payload and unknown versions leave the queue available', () => {
  const store = new SqliteStore(':memory:');
  try {
    const coordinator = createKernelCoordinator(store, {}, 'test', 'fixture', 'qoder', ['repo']);
    const seen: number[] = [];
    const extension = defineInput(defineMessage('fact', 'fixture.extension', z.object({ count: z.number() })), ({ count }) => seen.push(count));
    coordinator.registerInput(extension);
    assert.throws(() => coordinator.registerInput(extension), /Duplicate inbox handler/);
    store.enqueueInput(createInput('fixture.extension', { count: 0 }, 'test', 'future', 'future', 2));
    store.enqueueInput(createInput('fixture.extension', { count: 'wrong' }, 'test', 'invalid'));
    const valid = extension.create({ count: 2 }, 'test');
    store.enqueueInput(valid);
    assert.equal(coordinator.processPending(100, () => {}), 3);
    assert.deepEqual(seen, [2]);
    assert.equal(store.getKernelInput('future')?.status, 'rejected');
    assert.equal(store.getKernelInput('invalid')?.status, 'rejected');
    assert.equal(store.getKernelInput(valid.id)?.status, 'done');
    const synchronous = extension.create({ count: 3 }, 'test');
    assert.equal(coordinator.submitInput(synchronous), 2);
    assert.deepEqual(seen, [2, 3]);
    assert.equal(store.getKernelInput(synchronous.id)?.status, 'done');
    const unsupported = createInput('fixture.extension', { count: 9 }, 'test', 'sync-future', 'sync-future', 2);
    assert.throws(() => coordinator.submitInput(unsupported), /Unsupported inbox input fixture.extension v2/);
    assert.equal(store.getKernelInput(unsupported.id)?.status, 'rejected');
    assert.deepEqual(seen, [2, 3]);
  } finally { store.close(); }
});

test('a pending review publication applies once and its input is removed with the Task', () => {
  const store = new SqliteStore(':memory:');
  try {
    const at = new Date().toISOString();
    store.saveTask({ id: 'task', repoKey: 'repo', state: 'waiting_human', iteration: 1, priority: 0,
      title: 'Task', scope: 'Task', createdAt: at, updatedAt: at, mandate: { sourceEventId: 'event', repoKey: 'repo',
        goal: 'Task', allowedActions: ['investigate'], maxAutoRisk: 'low', policyVersion: 'test',
        authority: { kind: 'trusted_rule', ruleRef: 'fixture' } } });
    store.saveRecord({ id: 'review', taskId: 'task', kind: 'review',
      subjectSha: 'a'.repeat(40), verdict: 'pass', findings: [], at });
    const input = { taskId: 'task', expectedVersion: store.taskVersion('task')!,
      targetKind: 'review' as const, targetId: 'review', text: 'Verified summary',
      actor: { kind: 'human' as const, id: 'owner' }, idempotencyKey: 'publish-review' };
    const { expectedVersion, ...content } = input;
    const event = createInput('content_review_published', { expectedVersion,
      record: { ...content, id: 'published', kind: 'content_review', status: 'published', at } }, 'owner');
    store.enqueueInput(event);
    const coordinator = createKernelCoordinator(store, {}, 'test', 'fixture', 'qoder', ['repo']);
    assert.equal(coordinator.processPending(), 1);
    assert.equal(store.publishedContentReview('task', 'review', 'review')?.text, input.text);
    assert.equal(publishContentReview(coordinator.submitInput, input), true);
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM task_record WHERE kind='content_review'").get()?.n, 1);
    assert.equal(deleteTask(store, coordinator.submitInput, 'task', 'owner'), true);
    assert.equal(store.getKernelInput(event.id), undefined);
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM kernel_inbox WHERE kind='content_review_published'").get()?.n, 0);
  } finally { store.close(); }
});
