import type { z } from 'zod';
import { policyRuleDecision as policyDecision } from '../../agent/task/model.js';
export { policyDecision };

export type Gate = 'intake' | 'edit' | 'develop-complete' | 'openPr' | 'merge';
export type Effect = 'allow' | 'require-approval' | 'deny';
export type Decision = z.infer<typeof policyDecision>;
export type PolicyApproval = { repoKey: string; iteration: number; policyVersion: string;
  fingerprint: string; gate: Gate; subject: string; ruleIds: string[]; expiresAt?: string };
export type CheckFact = { result: string; exitCode: number | null; terminationConfirmed?: boolean };
export type ReviewFact = { verdict: 'pass' | 'block'; findingsLength: number };
export type PolicyContext = { gate: Gate; repoKey: string; taskId?: string; runId?: string;
  baseSha?: string; commitSha?: string; paths?: readonly string[]; diff?: string;
  checks?: readonly CheckFact[]; review?: ReviewFact; iteration?: number; policyVersion?: string;
  targetBranch?: string; targetSha?: string; reviewRecordId?: string; developmentRecordId?: string; changeRef?: string;
  authorization?: { mandate: import('../../agent/task/model.js').TaskMandate; risk: 'low' | 'medium' | 'high' | 'unknown' };
  delivery?: Parameters<typeof import('../stage5-policy.js').evaluateStage5Action>[0];
  automatic?: { event?: import('../../event/model.js').SourceFact }; approvals?: readonly PolicyApproval[] };
export type PolicyHook = { id: string; gates: readonly Gate[];
  evaluate(ctx: PolicyContext, config: import('./config.js').ReviewConfig): Decision | readonly Decision[] | undefined };

export type AuditSink = (entry: Record<string, unknown>) => void;
