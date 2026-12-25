import { z } from 'zod';
import { id } from '../../shared/model.js';

export const stopCommand = z.object({ kind: z.enum(['pause', 'cancel', 'complete', 'takeover']), taskId: id, actorId: id,
  expectedVersion: z.number().int().positive(), idempotencyKey: id.max(200), reason: id.max(2000) }).strict();
const stopWorkStatus = z.enum(['pending', 'stop_requested', 'stopping', 'stop_confirmed',
  'stop_unconfirmed', 'done', 'rejected', 'uncertain']);
export const stopWork = z.object({ id, command: stopCommand, status: stopWorkStatus,
  target: z.object({ runId: id, agentKind: id, sessionId: id.optional(), iteration: z.number().int().positive(),
    attempt: z.number().int().nonnegative().optional(), workerId: id.optional() }).optional(),
  version: z.number().int().positive().optional(), reason: z.string().optional() }).strict();
export type StopCommand = z.infer<typeof stopCommand>;
export type StopWork = z.infer<typeof stopWork>;
