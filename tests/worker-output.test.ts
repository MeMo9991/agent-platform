import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStore } from '../src/storage/sqlite/store.js';
import { parseWorkerOutput } from '../src/agent/worker/output.js';
import { renderWorkerReport } from '../src/agent/worker/output.js';
import { readWorkerOutcome, workerOutputId } from '../src/agent/worker/output-ingress.js';
import { createKernelCoordinator } from '../src/agent/kernel/coordinator.js';
import { bindingOfRun, type AgentRunner, type Run } from '../src/agent/worker/model.js';

const at = '2026-12-01T00:00:00.000Z';
function fixture(store: SqliteStore): Run {
  store.saveTask({ id: 'task', title: 'Investigate', scope: 'Investigate', repoKey: 'repo',
    mandate: { sourceEventId: 'source', repoKey: 'repo', goal: 'Investigate', allowedActions: ['investigate'],
      maxAutoRisk: 'low', policyVersion: 'p1', authority: { kind: 'trusted_rule', ruleRef: 'test' } },
    state: 'investigating', iteration: 1, priority: 0, createdAt: at, updatedAt: at });
  const run: Run = { id: 'run', taskId: 'task', stage: 'investigate', outputProtocol: 1,
    iteration: 1, attempt: 0, sessionId: 'session', agentKind: 'worker-a', workerId: 'owner',
    status: 'running', priority: 0, createdAt: at };
  store.saveRun(run);
  return run;
}

test('protocol validates result types, stage reports, identity fields and UTF-8 limits', () => {
  const parse = (value: unknown, stage: Run['stage'] = 'investigate') =>
    parseWorkerOutput(JSON.stringify(value), { stage, protocol: 1 });
  assert.equal(parse({ version: 1, kind: 'completed', report: { summary: 'Diagnosis', verdict: 'change_required' } }).outcome.kind, 'completed');
  assert.equal(parse({ version: 1, kind: 'failed', reason: 'Unavailable' }).outcome.kind, 'failed');
  for (const value of [
    { version: 2, kind: 'needs_input', prompt: 'Decide?' },
    { version: 1, kind: 'needs_input', prompt: '' },
    { version: 1, kind: 'needs_input', prompt: '中'.repeat(2731) },
    { version: 1, kind: 'completed', report: { summary: 'Diagnosis' }, sessionId: 'other' },
    { version: 1, kind: 'completed', report: { summary: 'Diagnosis' }, prompt: 'But please answer' },
    { version: 1, kind: 'approved', action: 'merge' },
    { version: 1, kind: 'completed', report: {} },
    { version: 1, kind: 'completed', report: { summary: 'Diagnosis' } },
    { version: 1, kind: 'completed', report: { summary: 'Diagnosis', verdict: 'unknown' } },
  ]) assert.throws(() => parse(value));
  assert.throws(() => parse({ version: 1, kind: 'needs_input', prompt: 'Decide?' }, 'review'));
  assert.throws(() => parse({ version: 1, kind: 'completed', report: { summary: 'Looks good' } }, 'review'));
  assert.equal(parse({ version: 1, kind: 'completed', report: {
    subjectSha: 'a'.repeat(40), verdict: 'pass', findings: [],
  } }, 'review').outcome.kind, 'completed');
  assert.throws(() => parseWorkerOutput('Completed!', { stage: 'investigate', protocol: 1 }));
  assert.throws(() => parseWorkerOutput('x'.repeat(65_537), { stage: 'investigate' }));
});

test('explicit invalid protocols and conflicting final objects cannot fall back through adapters', () => {
  let calls = 0;
  const adapter = () => { calls++; return { version: 1, kind: 'completed', report: { summary: 'Wrong fallback' } }; };
  assert.throws(() => parseWorkerOutput('{"version":1,"kind":"needs_input","prompt":""}',
    { stage: 'investigate', protocol: 1 }, adapter));
  const json = '{"version":1,"kind":"completed","report":{"summary":"Done"}}';
  assert.throws(() => parseWorkerOutput(json + '\n' + json, { stage: 'investigate', protocol: 1 }, adapter));
  assert.throws(() => parseWorkerOutput('```json\n' + json + '\n' + json + '\n```',
    { stage: 'investigate', protocol: 1 }, adapter));
  assert.equal(calls, 0);
});

