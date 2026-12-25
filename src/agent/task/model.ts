import { z } from 'zod';
import { actorRef, evidenceRef, id, timestamp } from '../../shared/model.js';

export const action = z.enum(['investigate', 'edit', 'open_pr', 'merge', 'release', 'rollback']);
export const mandate = z.object({ sourceEventId: id, repoKey: id, goal: id, allowedActions: z.array(action),
  maxAutoRisk: z.enum(['low', 'medium', 'high']), policyVersion: id,
  authority: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('trusted_rule'), ruleRef: id }),
    z.object({ kind: z.literal('auto_pr'), ruleRef: id }),
    z.object({ kind: z.literal('human_approval'), approvalRef: id }),
  ]),
}).superRefine((value, context) => {
  if (value.authority.kind === 'trusted_rule' && (value.maxAutoRisk !== 'low' || value.allowedActions.some(item => item !== 'investigate')))
    context.addIssue({ code: 'custom', message: 'Trusted intake rule may only grant low-risk investigation' });
  if (value.authority.kind === 'auto_pr' && (value.maxAutoRisk !== 'high' ||
      value.allowedActions.join(',') !== 'investigate,edit,open_pr'))
    context.addIssue({ code: 'custom', message: 'Automatic PR authority has an invalid action scope' });
});
export type TaskMandate = z.infer<typeof mandate>;
export const taskState = z.enum(['new', 'triaged', 'queued', 'investigating', 'developing', 'verifying', 'reviewing',
  'submitting_pr', 'submitted', 'merging', 'merged', 'release_pending', 'releasing', 'released', 'closed',
  'waiting_human', 'paused', 'blocked', 'failed', 'cancelled']);
export type TaskState = z.infer<typeof taskState>;
export const task = z.object({ id, originEventId: id.optional(), repoKey: id, title: id, scope: id, mandate,
  state: taskState, iteration: z.number().int().positive(), priority: z.number().int(), owner: id.optional(),
  baseRef: id.optional(), parentTaskId: id.optional(), createdAt: timestamp, updatedAt: timestamp })
  .refine(value => value.repoKey === value.mandate.repoKey, 'Task and Mandate must name the same repository');
export type Task = z.infer<typeof task>;
export const subscription = z.object({ taskId: id, sourceId: id, targetKind: z.enum(['thread', 'object']),
  targetKey: id, mode: z.enum(['handle', 'context']) });
export type Subscription = z.infer<typeof subscription>;
const recordBase = z.object({ id, taskId: id, runId: id.optional(), eventId: id.optional(), at: timestamp });
const historicalTaskState = z.union([taskState, z.literal('ready_to_merge')]);
// Legacy record schemas keep existing task history readable; no commands produce them.
const reviewResolutionRecord = recordBase.extend({ kind: z.literal('review_resolution'), reviewRecordId: id,
  findingIndex: z.number().int().nonnegative(), subjectSha: id,
  disposition: z.enum(['accept_risk', 'false_positive']), reason: z.string().trim().min(1).max(2000),
  idempotencyKey: id, actor: actorRef.extend({ kind: z.literal('human') }) });
export const contentReviewRecord = recordBase.extend({ kind: z.literal('content_review'), targetKind: z.enum(['question', 'result', 'review']),
  targetId: id, text: z.string().trim().min(1).max(8192), status: z.literal('published'),
  actor: actorRef.extend({ kind: z.literal('human') }), idempotencyKey: id });
const reviewFindingPublicationRecord = recordBase.extend({ kind: z.literal('review_finding_publication'), reviewRecordId: id,
  findingIndex: z.number().int().nonnegative(), subjectSha: z.string().regex(/^[a-f0-9]{40}$/),
  file: z.string().trim().min(1).max(500), line: z.number().int().positive().optional(),
  severity: z.string().trim().min(1).max(40), evidence: z.string().trim().min(1).max(4000),
  impact: z.string().trim().min(1).max(4000), action: z.string().trim().max(2000).optional(),
  verificationMethod: z.string().trim().max(2000).optional(), status: z.literal('published'),
  actor: actorRef.extend({ kind: z.literal('human') }), idempotencyKey: id });
