import type { SqliteStore } from '../src/storage/sqlite/store.js';
import { createTaskCandidateFinder } from '../src/agent/router/candidate-finder.js';
import { createEventLoop as createEventLoopCore } from '../src/agent/kernel/event-loop.js';
import { createKernelCoordinator as createKernelCoordinatorCore } from '../src/agent/kernel/coordinator.js';
import type { KernelCoordinator, KernelSignal } from '../src/agent/kernel/model.js';
import { createInputDispatcher } from '../src/agent/kernel/input-inbox.js';
import { stopHandlers } from '../src/agent/kernel/stop-inbox.js';
import { createWorkerManager } from '../src/agent/worker/manager.js';
import { bindingOfRun, type AgentRunner } from '../src/agent/worker/model.js';

export function processStopInbox(store: SqliteStore): boolean {
  const next = store.nextKernelInput('task_stop_result') ?? store.nextKernelInput('task_stop_request');
  if (!next) return false;
  const outcome = createInputDispatcher(store, stopHandlers(store)).consume(next.event.id);
  if (outcome.kind === 'rejected') throw new Error(outcome.reason);
  return outcome.kind === 'done';
}

export function createStopWorker(store: SqliteStore, agentKind: string, cancel: AgentRunner['cancel']) {
  function unexpected() { throw new Error('This Worker fixture only supports stopping a Session'); }
  return createWorkerManager({ store, coordinator: createKernelCoordinator(store, {}, 'test', 'fixture', agentKind, []),
    runners: { [agentKind]: { cancel, capabilities: unexpected, start: unexpected,
      resume: unexpected, send: unexpected, read: unexpected } },
    enabledAgents: [agentKind], workspace: { prepare: unexpected }, skills: { load: unexpected },
    boundary: { attest: unexpected }, skillRepoPath: 'fixture', skillCommitSha: 'a'.repeat(40), maxRunMs: 60_000,
    limits: { maxConcurrentRuns: 1, perRepoConcurrentRuns: 1, perAgentConcurrentRuns: 1, reservedHumanResume: 0 } });
}

export function submitWorkerReport(store: SqliteStore, coordinator: KernelCoordinator,
  signal: Extract<KernelSignal, { kind: 'agent_event' | 'recovery' }>) {
  const runId = signal.kind === 'agent_event' ? signal.event.runId : signal.runId;
  const run = runId && store.getRun(runId);
  if (!run) throw new Error('Test Worker report needs a Run');
  return coordinator.onSignal({ ...signal, binding: bindingOfRun(run) });
}

export function createEventLoop(store: SqliteStore, trustedRepos: Readonly<Record<string, string | readonly string[]>>,
  policyVersion: string, ruleRef: string, agentKind: string, leaseMs?: number) {
  return createEventLoopWithFinder(store, trustedRepos, policyVersion, ruleRef, agentKind,
    createTaskCandidateFinder(store), leaseMs);
}

export function createEventLoopWithFinder(...[store, ...options]: Parameters<typeof createEventLoopCore>) {
  const dispatcher = createInputDispatcher(store, [createEventLoopCore(store, ...options)]);
  return { processOne() {
    const next = store.nextKernelInput('source_event');
    if (!next) return false;
    const outcome = dispatcher.consume(next.event.id);
    if (outcome.kind === 'rejected') throw new Error(outcome.reason);
    return outcome.kind === 'done';
  } };
}

export function createKernelCoordinator(store: SqliteStore, trustedRepos: Readonly<Record<string, string | readonly string[]>>,
  policyVersion: string, ruleRef: string, agentKind: string, allowedRepos: readonly string[],
  sourceRepoKeys: Readonly<Record<string, readonly string[]>> = {}, automaticDeliveryConfigured?: (repoKey: string) => boolean) {
  return createKernelCoordinatorCore(store, trustedRepos, policyVersion, ruleRef, agentKind,
    allowedRepos, createTaskCandidateFinder(store), undefined, sourceRepoKeys, undefined, undefined, undefined, automaticDeliveryConfigured);
}
