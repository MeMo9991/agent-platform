import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bindingOfRun } from '../src/agent/worker/model.js';
import { editPolicyCheck } from '../src/agent/kernel/task-workflow-inputs.js';
import { recordApproval } from '../src/authorization/human-approval.js';
import { SqliteStore } from '../src/storage/sqlite/store.js';
import { createKernelCoordinator } from '../src/agent/kernel/coordinator.js';
import { createWorkerManager } from '../src/agent/worker/manager.js';
import { resolveReview } from '../src/authorization/policy/config.js';
import { decide, editPolicyContext } from '../src/authorization/policy/evaluate.js';
import type { PolicyContext, PolicyHook } from '../src/authorization/policy/model.js';

const base = 'a'.repeat(40);
const review = resolveReview({ mode: 'enforce', gates: { edit: 'approval' } }, 'p1')!;
const mandate = { repoKey: 'repo', sourceEventId: 'event', goal: 'Fix',
  allowedActions: ['investigate', 'edit'] as ('investigate' | 'edit')[], maxAutoRisk: 'high' as const,
  policyVersion: 'p1', authority: { kind: 'human_approval' as const, approvalRef: 'scope' } };

function fixture(policy = review, prepare?: () => void, database = ':memory:') {
  const store = new SqliteStore(database);
  const at = new Date().toISOString();
  store.saveTask({ id: 'task', repoKey: 'repo', title: 'Fix', scope: 'Fix',
    mandate: { ...mandate, allowedActions: ['investigate'], maxAutoRisk: 'low',
      authority: { kind: 'trusted_rule', ruleRef: 'test' } },
    state: 'waiting_human', iteration: 1, priority: 0, baseRef: base, createdAt: at, updatedAt: at });
  store.saveApprovalRequest({ kind: 'scope_change', id: 'scope', taskId: 'task', iteration: 1,
    sourceSha: base, policyVersion: 'p1', proposedMandate: mandate });
  recordApproval(store, { requestId: 'scope', decision: 'approve', actor: { kind: 'human', id: 'owner' },
    at, idempotencyKey: 'initial-scope' });
  store.saveTransition('task', 'developing', 'Scope approved', at, 'scope-transition', { kind: 'human', id: 'owner' });
  store.saveRun({ id: 'develop', taskId: 'task', stage: 'develop', status: 'queued', iteration: 1, agentKind: 'qoder',
    priority: 0, attempt: 0, createdAt: at });
  const coordinator = createKernelCoordinator(store, {}, 'p1', 'test', 'qoder', ['repo'],
    { find: () => ({ candidates: [], complete: true }) }, undefined, {}, policy);
  let starts = 0;
  let prepares = 0;
  const manager = createWorkerManager({ store, coordinator, reviewPolicy: policy, policyVersion: 'p1',
    runners: { qoder: { capabilities: () => ({ start: 'supported' }),
      async start() { starts++; return { sessionId: `session-${starts}` }; },
      async resume() { return { kind: 'unsupported' }; }, async send() { return { kind: 'unsupported' }; },
      async read() { return { kind: 'unknown', runId: 'develop' }; }, async cancel() { return { kind: 'accepted' }; } } },
    enabledAgents: ['qoder'], workspace: { async prepare() { prepares++; prepare?.();
      return { repoKey: 'repo', path: '/tmp/policy-workspace', baseSha: base }; } },
    boundary: { async attest(value) { return { ...value, verified: true, adapterVersion: 'test', configDigest: 'digest' }; } },
    riskPolicy: { assess: () => 'low' }, skills: { async load() { throw new Error('unused'); } },
    skillRepoPath: 'repo', skillCommitSha: base, maxRunMs: 1000,
    limits: { maxConcurrentRuns: 1, perRepoConcurrentRuns: 1, perAgentConcurrentRuns: 1, reservedHumanResume: 0 } });
  const request = () => {
    const row = store.db.prepare("SELECT id FROM task_record WHERE kind='approval_request' AND status='open'").get();
    return row && store.getRecord(String(row.id));
  };
  async function respond(decision: 'approve' | 'reject' = 'approve', key = 'response') {
    const record = request();
    assert.equal(record?.kind, 'approval_request');
    const value = { requestId: record!.id, decision, actor: { kind: 'human' as const, id: 'owner' },
      at: new Date().toISOString(), idempotencyKey: key };
    await coordinator.onSignal({ kind: 'human_response', taskId: 'task', response: { kind: 'approval_decision', value } });
    return value;
  }
  return { store, coordinator, manager, request, respond, starts: () => starts, prepares: () => prepares };
}

