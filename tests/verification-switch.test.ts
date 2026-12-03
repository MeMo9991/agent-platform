import test from 'node:test';
import assert from 'node:assert/strict';
import { SqliteStore } from '../src/storage/sqlite/store.js';
import { createKernelCoordinator } from '../src/agent/kernel/coordinator.js';
import { createTaskCandidateFinder } from '../src/agent/router/candidate-finder.js';
import { submitWorkerReport } from './kernel-fixture.js';
import { projectGroup, configuredGroupVerifier } from '../src/configuration/config.js';
import { createStage5OpenChange } from '../src/authorization/stage5-open-change.js';
import { resolveReview, type ResolvedReview } from '../src/authorization/policy/config.js';
import type { CodeHost } from '../src/repository-ci/model.js';

const baseSha = 'a'.repeat(40);
const sourceSha = 'b'.repeat(40);
const targetSha = 'c'.repeat(40);
function fixture(mode: 'enabled' | 'disabled' | 'unconfigured', reviewPolicy?: ResolvedReview, automaticDelivery = true) {
  const store = new SqliteStore(':memory:');
  const at = new Date().toISOString();
  store.saveTask({ id: 'task', repoKey: 'repo', title: 'Fix', scope: 'Fix', state: 'developing',
    iteration: 1, priority: 0, baseRef: baseSha, createdAt: at, updatedAt: at,
    mandate: { sourceEventId: 'event', repoKey: 'repo', goal: 'Fix',
      allowedActions: ['investigate'], maxAutoRisk: 'low', policyVersion: 'p1',
      authority: { kind: 'trusted_rule', ruleRef: 'fixture' } } });
  const task = store.getTask('task')!;
  const mandate = { ...task.mandate, allowedActions: ['investigate', 'edit', 'open_pr'], maxAutoRisk: 'high',
    authority: { kind: 'human_approval', approvalRef: 'scope' } };
  store.db.prepare('UPDATE task SET mandate=?,payload_json=? WHERE id=?')
    .run(JSON.stringify(mandate), JSON.stringify({ ...task, mandate }), task.id);
  store.saveRun({ id: 'develop', taskId: 'task', iteration: 1, stage: 'develop', status: 'running',
    priority: 0, attempt: 1, commitSha: baseSha, workspaceRef: '/tmp/verification-switch', createdAt: at });
  const coordinator = createKernelCoordinator(store, {}, 'p1', 'fixture', 'qoder', ['repo'],
    createTaskCandidateFinder(store), undefined, {}, reviewPolicy, () => mode === 'enabled', () => false,
    () => automaticDelivery, () => true, new Set(), () => mode === 'disabled');
  const finishDevelopment = (postCheckVerified = true) => submitWorkerReport(store, coordinator, {
    kind: 'agent_event', taskId: 'task', event: { kind: 'result', runId: 'develop',
      status: 'succeeded', exitCode: 0, resultRef: 'development-report',
      development: { baseSha, commitSha: sourceSha, diffRef: 'diff', postCheckVerified, checks: [] } },
  });
  const finishReview = () => {
    const row = store.db.prepare("SELECT id FROM run WHERE stage='review'").get()!;
    const review = store.getRun(String(row.id))!;
    store.replaceRun({ ...review, status: 'running', attempt: 1 }, 'queued');
    submitWorkerReport(store, coordinator, { kind: 'agent_event', taskId: 'task', event: {
      kind: 'result', runId: review.id, status: 'succeeded', exitCode: 0, resultRef: 'review-report',
      review: { subjectSha: sourceSha, verdict: 'pass', findings: [] } } });
  };
  return { store, coordinator, finishDevelopment, finishReview };
}

for (const mode of ['enabled', 'disabled', 'unconfigured'] as const)
  test(`development completion uses the ${mode} verification route`, () => {
    const { store, finishDevelopment } = fixture(mode);
    try {
      finishDevelopment();
      assert.equal(store.getTask('task')?.state,
        mode === 'enabled' ? 'verifying' : mode === 'disabled' ? 'reviewing' : 'waiting_human');
      const queued = store.db.prepare("SELECT stage,commit_sha FROM run WHERE status='queued'").all();
      assert.deepEqual(queued.map(row => row.stage), mode === 'enabled' ? ['verify'] : mode === 'disabled' ? ['review'] : []);
      if (queued.length) assert.equal(queued[0]!.commit_sha, sourceSha);
      assert.equal(store.db.prepare("SELECT count(*) AS n FROM run WHERE stage='functional_verify'").get()?.n, 0);
      assert.equal(store.db.prepare("SELECT count(*) AS n FROM task_record WHERE kind='approval_request'").get()?.n,
        mode === 'unconfigured' ? 1 : 0);
    } finally { store.close(); }
  });

