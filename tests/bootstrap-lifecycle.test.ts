import test from 'node:test';
import assert from 'node:assert/strict';
import { createShutdown } from '../src/bootstrap/runtime/shutdown.js';
import { createWorkerRiskPolicy } from '../src/authorization/worker-risk-policy.js';
import { autoPrRuleRef } from '../src/authorization/auto-pr.js';
import { platformConfig } from '../src/configuration/config.js';
import { task as taskSchema, type Task } from '../src/agent/task/model.js';

const repositories = platformConfig.parse({ agents: [], budget: { maxRunMs: 1000 }, policyRef: 'p1',
  projectGroups: [{ projectKey: 'project', repositories: [{ repoKey: 'repo', provider: 'github',
    hostUrl: 'https://github.com', projectRef: 'test/repo', targetBranch: 'main', credentialsRef: 'unconfigured',
    autoPr: { enabled: true, allowedPrefixes: ['src/'] } }] }] }).repositories;

test('worker risk preserves human, matching automatic and unknown authorization semantics', () => {
  const policy = createWorkerRiskPolicy(repositories, 'p1');
  const task = taskSchema.parse({ id: 'task', repoKey: 'repo', title: 'Fix', scope: 'Fix',
    state: 'queued', iteration: 1, priority: 0, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    mandate: { sourceEventId: 'event', repoKey: 'repo', goal: 'Fix', allowedActions: ['investigate'],
      maxAutoRisk: 'low', policyVersion: 'p1', authority: { kind: 'trusted_rule', ruleRef: 'fixture' } } });
  const assess = (authority: Task['mandate']['authority'], repoKey = 'repo') =>
    policy.assess({ ...task, repoKey, mandate: { ...task.mandate, authority } });
  assert.equal(assess({ kind: 'human_approval', approvalRef: 'approval' }), 'high');
  assert.equal(assess({ kind: 'human_approval', approvalRef: 'approval' }, 'removed'), 'high');
  const automatic = { kind: 'auto_pr' as const, ruleRef: autoPrRuleRef(repositories[0]!, 'p1')! };
  assert.equal(assess(automatic), 'high');
  assert.equal(assess(automatic, 'removed'), 'unknown');
  assert.equal(assess({ ...automatic, ruleRef: autoPrRuleRef(repositories[0]!, 'old')! }), 'unknown');
  assert.equal(createWorkerRiskPolicy([{ ...repositories[0]!, autoPr: { enabled: false, allowedPrefixes: [] } }], 'p1')
    .assess({ ...task, mandate: { ...task.mandate, authority: automatic } }), 'unknown');
  assert.equal(assess(task.mandate.authority), 'unknown');
});

test('shutdown shares completion, drains each phase and still releases resources after failures', async () => {
  const shutdown = createShutdown();
  const draining = Promise.withResolvers<void>();
  const calls: string[] = [];
  shutdown.add('lock', () => { calls.push('lock'); });
  shutdown.add('storage', () => { calls.push('storage'); });
  shutdown.add('execution', async () => { calls.push('execution'); await draining.promise; calls.push('result'); });
  shutdown.add('inputs', () => { calls.push('api'); throw new Error('API close failed'); });
  shutdown.add('inputs', () => { calls.push('scan'); });
  const first = shutdown.stop();
  const rejected = assert.rejects(first, (error: AggregateError) => {
    assert.equal(error.errors[0].message, 'API close failed');
    return true;
  });
  assert.equal(shutdown.stop(), first);
  await new Promise<void>(done => setImmediate(done));
  assert.deepEqual(calls, ['api', 'scan', 'execution']);
  draining.resolve();
  await rejected;
  assert.deepEqual(calls, ['api', 'scan', 'execution', 'result', 'storage', 'lock']);
  assert.equal(shutdown.stop(), first);
});

test('startup failure cleans up only resources already acquired', async () => {
  const shutdown = createShutdown();
  const calls: string[] = [];
  shutdown.add('lock', () => { calls.push('lock'); });
  shutdown.add('storage', () => { calls.push('storage'); });
  await shutdown.stop();
  await shutdown.stop();
  assert.deepEqual(calls, ['storage', 'lock']);
});
