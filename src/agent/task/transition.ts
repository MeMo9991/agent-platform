import type { Task, TaskRecord, TaskState } from './model.js';
import type { z } from 'zod';
import type { actorRef } from '../../shared/model.js';

const next: Partial<Record<TaskState, TaskState[]>> = {
  new: ['triaged', 'cancelled', 'closed'], triaged: ['queued', 'waiting_human', 'cancelled', 'closed'],
  queued: ['investigating', 'developing', 'verifying', 'reviewing', 'waiting_human', 'paused', 'blocked', 'cancelled', 'closed'],
  investigating: ['developing', 'waiting_human', 'blocked', 'failed', 'cancelled', 'closed'],
  developing: ['verifying', 'reviewing', 'waiting_human', 'blocked', 'failed', 'cancelled', 'closed'],
  verifying: ['reviewing', 'developing', 'waiting_human', 'blocked', 'failed', 'closed'],
  reviewing: ['waiting_human', 'developing', 'blocked', 'closed'],
  submitting_pr: ['submitted', 'waiting_human', 'blocked', 'closed'],
  submitted: ['merging', 'waiting_human', 'paused', 'blocked', 'closed'],
  merging: ['merged', 'blocked', 'failed', 'closed'],
  merged: ['release_pending', 'closed'], release_pending: ['releasing', 'waiting_human', 'closed'],
  releasing: ['released', 'blocked', 'failed', 'closed'], released: ['closed'],
  waiting_human: ['queued', 'investigating', 'developing', 'verifying', 'reviewing', 'submitting_pr', 'submitted', 'release_pending', 'paused', 'blocked', 'cancelled', 'closed'],
  paused: ['queued', 'verifying', 'waiting_human', 'cancelled', 'closed'],
  blocked: ['queued', 'waiting_human', 'cancelled', 'closed'],
  failed: ['queued', 'waiting_human', 'cancelled', 'closed'],
};
export const continuationReopenStates = new Set<TaskState>(['merged', 'released', 'closed']);

export function canTransitionTask(from: TaskState, to: TaskState, lifecycleAction?: string): boolean {
  return (next[from]?.includes(to) ?? false) ||
    (lifecycleAction === 'investigation_no_change' && from === 'investigating' &&
      (to === 'paused' || continuationReopenStates.has(to)));
}

export type TaskTransitionResult = { task: Task; record: Extract<TaskRecord, { kind: 'state_change' }> };
export function transitionTask(value: Task, to: TaskState, reason: string, at: string, recordId: string,
  actor: z.infer<typeof actorRef>, lifecycleAction?: string): TaskTransitionResult {
  if (!reason.trim() || !canTransitionTask(value.state, to, lifecycleAction)) throw new Error(`Invalid task transition ${value.state} -> ${to}`);
  return { task: { ...value, state: to, updatedAt: at },
    record: { id: recordId, taskId: value.id, kind: 'state_change', from: value.state, to, reason, actor, at,
      ...(lifecycleAction ? { lifecycleAction } : {}) } };
}
export function reopenTask(value: Task, reason: string, at: string, recordId: string, approvalRef: string,
  actor: z.infer<typeof actorRef>): TaskTransitionResult {
  if (!reason.trim() || !['released', 'closed'].includes(value.state) ||
      !value.mandate.allowedActions.includes('investigate'))
    throw new Error('Task cannot be reopened for investigation');
  return { task: { ...value, state: 'queued', iteration: value.iteration + 1, baseRef: undefined,
    mandate: { ...value.mandate, allowedActions: ['investigate'], maxAutoRisk: 'low',
      authority: { kind: 'human_approval', approvalRef } }, updatedAt: at },
  record: { id: recordId, taskId: value.id, kind: 'state_change', from: value.state, to: 'queued',
    reason, actor, at } };
}
