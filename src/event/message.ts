import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { id, timestamp } from '../shared/model.js';

export const normalizedEvent = z.strictObject({
  id, kind: id, source: id, schemaVersion: z.number().int().positive(),
  receivedAt: timestamp.nullable(), idempotencyKey: id, payload: z.unknown(),
});
export type NormalizedEvent = z.infer<typeof normalizedEvent>;
export type MessageCategory = 'command' | 'fact' | 'trigger';
declare const inputResult: unique symbol;
export type SubmittedInput<Result> = NormalizedEvent & { readonly [inputResult]?: Result };
export type InputSubmitter = <Result>(event: SubmittedInput<Result>) => Result;

export function createInput<Result = unknown>(kind: string, payload: unknown, source: string, inputId: string = randomUUID(),
  idempotencyKey = inputId, schemaVersion = 1): SubmittedInput<Result> {
  return normalizedEvent.parse({ id: inputId, kind, source, idempotencyKey, schemaVersion,
    receivedAt: new Date().toISOString(), payload });
}

export interface MessageDefinition<Shape extends z.ZodType> {
  category: MessageCategory | 'legacy';
  kind: string;
  schemaVersion: number;
  schema: Shape;
  create<Result = unknown>(payload: z.input<Shape>, source: string, inputId?: string, key?: string): SubmittedInput<Result>;
}

export function defineMessage<Shape extends z.ZodType>(category: MessageDefinition<Shape>['category'], kind: string,
  schema: Shape, schemaVersion = 1): MessageDefinition<Shape> {
  kind = id.parse(kind);
  schemaVersion = normalizedEvent.shape.schemaVersion.parse(schemaVersion);
  return {
    category, kind, schemaVersion, schema,
    create: (payload, source, inputId, key) =>
      createInput(kind, schema.parse(payload), source, inputId, key, schemaVersion),
  };
}
