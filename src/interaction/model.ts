import { z } from 'zod';
import { actorRef, evidenceRef, id, timestamp } from '../shared/model.js';
import { action, mandate } from '../agent/task/model.js';
import { routeCandidate } from '../agent/router/model.js';

export const question = z.object({ id, taskId: id, runId: id, prompt: id, options: z.array(id).optional(), evidenceRefs: z.array(evidenceRef), status: z.enum(['open', 'answered', 'dismissed']) });
const humanActor = actorRef.extend({ kind: z.literal('human') });
export const answer = z.object({ questionId: id, actor: humanActor, content: z.string(), idempotencyKey: id });
export const routeReviewRequest = z.object({ eventId: id, candidates: z.array(routeCandidate), reason: id });
export const routeReviewDecision = z.discriminatedUnion('choice', [
  z.object({ choice: z.literal('existing_task'), eventId: id, taskId: id, actor: humanActor, at: timestamp, idempotencyKey: id, reason: id }),
  z.object({ choice: z.literal('new_task'), eventId: id, repoKey: id, parentTaskId: id.optional(), approveInvestigation: z.boolean().optional(),
    actor: humanActor, at: timestamp, idempotencyKey: id, reason: id }),
  z.object({ choice: z.literal('ignored'), eventId: id, actor: humanActor, at: timestamp, idempotencyKey: id, reason: id }),
]);
export const policyApprovalEvidence = z.object({ repoKey: id, iteration: z.number().int().positive(),
  policyVersion: id, fingerprint: id, gate: z.enum(['intake', 'edit', 'develop-complete', 'openPr', 'merge']),
  subject: z.string().regex(/^[a-f0-9]{64}$/), ruleIds: z.array(id).min(1), expiresAt: timestamp.optional() });
export const policyReviewFacts = z.object({ gate: z.literal('develop-complete'), repoKey: id, taskId: id,
  runId: id, iteration: z.number().int().positive(), policyVersion: id,
  authorization: z.object({ mandate, risk: z.enum(['low', 'medium', 'high', 'unknown']) }),
  baseSha: id, commitSha: id, paths: z.array(id), diff: z.string().optional(),
  checks: z.array(z.object({ result: id, exitCode: z.number().nullable(), terminationConfirmed: z.boolean().optional() })).optional() });
export const approvalRequest = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('investigation'), id, taskId: id, eventId: id,
    iteration: z.number().int().positive(), policyVersion: id, reason: id, policy: policyApprovalEvidence.optional() }),
  z.object({ kind: z.literal('scope_change'), id, taskId: id, iteration: z.number().int().positive(),
    proposedMandate: mandate, sourceSha: id, policyVersion: id }),
  z.object({ kind: z.literal('edit_policy'), id, taskId: id, iteration: z.number().int().positive(),
    sourceSha: z.string().regex(/^[a-f0-9]{40}$/), policyVersion: id, reason: id,
    risk: z.enum(['low', 'medium', 'high']), policy: policyApprovalEvidence }),
  z.object({ kind: z.literal('continue'), id, taskId: id, iteration: z.number().int().positive(),
    sourceSha: z.string().regex(/^[a-f0-9]{40}$/), policyVersion: id, reason: id, policy: policyApprovalEvidence.optional(), policyFacts: policyReviewFacts.optional() }),
  z.object({ kind: z.literal('manual_delivery'), id, taskId: id, iteration: z.number().int().positive(),
    sourceSha: z.string().regex(/^[a-f0-9]{40}$/), policyVersion: id, reason: id,
    policy: policyApprovalEvidence.optional(), policyFacts: policyReviewFacts.optional(),
    verificationSkipped: z.boolean().default(true) }),
  z.object({ kind: z.literal('functional_review'), id, taskId: id, runId: id,
    iteration: z.number().int().positive(), sourceSha: z.string().regex(/^[a-f0-9]{40}$/),
    policyVersion: id, reason: id }),
  z.object({ kind: z.literal('action'), id, taskId: id, action, proposedMandate: mandate.optional(), sourceSha: id, iteration: z.number().int().positive().optional(), policy: policyApprovalEvidence.optional(), reviewRecordId: id.optional(), developmentRecordId: id.optional(),
    targetBranch: id.optional(), targetSha: id.optional(), changeRef: id.optional(), environment: id.optional(), releaseVersion: id.optional(), releaseTargetDigest: id.optional(), policyVersion: id })
    .superRefine((value, context) => { if (value.proposedMandate && value.action !== 'open_pr')
      context.addIssue({ code: 'custom', message: 'Combined scope approval is only supported for open_pr' });
      const validSource = value.action === 'open_pr'
        ? Boolean(value.reviewRecordId) !== Boolean(value.developmentRecordId) : Boolean(value.reviewRecordId);
      if (['open_pr', 'merge'].includes(value.action) && (!value.targetBranch || !value.targetSha || !validSource))
        context.addIssue({ code: 'custom', message: 'Code-host approval needs source evidence, target branch and SHA' });
      if (value.developmentRecordId && value.action !== 'open_pr')
        context.addIssue({ code: 'custom', message: 'Development evidence is only supported for open_pr' });
      if (value.action === 'merge' && !value.changeRef) context.addIssue({ code: 'custom', message: 'Merge approval needs change ref' });
      if ((value.action === 'release' || value.action === 'rollback') && (!value.environment || !value.releaseVersion || !value.releaseTargetDigest)) context.addIssue({ code: 'custom', message: 'Release approval needs environment, version and target digest' }); }),
]);
export const approvalDecision = z.object({ requestId: id, actor: humanActor, decision: z.enum(['approve', 'reject']), at: timestamp, idempotencyKey: id,
  changeTitle: z.string().trim().max(200).refine(value => !/[\r\n\0]/.test(value), 'PR/MR title must be a single line')
    .transform(value => value || undefined).optional() });
export const reopenTaskCommand = z.object({ taskId: id, relatedTaskId: id, evidenceRunId: id,
  evidenceRecordId: id, finding: z.enum(['original_defect_reproduced', 'prior_fix_caused_defect']),
  reviewedSha: z.string().regex(/^[a-f0-9]{40}$/), expectedIteration: z.number().int().positive(),
  expectedUpdatedAt: timestamp, idempotencyKey: id, reason: id, actor: humanActor, at: timestamp });
export const humanRequest = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('question'), value: question }), z.object({ kind: z.literal('approval'), value: approvalRequest }),
  z.object({ kind: z.literal('route_review'), value: routeReviewRequest }),
]);
export const humanResponse = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('answer'), value: answer }), z.object({ kind: z.literal('approval_decision'), value: approvalDecision }),
  z.object({ kind: z.literal('route_decision'), value: routeReviewDecision }),
]);
export interface InteractionService {
  ask(value: z.infer<typeof question>): Promise<z.infer<typeof question>>;
  answer(value: z.infer<typeof answer>): Promise<void>;
  requestApproval(value: z.infer<typeof approvalRequest>): Promise<z.infer<typeof approvalRequest>>;
  decide(value: z.infer<typeof approvalDecision>): Promise<void>;
}
