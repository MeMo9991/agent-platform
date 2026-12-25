import { defineMessage } from '../../event/message.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { id } from '../../shared/model.js';
import type { Task } from '../task/model.js';
import type { Run } from '../worker/model.js';
import { stopCommand, type StopWork, type StopCommand } from './stop-work.js';
import { defineInput, type InputInboxStore } from './input-inbox.js';
import { applyTaskLifecycle, taskStopStateReason, type TaskLifecycleStore } from './task-lifecycle.js';

const stopRequestMessage = defineMessage('command', 'task_stop_request', z.object({ commandId: id }));
const stopResultMessage = defineMessage('fact', 'task_stop_result',
  z.object({ commandId: id, confirmed: z.boolean(), reason: z.string().optional() }));

export interface StopInboxStore extends InputInboxStore, TaskLifecycleStore {
  getTask(id: string): Task | undefined;
  taskVersion(id: string): number | undefined;
  activeTaskRun(taskId: string): Run | undefined;
  taskRunAwaitingTermination(taskId: string): Run | undefined;
  hasPendingTaskDelivery(taskId: string): boolean;
  hasOpenHumanRequest(taskId: string): boolean;
  hasInFlightStop(taskId: string): boolean;
  closeHumanRequests(taskId: string): void;
  setTaskOwner(taskId: string, expectedOwner: string | undefined, owner: string | undefined): void;
  taskCommandReceipt(key: string): { taskId: string; actorId: string; kind: string; reason: string; version: number } | undefined;
  saveTaskCommandReceipt(key: string, actorId: string, taskId: string, kind: string, reason: string): number;
  enqueueStopWork(message: StopWork): void;
  stopWorkByKey(key: string): StopWork | undefined;
  getStopWork(id: string): StopWork | undefined;
  nextStopWork(statuses: readonly StopWork['status'][], excludedTaskIds?: readonly string[]): StopWork | undefined;
  replaceStopWork(message: StopWork, expected: StopWork['status']): void;
}

export type StopExecutionStore = Pick<StopInboxStore, 'transaction' | 'getTask' | 'taskVersion' | 'activeTaskRun' |
  'hasPendingTaskDelivery' | 'taskRunAwaitingTermination' | 'hasOpenHumanRequest' | 'nextStopWork' | 'replaceStopWork' | 'getKernelInput' | 'enqueueInput'>;

export function submitStopCommand(store: StopInboxStore, input: StopCommand): StopWork {
  const command = stopCommand.parse(input);
  return store.transaction(() => {
    const prior = store.stopWorkByKey(command.idempotencyKey);
    if (prior) {
      if (JSON.stringify(prior.command) !== JSON.stringify(command)) throw new Error('Idempotency key belongs to another command');
      return prior;
    }
    const receipt = store.taskCommandReceipt(command.idempotencyKey);
    if (receipt) {
      if (receipt.kind !== command.kind || receipt.taskId !== command.taskId ||
          receipt.actorId !== command.actorId || receipt.reason !== command.reason)
        throw new Error('Idempotency key belongs to another command');
      return { id: command.idempotencyKey, command, status: 'done', version: receipt.version };
    }
    if (!store.getTask(command.taskId)) throw new Error('Task not found');
    if (store.hasInFlightStop(command.taskId)) throw new Error('A stop command for this Task is still processing');
    const message: StopWork = { id: randomUUID(), command, status: 'pending' };
    store.enqueueStopWork(message);
    store.enqueueInput(stopRequestMessage.create({ commandId: message.id }, command.actorId, `stop-request:${message.id}`));
    return message;
  });
}

function stopBlockReason(store: Pick<StopExecutionStore, 'taskVersion' | 'hasPendingTaskDelivery' | 'hasOpenHumanRequest' | 'taskRunAwaitingTermination'>,
  command: StopCommand, task: Task | undefined, run: Run | undefined) {
  if (!task || store.taskVersion(command.taskId) !== command.expectedVersion)
    return 'Task version changed; reload before deciding';
  if ((command.kind === 'cancel' || command.kind === 'complete') && task.owner)
    return 'Human takeover result is required first';
  const blocked = taskStopStateReason(task.state, command.kind);
  if (blocked) return blocked;
  if (command.kind === 'pause' && (task.owner || store.hasPendingTaskDelivery(task.id)))
    return 'Resolve the takeover or pending delivery before pausing';
  if ((command.kind === 'takeover' && (run?.status === 'waiting_human' || store.hasOpenHumanRequest(task.id))) ||
      (command.kind === 'pause' && run?.status === 'waiting_human' && !run.questionTerminationVerified))
    return 'Resolve the pending human request before this command';
  if ((command.kind !== 'pause' || run) && store.taskRunAwaitingTermination(task.id)) return 'Agent termination is unconfirmed; command was not applied';
}

