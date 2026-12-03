import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { SqliteStore } from '../src/storage/sqlite/store.js';
import { createWorkerManager, type ExecutionBoundary } from '../src/agent/worker/manager.js';
import type { AgentRunner, WorkspaceManager } from '../src/agent/worker/model.js';
import { submitStopCommand } from '../src/agent/kernel/stop-inbox.js';
import { startWorkerExecutionLoops } from '../src/bootstrap/runtime/worker-loop.js';
import { createShutdown } from '../src/bootstrap/runtime/shutdown.js';
import { createKernelCoordinator } from '../src/agent/kernel/coordinator.js';
import { createTaskCandidateFinder } from '../src/agent/router/candidate-finder.js';

function fixture(platformVerify = false) {
  const store = new SqliteStore(':memory:');
  const coordinator = createKernelCoordinator(store, {}, 'p1', 'fixture', 'qoder', ['repo'],
    createTaskCandidateFinder(store));
  const reads: string[] = [];
  const cancellations: string[] = [];
  const runner: AgentRunner = {
    capabilities: () => ({ start: 'supported' }),
    async start(request) { return { sessionId: request.runId }; },
    async resume() { return { kind: 'unsupported' }; },
    async send() { return { kind: 'unsupported' }; },
    async read(session) { reads.push(session); return { kind: 'running', runId: session }; },
    async cancel(session) { cancellations.push(session); return { kind: 'accepted' }; },
  };
  const workspace: WorkspaceManager = {
    async prepare() { return { repoKey: 'repo', path: '/tmp/worker-concurrency', baseSha: 'a'.repeat(40) }; },
  };
  const boundary: ExecutionBoundary = {
    async attest(value) { return { ...value, verified: true, adapterVersion: 'test', configDigest: 'test' }; },
  };
  const manager = createWorkerManager({ store, coordinator, runners: { qoder: runner }, enabledAgents: ['qoder'],
    enabledStages: ['investigate', 'verify'],
    verifyPlans: platformVerify ? { repo: { mode: 'platform', workspace: 'clone', prepare: [], env: {}, cacheKeyFiles: [] } } : {},
    workspace, skills: { async load() { throw new Error('Unexpected Skill load'); } },
    boundary,
    skillRepoPath: 'fixture', skillCommitSha: 'a'.repeat(40), maxRunMs: 60_000,
    limits: { maxConcurrentRuns: 3, perRepoConcurrentRuns: 3, perAgentConcurrentRuns: 3, reservedHumanResume: 0 } });
  function queue(id: string, stage: 'investigate' | 'verify' = 'investigate') {
    const at = new Date().toISOString();
    store.saveTask({ id, repoKey: 'repo', title: id, scope: id,
      state: stage === 'verify' ? 'verifying' : 'investigating', iteration: 1,
      priority: 0, createdAt: at, updatedAt: at,
      mandate: { sourceEventId: `source-${id}`, repoKey: 'repo', goal: id, allowedActions: ['investigate'],
        maxAutoRisk: 'low', policyVersion: 'p1', authority: { kind: 'trusted_rule', ruleRef: 'fixture' } } });
    store.saveRun({ id, taskId: id, stage, iteration: 1, attempt: 0, agentKind: 'qoder',
      status: 'queued', priority: 0, createdAt: at });
  }
  function stop(id: string) {
    const command = submitStopCommand(store, { kind: 'pause', taskId: id, actorId: 'human',
      expectedVersion: store.taskVersion(id)!, idempotencyKey: `pause-${id}`, reason: 'Pause investigation' });
    coordinator.processPending();
    assert.equal(store.getStopWork(command.id)?.status, 'stop_requested');
    return command.id;
  }
  return { store, coordinator, runner, workspace, boundary, manager, queue, stop, reads, cancellations };
}

