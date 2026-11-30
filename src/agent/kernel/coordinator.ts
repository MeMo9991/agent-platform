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
import { reviewResolutionHandler, takeoverResultHandler, taskDeletionHandler, type TaskDecisionStore } from './task-decisions.js';
import { stopHandlers, type StopInboxStore } from './stop-inbox.js';
import { createTaskWorkflowInputs, type TaskWorkflowStore } from './task-workflow-inputs.js';
import { ciObservationHandler, type CiObservationStore } from './ci-observation.js';
import { reviewPublicationHandlers, type ReviewPublicationStore } from './review-publication.js';

export type KernelStore = EventLoopStore & TaskWorkflowStore & TaskControlStore &
  DeliveryInputStore & TaskDecisionStore & StopInboxStore & CiObservationStore & ReviewPublicationStore;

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
  investigationApprovalSources: ReadonlySet<string> = new Set()): KernelCoordinator & {
    offerFunctionalReview(runId: string, reason: string): void;
    processPending(limit?: number, onRejected?: (reason: string) => void): number;
    registerInput: ReturnType<typeof createInputDispatcher>['register'];
    registerInputGroup(handlers: readonly InputHandler[]): void;
    resolveHumanRoute(value: z.infer<typeof routeReviewDecision>): string | undefined } {
  const sourceEvent = createEventLoop(store, trustedRepoBySource, policyVersion, ruleRef, agentKind, finder,
    60_000, autoMandate, investigationApprovalSources);
  const workflow = createTaskWorkflowInputs(store, policyVersion, agentKind, allowedRepos, autoMandate,
    sourceRepoKeys, reviewPolicy, verificationConfigured, developmentChecksRequired, automaticDeliveryConfigured,
    functionalVerificationConfigured, investigationApprovalSources);
  const businessGroups = {
    sourceRouting: [sourceEvent, ...workflow.sourceHandlers],
    humanReview: [...workflow.humanHandlers, ...reviewPublicationHandlers(store), reviewResolutionHandler(store)],
    taskControl: [...workflow.taskHandlers, localTaskHandler(store), takeoverResultHandler(store),
      taskDeletionHandler(store), ...stopHandlers(store)],
    workerRecovery: workflow.workerHandlers,
    delivery: [...deliveryHandlers(store, policyVersion, automaticDeliveryConfigured), ciObservationHandler(store)],
  };
  const dispatcher = createInputDispatcher(store, [...Object.values(businessGroups).flat(), workflow.legacySignal]);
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
    async onSignal(signal) {
      if (signal.kind === 'source_event') { dispatcher.processPending(); return; }
      dispatcher.submit(workflow.eventForSignal(signal));
    },
    onQuestionProcessEnded(run, sessionId) {
      dispatcher.submit(workflow.questionEnded.create({ runId: run.id, sessionId, binding: bindingOfRun(run) }, 'worker'));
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
