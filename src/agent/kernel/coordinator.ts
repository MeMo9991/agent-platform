import type { SourceFact } from '../../event/model.js';
import type { z } from 'zod';
import type { KernelCoordinator } from './model.js';
import type { TaskCandidateFinder } from '../router/model.js';
import type { Task } from '../task/model.js';
import type { SourceEvent } from './source-event.js';
import type { ResolvedReview } from '../../authorization/policy/config.js';
import type { routeReviewDecision } from '../../interaction/model.js';
import { bindingOfRun } from '../worker/model.js';
import { createEventLoop, type EventLoopStore } from './event-loop.js';
import { createInputDispatcher, type InputHandler } from './input-inbox.js';
import { localTaskHandler, type TaskControlStore } from './task-control.js';
import { deliveryHandlers, type DeliveryInputStore } from './delivery-input.js';
import { takeoverResultHandler, taskDeletionHandler, type TaskDecisionStore } from './task-decisions.js';
import { stopHandlers, type StopInboxStore } from './stop-inbox.js';
import { createTaskWorkflowInputs, type TaskWorkflowStore } from './task-workflow-inputs.js';
import { ciObservationHandler, type CiObservationStore } from './ci-observation.js';
import { reviewPublicationHandlers, type ReviewPublicationStore } from './review-publication.js';
import { taskFeedbackHandler, type TaskFeedbackStore } from './task-feedback.js';
import type { NormalizedEvent } from '../../event/message.js';

export type KernelStore = EventLoopStore & TaskWorkflowStore & TaskControlStore &
  DeliveryInputStore & TaskDecisionStore & TaskFeedbackStore & StopInboxStore & CiObservationStore & ReviewPublicationStore;

export function createKernelCoordinator(store: KernelStore, trustedRepoBySource: Readonly<Record<string, string | readonly string[]>>,
  policyVersion: string, ruleRef: string, agentKind: string,
  allowedRepos: readonly string[], finder: TaskCandidateFinder,
  autoMandate?: (event: SourceFact) => Task['mandate'] | undefined,
  sourceRepoKeys: Readonly<Record<string, readonly string[]>> = {},
  reviewPolicy?: ResolvedReview,
  verificationConfigured: (repoKey: string) => boolean = () => true,
  developmentChecksRequired: (repoKey: string) => boolean = verificationConfigured,
  automaticDeliveryConfigured: (repoKey: string) => boolean = () => true,
  functionalVerificationConfigured: (repoKey: string) => boolean = () => false,
  investigationApprovalSources: ReadonlySet<string> = new Set(),
  verificationDisabled: (repoKey: string) => boolean = () => false): KernelCoordinator & {
    offerFunctionalReview(runId: string, reason: string): void;
    processPending(limit?: number, onRejected?: (reason: string) => void): number;
    registerInput: ReturnType<typeof createInputDispatcher>['register'];
    registerInputGroup(handlers: readonly InputHandler[]): void;
    resolveHumanRoute(value: z.infer<typeof routeReviewDecision>): string | undefined } {
  const sourceEvent = createEventLoop(store, trustedRepoBySource, policyVersion, ruleRef, agentKind, finder,
    60_000, autoMandate, investigationApprovalSources, reviewPolicy);
  const workflow = createTaskWorkflowInputs(store, policyVersion, agentKind, allowedRepos, autoMandate,
    sourceRepoKeys, reviewPolicy, verificationConfigured, developmentChecksRequired, automaticDeliveryConfigured,
    functionalVerificationConfigured, investigationApprovalSources, verificationDisabled);
  const businessGroups = {
    sourceRouting: [sourceEvent, ...workflow.sourceHandlers],
    humanReview: [...workflow.humanHandlers, ...reviewPublicationHandlers(store)],
    taskControl: [...workflow.taskHandlers, localTaskHandler(store), takeoverResultHandler(store),
      taskDeletionHandler(store), taskFeedbackHandler(store, allowedRepos, policyVersion, agentKind, reviewPolicy), ...stopHandlers(store)],
    workerRecovery: workflow.workerHandlers,
    delivery: [...deliveryHandlers(store, policyVersion, automaticDeliveryConfigured), ciObservationHandler(store)],
  };
  const dispatcher = createInputDispatcher(store, [...Object.values(businessGroups).flat(), workflow.legacySignal]);
  function submitWorkerMessage(event: NormalizedEvent, messageId?: string): void {
    if (!messageId) { dispatcher.submit(event); return; }
    const rejection = store.transaction(() => {
      const previous = store.getKernelInput(messageId);
      if (!previous) {
        store.enqueueInput({ ...event, id: messageId, idempotencyKey: messageId });
        const result = dispatcher.consume(messageId);
        return result.kind === 'rejected' ? result.reason : undefined;
      }
      if (previous.event.kind !== event.kind || previous.event.schemaVersion !== event.schemaVersion ||
          JSON.stringify(previous.event.payload) !== JSON.stringify(event.payload))
        throw new Error('Worker message conflicts with its previously submitted payload');
      if (previous.status === 'rejected') return previous.reason ?? 'Worker message was rejected';
      if (previous.status === 'pending') {
        const result = dispatcher.consume(messageId);
        if (result.kind === 'rejected') return result.reason;
      }
    });
    if (rejection) throw new Error(rejection);
  }
  return {
    submitInput: dispatcher.submit,
    registerInput: dispatcher.register,
    registerInputGroup(handlers) { handlers.forEach(dispatcher.register); },
    processPending: dispatcher.processPending,
    offerFunctionalReview(runId, reason) {
      const binding = workflow.bindingFor(runId);
      const eventId = `functional-review-recovery:${runId}:${binding?.iteration ?? 0}:${binding?.attempt ?? 0}`;
      store.transaction(() => {
        if (!store.getKernelInput(eventId))
          store.enqueueInput(workflow.functionalRecovery.create({ runId, reason, binding }, 'startup', eventId));
      });
      const consumed = dispatcher.consume(eventId);
      if (consumed.kind === 'rejected') throw new Error(consumed.reason);
    },
    async onSignal(signal, messageId) {
      if (signal.kind === 'source_event') { dispatcher.processPending(); return; }
      const event = workflow.eventForSignal(signal);
      if (messageId && signal.kind !== 'agent_event' && signal.kind !== 'recovery')
        throw new Error('Stable Worker message IDs require a Worker fact');
      submitWorkerMessage(event, messageId);
    },
    onQuestionProcessEnded(run, sessionId, messageId) {
      submitWorkerMessage(workflow.questionEnded.create({ runId: run.id, sessionId, binding: bindingOfRun(run) }, 'worker'), messageId);
    },
    onWorkerFailure(run, reason, disposition, terminationUnconfirmed = false) {
      dispatcher.submit(workflow.workerFailure.create({ runId: run.id, reason, disposition, terminationUnconfirmed,
        binding: bindingOfRun(run) }, 'worker'));
    },
    reopenTask(command) {
      return dispatcher.submit(workflow.reopenInput.create({ command }, command.actor.id));
    },
    resolveHumanRoute(value) {
      dispatcher.submit(workflow.humanRoute.create({ value }, value.actor.id));
      return store.get(value.eventId)?.routingData?.taskId;
    },
  };
}
