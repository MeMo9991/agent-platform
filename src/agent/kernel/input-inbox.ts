import { randomUUID } from 'node:crypto';
import { types } from 'node:util';
import { z } from 'zod';
import { id, timestamp } from '../../shared/model.js';

export const normalizedEvent = z.strictObject({
  id, kind: id, source: id, schemaVersion: z.number().int().positive(),
  receivedAt: timestamp.nullable(), idempotencyKey: id, payload: z.unknown(),
});
export type NormalizedEvent = z.infer<typeof normalizedEvent>;
declare const inputResult: unique symbol;
type SubmittedInput<Result> = NormalizedEvent & { readonly [inputResult]?: Result };
export type InputSubmitter = <Result>(event: SubmittedInput<Result>) => Result;
export const inputEntry = z.strictObject({
  event: normalizedEvent, status: z.enum(['pending', 'done', 'rejected']), reason: z.string().optional(),
  compensationError: z.string().optional(),
});
export type InputEntry = z.infer<typeof inputEntry>;

export function createInput<Result = unknown>(kind: string, payload: unknown, source: string, inputId: string = randomUUID(),
  idempotencyKey = inputId, schemaVersion = 1): SubmittedInput<Result> {
  return { id: inputId, kind, source, idempotencyKey, schemaVersion, receivedAt: new Date().toISOString(), payload };
}

export interface InputInboxStore {
  transaction<T>(apply: () => T): T;
  enqueueInput(event: NormalizedEvent): void;
  getKernelInput(id: string): InputEntry | undefined;
  nextKernelInput(kind?: string): InputEntry | undefined;
  settleKernelInput(id: string, status: 'done' | 'rejected', reason?: string, compensationError?: string): void;
}

export type InputHandler = {
  category: 'command' | 'fact' | 'trigger' | 'legacy';
  kind: string;
  schemaVersion: number;
  apply(event: NormalizedEvent): unknown;
  reject?(event: NormalizedEvent): void;
};

function runSynchronously<Result>(handler: (...args: never[]) => unknown, apply: () => Result): Result {
  const message = 'Inbox handlers must be synchronous';
  if (types.isAsyncFunction(handler)) throw new Error(message);
  const result = apply();
  if (result !== null && (typeof result === 'object' || typeof result === 'function') &&
      'then' in result && typeof result.then === 'function') {
    void Promise.resolve(result).catch(() => {});
    throw new Error(message);
  }
  return result;
}

export function defineInput<Shape extends z.ZodType, Result>(category: InputHandler['category'], kind: string, schema: Shape,
  apply: (payload: z.output<Shape>, event: NormalizedEvent) =>
    Result & (Extract<Result, PromiseLike<unknown>> extends never ? unknown : never),
  options: { schemaVersion?: number; onRejected?: (payload: z.output<Shape>) => void } = {}) {
  return {
    category, kind, schemaVersion: options.schemaVersion ?? 1,
    apply: (event: NormalizedEvent) => runSynchronously(apply, () => apply(schema.parse(event.payload), event)),
    reject: (event: NormalizedEvent) => {
      const onRejected = options.onRejected;
      if (!onRejected) return;
      const parsed = schema.safeParse(event.payload);
      if (parsed.success) runSynchronously(onRejected, () => onRejected(parsed.data));
    },
    create: (payload: z.output<Shape>, source: string, inputId?: string, key?: string) =>
      createInput<Result>(kind, schema.parse(payload), source, inputId, key, options.schemaVersion),
  };
}

export function createInputDispatcher(store: InputInboxStore, handlers: readonly InputHandler[]) {
  const registrations = new Map<string, InputHandler>();
  const key = ({ kind, schemaVersion }: { kind: string; schemaVersion: number }) => JSON.stringify([kind, schemaVersion]);
  function register(handler: InputHandler) {
    const identity = key(handler);
    if (registrations.has(identity)) throw new Error(`Duplicate inbox handler ${identity}`);
    registrations.set(identity, handler);
  }
  handlers.forEach(register);
  function consume(id: string): { kind: 'done'; result: unknown } | { kind: 'rejected'; reason: string } | { kind: 'skipped' } {
    return store.transaction(() => {
      const entry = store.getKernelInput(id);
      if (!entry || entry.status !== 'pending') return { kind: 'skipped' };
      const handler = registrations.get(key(entry.event));
      let result: unknown;
      try {
        if (!handler) throw new Error(`Unsupported inbox input ${entry.event.kind} v${entry.event.schemaVersion}`);
        result = store.transaction(() => runSynchronously(handler.apply, () => handler.apply(entry.event)));
      } catch (error) {
        const reason = (error instanceof Error ? error.message : 'Kernel input was rejected').slice(0, 2000);
        let compensationError: string | undefined;
        if (handler?.reject) {
          const reject = handler.reject;
          try { store.transaction(() => runSynchronously(reject, () => reject.call(handler, entry.event))); }
          catch (error) {
            compensationError = (error instanceof Error ? error.message : 'Rejection compensation failed').slice(0, 2000);
          }
        }
        store.settleKernelInput(id, 'rejected', reason, compensationError);
        return { kind: 'rejected', reason: compensationError ? `${reason}. Compensation failed: ${compensationError}` : reason };
      }
      store.settleKernelInput(id, 'done');
      return { kind: 'done', result };
    });
  }
  const submit: InputSubmitter = <Result>(event: SubmittedInput<Result>): Result => {
    if (registrations.get(key(event))?.category === 'trigger')
      throw new Error('Scheduled triggers must be queued for background processing');
    store.enqueueInput(event);
    const outcome = consume(event.id);
    if (outcome.kind !== 'done')
      throw new Error(outcome.kind === 'rejected' ? outcome.reason : 'Kernel input is no longer pending');
    return outcome.result as Result;
  };
  return {
    register,
    consume,
    submit,
    processPending(limit = 100, onRejected?: (reason: string) => void) {
      let count = 0;
      for (; count < limit; count++) {
        const entry = store.nextKernelInput();
        if (!entry) break;
        const result = consume(entry.event.id);
        if (result.kind === 'rejected') {
          if (!onRejected) throw new Error(result.reason);
          onRejected(result.reason);
        }
      }
      return count;
    },
  };
}
