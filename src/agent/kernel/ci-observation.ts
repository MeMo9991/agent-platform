import { defineMessage, type InputSubmitter } from '../../event/message.js';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { id } from '../../shared/model.js';
import { changeSnapshot } from '../../repository-ci/model.js';
import { checksReady } from '../../repository-ci/gate.js';
import type { TaskRecord } from '../task/model.js';
import type { DeliveryInputStore } from './delivery-input.js';
import { applyTaskLifecycle, type TaskLifecycleStore } from './task-lifecycle.js';
import { defineInput, type InputInboxStore } from './input-inbox.js';

const ciObservationKind = 'ci_observed';
const ciObservation = z.strictObject({
  taskId: id, effectId: id, iteration: z.number().int().positive(), policyVersion: id,
  snapshot: changeSnapshot, requiredChecks: z.array(id),
});
const ciObservationMessage = defineMessage('fact', ciObservationKind, ciObservation);
type CiRecord = Extract<TaskRecord, { kind: 'ci' }>;
type CiStatus = Omit<CiRecord, 'id' | 'taskId' | 'runId' | 'eventId' | 'kind' | 'at'>;

export interface CiObservationStore extends InputInboxStore, TaskLifecycleStore, Pick<DeliveryInputStore,
  'getTask' | 'latestDeliveryEffect' | 'latestReviewedSha' | 'saveRecord'> {
  latestCi(taskId: string, changeId?: string): CiRecord | undefined;
  refreshCiObservedAt(id: string, at: string): void;
}

export function ciObservationHandler(store: CiObservationStore) {
  return defineInput(ciObservationMessage, ({ taskId, effectId, iteration, policyVersion, snapshot, requiredChecks }) => {
    const task = store.getTask(taskId);
    if (!task || task.iteration !== iteration || task.mandate.policyVersion !== policyVersion)
      throw new Error('Task changed while reading CI');
    const effect = store.latestDeliveryEffect(taskId, 'open_pr', true);
    if (effect?.id !== effectId || !effect.request || !effect.receipt ||
        effect.request.repoKey !== task.repoKey || snapshot.change.repoKey !== task.repoKey ||
        snapshot.change.id !== effect.receipt.changeId)
      throw new Error('CI observation does not match the current change');
    const at = new Date(snapshot.observedAt).toISOString();
    const prior = store.latestCi(taskId, snapshot.change.id);
    if (prior && Date.parse(prior.at) > Date.parse(at))
      throw new Error('CI observation is older than the latest snapshot');
    const observation: CiStatus = {
      subjectSha: snapshot.sourceSha, targetSha: snapshot.targetSha, changeId: snapshot.change.id,
      state: snapshot.state, gate: snapshot.gate, requiredChecks, checks: snapshot.checks,
      ...(snapshot.mergedSha ? { mergedSha: snapshot.mergedSha } : {}),
      ...(snapshot.preMergeTargetSha ? { preMergeTargetSha: snapshot.preMergeTargetSha } : {}),
      mergeVerified: snapshot.state === 'merged' && snapshot.change.sourceSha === snapshot.sourceSha &&
        snapshot.change.targetSha === snapshot.targetSha && snapshot.sourceSha === effect.request.sourceSha &&
        snapshot.preMergeTargetSha === effect.request.targetSha &&
        Boolean(snapshot.mergedSha && /^[a-f0-9]{40}$/.test(snapshot.mergedSha)) &&
        store.latestReviewedSha(taskId) === effect.request.sourceSha && policyVersion === effect.request.policyVersion,
      ready: snapshot.sourceSha === effect.request.sourceSha && snapshot.targetSha === effect.request.targetSha &&
        store.latestReviewedSha(taskId) === effect.request.sourceSha &&
        policyVersion === effect.request.policyVersion && checksReady(snapshot, requiredChecks),
    };
    if (observation.mergeVerified && task.state === 'ready_to_merge' && !store.latestDeliveryEffect(taskId, 'merge'))
      applyTaskLifecycle(store, task, { kind: 'external_merge_confirmed' },
        { at, actor: { kind: 'system', id: 'code-host' } });
    if (prior) {
      const { id, taskId, runId, eventId, kind, at: priorAt, ...status } = prior;
      if (isDeepStrictEqual(status, observation)) {
        if (Date.parse(priorAt) < Date.parse(at)) store.refreshCiObservedAt(id, at);
        return observation;
      }
    }
    store.saveRecord({ ...observation, id: randomUUID(), taskId, kind: 'ci', at });
    return observation;
  });
}

export function recordCiObservation(submit: InputSubmitter, observation: z.infer<typeof ciObservation>): CiStatus {
  return submit(ciObservationMessage.create<CiStatus>(observation, 'code-host'));
}
