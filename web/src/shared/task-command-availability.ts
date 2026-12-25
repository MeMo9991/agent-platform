import type { Detail } from './types';

export function canSubmitFeedback(state: string): boolean {
  return ['paused', 'merged', 'released', 'closed'].includes(state);
}

export function canInterruptTask(detail: Detail): boolean {
  const activeRun = detail.runs.filter(run => ['running', 'queued', 'waiting_human'].includes(run.status)).at(-1);
  return !detail.task.owner && ['queued', 'investigating', 'developing', 'verifying', 'reviewing', 'submitting_pr', 'submitted',
    'waiting_human', 'blocked', 'failed'].includes(detail.task.state) &&
    (activeRun?.status !== 'waiting_human' || activeRun.questionTerminationVerified === true);
}