test('review output extracts the final JSON fence after a source-code fence', () => {
  const outcome = { version: 1, kind: 'completed', report: {
    subjectSha: 'a'.repeat(40), verdict: 'pass', findings: [{ file: 'src/Fix.java', line: 12,
      severity: 'medium', evidence: 'Setter is commented out', impact: 'Default value needs confirmation',
      action: 'Verify the default', verificationMethod: 'Read the field definition' }],
  } };
  const json = JSON.stringify(outcome, null, 2);
  const raw = ['Review finding:', '```java', '{', '//changeActionVO.setIsStationChange(false);', '}', '```',
    'The change otherwise matches the requirement.', '```json', json, '```'].join('\n');
  assert.deepEqual(parseWorkerOutput(raw, { stage: 'review', protocol: 1 }), { outcome, format: 'v1' });
  for (const invalid of [raw + '\nUnstructured conclusion',
    '```json\n' + json + '\n```\n' + raw,
    JSON.stringify(outcome) + '\n' + raw,
    '```java\n' + JSON.stringify(outcome)])
    assert.throws(() => parseWorkerOutput(invalid, { stage: 'review', protocol: 1 }));
  const wrongStage = raw.replace('"verdict": "pass"', '"summary": "Looks good"');
  assert.throws(() => parseWorkerOutput(wrongStage, { stage: 'review', protocol: 1 }));
});

test('different Worker wrappers normalize to identical outcomes and cached results survive parser changes', async () => {
  const store = new SqliteStore(':memory:');
  try {
    const run = fixture(store);
    const outcome = { version: 1, kind: 'needs_input', prompt: 'Q1: Preserve the interface? Recommendation: yes.' };
    let raw = 'native-wrapper';
    let calls = 0;
    const runner: AgentRunner = {
      outputProtocol: 1, capabilities: () => ({ start: 'supported' }),
      async start() { return { sessionId: 'session' }; }, async read() { return { kind: 'unknown', runId: run.id }; },
      async resume() { return { kind: 'unsupported' }; }, async send() { return { kind: 'unsupported' }; },
      async cancel() { return { kind: 'accepted' }; }, async resultSummary() { return raw; },
      decodeOutput() { calls++; return outcome; },
    };
    const receipt = await readWorkerOutcome(store, run, runner, 'result');
    assert.deepEqual(receipt.outcome, outcome);
    assert.deepEqual(receipt.outcome, parseWorkerOutput(JSON.stringify(outcome), { stage: 'investigate', protocol: 1 }).outcome);
    runner.decodeOutput = () => { throw new Error('Upgraded parser must not reinterpret recorded results'); };
    assert.deepEqual(await readWorkerOutcome(store, run, runner, 'result'), receipt);
    assert.equal(calls, 1);
    raw = 'changed native output';
    await assert.rejects(readWorkerOutcome(store, run, runner, 'result'), /conflicts/);
    assert.deepEqual(store.getWorkerOutput(receipt.id), receipt);
    assert.notEqual(workerOutputId({ ...run, sessionId: 'second-session' }), receipt.id);
    assert.notEqual(workerOutputId({ ...run, attempt: 1 }), receipt.id);
    const secondRun = { ...run, agentKind: 'worker-b', sessionId: 'second-session' };
    store.replaceRun(secondRun, 'running');
    const secondRunner: AgentRunner = { ...runner, decodeOutput: undefined,
      async resultSummary() { return JSON.stringify(outcome); } };
    const secondReceipt = await readWorkerOutcome(store, secondRun, secondRunner, 'second-result');
    assert.equal(secondReceipt.format, 'v1');
    assert.deepEqual(secondReceipt.outcome, receipt.outcome);
  } finally { store.close(); }
});

