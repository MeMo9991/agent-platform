import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claimStop, recoverStopInbox, submitStopCommand } from '../src/agent/kernel/stop-inbox.js';
import { createStopWorker, processStopInbox } from './kernel-fixture.js';
import { SqliteStore } from '../src/storage/sqlite/store.js';

function seed(store: SqliteStore, taskId = 'task', runId = 'run', sessionId = 'session') {
  const at = new Date().toISOString();
  store.saveTask({ id: taskId, repoKey: 'repo', title: 'Task', scope: 'Task', state: 'investigating',
    iteration: 1, priority: 0, createdAt: at, updatedAt: at, mandate: {
      sourceEventId: 'event', repoKey: 'repo', goal: 'Task', allowedActions: ['investigate'], maxAutoRisk: 'low',
      policyVersion: 'test', authority: { kind: 'trusted_rule', ruleRef: 'test' } } });
  store.saveRun({ id: runId, taskId, stage: 'investigate', status: 'running',
    iteration: 1, priority: 0, attempt: 1, agentKind: 'test', sessionId, createdAt: at });
  return { kind: 'pause' as const, taskId, expectedVersion: store.taskVersion(taskId)!,
    idempotencyKey: taskId === 'task' ? 'pause' : `pause-${taskId}`, actorId: 'owner', reason: 'Review needed' };
}

test('a pause is applied only after a recorded stop confirmation and is idempotent', async () => {
  const store = new SqliteStore(':memory:');
  try {
    const command = seed(store);
    const receipt = submitStopCommand(store, command);
    assert.equal(store.getKernelInput(receipt.id), undefined);
    assert.equal(store.getKernelInput(`stop-request:${receipt.id}`)?.status, 'pending');
    assert.equal(submitStopCommand(store, command).id, receipt.id);
    assert.throws(() => submitStopCommand(store, { ...command, actorId: 'another' }), /Idempotency/);
    assert.equal(processStopInbox(store), true);
    assert.equal(store.stopWorkByKey('pause')?.status, 'stop_requested');
    assert.equal(store.getRun('run')?.status, 'running');
    const calls: { session: string; status: string | undefined }[] = [];
    const worker = createStopWorker(store, 'test', async session => {
      calls.push({ session, status: store.stopWorkByKey('pause')?.status });
      return { kind: 'accepted' };
    });
    await worker.processStop();
    await worker.processStop();
    assert.deepEqual(calls, [{ session: 'session', status: 'stopping' }]);
    assert.equal(store.getKernelInput(`stop-result:${receipt.id}`)?.status, 'pending');
    assert.equal(store.getTask('task')?.state, 'investigating');
    assert.equal(processStopInbox(store), true);
    assert.equal(store.getTask('task')?.state, 'paused');
    assert.equal(store.getRun('run')?.status, 'cancelled');
    const audit = store.db.prepare(`SELECT json_extract(payload_json, '$.lifecycleAction') AS action
      FROM task_record WHERE kind='state_change' ORDER BY rowid`).all();
    assert.deepEqual(audit.map(row => row.action), ['stop_confirmed', 'stop_confirmed']);
    assert.equal(submitStopCommand(store, command).status, 'done');
    assert.equal(store.taskCommandReceipt('pause')?.version, store.taskVersion('task'));
    assert.equal(processStopInbox(store), false);
  } finally { store.close(); }
});

for (const replacement of [{ sessionId: 'replacement' }, { attempt: 2 }])
  test(`a Run with a replacement ${'attempt' in replacement ? 'attempt' : 'Session'} is rejected before cancel`, async () => {
  const store = new SqliteStore(':memory:');
  try {
    const command = seed(store);
    submitStopCommand(store, command);
    processStopInbox(store);
    store.replaceRun({ ...store.getRun('run')!, ...replacement }, 'running');
    let called = false;
    const worker = createStopWorker(store, 'test', async () => { called = true; return { kind: 'accepted' }; });
    await worker.processStop();
    assert.equal(called, false);
    assert.equal(store.stopWorkByKey('pause')?.status, 'rejected');
    assert.equal(store.getTask('task')?.state, 'investigating');
  } finally { store.close(); }
});

test('a busy task at the head of the stop queue leaves unrelated stops available', () => {
  const store = new SqliteStore(':memory:');
  try {
    const first = submitStopCommand(store, seed(store));
    const second = submitStopCommand(store, seed(store, 'other-task', 'other-run', 'other-session'));
    assert.equal(processStopInbox(store), true);
    assert.equal(processStopInbox(store), true);
    assert.equal(claimStop(store, new Set(['task']))?.id, second.id);
    assert.equal(store.getStopWork(first.id)?.status, 'stop_requested');
    assert.equal(claimStop(store)?.id, first.id);
  } finally { store.close(); }
});

