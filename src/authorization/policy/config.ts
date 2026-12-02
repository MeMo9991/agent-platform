import { createHash } from 'node:crypto';
import type { AuditSink, PolicyHook } from './model.js';
import { reviewConfig, type ReviewConfig } from './review-config.js';

export const policyContractVersion = 'policy-hooks-v1';

export { reviewConfig, type ReviewConfig } from './review-config.js';

export type ResolvedReview = { config: ReviewConfig; fingerprint: string; audit?: AuditSink;
  hooks?: readonly PolicyHook[]; repositories?: Readonly<Record<string, ResolvedReview>> };

export function resolveReview(raw: unknown, policyVersion: string, audit?: AuditSink): ResolvedReview | undefined {
  if (raw === undefined || raw === null) return undefined;
  const config = reviewConfig.parse(raw);
  return { config, audit, fingerprint: createHash('sha256')
    .update(JSON.stringify([policyContractVersion, config, policyVersion])).digest('hex') };
}