test('repeated Worker messages do not duplicate questions and rejected messages remain inspectable', async () => {
  const store = new SqliteStore(':memory:');
  try {
    const run = fixture(store);
    const coordinator = createKernelCoordinator(store, {}, 'p1', 'test', 'worker-a', ['repo']);
    const messageId = `${workerOutputId(run)}:question`;
    const signal = { kind: 'agent_event' as const, taskId: run.taskId, binding: bindingOfRun(run),
      event: { kind: 'question' as const, runId: run.id, questionId: messageId, prompt: 'Confirm expected behavior?' } };
    await coordinator.onSignal(signal, messageId);
    await coordinator.onSignal(signal, messageId);
    coordinator.onQuestionProcessEnded(run, run.sessionId!, `${workerOutputId(run)}:question-ended`);
    assert.equal(store.getTask(run.taskId)?.state, 'waiting_human');
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM task_record WHERE kind='question'").get()?.n, 1);
    assert.equal(store.getKernelInput(messageId)?.status, 'done');
    await assert.rejects(coordinator.onSignal({ ...signal, event: { ...signal.event, prompt: 'Changed question' } }, messageId), /conflicts/);
    assert.equal(store.openQuestionForRun(run.id)?.prompt, signal.event.prompt);
    await assert.rejects(coordinator.onSignal({ ...signal, binding: { ...signal.binding, attempt: 9 } }, 'stale'), /stale/);
    assert.equal(store.getKernelInput('stale')?.status, 'rejected');
  } finally { store.close(); }
});

test('migration preserves legacy Runs and persisted results can enter the inbox after a database reopen', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'worker-output-'));
  const database = join(directory, 'state.db');
  let store = new SqliteStore(database);
  try {
    const run = fixture(store);
    store.db.exec('DROP TABLE worker_output; PRAGMA user_version=14');
    store.close();
    store = new SqliteStore(database);
    assert.equal(store.getRun(run.id)?.outputProtocol, 1);
    const outcome = { version: 1 as const, kind: 'needs_input' as const, prompt: 'Confirm the scope?' };
    store.saveWorkerOutput({ id: workerOutputId(run), runId: run.id, taskId: run.taskId,
      iteration: 1, attempt: 0, sessionId: run.sessionId!, stage: run.stage, protocol: 1, parserVersion: 1,
      rawDigest: 'a'.repeat(64), resultRef: 'original-log', at, format: 'v1', outcome });
    store.close();
    store = new SqliteStore(database);
    const receipt = store.getWorkerOutput(workerOutputId(run))!;
    assert.deepEqual(receipt.outcome, outcome);
    const coordinator = createKernelCoordinator(store, {}, 'p1', 'test', 'worker-a', ['repo']);
    await coordinator.onSignal({ kind: 'agent_event', taskId: run.taskId, binding: bindingOfRun(run),
      event: { kind: 'question', runId: run.id, questionId: receipt.id, prompt: outcome.prompt } }, `${receipt.id}:question`);
    assert.equal(store.openQuestionForRun(run.id)?.prompt, outcome.prompt);
    store.db.prepare('DELETE FROM task_record WHERE task_id=?').run(run.taskId);
    store.db.prepare('DELETE FROM run WHERE id=?').run(run.id);
    assert.equal(store.getWorkerOutput(receipt.id), undefined);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('structured reports render readable conclusions without JSON wrappers', () => {
  const outcome = parseWorkerOutput(JSON.stringify({ version: 1, kind: 'completed', report: {
    summary: 'Cause confirmed', verdict: 'no_change_required', evidence: ['Route.java:42'], assumptions: ['Production data unavailable'],
  } }), { stage: 'investigate', protocol: 1 }).outcome;
  const text = renderWorkerReport(outcome);
  assert.match(text, /Cause confirmed/);
  assert.match(text, /代码证据\n- Route.java:42/);
  assert.match(text, /待验证假设/);
  assert.doesNotMatch(text, /"kind"/);
});
