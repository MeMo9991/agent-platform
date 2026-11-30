import { defineMessage, type InputSubmitter } from '../../event/message.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { contentReviewRecord, reviewFindingPublicationRecord, type Task, type TaskRecord } from '../task/model.js';
import { defineInput, type InputInboxStore } from './input-inbox.js';

const version = z.number().int().positive();
const contentReviewKind = 'content_review_published';
const reviewFindingKind = 'review_finding_published';
const contentReviewMessage = defineMessage('command', contentReviewKind,
  z.object({ expectedVersion: version, record: contentReviewRecord }));
const reviewFindingMessage = defineMessage('command', reviewFindingKind,
  z.object({ expectedVersion: version, record: reviewFindingPublicationRecord }));
const assignedFields = { id: true, kind: true, at: true, status: true, actor: true,
  taskId: true, runId: true, eventId: true } as const;
export const contentReviewRequest = contentReviewRecord.omit(assignedFields).extend({
  targetKind: z.enum(['question', 'review']), expectedVersion: version,
}).strict();
export const reviewFindingRequest = reviewFindingPublicationRecord.omit(assignedFields)
  .extend({ expectedVersion: version }).strict();

type ContentReview = z.infer<typeof contentReviewRecord>;
type ReviewFinding = z.infer<typeof reviewFindingPublicationRecord>;
type HumanPublication = { taskId: string; actor: ContentReview['actor'] };

export interface ReviewPublicationStore extends InputInboxStore {
  taskVersion(taskId: string): number | undefined;
  getRecord(id: string): TaskRecord | undefined;
  getTask(taskId: string): Task | undefined;
  latestReview(taskId: string): Extract<TaskRecord, { kind: 'review' }> | undefined;
  publishedContentReview(taskId: string, targetKind: string, targetId: string): ContentReview | undefined;
  publishedFinding(taskId: string, reviewRecordId: string, index: number): ReviewFinding | undefined;
  publishedFindingIdForKey(key: string): string | undefined;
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

function reviewFindingHandler(store: ReviewPublicationStore) {
  return defineInput(reviewFindingMessage,
    ({ expectedVersion, record }) => {
      const { taskId, reviewRecordId, subjectSha, findingIndex } = record;
      if (store.taskVersion(taskId) !== expectedVersion) throw new Error('Task version changed; reload before deciding');
      const review = store.latestReview(taskId);
      if (store.getTask(taskId)?.state !== 'waiting_human' || !review || review.id !== reviewRecordId ||
          review.subjectSha !== subjectSha || findingIndex >= review.findings.length)
        throw new Error('Review finding is stale or unavailable');
      const sameKey = store.publishedFindingIdForKey(record.idempotencyKey);
      const prior = store.publishedFinding(taskId, reviewRecordId, findingIndex);
      if (sameKey && sameKey !== prior?.id) throw new Error('Review publication idempotency key conflicts');
      if (prior) {
        const { id, kind, status, at, actor, ...content } = record;
        if (prior.actor.id === actor.id && Object.entries(content).every(([key, value]) =>
          prior[key as keyof typeof content] === value)) return true;
        throw new Error('Review finding already has published content');
      }
      store.saveRecord(record);
      return false;
    });
}

export function reviewPublicationHandlers(store: ReviewPublicationStore) {
  return [contentReviewHandler(store), reviewFindingHandler(store)];
}

export function publishContentReview(submit: InputSubmitter,
  { expectedVersion, ...content }: z.infer<typeof contentReviewRequest> & HumanPublication): boolean {
  return submit(contentReviewMessage.create<boolean>({ expectedVersion,
    record: { ...content, id: randomUUID(), kind: 'content_review', status: 'published', at: new Date().toISOString() },
  }, content.actor.id));
}

export function publishReviewFinding(submit: InputSubmitter,
  { expectedVersion, ...content }: z.infer<typeof reviewFindingRequest> & HumanPublication): boolean {
  return submit(reviewFindingMessage.create<boolean>({ expectedVersion,
    record: { ...content, id: randomUUID(), kind: 'review_finding_publication', status: 'published', at: new Date().toISOString() },
  }, content.actor.id));
}