test('mandatory scope is enforced with review off and cannot be satisfied by ordinary policy approval', () => {
  const context: PolicyContext = { gate: 'edit', repoKey: 'repo', taskId: 'task', iteration: 1, policyVersion: 'p1',
    authorization: { mandate: { ...mandate, allowedActions: ['investigate'] }, risk: 'low' } };
  const policy = resolveReview({ mode: 'off' }, 'p1');
  const outcome = decide(context, policy, [])!;
  assert.equal(outcome.enforced, true);
  assert.equal(outcome.requirements[0]?.approvalKind, 'scope_change');
  assert.equal(decide({ ...context, approvals: [{ ...outcome.approval, ruleIds: ['authorization:scope'] }] }, policy, [])?.decision.effect,
    'require-approval');
  assert.equal(decide({ ...context, repoKey: 'other' }, undefined, [])?.decision.effect, 'deny');
});

test('all approval requirements are retained, and only matching current approvals satisfy them', () => {
  const policy = resolveReview({ mode: 'enforce', limits: { maxFiles: 1, maxChangedLines: 1 } }, 'p1');
  const context: PolicyContext = { gate: 'develop-complete', repoKey: 'repo', taskId: 'task', iteration: 1,
    policyVersion: 'p1', paths: ['a.ts', 'b.ts'], diff: '+token = "abc"\n+second\n' };
  const outcome = decide(context, policy)!;
  assert.deepEqual(outcome.requirements.map(item => item.ruleId), ['secret-content', 'too-many-files', 'too-many-lines']);
  const partial = { ...outcome.approval, ruleIds: ['secret-content'] };
  assert.deepEqual(decide({ ...context, approvals: [partial] }, policy)?.requirements.map(item => item.ruleId),
    ['too-many-files', 'too-many-lines']);
  assert.equal(decide({ ...context, approvals: [outcome.approval] }, policy)?.decision.effect, 'allow');
  for (const approval of [{ ...outcome.approval, expiresAt: '2000-01-01T00:00:00.000Z' },
    { ...outcome.approval, iteration: 2 }, { ...outcome.approval, fingerprint: 'other' }])
    assert.equal(decide({ ...context, approvals: [approval] }, policy)?.decision.effect, 'require-approval');
  assert.equal(decide({ ...context, paths: ['different.ts'], approvals: [outcome.approval] }, policy)?.decision.effect, 'require-approval');
});

for (const mode of ['shadow', 'warn', 'enforce'] as const) test(`hook exceptions fail closed in ${mode}`, () => {
  const broken: PolicyHook = { id: 'broken', gates: ['edit'], evaluate() { throw new Error('broken'); } };
  const outcome = decide({ gate: 'edit', repoKey: 'repo' }, resolveReview({ mode }, 'p1'), [broken]);
  assert.equal(outcome?.decision.effect, 'deny');
  assert.equal(outcome?.enforced, true);
});

