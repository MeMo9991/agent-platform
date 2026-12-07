import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteStore } from '../src/storage/sqlite/store.js';
import { autoPrDiffAllowed, autoPrMandate, autoPrPathsAllowed, autoPrRuleRef } from '../src/authorization/auto-pr.js';
import { createStage5OpenChange } from '../src/authorization/stage5-open-change.js';
import { resolveReview } from '../src/authorization/policy/config.js';
import { gitDelivery } from '../src/repository-ci/providers/git-delivery.js';
import { createEventLoopWithFinder as createEventLoop } from './kernel-fixture.js';
import { planRoute } from '../src/agent/kernel/task-loop.js';
import { createKernelCoordinator } from '../src/agent/kernel/coordinator.js';
import { startLocalApi } from '../src/api/local.js';
import { repositoryConfig } from '../src/repository-ci/model.js';
import type { CodeHost } from '../src/repository-ci/model.js';

const repo = { repoKey: 'agent-platform', provider: 'github' as const, hostUrl: 'https://github.com',
  projectRef: 'team/repo', targetBranch: 'main',
  credentialsRef: 'env:TEST_TOKEN', localChecks: [],
  autoPr: { enabled: true } };
const event = { id: 'event', sourceId: 'manual:agent-platform', externalId: '1', revision: '1',
  kind: 'manual_task', title: '修改 src/feature.ts', body: '修改 src/feature.ts',
  repoKey: 'agent-platform', attachments: [], metaData: {},
  status: 'pending' as const, receivedAt: new Date().toISOString() };

test('automatic development requires explicit code-change intent and the first trusted scope', () => {
  assert.equal(autoPrMandate(event, repo, 'v1')?.allowedActions.join(','), 'investigate,edit,open_pr');
  assert.equal(autoPrMandate({ ...event, body: '请调查 src/feature.ts' }, repo, 'v1'), undefined);
  assert.equal(autoPrMandate({ ...event, body: '请调查为什么新增功能失败' }, repo, 'v1'), undefined);
  assert.equal(autoPrMandate({ ...event, body: '不要修改现有文件' }, repo, 'v1'), undefined);
  assert.equal(autoPrMandate({ ...event, body: '只读，修改 src/feature.ts' }, repo, 'v1'), undefined);
  assert.equal(autoPrMandate({ ...event, body: '仅新增 src/feature.ts，不要修改任何现有文件' }, repo, 'v1')?.authority.kind, 'auto_pr');
  assert.equal(autoPrMandate({ ...event, body: '配置内的服务与权限标签去掉' }, repo, 'v1')?.authority.kind, 'auto_pr');
  assert.equal(autoPrMandate({ ...event, sourceId: 'external' }, repo, 'v1'), undefined);
  assert.equal(autoPrMandate(event, { ...repo, repoKey: 'other' }, 'v1'), undefined);
  assert.equal(autoPrMandate({ ...event, sourceId: 'manual:other', repoKey: 'other' },
    { ...repo, repoKey: 'other' }, 'v1')?.authority.kind, 'auto_pr');
  assert.equal(autoPrMandate(event, { ...repo, autoPr: { ...repo.autoPr, enabled: false } }, 'v1'), undefined);
  assert.equal(autoPrPathsAllowed(['src/feature.ts', 'tests/feature.test.ts']), true);
  assert.equal(autoPrPathsAllowed(['README.md', 'docs/guide.md', 'packages/app/index.ts']), true);
  assert.equal(autoPrPathsAllowed([]), false);
  assert.equal(repositoryConfig.safeParse({ ...repo, autoPr: { enabled: true, allowedPrefixes: ['src/'] } }).success, false);
  for (const path of ['src/auth.ts', 'src/authorization/gate.ts',
    'src/security/check.ts', 'src/release.ts', '.github/workflows/verify.yml', '.gitlab-ci.yml',
    '../outside.ts', '/tmp/outside.ts', 'src/../outside.ts', 'src//invalid.ts', 'src/./invalid.ts', 'src\\outside.ts'])
    assert.equal(autoPrPathsAllowed([path]), false, path);
  assert.equal(autoPrDiffAllowed('+const apiKey = "fixture";\n'), false);
  assert.equal(autoPrDiffAllowed('+export const feature = 2;\n'), true);
});