test('failure to save the inbox receipt rolls back the pause and Run state', async () => {
  const store = new SqliteStore(':memory:');
  try {
    submitStopCommand(store, seed(store));
    processStopInbox(store);
    const worker = createStopWorker(store, 'test', async () => ({ kind: 'accepted' }));
    await worker.processStop();
    const replaceStopWork = store.replaceStopWork.bind(store);
    store.replaceStopWork = (message, expected) => {
      if (message.status === 'done') throw new Error('Receipt write failed');
      replaceStopWork(message, expected);
    };
    assert.throws(() => processStopInbox(store), /Receipt write failed/);
    assert.equal(store.stopWorkByKey('pause')?.status, 'uncertain');
    assert.equal(store.nextKernelInput('task_stop_result'), undefined);
    assert.equal(store.getTask('task')?.state, 'investigating');
    assert.equal(store.getRun('run')?.status, 'running');
    assert.equal(store.taskCommandReceipt('pause'), undefined);
    assert.equal(processStopInbox(store), false);
  } finally { store.close(); }
});

test('restart preserves an in-flight stop as uncertain without replaying it', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-platform-pause-'));
  const path = join(directory, 'inbox.sqlite3');
  try {
    const initial = new SqliteStore(path);
    try {
      submitStopCommand(initial, { ...seed(initial), kind: 'cancel' });
      processStopInbox(initial);
      assert.ok(claimStop(initial));
    } finally { initial.close(); }
    const reopened = new SqliteStore(path);
    try {
      recoverStopInbox(reopened);
      processStopInbox(reopened);
      assert.equal(reopened.stopWorkByKey('pause')?.status, 'uncertain');
      assert.equal(reopened.getTask('task')?.state, 'investigating');
      assert.equal(reopened.getRun('run')?.status, 'running');
      assert.equal(claimStop(reopened), undefined);
    } finally { reopened.close(); }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('opening a v11 database preserves and applies a recorded stop confirmation', () => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-platform-stop-v11-'));
  const path = join(directory, 'inbox.sqlite3');
  try {
    const initial = new SqliteStore(path);
    try {
      const command = submitStopCommand(initial, seed(initial));
      processStopInbox(initial);
      const claimed = claimStop(initial)!;
      initial.replaceStopWork({ ...claimed, status: 'stop_confirmed' }, 'stopping');
      initial.db.prepare("DELETE FROM kernel_inbox WHERE id=?").run(`stop-request:${command.id}`);
      initial.db.exec(`INSERT INTO kernel_inbox(id,task_id,idempotency_key,status,payload_json,kind)
        SELECT id,task_id,idempotency_key,status,payload_json,'task_stop' FROM task_stop_work;
        DROP TABLE task_stop_work; DROP TABLE delivery_dispatch; DROP TABLE delivery_work; PRAGMA user_version=11`);
    } finally { initial.close(); }
    const reopened = new SqliteStore(path);
    try {
      recoverStopInbox(reopened);
      assert.equal(processStopInbox(reopened), true);
      assert.equal(reopened.stopWorkByKey('pause')?.status, 'done');
      assert.equal(reopened.getTask('task')?.state, 'paused');
      assert.equal(claimStop(reopened), undefined);
    } finally { reopened.close(); }
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('a cancelled request with an invalid state transition leaves the queue available', () => {
  const store = new SqliteStore(':memory:');
  try {
    const command = seed(store);
    const actor = { kind: 'system' as const, id: 'fixture' };
    const at = new Date().toISOString();
    store.saveTransition('task', 'developing', 'fixture', at, 'developing', actor);
    store.saveTransition('task', 'verifying', 'fixture', at, 'verifying', actor);
    const expectedVersion = store.taskVersion('task')!;
    submitStopCommand(store, { ...command, kind: 'cancel', expectedVersion });
    assert.equal(processStopInbox(store), true);
    assert.equal(store.stopWorkByKey(command.idempotencyKey)?.status, 'rejected');
    assert.equal(store.getRun('run')?.status, 'running');
    submitStopCommand(store, { ...command, kind: 'complete', expectedVersion, idempotencyKey: 'complete' });
    assert.equal(processStopInbox(store), true);
    assert.equal(store.stopWorkByKey('complete')?.status, 'stop_requested');
  } finally { store.close(); }
});