test('edit approval stops workspace and CLI startup, then resumes through the inbox without asking twice', async () => {
  const f = fixture();
  try {
    assert.equal(await f.manager.tick(), true);
    assert.equal(f.store.getTask('task')?.state, 'waiting_human');
    assert.equal(f.starts(), 0);
    assert.equal(f.prepares(), 0);
    assert.equal((f.request() as { request: { kind: string } }).request.kind, 'edit_policy');
    const value = await f.respond();
    await f.coordinator.onSignal({ kind: 'human_response', taskId: 'task', response: { kind: 'approval_decision', value } });
    assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM run WHERE status='queued'").get()?.n, 1);
    assert.equal(await f.manager.tick(), true);
    assert.equal(f.starts(), 1);
    assert.equal(f.request(), undefined);
    assert.equal(f.store.approvedPolicyEvidence('task').length, 1);
  } finally { f.store.close(); }
});

test('rejected edit approval remains stopped after recovery and repeated ticks', async () => {
  const f = fixture();
  try {
    await f.manager.tick();
    await f.respond('reject');
    await f.manager.recover();
    assert.equal(await f.manager.tick(), false);
    assert.equal(f.starts(), 0);
    assert.equal(f.request(), undefined);
  } finally { f.store.close(); }
});

test('policy changes invalidate a pending edit approval', async () => {
  const f = fixture();
  try {
    await f.manager.tick();
    const record = f.request()!;
    const changed = createKernelCoordinator(f.store, {}, 'p1', 'test', 'qoder', ['repo'],
      { find: () => ({ candidates: [], complete: true }) }, undefined, {}, resolveReview({ mode: 'off' }, 'p1'));
    await assert.rejects(changed.onSignal({ kind: 'human_response', taskId: 'task', response: { kind: 'approval_decision',
      value: { requestId: record.id, actor: { kind: 'human', id: 'owner' }, decision: 'approve',
        at: new Date().toISOString(), idempotencyKey: 'changed-policy' } } }), /configuration is stale/);
    assert.equal(f.store.getRecord(record.id)?.status, 'open');
    assert.equal(f.starts(), 0);
  } finally { f.store.close(); }
});

test('the second edit check stops a CLI when a previously valid approval expires during workspace setup', async () => {
  let f: ReturnType<typeof fixture>;
  f = fixture(review, () => {
    const row = f.store.db.prepare("SELECT id,payload_json FROM task_record WHERE kind='approval_request' AND status='approved' AND json_extract(payload_json,'$.request.kind')='edit_policy'").get()!;
    const record = JSON.parse(String(row.payload_json));
    record.request.policy.expiresAt = '2000-01-01T00:00:00.000Z';
    f.store.db.prepare('UPDATE task_record SET payload_json=? WHERE id=?').run(JSON.stringify(record), String(row.id));
  });
  try {
    await f.manager.tick();
    await f.respond();
    await f.manager.tick();
    assert.equal(f.starts(), 0);
    assert.equal(f.store.getTask('task')?.state, 'waiting_human');
    assert.ok(f.request());
    const context = editPolicyContext(f.store.getTask('task')!, 'low', 'p1');
    assert.equal(decide({ ...context, approvals: f.store.approvedPolicyEvidence('task') }, review)?.decision.effect, 'require-approval');
  } finally { f.store.close(); }
});

test('intake approval uses the same hook requirements and inbox re-evaluation', async () => {
  const store = new SqliteStore(':memory:', { source: [] });
  try {
    store.registerSource('source', 'fixture', 'fixture', true);
    const policy = { ...resolveReview({ mode: 'enforce' }, 'p1')!, hooks: [{ id: 'intake-confirm', gates: ['intake'],
      evaluate() { return { effect: 'require-approval', ruleId: 'intake-confirm', reason: 'Confirm intake' }; } } satisfies PolicyHook] };
    const coordinator = createKernelCoordinator(store, { source: 'repo' }, 'p1', 'test', 'qoder', ['repo'],
      { find: () => ({ candidates: [], complete: true }) }, undefined, {}, policy);
    store.accept({ sourceId: 'source', externalId: '1', revision: '1', kind: 'bug', title: 'Fix', body: 'Fix',
      repoKey: 'repo', attachments: [], metaData: {} });
    coordinator.processPending();
    const request = JSON.parse(String(store.db.prepare("SELECT payload_json FROM task_record WHERE kind='approval_request'").get()?.payload_json)).request;
    assert.deepEqual(request.policy.ruleIds, ['intake-confirm']);
    assert.equal(store.latestTaskRun(request.taskId), undefined);
    await coordinator.onSignal({ kind: 'human_response', response: { kind: 'approval_decision', value: {
      requestId: request.id, decision: 'approve', actor: { kind: 'human', id: 'owner' },
      at: new Date().toISOString(), idempotencyKey: 'approve-intake' } } });
    assert.equal(store.getTask(request.taskId)?.state, 'queued');
    assert.equal(store.latestTaskRun(request.taskId)?.stage, 'investigate');
  } finally { store.close(); }
});

