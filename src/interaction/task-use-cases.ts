import { stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import type { z } from 'zod';
import { developmentEvidence, type Run, type WorkspaceManager } from '../agent/worker/model.js';
import type { Task } from '../agent/task/model.js';
import type { ExecutionBoundary } from '../agent/worker/manager.js';
import type { TaskCommand } from './task-command.js';
import type { InputSubmitter } from '../agent/kernel/input-inbox.js';
import { submitTakeoverResult, existingTakeoverResult, type TaskDecisionStore } from '../agent/kernel/task-decisions.js';

type TakeoverResult = Extract<TaskCommand, { kind: 'takeover_result' }>;
export type TakeoverEvidencePorts = { workspace: WorkspaceManager; boundary: ExecutionBoundary;
  localChecks: Readonly<Record<string, readonly { command: string; args: readonly string[]; timeoutMs: number }[]>>;
  policyVersion: string };
const validatingTakeovers = new WeakMap<TaskDecisionStore, Set<string>>();

async function verifyTakeoverCode(task: Task, previous: Run, input: TakeoverResult,
  ports: TakeoverEvidencePorts | undefined): Promise<z.infer<typeof developmentEvidence> | undefined> {
  if (!ports || !previous.workspaceRef || !previous.commitSha || previous.iteration !== task.iteration ||
      task.baseRef !== previous.commitSha || task.mandate.policyVersion !== ports.policyVersion)
    throw new Error('Takeover workspace, base SHA or policy cannot be verified');
  if (input.codeChange === 'none') {
    if (input.commitSha) throw new Error('A commit SHA requires committed code evidence');
    const workspace = await ports.workspace.prepare(previous);
    if (workspace.repoKey !== task.repoKey || workspace.path !== previous.workspaceRef ||
        workspace.baseSha !== previous.commitSha)
      throw new Error('Takeover workspace changed or belongs to another repository');
    return undefined;
  }
  if (!input.commitSha || previous.stage !== 'develop' || !task.mandate.allowedActions.includes('edit') ||
      !previous.execution || previous.execution.mode !== 'write' || previous.execution.runId !== previous.id ||
      previous.execution.repoKey !== task.repoKey || previous.execution.workspacePath !== previous.workspaceRef ||
      !ports.workspace.verifyDevelopment || !ports.workspace.verifyAfterChecks || !ports.boundary.runCheck)
    throw new Error('Committed takeover lacks edit authorization or verified execution boundary');
  const git = await ports.workspace.verifyDevelopment(previous);
  if (git.baseSha !== previous.commitSha || git.commitSha !== input.commitSha)
    throw new Error('Submitted commit SHA does not match the verified nonempty diff');
  const configured = ports.localChecks[task.repoKey] ?? [];
  if (!configured.length) throw new Error('No trusted local checks are configured');
  const checks: z.infer<typeof developmentEvidence>['checks'] = [];
  for (const check of configured) {
    const startedAt = new Date().toISOString();
    const controller = new AbortController();
    const handle = ports.boundary.runCheck({ proof: previous.execution, command: check.command,
      args: check.args, timeoutMs: check.timeoutMs, cwd: previous.workspaceRef, signal: controller.signal });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const receipt = await Promise.race([handle.completion, new Promise<undefined>(resolve => {
        timer = setTimeout(() => resolve(undefined), check.timeoutMs);
      })]);
      if (!receipt) throw new Error('Local check timed out');
      if (receipt.result !== 'passed' || receipt.exitCode !== 0 || !receipt.terminationConfirmed ||
          !isAbsolute(receipt.logRef) || !(await stat(receipt.logRef)).isFile())
        throw new Error('Local check did not produce passing, terminated evidence');
      checks.push({ ...check, args: [...check.args], startedAt,
        endedAt: new Date().toISOString(), ...receipt });
    } catch (error) {
      controller.abort();
      let stopTimer: ReturnType<typeof setTimeout> | undefined;
      const stopped = await Promise.race([handle.terminate().catch(() => ({ terminated: false })),
        new Promise<{ terminated: false }>(resolve => {
          stopTimer = setTimeout(() => resolve({ terminated: false }), 5000);
        })]);
      if (stopTimer) clearTimeout(stopTimer);
      if (!stopped.terminated) throw new Error('Local check termination is unconfirmed');
      throw error;
    } finally { if (timer) clearTimeout(timer); }
  }
  await ports.workspace.verifyAfterChecks(previous, git.commitSha);
  return developmentEvidence.parse({ ...git, checks, postCheckVerified: true });
}

export async function completeTakeover(store: TaskDecisionStore, submit: InputSubmitter, actorId: string, input: TakeoverResult,
  ports?: TakeoverEvidencePorts): Promise<{ taskId: string; version: number }> {
  const prior = existingTakeoverResult(store, actorId, input);
  if (prior) return prior;
  const task = store.getTask(input.taskId);
  const version = store.taskVersion(input.taskId);
  if (!task || version !== input.expectedVersion) throw new Error('Task version changed; reload before deciding');
  if (task.state !== 'paused' || task.owner !== actorId || !input.summary.trim())
    throw new Error('Human takeover result does not match the paused Task owner');
  if (input.disposition === 'cancel' && (input.codeChange !== 'none' || input.commitSha))
    throw new Error('Code evidence can only be submitted when resuming the Task');
  const previous = store.latestTaskRun(task.id);
  if (input.disposition === 'resume' && (!previous || !['investigate', 'develop'].includes(previous.stage) ||
      !previous.agentKind || store.hasActiveRun(task.id)))
    throw new Error('No safe Run stage is available after takeover');
  const validating = validatingTakeovers.get(store) ?? new Set<string>();
  validatingTakeovers.set(store, validating);
  if (validating.has(task.id)) throw new Error('Takeover validation is already running');
  validating.add(task.id);
  try {
    const evidence = input.disposition === 'resume' ? await verifyTakeoverCode(task, previous!, input, ports) : undefined;
    return submitTakeoverResult(submit, { actorId, command: input, previous, evidence });
  } finally { validating.delete(task.id); }
}
