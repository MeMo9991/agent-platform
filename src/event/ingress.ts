import { normalizedSourceEvent, validateMetadataFields, type EventIngress, type EventRepository, type PushSource, type MetadataFields } from './model.js';

export function createEventIngress(repository: EventRepository, allowedMetaDataFields: MetadataFields): EventIngress {
  return { async accept(input) { const event = normalizedSourceEvent.parse(input); validateMetadataFields(event, allowedMetaDataFields); return repository.accept(event); } };
}

export async function receivePush(sourceId: string, source: PushSource, raw: Uint8Array,
  headers: Record<string, string>, ingress: EventIngress) {
  const events = (await source.verifyAndNormalize(raw, headers)).map(event => normalizedSourceEvent.parse(event));
  if (events.some(event => event.sourceId !== sourceId)) throw new Error('Push source identity mismatch');
  const accepted = [];
  for (const event of events) accepted.push(await ingress.accept(event));
  return accepted;
}
