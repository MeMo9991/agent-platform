import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { SqliteStore } from '../src/storage/sqlite/store.js';
import { startLocalApi } from '../src/api/local.js';
import { createKernelCoordinator } from './kernel-fixture.js';
import { createQoderRunner, unavailableQoderLauncher } from '../src/agent/worker/agents/qoder.js';
import type { Run } from '../src/agent/worker/model.js';

for (const role of ['command', 'approve', 'answer'] as const)
  test(`Worker conclusion lazy loading and access boundary for ${role}`, async () => {
    const root = mkdtempSync(join(tmpdir(), 'worker-conclusion-'));
    const logs = join(root, 'logs');
    mkdirSync(logs);
    const store = new SqliteStore(':memory:');
    let server: Awaited<ReturnType<typeof startLocalApi>> | undefined;
    let reads = 0;
    const at = new Date().toISOString();
    try {
      store.saveTask({ id: 'task', repoKey: 'repo', title: 'Fix', scope: 'Fix', state: 'waiting_human',
        iteration: 1, priority: 0, createdAt: at, updatedAt: at,
        mandate: { sourceEventId: 'event', repoKey: 'repo', goal: 'Fix', allowedActions: ['investigate'],
          maxAutoRisk: 'low', policyVersion: 'p1', authority: { kind: 'trusted_rule', ruleRef: 'fixture' } } });
      for (const stage of ['investigate', 'develop', 'verify', 'review'] as const) {
        const sessionId = `session-${stage}`;
        const resultRef = join(logs, `${stage}-${createHash('sha256').update(sessionId).digest('hex')}.json`);
        writeFileSync(resultRef, JSON.stringify({ runId: stage, nativeSessionId: sessionId, exitCode: 0,
          closedAt: at, terminationConfirmed: true, stdout: [
            JSON.stringify({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'internal-private-thinking' }] } }),
            JSON.stringify({ type: 'result', session_id: sessionId, subtype: 'success', is_error: false,
              result: `${stage} conclusion\nfile /Users/test/private.js\ntoken: private-secret` }),
          ].join('\n') }), { mode: 0o600 });
        store.saveRun({ id: stage, taskId: 'task', iteration: 1, stage, status: 'succeeded', sessionId,
          resultRef, agentKind: 'qoder', priority: 0, attempt: 0, createdAt: at });
      }
      store.saveRun({ id: 'running', taskId: 'task', iteration: 1, stage: 'develop', status: 'running',
        agentKind: 'qoder', priority: 0, attempt: 0, createdAt: at });
      const runner = createQoderRunner(unavailableQoderLauncher, logs);
      const coordinator = createKernelCoordinator(store, {}, 'p1', 'fixture', 'qoder', ['repo']);
      const credentialFile = join(root, 'token');
      server = await startLocalApi(store, coordinator, { credentialFile, actorId: 'owner', roles: [role],
        dashboard: { actorId: 'owner', repoKeys: ['repo'], imageDirectory: join(root, 'images'), evidenceRoot: root,
          readWorkerConclusion: (run: Run) => { reads++; return runner.resultSummary!(run.id, run.sessionId!, run.resultRef!); } } });
      const headers = { authorization: `Bearer ${readFileSync(credentialFile, 'utf8').trim()}` };
      const base = `http://127.0.0.1:${server.port}`;
      const detail = await (await fetch(`${base}/api/tasks/task`, { headers })).json();
      assert.equal(reads, 0);
      for (const run of detail.runs) {
        assert.equal(Boolean(run.hasConclusion), role !== 'answer' && ['investigate', 'develop'].includes(run.stage) && run.status === 'succeeded');
        assert.equal(run.resultRef, undefined);
        assert.equal(run.conclusion, undefined);
      }
      for (const stage of ['investigate', 'develop']) {
        const response = await fetch(`${base}/api/tasks/task/runs/${stage}/conclusion`, { headers });
        assert.equal(response.status, role === 'answer' ? 409 : 200);
        const result = await response.json();
        if (role !== 'answer') {
          assert.match(result.content, new RegExp(`${stage} conclusion`));
          assert.doesNotMatch(result.content, /private-secret|internal-private-thinking|\/Users\//);
        }
      }
      if (role === 'answer') { assert.equal(reads, 0); return; }
      assert.equal(reads, 2);
      for (const path of ['/api/tasks/other/runs/investigate/conclusion',
        '/api/tasks/task/runs/verify/conclusion', '/api/tasks/task/runs/review/conclusion',
        '/api/tasks/task/runs/running/conclusion', '/api/tasks/task/runs/missing/conclusion'])
        assert.equal((await fetch(`${base}${path}`, { headers })).status, 404);
      assert.equal(reads, 2);
      const run = store.getRun('investigate')!;
      writeFileSync(run.resultRef!, JSON.stringify({ runId: 'other-run', nativeSessionId: run.sessionId,
        exitCode: 0, closedAt: at, terminationConfirmed: true, stdout: 'private-secret' }), { mode: 0o600 });
      const mismatch = await fetch(`${base}/api/tasks/task/runs/investigate/conclusion`, { headers });
      assert.equal(mismatch.status, 409);
      assert.doesNotMatch(await mismatch.text(), /private-secret/);
    } finally { await server?.stop(); store.close(); rmSync(root, { recursive: true, force: true }); }
  });
