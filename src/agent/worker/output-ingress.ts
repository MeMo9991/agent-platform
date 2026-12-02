import { createHash } from 'node:crypto';
import { z } from 'zod';
import { id } from '../../shared/model.js';
import { runStage, type AgentRunner, type Run } from './model.js';
import { parseWorkerOutput, workerOutcome } from './output.js';

export const workerOutputReceipt = z.strictObject({
  id, runId: id, taskId: id, iteration: z.number().int().positive(), attempt: z.number().int().nonnegative(),
  sessionId: id, stage: runStage, protocol: z.literal(1).optional(),
  parserVersion: z.literal(1), rawDigest: z.string().regex(/^[a-f0-9]{64}$/), resultRef: id,
  at: z.string(), format: z.enum(['v1', 'adapter', 'legacy']).optional(),
  outcome: workerOutcome.optional(), error: z.string().optional(),
}).refine(value => Boolean(value.outcome) !== Boolean(value.error), 'Receipt must have exactly one outcome or error');
export type WorkerOutputReceipt = z.infer<typeof workerOutputReceipt>;
export interface WorkerOutputStore {
  getWorkerOutput(id: string): WorkerOutputReceipt | undefined;
  saveWorkerOutput(receipt: WorkerOutputReceipt): void;
}
export function workerOutputId(run: Run): string {
  return 'worker-output:' + createHash('sha256').update(JSON.stringify([
    run.id, run.iteration, run.attempt, run.sessionId, 'final',
  ])).digest('hex');
}

export async function readWorkerOutcome(store: WorkerOutputStore, run: Run, runner: AgentRunner,
  resultRef: string): Promise<WorkerOutputReceipt> {
  if (!run.sessionId || !runner.resultSummary) throw new Error('Worker result reader or Session is missing');
  const raw = await runner.resultSummary(run.id, run.sessionId, resultRef);
  const rawDigest = createHash('sha256').update(raw).digest('hex');
  const key = workerOutputId(run);
  const previous = store.getWorkerOutput(key);
  if (previous) {
    if (previous.rawDigest !== rawDigest || previous.resultRef !== resultRef)
      throw new Error('Worker final output conflicts with its previously recorded result');
    return previous;
  }
  const base = { id: key, runId: run.id, taskId: run.taskId, iteration: run.iteration, attempt: run.attempt,
    sessionId: run.sessionId, stage: run.stage, protocol: run.outputProtocol, parserVersion: 1 as const,
    rawDigest, resultRef, at: new Date().toISOString() };
  let receipt: WorkerOutputReceipt;
  try { receipt = { ...base, ...parseWorkerOutput(raw, { stage: run.stage, protocol: run.outputProtocol }, runner.decodeOutput) }; }
  catch { receipt = { ...base, error: 'Worker output format is invalid for this stage or protocol; inspect the original result' }; }
  store.saveWorkerOutput(receipt);
  return receipt;
}