for (const drive of ['loop', 'manager'] as const) {
  test(`${drive}: observes an existing Run while another Run prepares its workspace`, { timeout: 5000 }, async () => {
    const f = fixture();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const errors: unknown[] = [];
    const loop = startWorkerExecutionLoops(f.manager, () => f.coordinator.processPending(), 60_000,
      error => { errors.push(error); });
    let starting: Promise<unknown> | undefined;
    try {
      f.queue('existing');
      assert.equal(await f.manager.tick(), true);
      f.queue('preparing');
      const prepare = f.workspace.prepare;
      f.workspace.prepare = async run => { entered.resolve(); await release.promise; return prepare(run); };
      if (drive === 'loop') loop.runOnce();
      else starting = f.manager.tick();
      await entered.promise;
      if (drive === 'manager') {
        await f.manager.poll();
        assert.deepEqual(f.reads, ['existing']);
      } else {
        await setImmediate();
        assert.deepEqual(f.reads, ['existing']);
      }
      assert.equal(f.store.getRun('preparing')?.sessionId, undefined);
      release.resolve();
      if (drive === 'loop') await loop.stop();
      else await starting;
      assert.equal(f.store.getRun('preparing')?.sessionId, 'preparing');
      assert.equal(f.store.getRun('preparing')?.attempt, 1);
      assert.deepEqual(errors, []);
    } finally {
      release.resolve();
      await starting;
      await loop.stop();
      f.store.close();
    }
  });
}

for (const fails of [false, true]) {
  test(`platform verification startup excludes observation and releases its guard after ${fails ? 'failure' : 'success'}`,
    { timeout: 5000 }, async () => {
      const f = fixture(true);
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let starting: Promise<unknown> | undefined;
      try {
        f.queue('verify', 'verify');
        const prepare = f.workspace.prepare;
        f.workspace.prepare = async run => {
          entered.resolve();
          await release.promise;
          if (fails && run.id === 'verify') throw new Error('Workspace unavailable');
          return prepare(run);
        };
        starting = f.manager.tick();
        await entered.promise;
        assert.equal(await f.manager.poll(), 0);
        assert.equal(f.store.getRun('verify')?.status, 'running');
        assert.equal(f.store.getRun('verify')?.workspaceRef, undefined);
        release.resolve();
        await starting;
        if (fails) assert.equal(f.store.getRun('verify')?.status, 'paused');
        else {
          assert.equal(f.store.getRun('verify')?.workspaceRef, '/tmp/worker-concurrency');
          // No check plan is configured: observing the prepared Run must now settle its failure.
          assert.equal(await f.manager.poll(), 1);
          assert.equal(f.store.getRun('verify')?.status, 'failed');
        }
        f.queue('next');
        assert.equal(await f.manager.tick(), true);
        assert.equal(await f.manager.poll(), 0);
        assert.deepEqual(f.reads, ['next']);
      } finally {
        release.resolve();
        await Promise.allSettled([starting]);
        f.store.close();
      }
    });
}

test('a blocked observation allows new Run startup without reentering observation', { timeout: 5000 }, async () => {
  const f = fixture();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const errors: unknown[] = [];
  const loop = startWorkerExecutionLoops(f.manager, () => f.coordinator.processPending(), 60_000,
    error => { errors.push(error); });
  let reads = 0;
  try {
    f.queue('existing');
    await f.manager.tick();
    const read = f.runner.read;
    f.runner.read = async session => { reads++; entered.resolve(); await release.promise; return read(session); };
    loop.runOnce();
    await entered.promise;
    await setImmediate();
    f.queue('next');
    loop.runOnce();
    await setImmediate();
    assert.equal(f.store.getRun('next')?.sessionId, 'next');
    loop.runOnce();
    await setImmediate();
    assert.equal(f.store.getRun('next')?.attempt, 1);
    assert.equal(reads, 1);
    assert.deepEqual(errors, []);
  } finally {
    release.resolve();
    await loop.stop();
    f.store.close();
  }
});

