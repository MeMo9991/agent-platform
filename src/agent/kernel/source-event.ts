import { z } from 'zod';
import { id, timestamp } from '../../shared/model.js';
import { normalizedSourceEvent } from '../../event/model.js';
import { routeCandidate, routeDecision } from '../router/model.js';
import { routeReviewDecision } from '../../interaction/model.js';
import { defineMessage } from '../../event/message.js';

export const sourceEventMessage = defineMessage('fact', 'source_event', z.object({ eventId: id }));

export const sourceEvent = normalizedSourceEvent.safeExtend({
  id, status: z.enum(['pending', 'routing', 'needs_human', 'done']),
  associationCycleId: id.optional(), leaseUntil: timestamp.optional(), receivedAt: timestamp,
  routingData: z.looseObject({
    supersededBy: id.optional(),
    excludedTaskId: id.optional(), taskId: id.optional(), humanDecision: routeReviewDecision.optional(),
    decision: routeDecision.optional(), kind: z.enum(['existing_task', 'new_task', 'needs_human', 'ignored']).optional(),
    candidates: z.array(routeCandidate).optional(), reason: z.string().optional(),
  }).optional(),
});
export type SourceEvent = z.infer<typeof sourceEvent>;