test('repository review overrides only configurable rules and selects its own fingerprint', () => {
  const global = resolveReview({ mode: 'enforce', gates: { edit: 'approval' } }, 'p1')!;
  const override = resolveReview({ mode: 'off' }, 'p1')!;
  const policy = { ...global, repositories: { repo: override } };
  assert.equal(decide({ gate: 'edit', repoKey: 'repo' }, policy), undefined);
  assert.equal(decide({ gate: 'edit', repoKey: 'other' }, policy)?.decision.effect, 'require-approval');
  const outcome = decide({ gate: 'edit', repoKey: 'repo', policyVersion: 'p1',
    authorization: { mandate, risk: 'unknown' } }, policy);
  assert.equal(outcome?.decision.effect, 'deny');
  assert.equal(outcome?.fingerprint, override.fingerprint);
});


test('SQLite recovery reuses bound edit approval for the new Run', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'policy-recovery-'));
  const database = join(directory, 'state.sqlite');
  const f = fixture(review, undefined, database);
  try {
    await f.manager.tick();
    await f.respond();
  } finally { f.store.close(); }
  const store = new SqliteStore(database);
  try {
    const coordinator = createKernelCoordinator(store, {}, 'p1', 'test', 'qoder', ['repo'],
      { find: () => ({ candidates: [], complete: true }) }, undefined, {}, review);
    const now = new Date();
    const run = store.claimRun('recovered-worker', now.toISOString(), new Date(now.getTime() + 1000).toISOString(),
      { maxConcurrentRuns: 1, perRepoConcurrentRuns: 1, perAgentConcurrentRuns: 1, reservedHumanResume: 0 }, ['qoder'])!;
    assert.equal(coordinator.submitInput(editPolicyCheck.create<boolean>({ runId: run.id,
      binding: bindingOfRun(run), risk: 'low' }, 'worker')), true);
    assert.equal(store.approvedPolicyEvidence('task').length, 1);
    assert.equal(store.hasOpenHumanRequest('task'), false);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('expired pending edit approval cannot queue development', async () => {
  const f = fixture();
  try {
    await f.manager.tick();
    const record = f.request()!;
    const payload = JSON.parse(String(f.store.db.prepare('SELECT payload_json FROM task_record WHERE id=?').get(record.id)?.payload_json));
    payload.request.policy.expiresAt = '2000-01-01T00:00:00.000Z';
    f.store.db.prepare('UPDATE task_record SET payload_json=? WHERE id=?').run(JSON.stringify(payload), record.id);
    await assert.rejects(f.respond(), /stale/);
    assert.equal(await f.manager.tick(), false);
    assert.equal(f.starts(), 0);
    assert.equal(f.store.getRecord(record.id)?.status, 'open');
  } finally { f.store.close(); }
});

test('malformed hook decisions fail closed', () => {
  const malformed: PolicyHook = { id: 'malformed', gates: ['edit'],
    evaluate() { return { effect: 'toString', ruleId: 'malformed', reason: 'invalid' } as never; } };
  const outcome = decide({ gate: 'edit', repoKey: 'repo' }, resolveReview({ mode: 'warn' }, 'p1'), [malformed]);
  assert.equal(outcome?.decision.effect, 'deny');
  assert.equal(outcome?.enforced, true);
});