test('a successor Run cannot start while the previous Run still releases its execution boundary',
  { timeout: 5000 }, async () => {
    const f = fixture();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let polling: Promise<unknown> | undefined;
    try {
      f.queue('previous');
      await f.manager.tick();
      f.runner.read = async session => ({ kind: 'finished', runId: session, exitCode: 1 });
      f.boundary.release = async () => { entered.resolve(); await release.promise; };
      polling = f.manager.poll();
      await entered.promise;
      assert.equal(f.store.getRun('previous')?.status, 'failed');
      f.store.saveRun({ id: 'successor', taskId: 'previous', stage: 'investigate', iteration: 1,
        attempt: 0, agentKind: 'qoder', status: 'queued', priority: 0, createdAt: new Date().toISOString() });
      assert.equal(await f.manager.tick(), false);
      assert.equal(f.store.getRun('successor')?.attempt, 0);
      release.resolve();
      await polling;
      assert.equal(await f.manager.tick(), true);
      assert.equal(f.store.getRun('successor')?.attempt, 1);
    } finally {
      release.resolve();
      await Promise.allSettled([polling]);
      f.store.close();
    }
  });

test('a stop waits for the target read, then prevents polling and duplicate cancellation until its receipt settles',
  { timeout: 5000 }, async () => {
    const f = fixture();
    const reading = Promise.withResolvers<void>();
    const releaseRead = Promise.withResolvers<void>();
    const cancelling = Promise.withResolvers<void>();
    const releaseCancel = Promise.withResolvers<void>();
    let polling: Promise<unknown> | undefined;
    let stopping: Promise<unknown> | undefined;
    try {
      f.queue('target');
      await f.manager.tick();
      const read = f.runner.read;
      f.runner.read = async session => { reading.resolve(); await releaseRead.promise; return read(session); };
      polling = f.manager.poll();
      await reading.promise;
      const commandId = f.stop('target');
      await f.manager.processStop();
      assert.deepEqual(f.cancellations, []);
      assert.equal(f.store.getStopWork(commandId)?.status, 'stop_requested');
      releaseRead.resolve();
      await polling;
      const cancel = f.runner.cancel;
      f.runner.cancel = async session => { cancelling.resolve(); await releaseCancel.promise; return cancel(session); };
      stopping = f.manager.processStop();
      await cancelling.promise;
      assert.equal(f.store.getStopWork(commandId)?.status, 'stopping');
      await f.manager.poll();
      await f.manager.processStop();
      assert.deepEqual(f.reads, ['target']);
      assert.equal(f.store.getRun('target')?.status, 'running');
      releaseCancel.resolve();
      await stopping;
      await f.manager.poll();
      assert.deepEqual(f.reads, ['target']);
      assert.deepEqual(f.cancellations, ['target']);
      assert.equal(f.store.getKernelInput(`stop-result:${commandId}`)?.status, 'pending');
      f.coordinator.processPending();
      f.coordinator.processPending();
      assert.equal(f.store.getStopWork(commandId)?.status, 'done');
      assert.equal(f.store.getTask('target')?.state, 'paused');
      assert.equal(f.store.getRun('target')?.status, 'cancelled');
      assert.equal(f.store.getKernelInput(`stop-result:${commandId}`)?.status, 'done');
    } finally {
      releaseRead.resolve();
      releaseCancel.resolve();
      await Promise.allSettled([polling, stopping]);
      f.store.close();
    }
  });