test('trusted manual code-change event routes to development while investigation stays read-only', () => {
  for (const codeChange of [true, false]) {
    const store = new SqliteStore(':memory:', { [event.sourceId]: [] });
    try {
      store.registerSource(event.sourceId, 'manual', 'fixture', true);
      const { id: _id, status: _status, receivedAt: _receivedAt, ...incoming } = event;
      store.accept({ ...incoming, body: codeChange ? incoming.body : '请调查 src/feature.ts' });
      const loop = createEventLoop(store, { [event.sourceId]: repo.repoKey }, 'v1', 'intake', 'qoder',
        { find: () => ({ candidates: [], complete: true }) }, 60_000,
        source => autoPrMandate(source, repo, 'v1'));
      assert.equal(loop.processOne(), true);
      const row = store.db.prepare('SELECT id FROM task').get();
      assert.ok(row);
      assert.equal(store.getTask(String(row.id))?.mandate.authority.kind,
        codeChange ? 'auto_pr' : 'trusted_rule');
    } finally { store.close(); }
  }
});

test('human routing a similar code-change event to a new Task preserves its development scope', () => {
  const store = new SqliteStore(':memory:', { [event.sourceId]: [] });
  try {
    store.registerSource(event.sourceId, 'manual', 'fixture', true);
    const { id: _id, status: _status, receivedAt: _receivedAt, ...incoming } = event;
    const { eventId } = store.accept(incoming);
    const coordinator = createKernelCoordinator(store, { [event.sourceId]: repo.repoKey }, 'v1', 'intake',
      'qoder', [repo.repoKey], { find: () => ({ candidates: [{ taskId: 'similar', evidence: [] }], complete: true }) },
      source => autoPrMandate(source, repo, 'v1'));
    assert.equal(coordinator.processPending(), 1);
    assert.equal(store.get(eventId)?.status, 'needs_human');
    const taskId = coordinator.resolveHumanRoute({ choice: 'new_task', eventId, repoKey: repo.repoKey,
      actor: { kind: 'human', id: 'owner' }, at: new Date().toISOString(),
      idempotencyKey: 'separate-task', reason: 'A separate, scoped change' });
    assert.equal(store.getTask(taskId!)?.mandate.authority.kind, 'auto_pr');
  } finally { store.close(); }
});

test('submission API accepts code-change text without a selector and rejects a forged selector', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'auto-pr-api-'));
  const store = new SqliteStore(':memory:', { [event.sourceId]: ['contentDigest'] });
  store.registerSource(event.sourceId, 'manual', 'fixture', true);
  const coordinator = createKernelCoordinator(store, { [event.sourceId]: repo.repoKey }, 'v1', 'intake',
    'qoder', [repo.repoKey], { find: () => ({ candidates: [], complete: true }) },
    source => autoPrMandate(source, repo, 'v1'));
  let server: Awaited<ReturnType<typeof startLocalApi>> | undefined;
  try {
    server = await startLocalApi(store, coordinator, { actorId: 'owner', dashboard: { actorId: 'owner', repoKeys: [repo.repoKey],
        imageDirectory: join(directory, 'images'), attachmentReaders: {} } });

    const submit = async (body: object) => {
      const response = await fetch(`http://127.0.0.1:${server!.port}/api/events`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ repoKey: repo.repoKey, body: event.body, idempotencyKey: crypto.randomUUID(), ...body }) });
      return response.status;
    };
    assert.equal(await submit({ autoPr: true }), 400);
    assert.equal(await submit({}), 202);
    coordinator.processPending();
    const row = store.db.prepare('SELECT id FROM task').get();
    assert.equal(store.getTask(String(row?.id))?.mandate.authority.kind, 'auto_pr');
  } finally { await server?.stop(); store.close(); rmSync(directory, { recursive: true, force: true }); }
});

