import type { InputSubmitter } from '../../event/message.js';
import { z } from 'zod';
import { id } from '../../shared/model.js';
import { agentEvent, investigationVerdict, developmentEvidence, verificationEvidence, functionalVerificationEvidence, reviewEvidence } from '../worker/model.js';
import type { RunBinding, RunExecution } from '../worker/model.js';
import { humanResponse } from '../../interaction/model.js';
import type { reopenTaskCommand } from '../../interaction/model.js';


export const agentReport = z.object({ taskId: id, event: agentEvent });
export const runRecovery = z.object({ taskId: id, runId: id.optional(), effectRecordId: id.optional(),
  observation: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('unknown'), reason: id }),
    z.object({ kind: z.literal('finished'), sessionId: id, exitCode: z.number().int(),
      workerStatus: z.enum(['succeeded', 'failed']).optional(),
      resultRef: id.optional(), error: z.string().max(2048).optional(),
      investigationVerdict: investigationVerdict.optional(),
      development: developmentEvidence.optional(), verification: verificationEvidence.optional(),
      functionalVerification: functionalVerificationEvidence.optional(),
      review: reviewEvidence.optional() }),
  ]).optional() });
export const kernelSignal = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('source_event'), eventId: id }),
  agentReport.extend({ kind: z.literal('agent_event') }),
  z.object({ kind: z.literal('human_response'), taskId: id.optional(), response: humanResponse }),
  z.object({ kind: z.literal('effect_receipt'), taskId: id, recordId: id }),
  runRecovery.extend({ kind: z.literal('recovery') }),
]);
export type KernelSignal = z.infer<typeof kernelSignal>;
export type WorkerSignal = Extract<KernelSignal, { kind: 'agent_event' | 'recovery' }> & { binding: RunBinding };
export type SubmittedKernelSignal = Exclude<KernelSignal, { kind: WorkerSignal['kind'] }> | WorkerSignal;
export interface KernelCoordinator {
  submitInput: InputSubmitter;
  onSignal(signal: SubmittedKernelSignal, messageId?: string): Promise<void>;
  reopenTask(value: z.infer<typeof reopenTaskCommand>): { taskId: string; iteration: number };
  onQuestionProcessEnded(run: RunExecution, sessionId: string, messageId?: string): void;
  onWorkerFailure(run: RunExecution, reason: string, kind: 'pause' | 'missing_skill',
    processTerminationUnconfirmed?: boolean): void;
}