test('control consumes queued messages during a slow cancellation and settles its receipt before storage closes',
  { timeout: 5000 }, async () => {
    const f = fixture();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const errors: unknown[] = [];
    const loop = startWorkerExecutionLoops(f.manager, () => f.coordinator.processPending(), 60_000,
      error => { errors.push(error); });
    const shutdown = createShutdown();
    let closed = false;
    let stopping: Promise<void> | undefined;
    let commandId: string | undefined;
    shutdown.add('execution', loop.stop);
    shutdown.add('storage', () => {
      assert.equal(f.store.getStopWork(commandId!)?.status, 'done');
      assert.equal(f.store.getKernelInput(`stop-result:${commandId}`)?.status, 'done');
      f.store.close();
      closed = true;
    });
    try {
      f.queue('target');
      await f.manager.tick();
      commandId = f.stop('target');
      const cancel = f.runner.cancel;
      let cancelCalls = 0;
      f.runner.cancel = async session => {
        cancelCalls++;
        entered.resolve();
        await release.promise;
        return cancel(session);
      };
      loop.runOnce();
      await entered.promise;
      f.queue('background');
      const background = submitStopCommand(f.store, { kind: 'pause', taskId: 'background', actorId: 'human',
        expectedVersion: f.store.taskVersion('background')!, idempotencyKey: 'background-pause', reason: 'Pause queued Run' });
      assert.equal(f.store.getKernelInput(`stop-request:${background.id}`)?.status, 'pending');
      loop.runOnce();
      loop.runOnce();
      assert.equal(f.store.getTask('background')?.state, 'paused');
      assert.equal(f.store.getKernelInput(`stop-request:${background.id}`)?.status, 'done');
      assert.equal(f.store.getStopWork(commandId)?.status, 'stopping');
      assert.equal(cancelCalls, 1);
      stopping = shutdown.stop();
      await setImmediate();
      assert.equal(closed, false);
      release.resolve();
      await stopping;
      assert.equal(closed, true);
      assert.deepEqual(f.cancellations, ['target']);
      assert.deepEqual(errors, []);
    } finally {
      release.resolve();
      await loop.stop();
      if (stopping) await stopping;
      if (!closed) f.store.close();
    }
  });

for (const blocked of ['prepare', 'read'] as const) {
  test(`shutdown drains real Manager ${blocked} and cancellation before closing storage`, { timeout: 5000 }, async () => {
    const f = fixture();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const cancelling = Promise.withResolvers<void>();
    const releaseCancel = Promise.withResolvers<void>();
    const errors: unknown[] = [];
    const loop = startWorkerExecutionLoops(f.manager, () => f.coordinator.processPending(), 60_000,
      error => { errors.push(error); });
    const shutdown = createShutdown();
    let closed = false;
    let stopping: Promise<void> | undefined;
    shutdown.add('execution', loop.stop);
    shutdown.add('storage', () => { f.store.close(); closed = true; });
    try {
      f.queue('target');
      await f.manager.tick();
      f.queue('working');
      if (blocked === 'prepare') {
        const prepare = f.workspace.prepare;
        f.workspace.prepare = async run => { entered.resolve(); await release.promise; return prepare(run); };
      } else {
        await f.manager.tick();
        const read = f.runner.read;
        f.runner.read = async session => {
          if (session === 'working') { entered.resolve(); await release.promise; }
          return read(session);
        };
      }
      loop.runOnce();
      await entered.promise;
      await setImmediate();
      const cancel = f.runner.cancel;
      f.runner.cancel = async session => { cancelling.resolve(); await releaseCancel.promise; return cancel(session); };
      const commandId = f.stop('target');
      loop.runOnce();
      await cancelling.promise;
      stopping = shutdown.stop();
      await setImmediate();
      assert.equal(closed, false);
      releaseCancel.resolve();
      await setImmediate();
      assert.equal(closed, false);
      assert.equal(f.store.getStopWork(commandId)?.status, 'done');
      assert.equal(f.store.getTask('target')?.state, 'paused');
      release.resolve();
      await stopping;
      assert.equal(closed, true);
      assert.deepEqual(errors, []);
    } finally {
      release.resolve();
      releaseCancel.resolve();
      await loop.stop();
      if (stopping) await stopping;
      if (!closed) f.store.close();
    }
  });
}