export const policyRuleDecision = z.object({ effect: z.enum(['allow', 'require-approval', 'deny']),
  ruleId: z.string().trim().min(1), reason: z.string().trim().min(1), approvalKind: z.literal('scope_change').optional() });

export const policyEvaluationRecord = recordBase.extend({ kind: z.literal('policy_decision'), gate: z.enum(['intake', 'edit', 'develop-complete', 'openPr', 'merge']),
    effect: z.enum(['allow', 'require-approval', 'deny']), ruleId: id, reason: id, fingerprint: id, subject: id,
    matches: z.array(policyRuleDecision), requirements: z.array(policyRuleDecision), satisfiedRuleIds: z.array(id) });

export const taskRecord = z.discriminatedUnion('kind', [
  recordBase.extend({ kind: z.literal('event_link'), eventId: id, mode: z.enum(['handle', 'context']), status: z.enum(['recorded', 'pending', 'delivered', 'handled', 'uncertain', 'handback']) }),
  recordBase.extend({ kind: z.literal('question'), prompt: id, status: z.enum(['open', 'answered', 'dismissed']) }),
  recordBase.extend({ kind: z.literal('agent_report'), runId: id, status: z.enum(['progress', 'succeeded', 'failed']), summary: id }),
  recordBase.extend({ kind: z.literal('policy_warning'), gate: id, ruleId: id, effect: id, reason: id }),
  contentReviewRecord,
  reviewFindingPublicationRecord,
  recordBase.extend({ kind: z.literal('human_result'), actor: actorRef.extend({ kind: z.literal('human') }),
    summary: id, disposition: z.enum(['resume', 'cancel']), idempotencyKey: id,
    codeChange: z.enum(['none', 'committed']).optional(), commitSha: id.optional(),
    developmentRecordId: id.optional() }),
  recordBase.extend({ kind: z.literal('session_handoff'), runId: id, fromSessionId: id,
    toSessionId: id, summary: id }),
  recordBase.extend({ kind: z.literal('reopen'), relatedTaskId: id, evidenceRunId: id,
    evidenceRecordId: id, finding: z.enum(['original_defect_reproduced', 'prior_fix_caused_defect']),
    reviewedSha: id, previousIteration: z.number().int().positive(), nextIteration: z.number().int().positive(),
    previousState: historicalTaskState, previousUpdatedAt: timestamp, previousBaseSha: id.optional(), idempotencyKey: id,
    actor: actorRef.extend({ kind: z.literal('human') }), reason: id }),
  recordBase.extend({ kind: z.literal('manual_reopen'), eventId: id, sourceRunId: id.optional(),
    previousIteration: z.number().int().positive(), nextIteration: z.number().int().positive(),
    expectedVersion: z.number().int().positive(), previousState: historicalTaskState,
    idempotencyKey: id, actor: actorRef.extend({ kind: z.literal('human') }), reason: id }),
  recordBase.extend({ kind: z.literal('reopen_transfer'), targetTaskId: id, reopeningRecordId: id,
    evidenceRunId: id }),
  recordBase.extend({ kind: z.literal('answer'), questionId: id, content: z.string(), idempotencyKey: id,
    status: z.enum(['pending', 'delivered', 'uncertain']), actor: actorRef }),
  recordBase.extend({ kind: z.literal('approval_request'), request: z.unknown(),
    status: z.enum(['open', 'approved', 'rejected', 'invalidated']), invalidatedByReopenId: id.optional() }),
  recordBase.extend({ kind: z.literal('development'), runId: id, baseSha: id, commitSha: id,
    diffRef: id, cumulativeDiffRef: id.optional(), changedPaths: z.array(id).optional(),
    postCheckVerified: z.boolean(), postCheckError: id.optional() }),
  recordBase.extend({ kind: z.literal('check'), subjectSha: id, command: id, args: z.array(z.string()),
    timeoutMs: z.number().int().positive(), startedAt: timestamp, endedAt: timestamp,
    result: z.enum(['passed', 'failed', 'timeout', 'unavailable']), exitCode: z.number().int().nullable(),
    logRef: id, terminationConfirmed: z.boolean() }),
  recordBase.extend({ kind: z.literal('group_verification'), subjectSha: id,
    projectKey: id, buildFile: id, buildFileSha256: id, buildFileRef: id,
    changedModules: z.array(id).min(1).optional(),
    inputs: z.array(z.object({ repoKey: id, directory: id, sha: id })) }),
  recordBase.extend({ kind: z.literal('functional_verification'), runId: id,
    subjectSha: z.string().regex(/^[a-f0-9]{40}$/), verdict: z.enum(['pass', 'fail', 'unverifiable']),
    reason: z.string().trim().min(1).max(2000) }),
  recordBase.extend({ kind: z.literal('ci'), subjectSha: id, targetSha: id,
    changeId: id, state: z.enum(['open', 'merged', 'closed', 'unknown']),
    mergedSha: id.optional(), preMergeTargetSha: id.optional(), mergeVerified: z.boolean().optional(),
    gate: z.enum(['ready', 'blocked', 'unknown']), ready: z.boolean() }),
  recordBase.extend({ kind: z.literal('external_approval'), subjectSha: id, changeId: id, effectId: id,
    targetSha: id.optional(), status: z.enum(['pending', 'confirmed', 'uncertain', 'skipped']) }),
  recordBase.extend({ kind: z.literal('review'), iteration: z.number().int().positive().optional(),
    subjectSha: id, verdict: z.enum(['pass', 'block']), findings: z.array(z.object({ file: id,
    line: z.number().int().positive().optional(), severity: id, evidence: id, impact: id,
    action: id.optional(), verificationMethod: id.optional() })) }),
  reviewResolutionRecord,
  policyEvaluationRecord,
  recordBase.extend({ kind: z.literal('approval'), requestId: id, action: action.or(z.literal('review')),
    subjectSha: id.optional(), policyVersion: id, changeTitle: z.string().trim().min(1).max(200).optional(),
    idempotencyKey: id, actor: actorRef.extend({ kind: z.literal('human') }), decision: z.enum(['approve', 'reject']) })
    .refine(value => Boolean(value.subjectSha || (value.action === 'investigate' && value.eventId)),
      'Approval must identify its event or reviewed commit'),
  recordBase.extend({ kind: z.literal('effect'), action, idempotencyKey: id,
    status: z.enum(['pending', 'done', 'uncertain', 'failed', 'abandoned']), subjectSha: id.optional(),
    request: z.object({ repoKey: id, sourceBranch: id.optional(), targetBranch: id,
      sourceSha: id, targetSha: id, changeId: id.optional(), policyVersion: id }).optional(),
    receipt: z.object({ changeId: id, observedSourceSha: id, observedTargetSha: id,
      merged: z.boolean(), mergedSha: id.optional() }).optional(),
    resolution: z.object({ actorId: id, at: timestamp, reason: id.max(2000), evidence: id.max(2000) }).optional() }),
  recordBase.extend({ kind: z.literal('release'), environment: id, version: id, status: z.enum(['pending', 'succeeded', 'failed']) }),
  recordBase.extend({ kind: z.literal('state_change'), from: historicalTaskState, to: historicalTaskState, reason: id, actor: actorRef,
    lifecycleAction: id.optional(), evidenceRefs: z.array(evidenceRef).optional() }),
]);
export type TaskRecord = z.infer<typeof taskRecord>;
export interface TaskRepository { get(id: string): Task | undefined; save(value: Task): void }
