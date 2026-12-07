import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGitWorkspaceManager } from '../src/agent/worker/workspace.js';
import { SqliteStore } from '../src/storage/sqlite/store.js';
import { createKernelCoordinator } from './kernel-fixture.js';
import { createWorkerManager } from '../src/agent/worker/manager.js';
import { submitLocalTaskCommand } from '../src/agent/kernel/task-control.js';

test('development Git proof checks repository, ancestor, clean HEAD and nonempty diff', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-development-'));
  const repo = join(directory, 'repo');
  mkdirSync(repo);
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  try {
    git(repo, 'init', '-q');
    git(repo, 'config', 'user.email', 'test@example.test');
    git(repo, 'config', 'user.name', 'Test');
    git(repo, 'remote', 'add', 'origin', 'https://github.com/MeMo9991/agent-platform.git');
    writeFileSync(join(repo, 'file.txt'), 'before\n');
    git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'base');
    const run = { id: 'run-1', taskId: 'task-1', iteration: 1, stage: 'develop' as const,
      status: 'running' as const, priority: 0, attempt: 1, createdAt: new Date().toISOString() };
    const manager = createGitWorkspaceManager({ 'agent-platform': { path: repo,
      remote: 'https://github.com/MeMo9991/agent-platform.git', fetchTarget: async cwd => git(cwd, 'rev-parse', 'HEAD') } }, join(directory, 'runtime'), () => 'agent-platform');
    await assert.rejects(manager.prepare({ ...run, id: '../escape' }), /safe clone name/);
    const workspace = await manager.prepare(run);
    assert.ok(existsSync(join(workspace.path, '.git')));
    assert.equal(existsSync(join(workspace.path, '.git', 'objects', 'info', 'alternates')), false);
    assert.equal(git(workspace.path, 'rev-parse', '--git-common-dir'), '.git');
    assert.notEqual(git(repo, 'rev-parse', '--git-common-dir'), join(workspace.path, '.git'));
    const execution = { ...run, workspaceRef: workspace.path, commitSha: workspace.baseSha };
    assert.equal((await manager.prepare(execution)).path, workspace.path);
    writeFileSync(join(workspace.path, 'file.txt'), 'unexpected\n');
    await assert.rejects(manager.prepare(execution), /uncommitted changes before reuse/);
    git(workspace.path, 'checkout', '--', 'file.txt');
    assert.equal(await manager.developmentCommitRequired!(execution), false);
    writeFileSync(join(workspace.path, 'file.txt'), 'after\n');
    assert.equal(await manager.developmentCommitRequired!(execution), true);
    git(workspace.path, 'add', '.'); git(workspace.path, 'commit', '-qm', 'fix');
    assert.equal(git(repo, 'rev-parse', 'HEAD'), workspace.baseSha);
    assert.equal(git(repo, 'status', '--porcelain'), '');
    await assert.rejects(manager.prepare(execution), /HEAD changed before reuse/);
    assert.equal(await manager.developmentCommitRequired!(execution), false);
    const proof = await manager.verifyDevelopment!(execution);
    assert.equal(proof.baseSha, workspace.baseSha);
    assert.equal(proof.commitSha, git(workspace.path, 'rev-parse', 'HEAD'));
    assert.match(readFileSync(proof.diffRef, 'utf8'), /after/);
    assert.match(proof.diff!, /after/);
    await manager.verifyAfterChecks!(execution, proof.commitSha);
    writeFileSync(join(workspace.path, 'file.txt'), 'final\n');
    git(workspace.path, 'add', '.'); git(workspace.path, 'commit', '-qm', 'follow-up');
    const followUp = await manager.verifyDevelopment!({ ...execution, commitSha: proof.commitSha }, workspace.baseSha);
    assert.match(readFileSync(followUp.diffRef, 'utf8'), /-after/);
    assert.match(readFileSync(followUp.cumulativeDiffRef!, 'utf8'), /-before/);
    assert.match(readFileSync(followUp.cumulativeDiffRef!, 'utf8'), /\+final/);
    writeFileSync(join(workspace.path, 'file.txt'), 'uncommitted\n');
    await assert.rejects(manager.verifyDevelopment!(execution), /uncommitted/);
    await assert.rejects(manager.verifyAfterChecks!(execution, proof.commitSha), /changed during local checks/);
    git(workspace.path, 'add', '.'); git(workspace.path, 'commit', '-qm', 'check changed HEAD');
    await assert.rejects(manager.verifyAfterChecks!(execution, proof.commitSha), /HEAD changed/);
    git(workspace.path, 'remote', 'set-url', 'origin', 'https://example.invalid/other.git');
    await assert.rejects(manager.verifyDevelopment!(execution), /identity or origin/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

for (const outcome of ['passed', 'retry', 'retry-stopped', 'retry-mandate-changed', 'uncommitted', 'commit-failed', 'commit-unterminated', 'timeout', 'unavailable', 'unterminated', 'terminate-throws', 'mutated'] as const) test(`isolated local check ${outcome} is recorded and gates verify`, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-check-'));
  const store = new SqliteStore(':memory:', { fixture: [] });
  const succeeds = ['passed', 'retry', 'uncommitted'].includes(outcome);
  let committed = false;
  let verified = false;
  try {
    store.registerSource('fixture', 'fixture', 'fixture', true);
    const incoming = store.accept({ sourceId: 'fixture', externalId: 'e1', revision: '1', kind: 'bug',
      title: 'Bug', body: 'Body', repoKey: 'agent-platform', attachments: [], metaData: {} });
    const coordinator = createKernelCoordinator(store, { fixture: 'agent-platform' }, 'p1', 'fixture',
      'qoder', ['agent-platform']);
    coordinator.processPending();
    const taskId = String(store.db.prepare('SELECT id FROM task').get()?.id);
    const first = store.getRun(String(store.db.prepare('SELECT id FROM run').get()?.id))!;
    store.replaceRun({ ...first, status: 'succeeded' }, 'queued');
    store.setEventLinkStatus(taskId, incoming.eventId, 'pending', 'delivered');
    const baseSha = 'a'.repeat(40);
    const commitSha = 'b'.repeat(40);
    store.setTaskBaseRef(taskId, baseSha);
    store.saveTransition(taskId, 'investigating', 'started', new Date().toISOString(), 's1', { kind: 'system', id: 'test' });
    store.saveTransition(taskId, 'waiting_human', 'scope', new Date().toISOString(), 's2', { kind: 'system', id: 'test' });
    const current = store.getTask(taskId)!;
    store.saveApprovalRequest({ kind: 'scope_change', id: 'scope', taskId, iteration: 1,
      sourceSha: baseSha, policyVersion: 'p1', proposedMandate: { ...current.mandate,
        allowedActions: ['investigate', 'edit'], maxAutoRisk: succeeds ? 'high' : 'low',
        authority: { kind: 'human_approval', approvalRef: 'scope' } } });
    await coordinator.onSignal({ kind: 'human_response', taskId, response: { kind: 'approval_decision', value: { requestId: 'scope', actor: { kind: 'human', id: 'owner' }, decision: 'approve',
      at: new Date().toISOString(), idempotencyKey: 'approval-key' } } });
    if (outcome.startsWith('retry')) {
      const previousId = store.db.prepare("SELECT id FROM run WHERE task_id=? AND stage='develop' AND status='queued'").get(taskId)!.id;
      const previous = store.getRun(String(previousId))!;
      store.replaceRun({ ...previous, status: 'failed' }, 'queued');
      store.saveTransition(taskId, 'blocked', 'Development failed', new Date().toISOString(), 'failed-develop',
        { kind: 'system', id: 'test' });
      submitLocalTaskCommand(coordinator.submitInput, { actorId: 'owner', kind: 'retry', taskId,
        expectedVersion: store.taskVersion(taskId)!, idempotencyKey: 'retry-develop', reason: 'Retry development' });
      assert.equal(store.getTask(taskId)?.state, 'queued');
    }
    if (outcome === 'retry-stopped' || outcome === 'retry-mandate-changed') {
      const eventLinks = store.workerEventLinks.bind(store);
      store.workerEventLinks = id => {
        const links = eventLinks(id);
        if (outcome === 'retry-stopped') store.saveTransition(taskId, 'waiting_human', 'Stopped during preparation',
          new Date().toISOString(), 'stopped-before-launch', { kind: 'system', id: 'test' });
        else {
          const changed = store.getTask(taskId)!;
          changed.mandate = { ...changed.mandate, goal: 'Changed during preparation' };
          store.db.prepare('UPDATE task SET mandate=?,payload_json=? WHERE id=?')
            .run(JSON.stringify(changed.mandate), JSON.stringify(changed), taskId);
        }
        return links;
      };
    }
    let started = false;
    const logRef = join(directory, 'check.log');
    writeFileSync(logRef, outcome);
    const manager = createWorkerManager({ store, coordinator, enabledAgents: ['qoder'],
      runners: { qoder: { capabilities: () => ({ start: 'supported' }),
        async start() { started = true; return { sessionId: 'session' }; }, async resume() { return { kind: 'unsupported' }; },
        async send() { return { kind: 'unsupported' }; },
        async read() { return { kind: 'finished',
          runId: String(store.db.prepare("SELECT id FROM run WHERE stage='develop' AND status='running'").get()?.id),
          exitCode: 0, resultRef: 'report', usage: { kind: 'credits', credits: 1.25 } }; },
        async cancel() { return { kind: 'accepted' }; } } },
      workspace: { async prepare() { return { repoKey: 'agent-platform', path: '/tmp/isolated', baseSha }; },
        async developmentCommitRequired() { return ['uncommitted', 'commit-failed', 'commit-unterminated'].includes(outcome); },
        async verifyDevelopment(run) { verified = true; assert.equal(run.commitSha, baseSha);
          if (outcome === 'uncommitted') assert.equal(committed, true, 'Uncommitted changes need a sandboxed commit first');
          return { baseSha, commitSha, diffRef: join(directory, 'diff.patch') }; },
        async verifyAfterChecks(_run, expected) { assert.equal(expected, commitSha);
          if (outcome === 'mutated') throw new Error('Development worktree changed during local checks'); } },
      skills: { async load(ref) { return { ref, content: 'Develop' }; } },
      boundary: { async attest(value) { return { verified: true, runId: value.runId, repoKey: value.repoKey,
        workspacePath: value.workspacePath, mode: 'write', adapterVersion: 'test', configDigest: 'digest' }; },
      runCheck(value) { assert.equal(value.proof.mode, 'write');
        if (value.command === '/bin/sh') {
          assert.equal(value.cwd, '/tmp/isolated');
          assert.deepEqual(value.args.slice(0, 1), ['-c']);
          assert.match(value.args[1], /core\.hooksPath=\/dev\/null add --all/);
          assert.match(value.args[1], /commit --no-verify/);
          if (outcome === 'uncommitted') {
            const repo = join(directory, 'commit-fixture');
            mkdirSync(repo);
            const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
            git('init', '-q');
            writeFileSync(join(repo, 'file.txt'), 'before\n');
            git('add', '.');
            git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'base');
            const before = git('rev-parse', 'HEAD');
            writeFileSync(join(repo, 'file.txt'), 'after\n');
            writeFileSync(join(repo, 'new.txt'), 'added\n');
            writeFileSync(join(repo, '.git/hooks/pre-commit'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
            execFileSync(value.command, value.args, { cwd: repo });
            assert.notEqual(git('rev-parse', 'HEAD'), before);
            assert.equal(git('status', '--porcelain'), '');
            assert.match(git('diff', before, 'HEAD'), /after/);
            assert.match(git('diff', before, 'HEAD'), /added/);
          }
          committed = outcome === 'uncommitted';
          return { completion: Promise.resolve({ result: outcome === 'commit-failed' ? 'failed' as const : 'passed' as const,
            exitCode: outcome === 'commit-failed' ? 1 : 0, logRef, terminationConfirmed: outcome !== 'commit-unterminated' }),
            async terminate() { return { terminated: outcome !== 'commit-unterminated', logRef }; } };
        }
        assert.equal(value.command, 'npm'); assert.deepEqual(value.args, ['test']);
        assert.equal(value.cwd, '/tmp/isolated');
        if (outcome === 'unavailable') throw new Error('Check could not start');
        let terminated = false;
        return { completion: outcome === 'timeout' || outcome === 'unterminated' || outcome === 'terminate-throws' ? new Promise<never>(() => {})
          : Promise.resolve({ result: 'passed' as const, exitCode: 0, logRef, terminationConfirmed: true }),
          async terminate() { if (outcome === 'unterminated') return new Promise<never>(() => {});
            if (outcome === 'terminate-throws') throw new Error('Termination failed');
            terminated = true; return { terminated, logRef }; } }; } },
      riskPolicy: { assess() { return succeeds ? 'high' : 'low'; } }, policyVersion: 'p1',
      localChecks: { 'agent-platform': [{ command: 'npm', args: ['test'],
        timeoutMs: outcome === 'timeout' || outcome === 'unterminated' || outcome === 'terminate-throws' ? 20 : 5000 }] },
      skillRepoPath: 'agent-platform', skillCommitSha: baseSha, maxRunMs: 60_000,
      checkLogDirectory: join(directory, 'fallback-logs'),
      limits: { maxConcurrentRuns: 2, perRepoConcurrentRuns: 2, perAgentConcurrentRuns: 2, reservedHumanResume: 1 } });
    assert.equal(await manager.tick(), true);
    if (outcome === 'retry-stopped' || outcome === 'retry-mandate-changed') {
      assert.equal(started, false);
      const retriedId = store.db.prepare("SELECT id FROM run WHERE task_id=? AND request_key='command:retry-develop'").get(taskId)!.id;
      assert.equal(store.getRun(String(retriedId))?.status, 'paused');
      const failures = store.db.prepare("SELECT payload_json FROM task_record WHERE task_id=? AND kind='agent_report' AND status='failed'").all(taskId);
      assert.ok(failures.some(row => JSON.parse(String(row.payload_json)).summary === 'Task or Mandate changed before CLI start'));
      return;
    }
    if (outcome === 'retry') assert.equal(store.getTask(taskId)?.state, 'developing');
    const startedPoll = Date.now();
    assert.equal(await manager.poll(), 1);
    assert.ok(store.db.prepare("SELECT 1 FROM run WHERE task_id=? AND json_extract(usage,'$.credits')=1.25").get(taskId));
    if (outcome === 'unterminated') assert.ok(Date.now() - startedPoll < 6000);
    if (outcome === 'commit-unterminated') {
      assert.equal(verified, false);
      assert.equal(store.getTask(taskId)?.state, 'waiting_human');
      const latest = store.latestTaskRun(taskId)!;
      assert.equal(latest.status, 'paused');
      assert.equal(latest.processTerminationUnconfirmed, true);
      return;
    }
    if (outcome === 'commit-failed') {
      assert.equal(verified, false);
      assert.equal(store.getTask(taskId)?.state, 'blocked');
      const reason = store.db.prepare("SELECT payload_json FROM task_record WHERE kind='state_change' ORDER BY rowid DESC LIMIT 1").get();
      assert.match(JSON.parse(String(reason?.payload_json)).reason, /Development commit (failed|unavailable)/);
      assert.equal(store.db.prepare("SELECT count(*) AS n FROM task_record WHERE kind='development'").get()?.n, 0);
      return;
    }
    const check = store.getRecord(String(store.db.prepare("SELECT id FROM task_record WHERE kind='check'").get()?.id));
    assert.equal(check?.kind, 'check');
    if (check?.kind === 'check') {
      assert.deepEqual(check.args, ['test']);
      assert.equal(check.result, succeeds || outcome === 'mutated' ? 'passed' : ['unterminated', 'terminate-throws'].includes(outcome) ? 'unavailable' : outcome);
      assert.equal(check.exitCode, succeeds || outcome === 'mutated' ? 0 : null);
      assert.ok(check.startedAt <= check.endedAt);
      assert.equal(existsSync(check.logRef), true);
      assert.equal(check.terminationConfirmed, !['unavailable', 'unterminated', 'terminate-throws'].includes(outcome));
    }
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM task_record WHERE kind='development'").get()?.n, 1);
    const development = store.getRecord(String(store.db.prepare("SELECT id FROM task_record WHERE kind='development'").get()?.id));
    assert.equal(development?.kind, 'development');
    if (development?.kind === 'development') assert.equal(development.postCheckVerified,
      succeeds || outcome === 'timeout');
    assert.equal(store.getTask(taskId)?.state, succeeds ? 'verifying' : 'blocked');
    assert.equal(store.db.prepare("SELECT count(*) AS n FROM run WHERE stage='verify'").get()?.n,
      succeeds ? 1 : 0);
  } finally { store.close(); rmSync(directory, { recursive: true, force: true }); }
});
