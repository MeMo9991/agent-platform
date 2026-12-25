import { approvalRequest } from '../../interaction/model.js';
import type { Run } from '../worker/model.js';
import type { Task, TaskRecord } from './model.js';
import { isBlockingReview } from './workflow.js';

type Review = Extract<TaskRecord, { kind: 'review' }>;
type Check = Extract<TaskRecord, { kind: 'check' }>;
export type OpenPrSource = { subjectSha: string; reviewRecordId?: string; developmentRecordId?: string };

export interface DeliveryEligibilityStore {
  getTask(taskId: string): Task | undefined;
  getRun(runId: string): Run | undefined;
  getRecord(id: string): TaskRecord | undefined;
  latestReviewRecord(taskId: string): Review | undefined;
  // Newest first; equal timestamps retain reverse insertion order.
  runsForIteration(taskId: string, iteration: number): Run[];
  manualFeedbackForIteration(taskId: string, iteration: number): Extract<TaskRecord, { kind: 'manual_reopen' }> | undefined;
  verifiedDevelopment(taskId: string, sha: string): Extract<TaskRecord, { kind: 'development' }> | undefined;
  hasActiveRun(taskId: string): boolean;
  hasInFlightStop(taskId: string): boolean;
  hasPendingInput(taskId: string): boolean;
  hasOpenHumanRequest(taskId: string): boolean;
  openHumanRequests(taskId: string): { kind: string; requestKind: unknown; sourceSha: unknown }[];
  latestDeliveryEffect(taskId: string, action: 'open_pr' | 'merge'): Extract<TaskRecord, { kind: 'effect' }> | undefined;
  hasRunRecord(taskId: string, runId: string, kind: TaskRecord['kind']): boolean;
  verificationChecks(taskId: string, iteration: number, sha: string): Check[];
  functionalVerificationRecords(taskId: string, runId: string, sha: string): Extract<TaskRecord, { kind: 'functional_verification' }>[];
  approvalByKey(key: string): TaskRecord | undefined;
}

export function latestEligibleReview(store: DeliveryEligibilityStore, taskId: string, iteration?: number): Review | undefined {
  const review = store.latestReviewRecord(taskId);
  if (!review) return undefined;
  if (iteration !== undefined) return review.iteration === iteration ? review : undefined;
  const current = store.getTask(taskId);
  if (!current) return undefined;
  if (review.iteration === current.iteration) return review;
  if (review.iteration === undefined || review.iteration >= current.iteration ||
      review.subjectSha !== current.baseRef || isBlockingReview(review)) return undefined;

  // Only completed, read-only follow-ups may carry an earlier review forward.
  for (let round = current.iteration; round > review.iteration; round--) {
    const feedback = store.manualFeedbackForIteration(taskId, round);
    if (feedback?.previousState !== 'paused' || feedback.previousIteration !== round - 1) return undefined;
    const runs = store.runsForIteration(taskId, round);
    const last = runs[0];
    if (last?.stage !== 'investigate' || last.status !== 'succeeded' || last.investigationVerdict !== 'no_change_required' ||
        runs.some(run => run.stage !== 'investigate')) return undefined;
  }
  return review;
}

export function openPrSource(store: DeliveryEligibilityStore, taskId: string): OpenPrSource | undefined {
  const task = store.getTask(taskId);
  if (!task) return undefined;
  const sha = store.runsForIteration(taskId, task.iteration)[0]?.commitSha;
  const review = latestEligibleReview(store, taskId);
  if (review && !isBlockingReview(review) && (!sha || sha === review.subjectSha))
    return { reviewRecordId: review.id, subjectSha: review.subjectSha };
  if (!sha || task.owner || task.mandate.authority.kind === 'auto_pr' || store.hasActiveRun(taskId) ||
      store.hasInFlightStop(taskId) || store.hasPendingInput(taskId)) return undefined;
  const development = store.verifiedDevelopment(taskId, sha);
  const run = development?.runId ? store.getRun(development.runId) : undefined;
  if (!development || run?.taskId !== taskId || run.stage !== 'develop' || run.status !== 'succeeded' ||
      run.commitSha !== sha || !run.workspaceRef) return undefined;
  if (run.iteration !== task.iteration && prFollowupDevelopment(store, taskId)?.id !== run.id) return undefined;
  return { developmentRecordId: development.id, subjectSha: sha };
}