function sameTarget(run: Run | undefined, target: StopWork['target']): boolean {
  return Boolean(run && target && run.status === 'running' && run.id === target.runId &&
    run.iteration === target.iteration && run.workerId === target.workerId &&
    (target.attempt === undefined || run.attempt === target.attempt) &&
    run.sessionId === target.sessionId && run.agentKind === target.agentKind);
}

function applyStop(store: StopInboxStore, message: StopWork,
  result?: { confirmed: boolean; reason?: string }) {
  const { command, status } = message;
  const current = store.getTask(command.taskId);
  const run = store.activeTaskRun(command.taskId);
  const blocked = stopBlockReason(store, command, current, run);
  if (result && (!result.confirmed || blocked || !sameTarget(run, message.target))) {
    store.replaceStopWork({ ...message, status: 'uncertain',
      reason: result.reason ?? blocked ?? 'Run changed during stop; inspect the current Task' }, status);
  } else if (blocked || !current) {
    store.replaceStopWork({ ...message, status: 'rejected', reason: blocked }, status);
  } else if (status === 'pending' && run?.status === 'running') {
    if (!run.agentKind || (!run.sessionId && !(command.kind === 'pause' && run.stage === 'verify' && run.execution))) {
      store.replaceStopWork({ ...message, status: 'rejected', reason: 'Run has no interruptible Agent session' }, status);
    } else {
      store.replaceStopWork({ ...message, status: 'stop_requested', target: { runId: run.id,
        iteration: run.iteration, attempt: run.attempt, agentKind: run.agentKind,
        sessionId: run.sessionId, workerId: run.workerId } }, status);
    }
  } else {
    const at = new Date().toISOString();
    const actor = { kind: 'human' as const, id: command.actorId };
    if (command.kind === 'cancel' || command.kind === 'complete') store.closeHumanRequests(current.id);
    applyTaskLifecycle(store, current, { kind: 'stop_confirmed', command: command.kind, run },
      { at, actor, reason: command.reason, expectedVersion: command.expectedVersion });
    if (command.kind === 'takeover') store.setTaskOwner(current.id, current.owner, command.actorId);
    const version = store.saveTaskCommandReceipt(command.idempotencyKey, command.actorId, command.taskId, command.kind, command.reason);
    store.replaceStopWork({ ...message, status: 'done', version }, status);
  }
}

export function stopHandlers(store: StopInboxStore) {
  return [
    defineInput(stopRequestMessage, ({ commandId }) => {
      const message = store.getStopWork(commandId);
      if (message?.status === 'pending') applyStop(store, message);
    }, { onRejected({ commandId }) {
      const message = store.getStopWork(commandId);
      if (message?.status === 'pending')
        store.replaceStopWork({ ...message, status: 'rejected', reason: 'Could not schedule Task stop' }, 'pending');
    } }),
    defineInput(stopResultMessage,
      ({ commandId, confirmed, reason }) => {
        const message = store.getStopWork(commandId);
        if (message && ['stopping', 'stop_confirmed', 'stop_unconfirmed'].includes(message.status))
          applyStop(store, message, { confirmed, reason });
      }, { onRejected({ commandId }) {
        const message = store.getStopWork(commandId);
        if (message && ['stopping', 'stop_confirmed', 'stop_unconfirmed'].includes(message.status))
          store.replaceStopWork({ ...message, status: 'uncertain', reason: 'Could not apply Agent stop result; inspect the Run' }, message.status);
      } }),
  ];
}

export function claimStop(store: StopExecutionStore, busyTasks: ReadonlySet<string> = new Set()):
  (StopWork & { target: NonNullable<StopWork['target']> }) | undefined {
  return store.transaction(() => {
    const message = store.nextStopWork(['stop_requested'], [...busyTasks]);
    if (!message) return undefined;
    const { command, target } = message;
    const run = store.activeTaskRun(command.taskId);
    const blocked = stopBlockReason(store, command, store.getTask(command.taskId), run);
    if (blocked || !target || !sameTarget(run, target)) {
      store.replaceStopWork({ ...message, status: 'rejected', reason: blocked ?? 'Run changed before stop' }, message.status);
      return undefined;
    }
    const claimed = { ...message, status: 'stopping' as const, target };
    store.replaceStopWork(claimed, message.status);
    return claimed;
  });
}

export function recordStopResult(store: Pick<InputInboxStore, 'getKernelInput' | 'enqueueInput'>,
  commandId: string, confirmed: boolean, reason?: string): void {
  const eventId = `stop-result:${commandId}`;
  if (!store.getKernelInput(eventId))
    store.enqueueInput(stopResultMessage.create({ commandId, confirmed, reason }, 'worker', eventId));
}

export function recoverStopInbox(store: StopInboxStore & { interruptedStopIds(): string[] }): void {
  store.transaction(() => {
    for (const commandId of store.interruptedStopIds())
      recordStopResult(store, commandId, false, 'Service stopped before the Agent stop result was recorded; inspect the Run');
  });
}