test('disabling verification retains development Git evidence requirements', () => {
  const { store, finishDevelopment } = fixture('disabled');
  try {
    finishDevelopment(false);
    assert.equal(store.getTask('task')?.state, 'blocked');
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM run WHERE stage='review'").get()?.n, 0);
  } finally { store.close(); }
});

test('disabled verification can retain its functional URL and build configuration without requiring local build inputs', () => {
  for (const type of ['maven', 'npm'] as const) {
    const group = projectGroup.parse({ projectKey: 'project',
      verification: { type, enabled: false }, functionalVerificationUrl: 'http://127.0.0.1:8888' });
    assert.equal(typeof group.verification === 'object' && group.verification.enabled, false);
    assert.equal(configuredGroupVerifier(group), undefined);
  }
  const enabled = projectGroup.parse({ projectKey: 'project', verification: { type: 'npm' },
    repositories: [{ repoKey: 'repo', provider: 'github', hostUrl: 'https://github.com',
      projectRef: 'team/repo', targetBranch: 'main', credentialsRef: 'unconfigured', localPath: '.' }] });
  assert.equal(typeof enabled.verification === 'object' && enabled.verification.enabled, true);
});

test('continuation policy approval goes to review when verification is disabled', async () => {
  const reviewPolicy = { ...resolveReview({ mode: 'enforce' }, 'p1')!, hooks: [{ id: 'confirm-development',
    gates: ['develop-complete' as const], evaluate: () => ({ effect: 'require-approval' as const,
      ruleId: 'confirm-development', reason: 'Confirm development' }) }] };
  const { store, coordinator, finishDevelopment } = fixture('disabled', reviewPolicy);
  try {
    finishDevelopment();
    const request = store.getRecord('policy-develop');
    assert.equal(request?.kind === 'approval_request' && request.request.kind, 'continue');
    await coordinator.onSignal({ kind: 'human_response', response: { kind: 'approval_decision', value: {
      requestId: 'policy-develop', decision: 'approve', actor: { kind: 'human', id: 'owner' },
      at: new Date().toISOString(), idempotencyKey: 'approve' } } });
    assert.equal(store.getTask('task')?.state, 'reviewing');
    assert.deepEqual(store.db.prepare("SELECT stage FROM run WHERE status='queued'").all().map(row => row.stage), ['review']);
  } finally { store.close(); }
});

test('delivery accepts an explicit verification bypass but still requires review and action approval', async () => {
  const { store, coordinator, finishDevelopment, finishReview } = fixture('disabled');
  try {
    finishDevelopment();
    finishReview();
    assert.equal(store.getTask('task')?.state, 'ready_to_merge');
    const repo = { repoKey: 'repo', provider: 'github', hostUrl: 'https://github.com', projectRef: 'team/repo',
      targetBranch: 'main', credentialsRef: 'unconfigured', localChecks: [], autoPr: { enabled: true } };
    const host: CodeHost = { repoKey: 'repo', provider: 'github', async readTarget() { return targetSha; },
      async openChange() { throw new Error('No write expected'); }, async readChange() { throw new Error('No change expected'); },
      async merge() { throw new Error('No merge expected'); } };
    let gitVerified = 0;
    const service = (disabled: ReadonlySet<string>) => createStage5OpenChange(store, coordinator.submitInput,
      { repo }, { repo: host }, { async prepare() { throw new Error('No prepare expected'); },
        async verifyAfterChecks() { gitVerified++; } }, 'p1', {
        async fetchTarget() { return targetSha; }, async verifyTargetDiff() {},
        async readDiff() { return { changed: ['src/a.ts'], diff: 'diff --git a/src/a.ts b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n' }; },
        async pushBranch() { throw new Error('No push expected'); },
      }, new Set(['repo']), undefined, disabled);
    const version = () => Number(store.db.prepare("SELECT version FROM task WHERE id='task'").get()?.version);
    repo.autoPr.enabled = false;
    await assert.rejects(service(new Set(['repo'])).prepare('task', version()), /disabled.*manually/);
    repo.autoPr.enabled = true;
    await assert.rejects(service(new Set()).prepare('task', version()), /verification is incomplete/);
    assert.equal((await service(new Set(['repo'])).prepare('task', version())).kind, 'action_request');
    assert.equal(gitVerified, 2);
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM run WHERE stage IN ('verify','functional_verify')").get()?.n, 0);
  } finally { store.close(); }
});


test('review completion requests manual PR/MR creation when group automatic delivery is disabled', () => {
  const { store, finishDevelopment, finishReview } = fixture('disabled', undefined, false);
  try {
    finishDevelopment();
    finishReview();
    assert.equal(store.getTask('task')?.state, 'waiting_human');
    const request = store.db.prepare("SELECT id FROM task_record WHERE kind='approval_request'").get()!;
    const record = store.getRecord(String(request.id));
    assert.equal(record?.kind === 'approval_request' && record.request.kind, 'manual_delivery');
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM delivery_work').get()?.n, 0);
  } finally { store.close(); }
});