export function canPrepareManualPr(store: DeliveryEligibilityStore, taskId: string): boolean {
  const task = store.getTask(taskId);
  if (!task || !['paused', 'blocked', 'waiting_human'].includes(task.state) || task.owner || store.hasActiveRun(taskId) ||
      store.hasInFlightStop(taskId) || store.hasPendingInput(taskId)) return false;
  const source = openPrSource(store, taskId);
  if (!source) return false;
  if (task.state === 'waiting_human') {
    const open = store.openHumanRequests(taskId);
    if (source.reviewRecordId ? open.length > 0 : !open.length || open.some(record => record.kind !== 'approval_request' ||
        record.requestKind !== 'functional_review' || record.sourceSha !== source.subjectSha)) return false;
  } else if (store.hasOpenHumanRequest(taskId) || (!source.developmentRecordId &&
      (task.state !== 'paused' || latestEligibleReview(store, taskId)?.iteration === task.iteration))) return false;
  const effect = store.latestDeliveryEffect(taskId, 'open_pr');
  return effect?.status !== 'pending' && effect?.status !== 'uncertain' &&
    !(effect?.status === 'done' && effect.subjectSha === source.subjectSha);
}

function prFollowupDevelopment(store: DeliveryEligibilityStore, taskId: string): Run | undefined {
  const task = store.getTask(taskId);
  const review = latestEligibleReview(store, taskId);
  if (!task?.baseRef || task.owner || store.hasActiveRun(taskId) || store.hasInFlightStop(taskId) ||
      store.hasPendingInput(taskId) || (review && !isBlockingReview(review) && review.subjectSha === task.baseRef)) return undefined;
  const feedback = store.manualFeedbackForIteration(taskId, task.iteration);
  if (feedback?.previousState !== 'paused') return undefined;
  const currentRuns = store.runsForIteration(taskId, task.iteration);
  const investigation = currentRuns.find(run => run.stage === 'investigate');
  if (investigation?.status !== 'succeeded' || investigation.investigationVerdict === 'change_required' ||
      investigation.commitSha !== task.baseRef || currentRuns.some(run => {
        if (run.stage === 'investigate') return false;
        if (run.commitSha !== task.baseRef || !['paused', 'cancelled'].includes(run.status)) return true;
        if (run.stage === 'verify') return store.hasRunRecord(taskId, run.id, 'check');
        if (run.stage === 'review') return store.hasRunRecord(taskId, run.id, 'review');
        return true;
      })) return undefined;
  const development = store.verifiedDevelopment(taskId, task.baseRef);
  const source = development?.runId ? store.getRun(development.runId) : undefined;
  if (source?.taskId !== taskId || source.iteration >= task.iteration || source.stage !== 'develop' ||
      source.status !== 'succeeded' || source.commitSha !== task.baseRef || !source.workspaceRef || !source.agentKind)
    return undefined;
  return source;
}

export function prReviewSource(store: DeliveryEligibilityStore, taskId: string): Run | undefined {
  const task = store.getTask(taskId);
  if (!task || !['paused', 'blocked', 'waiting_human'].includes(task.state)) return undefined;
  const development = prFollowupDevelopment(store, taskId);
  if (!development?.commitSha) return undefined;
  const checks = store.verificationChecks(taskId, development.iteration, development.commitSha);
  if (!checks.length || checks.some(check => check.result !== 'passed' || check.exitCode !== 0 ||
      !check.terminationConfirmed)) return undefined;
  const run = store.runsForIteration(taskId, development.iteration)
    .find(run => run.stage === 'functional_verify' && run.commitSha === development.commitSha);
  if (run?.status !== 'succeeded' || run.processTerminationUnconfirmed ||
      !store.functionalVerificationRecords(taskId, run.id, development.commitSha)
        .some(record => record.verdict === 'unverifiable')) return undefined;
  return run;
}

export function carriedPrVerificationChecks(store: DeliveryEligibilityStore, review: Run): Check[] {
  const { taskId, iteration, commitSha, requestKey } = review;
  const task = store.getTask(taskId);
  if (!commitSha || task?.baseRef !== commitSha || !requestKey?.startsWith('functional-review:')) return [];
  const decision = store.approvalByKey(requestKey.slice('functional-review:'.length));
  if (decision?.kind !== 'approval' || decision.taskId !== taskId || decision.decision !== 'approve') return [];
  const record = store.getRecord(decision.requestId);
  if (record?.kind !== 'approval_request' || record.taskId !== taskId || record.status !== 'approved') return [];
  const request = approvalRequest.parse(record.request);
  if (request.kind !== 'functional_review' || request.iteration !== iteration || request.sourceSha !== commitSha) return [];
  const functional = store.getRun(request.runId);
  return functional?.taskId === taskId && functional.stage === 'functional_verify' && functional.commitSha === commitSha &&
    functional.iteration < iteration ? store.verificationChecks(taskId, functional.iteration, commitSha) : [];
}