for (const authority of ['legacy', 'automatic', 'manual'] as const) test(`verified ${authority} diff waits for PR approval before any push and merge still needs scope`, async () => {
  const reviewPolicy = authority === 'legacy' ? undefined : resolveReview({ mode: 'enforce', contentDeny: ['feature = 2'] }, 'v1');
  const directory = mkdtempSync(join(tmpdir(), 'auto-pr-'));
  const store = new SqliteStore(':memory:', { [event.sourceId]: [] });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: directory, encoding: 'utf8' }).trim();
  const at = new Date().toISOString();
  const targetSha = 'b'.repeat(40);
  try {
    mkdirSync(join(directory, 'src'));
    git('init', '-q'); git('config', 'user.email', 'test@example.test'); git('config', 'user.name', 'Test');
    writeFileSync(join(directory, 'src/feature.ts'), 'export const feature = 1;\n');
    git('add', '.'); git('commit', '-qm', 'base');
    const baseSha = git('rev-parse', 'HEAD');
    let developmentBase = baseSha;
    if (authority === 'manual') {
      writeFileSync(join(directory, 'src/previous-fix.ts'), 'export const previousFix = 1;\n');
      git('add', '.'); git('commit', '-qm', 'earlier repair round');
      developmentBase = git('rev-parse', 'HEAD');
    }
    writeFileSync(join(directory, 'src/feature.ts'), 'export const feature = 2;\n');
    git('add', '.'); git('commit', '-qm', 'change');
    const sourceSha = git('rev-parse', 'HEAD');
    store.registerSource(event.sourceId, 'manual', 'fixture', true);
    const { id: _id, status: _status, receivedAt: _receivedAt, ...incoming } = event;
    const { eventId } = store.accept(incoming);
    const claimed = store.claimEvent(at, new Date(Date.now() + 60_000).toISOString())!;
    const mandate = autoPrMandate(claimed, repo, 'v1')!;
    const plan = planRoute(claimed, { kind: 'new_task', repoKey: repo.repoKey, contextTaskIds: [], mandate },
      undefined, false, 'qoder', at, true);
    assert.throws(() => store.saveTask(plan.task!), /intake route/);
    store.commitRoute(eventId, { ...plan, taskId: 'task', task: { ...plan.task!, id: 'task' },
      investigationApproval: { ...plan.investigationApproval!, taskId: 'task' },
      policyDecision: plan.policyDecision && { ...plan.policyDecision, taskId: 'task' }, subscriptions: [] }, at);
    const fixture = { ...store.getTask('task')!, state: 'ready_to_merge', baseRef: developmentBase,
      mandate: authority === 'manual' ? { ...mandate, authority: { kind: 'human_approval', approvalRef: 'scope' } } : mandate };
    store.db.prepare("UPDATE task SET state='ready_to_merge',base_ref=?,payload_json=? WHERE id='task'")
      .run(developmentBase, JSON.stringify(fixture));
    if (authority === 'manual') store.saveRecord({ id: 'previous-development', taskId: 'task', runId: 'previous-develop', kind: 'development',
      baseSha, commitSha: developmentBase, diffRef: 'previous-fixture', postCheckVerified: true,
      at: new Date(Date.parse(at) - 1000).toISOString() });
    for (const stage of ['develop', 'verify', 'review'] as const) store.saveRun({ id: stage,
      taskId: 'task', iteration: 1, stage, status: 'succeeded', priority: 0, attempt: 0,
      commitSha: sourceSha, workspaceRef: directory, createdAt: at });
    store.saveRecord({ id: 'development', taskId: 'task', runId: 'develop', kind: 'development',
      baseSha: developmentBase, commitSha: sourceSha, diffRef: 'fixture', postCheckVerified: true, at });
    store.saveRecord({ id: 'check', taskId: 'task', runId: 'verify', kind: 'check', subjectSha: sourceSha,
      command: 'npm', args: ['test'], timeoutMs: 1000, startedAt: at, endedAt: at,
      result: 'passed', exitCode: 0, logRef: 'fixture', terminationConfirmed: true, at });
    store.saveRecord({ id: 'review-record', taskId: 'task', runId: 'review', kind: 'review',
      iteration: 1, subjectSha: sourceSha, verdict: 'pass', findings: [], at });
    let pushes = 0;
    const customTitle = authority === 'manual' ? 'BOM-11480050 修复增量计算路线' : undefined;
    const host: CodeHost = { repoKey: repo.repoKey, provider: 'github',
      async readTarget() { return targetSha; },
      async readBranch() { return undefined; },
      async findChangeByBranch() { return undefined; },
      async openChange(input) {
        assert.equal(input.title, customTitle ?? fixture.title);
        assert.equal(input.sourceSha, sourceSha);
        return { provider: 'github', repoKey: repo.repoKey, id: '2', sourceSha, targetSha };
      },
      async readChange(change) { return { change, state: 'open', sourceSha, targetSha,
        checks: [{ repoKey: repo.repoKey, commitSha: sourceSha, name: 'verify',
          status: 'completed', conclusion: 'success' }], gate: 'ready', observedAt: at }; },
      async merge() { throw new Error('Merge must stay manual'); } };
    const coordinator = createKernelCoordinator(store, {}, 'v1', 'intake', 'qoder', [repo.repoKey],
      { find: () => ({ candidates: [], complete: true }) }, undefined, {}, reviewPolicy);
    const service = createStage5OpenChange(store, coordinator.submitInput, { [repo.repoKey]: repo }, { [repo.repoKey]: host },
      { async prepare() { throw new Error('unexpected'); }, async verifyAfterChecks() {} },
      'v1', { ...gitDelivery, async readDiff(cwd, reviewedBase, sha) {
        assert.equal(reviewedBase, baseSha);
        const result = await gitDelivery.readDiff(cwd, reviewedBase, sha);
        if (authority === 'manual') assert.ok(result.changed.includes('src/previous-fix.ts'));
        return result;
      }, async verifyTargetDiff(_repo, _cwd, reviewedBase) { assert.equal(reviewedBase, baseSha); },
      async pushBranch(_repo, _cwd, pushedSha) { assert.equal(pushedSha, sourceSha); pushes++; } }, new Set([repo.repoKey]), reviewPolicy);
    const version = () => Number(store.db.prepare('SELECT version FROM task WHERE id=?').get('task')?.version);
    assert.equal(store.hasActionApproval({ taskId: 'task', action: 'open_pr', sourceSha,
      targetBranch: 'main', targetSha, policyVersion: 'v1' }), false);
    const request = await service.prepare('task', version());
    assert.equal(request.kind, 'action_request');
    if (reviewPolicy) {
      const record = store.getRecord(request.requestId!);
      assert.equal(record?.kind, 'approval_request');
      assert.deepEqual((record as { request: { policy: { ruleIds: string[] } } }).request.policy.ruleIds,
        ['authorization:action', 'content-deny']);
    }
    assert.equal(store.getTask('task')?.state, 'waiting_human');
    await assert.rejects(service.submitOpen('task', version()));
    assert.equal(pushes, 0);
    await coordinator.onSignal({ kind: 'human_response', response: { kind: 'approval_decision',
      value: { requestId: request.requestId!, decision: 'approve', actor: { kind: 'human', id: 'owner' },
        at, idempotencyKey: 'approve-open-pr', changeTitle: customTitle ?? '   ' } } });
    assert.equal((await service.prepare('task', version())).kind, 'ready');
    assert.deepEqual(await service.submitOpen('task', version()), { kind: 'queued' });
    assert.equal(pushes, 0);
    assert.deepEqual(await service.processNextOpen(), { kind: 'opened', changeId: '2' });
    assert.equal(pushes, 1);
    assert.equal((await service.prepareMerge('task', version())).kind, 'scope_request');
    assert.equal(autoPrRuleRef({ ...repo, autoPr: { ...repo.autoPr, enabled: false } }, 'v1'), undefined);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});
