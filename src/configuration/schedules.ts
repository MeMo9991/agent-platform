import { z } from 'zod';
import { id } from '../shared/model.js';

const scheduleBase = z.object({ id, enabled: z.boolean(),
  intervalSeconds: z.number().int().min(1).max(2_147_483), runOnStart: z.boolean(), projectKey: id });
export const scheduledTask = z.discriminatedUnion('kind', [
  scheduleBase.extend({ kind: z.literal('devops-defect-poll'),
    businessProjectId: z.number().int().positive(), pageSize: z.number().int().positive().optional() }).strict(),
  scheduleBase.extend({ kind: z.literal('github-pr-poll') }).strict(),
]);
export const scheduleConfig = z.object({ tasks: z.array(scheduledTask) }).strict().refine(
  value => new Set(value.tasks.map(task => task.id)).size === value.tasks.length, 'Duplicate scheduled task ID');
export type ScheduleConfig = z.infer<typeof scheduleConfig>;
export type TaskHandler = (task: z.infer<typeof scheduledTask>) => Promise<void>;

