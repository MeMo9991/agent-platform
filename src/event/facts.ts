import type { NormalizedSourceEvent } from './model.js';
import { associationFor } from './model.js';

export class EventRevisionConflict extends Error {
  constructor(readonly eventId: string, readonly sourceId: string, readonly externalId: string,
    readonly revision: string) {
    super(`Source event revision conflict: ${sourceId}/${externalId}@${revision} (stored ${eventId})`);
    this.name = 'EventRevisionConflict';
  }
}

export function businessFacts(event: NormalizedSourceEvent, sourceKind: string) {
  const metaData = { ...event.metaData };
  delete metaData.associationCycle;
  delete metaData.association;
  // Feedback revisions deliberately exclude DevOps's modification clock.
  if (sourceKind === 'devops-defect' && associationFor(event)?.continueTask) delete metaData.gmtModified;
  // Manual retries allocate fresh files; the server digest already binds their bytes and order.
  const manualDigest = sourceKind === 'manual' && typeof metaData.contentDigest === 'string'
    ? metaData.contentDigest : undefined;
  return { kind: event.kind, title: event.title, body: event.body, objectKey: event.objectKey,
    threadKey: event.threadKey, repoKey: event.repoKey, url: event.url, occurredAt: event.occurredAt,
    association: associationFor(event), metaData,
    attachments: event.attachments.map((ref, index) => ({ kind: ref.kind,
      key: manualDigest ? `${manualDigest}:${index}` : ref.stableKey ?? ref.sourceRef,
      mimeType: ref.mimeType })) };
}
