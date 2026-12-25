import test from 'node:test';
import assert from 'node:assert/strict';
import { canPrepareManualPr, latestEligibleReview, openPrSource,
  type DeliveryEligibilityStore } from '../src/agent/task/delivery-eligibility.js';
import { task, type TaskRecord } from '../src/agent/task/model.js';
import { run } from '../src/agent/worker/model.js';

const sha = 'a'.repeat(40);
const at = '2026-12-25T00:00:00.000Z';
const current = task.parse({ id: 'task', repoKey: 'repo', title: 'Fix', scope: 'Fix', state: 'paused',
  iteration: 3, baseRef: sha, priority: 0, createdAt: at, updatedAt: at,
  mandate: { sourceEventId: 'event', repoKey: 'repo', goal: 'Fix', allowedActions: ['investigate'],
    maxAutoRisk: 'low', policyVersion: 'v1', authority: { kind: 'human_approval', approvalRef: 'feedback-3' } } });
const review: Extract<TaskRecord, { kind: 'review' }> = { id: 'review', taskId: current.id,
  kind: 'review', iteration: 1, subjectSha: sha, verdict: 'pass', findings: [], at };

function facts(overrides: Partial<DeliveryEligibilityStore> = {}): DeliveryEligibilityStore {
  return {
    getTask: () => current,
    getRun: () => undefined,
    getRecord: () => undefined,
    latestReviewRecord: () => review,
    runsForIteration: (_taskId, iteration) => [run.parse({ id: `investigate-${iteration}`, taskId: current.id,
      stage: 'investigate', status: 'succeeded', iteration, commitSha: sha,
      investigationVerdict: 'no_change_required', priority: 0, attempt: 0, createdAt: at })],
    manualFeedbackForIteration: (_taskId, iteration) => ({ id: `feedback-${iteration}`, taskId: current.id,
      kind: 'manual_reopen', previousState: 'paused', previousIteration: iteration - 1, nextIteration: iteration,
      expectedVersion: 1, idempotencyKey: `feedback-${iteration}`, actor: { kind: 'human', id: 'owner' }, at }),
    verifiedDevelopment: () => undefined,
    hasActiveRun: () => false,
    hasInFlightStop: () => false,
    hasPendingInput: () => false,
    hasOpenHumanRequest: () => false,
    openHumanRequests: () => [],
    latestDeliveryEffect: () => undefined,
    hasRunRecord: () => false,
    verificationChecks: () => [],
    functionalVerificationRecords: () => [],
    approvalByKey: () => undefined,
    ...overrides,
  };
}

test('review reuse requires every intervening round to be a completed read-only follow-up', () => {
  const store = facts();
  assert.equal(latestEligibleReview(store, current.id)?.id, review.id);
  const runs = store.runsForIteration;
  for (const stage of ['investigate', 'develop'] as const) {
    store.runsForIteration = (taskId, iteration) => iteration === 2
      ? [{ ...runs(taskId, iteration)[0]!, stage, investigationVerdict: 'change_required' }]
      : runs(taskId, iteration);
    assert.equal(latestEligibleReview(store, current.id), undefined);
  }
  store.runsForIteration = runs;
  store.getTask = () => ({ ...current, baseRef: 'b'.repeat(40) });
  assert.equal(latestEligibleReview(store, current.id), undefined);
  store.getTask = () => current;
  store.latestReviewRecord = () => ({ ...review, verdict: 'block' });
  assert.equal(latestEligibleReview(store, current.id), undefined);
});

test('manual PR eligibility uses the same carried review and refuses active or unresolved work', () => {
  const store = facts();
  assert.deepEqual(openPrSource(store, current.id), { reviewRecordId: review.id, subjectSha: sha });
  assert.equal(canPrepareManualPr(store, current.id), true);
  for (const key of ['hasActiveRun', 'hasInFlightStop', 'hasPendingInput', 'hasOpenHumanRequest'] as const)
    assert.equal(canPrepareManualPr(facts({ [key]: () => true }), current.id), false, key);
  assert.equal(canPrepareManualPr(facts({ getTask: () => ({ ...current, owner: 'owner' }) }), current.id), false);
  for (const status of ['pending', 'uncertain', 'done'] as const) {
    store.latestDeliveryEffect = () => ({ id: 'effect', taskId: current.id, kind: 'effect', action: 'open_pr',
      idempotencyKey: 'effect', status, subjectSha: sha, at });
    assert.equal(canPrepareManualPr(store, current.id), false, status);
  }
});
