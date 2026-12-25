import { z } from 'zod';
import { id, timestamp } from '../shared/model.js';

export const attachmentRef = z.object({
  id, kind: z.enum(['image', 'file']), sourceRef: id,
  stableKey: id.optional(), mimeType: id.optional(), expiresAt: timestamp.optional(),
}).strict().refine(value => [value.sourceRef, value.stableKey].every(ref =>
  ref === undefined || (!/^https?:\/\//i.test(ref) && !/[?#]/.test(ref))),
  'Attachment references must be opaque credential-free locators');
export type AttachmentRef = z.infer<typeof attachmentRef>;

const eventAssociation = z.object({ scope: id, phase: id, continueTask: z.boolean() }).strict();
export function associationFor(event: { association?: z.infer<typeof eventAssociation>; metaData: Record<string, unknown> }) {
  return event.association ?? (event.metaData.association === undefined ? undefined : eventAssociation.parse(event.metaData.association));
}

export const normalizedSourceEvent = z.object({
  sourceId: id, externalId: id, revision: id, kind: id, title: id, body: z.string(),
  threadKey: id.optional(), objectKey: id.optional(), repoKey: id.optional(),
  url: z.url().optional(), occurredAt: timestamp.optional(),
  attachments: z.array(attachmentRef), association: eventAssociation.optional(), metaData: z.record(z.string(), z.unknown()),
}).strict().superRefine((value, context) => {
  const text = JSON.stringify(value.metaData);
  if (text.length > 16_384 || /"[^"]*(?:password|token|secret|credential|api[_-]?key|authorization)[^"]*"\s*:/i.test(text)) {
    context.addIssue({ code: 'custom', message: 'metaData contains a secret-shaped key or exceeds 16 KiB' });
  }
});
export type NormalizedSourceEvent = z.infer<typeof normalizedSourceEvent>;
export const selectedSkills = z.array(z.string().regex(/^[\w.-]+(?::[\w.-]+)?$/).max(200)).max(10);
export type SourceFact = NormalizedSourceEvent & { id: string };
export type MetadataFields = Readonly<Record<string, readonly string[]>>;
export function validateMetadataFields(event: NormalizedSourceEvent, allowed: MetadataFields): void {
  if (associationFor(event)?.continueTask && !event.objectKey)
    throw new Error('Task continuation requires an object key');
  const fields = allowed[event.sourceId];
  if (!fields || Object.keys(event.metaData).some(key => !fields.includes(key)) ||
      (event.association && (!fields.includes('association') || event.metaData.association !== undefined)))
    throw new Error(`Unapproved or ambiguous metadata for source ${event.sourceId}`);
}
export const sourceCursor = z.object({ sourceId: id, value: z.string() });
export interface EventRepository {
  accept(event: NormalizedSourceEvent): { eventId: string; duplicate: boolean };
}
export interface EventIngress {
  accept(event: NormalizedSourceEvent): Promise<{ eventId: string; duplicate: boolean }>;
}
export interface SourceNormalizer<Raw> { normalize(raw: Raw, sourceId: string): NormalizedSourceEvent[] }
export interface PollingSource { read(cursor?: string): Promise<{ events: NormalizedSourceEvent[]; nextCursor?: string }> }
export interface PushSource { verifyAndNormalize(raw: Uint8Array, headers: Record<string, string>): Promise<NormalizedSourceEvent[]> }
export interface AttachmentReader { open(sourceId: string, ref: z.infer<typeof attachmentRef>): Promise<ReadableStream<Uint8Array>> }
