import { defineMessage, type InputSubmitter } from '../../event/message.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { contentReviewRecord, type TaskRecord } from '../task/model.js';
import { defineInput, type InputInboxStore } from './input-inbox.js';

const version = z.number().int().positive();
const contentReviewKind = 'content_review_published';
const contentReviewMessage = defineMessage('command', contentReviewKind,
  z.object({ expectedVersion: version, record: contentReviewRecord }));
const assignedFields = { id: true, kind: true, at: true, status: true, actor: true,
  taskId: true, runId: true, eventId: true } as const;
export const contentReviewRequest = contentReviewRecord.omit(assignedFields).extend({
  targetKind: z.enum(['question', 'review']), expectedVersion: version,
}).strict();
type ContentReview = z.infer<typeof contentReviewRecord>;
type HumanPublication = { taskId: string; actor: ContentReview['actor'] };

export interface ReviewPublicationStore extends InputInboxStore {
  taskVersion(taskId: string): number | undefined;
  getRecord(id: string): TaskRecord | undefined;
  publishedContentReview(taskId: string, targetKind: string, targetId: string): ContentReview | undefined;
  saveRecord(record: TaskRecord): void;
}

function contentReviewHandler(store: ReviewPublicationStore) {
  return defineInput(contentReviewMessage,
    ({ expectedVersion, record }) => {
      if (store.taskVersion(record.taskId) !== expectedVersion) throw new Error('Task version changed; reload before deciding');
      const target = store.getRecord(record.targetId);
      if (!target || target.taskId !== record.taskId || target.kind !== record.targetKind ||
          (target.kind === 'question' && target.status !== 'open')) throw new Error('Review target is unavailable');
      const prior = store.publishedContentReview(record.taskId, record.targetKind, record.targetId);
      if (prior) {
        if (prior.idempotencyKey === record.idempotencyKey && prior.text === record.text && prior.actor.id === record.actor.id) return true;
        throw new Error('Target already has a published review');
      }
      store.saveRecord(record);
      return false;
    });
}

export function reviewPublicationHandlers(store: ReviewPublicationStore) {
  return [contentReviewHandler(store)];
}

export function publishContentReview(submit: InputSubmitter,
  { expectedVersion, ...content }: z.infer<typeof contentReviewRequest> & HumanPublication): boolean {
  return submit(contentReviewMessage.create<boolean>({ expectedVersion,
    record: { ...content, id: randomUUID(), kind: 'content_review', status: 'published', at: new Date().toISOString() },
  }, content.actor.id));
}
