import { z } from 'zod';
import { id } from '../shared/model.js';

const version = z.number().int().positive();
export const requestOperation = z.enum(['prepare', 'open', 'open_reconcile', 'merge_prepare', 'merge_observe', 'ci_refresh']);
export type DeliveryRequestOperation = z.infer<typeof requestOperation>;
export const request = z.object({ taskId: id, expectedVersion: version, operation: requestOperation });
export const deliveryWork = request.extend({ id, effectId: id.optional(), operation: requestOperation.or(z.enum(['scheduled_open', 'observe'])) });
export type DeliveryWork = z.infer<typeof deliveryWork>;
export const result = z.enum(['scope_request', 'action_request', 'ready', 'queued', 'opened', 'uncertain',
  'manual_ready', 'pending', 'merged', 'observed', 'failed']);
export type DeliveryWorkResult = z.infer<typeof result>;

