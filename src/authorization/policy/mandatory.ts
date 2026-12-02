import type { Decision, PolicyHook } from './model.js';
import { autoPrDiffAllowed, autoPrMandate, autoPrPathsAllowed } from '../auto-pr.js';
import { evaluateStage5Action } from '../stage5-policy.js';

const gates = ['intake', 'edit', 'develop-complete', 'openPr', 'merge'] as const;
const riskRank = { low: 0, medium: 1, high: 2, unknown: 3 } as const;

/** Fixed registration: callers can inject review rules, never replace authorization. */
export const mandatoryHooks: readonly PolicyHook[] = [
  { id: 'authorization', gates, evaluate(ctx) {
    const facts = ctx.authorization;
    if (!facts) return;
    const { mandate, risk } = facts;
    const decisions: Decision[] = [];
    if (mandate.repoKey !== ctx.repoKey || mandate.policyVersion !== ctx.policyVersion)
      decisions.push({ effect: 'deny', ruleId: 'authorization:identity', reason: 'Repository or policy version does not match Mandate' });
    if (ctx.gate === 'intake' && !mandate.allowedActions.includes('investigate'))
      decisions.push({ effect: 'deny', ruleId: 'authorization:intake', reason: 'Investigation is outside the Task Mandate' });
    if (risk === 'unknown')
      decisions.push({ effect: 'deny', ruleId: 'authorization:risk', reason: 'Risk is unknown' });
    if (ctx.gate === 'edit' && (!mandate.allowedActions.includes('edit') || riskRank[risk] > riskRank[mandate.maxAutoRisk]))
      decisions.push({ effect: 'require-approval', ruleId: 'authorization:scope', approvalKind: 'scope_change',
        reason: 'Edit action or risk is outside the Task Mandate' });
    return decisions.length ? decisions : [{ effect: 'allow', ruleId: 'authorization:identity', reason: 'Mandate identity and risk match' }];
  } },
  { id: 'delivery-authorization', gates: ['openPr', 'merge'], evaluate(ctx) {
    if (!ctx.delivery) return;
    if (ctx.delivery.mandate.policyVersion !== ctx.policyVersion || ctx.delivery.repository.repoKey !== ctx.repoKey ||
        (ctx.delivery.action === 'merge' ? 'merge' : 'openPr') !== ctx.gate)
      return { effect: 'deny', ruleId: 'authorization:policy-version', reason: 'Policy version does not match Mandate' };
    const result = evaluateStage5Action(ctx.delivery);
    if (result.kind === 'allow') return { effect: 'require-approval', ruleId: 'authorization:action',
      reason: 'Current action approval must match the policy fingerprint and operation' };
    const action: Decision = { effect: 'require-approval', ruleId: 'authorization:action', reason: 'Current action approval is required' };
    if (result.kind === 'needs_scope') return [{ effect: 'require-approval', ruleId: 'authorization:scope',
      reason: result.reason, approvalKind: 'scope_change' }, action];
    return result.kind === 'deny' ? { effect: 'deny', ruleId: 'authorization:delivery', reason: result.reason } : action;
  } },
  { id: 'automatic-authority', gates: ['openPr'], evaluate(ctx) {
    if (!ctx.automatic || !ctx.delivery) return;
    const { mandate, repository, changedPaths, diff } = ctx.delivery;
    const expected = ctx.automatic.event && autoPrMandate(ctx.automatic.event, repository, ctx.policyVersion ?? '');
    const risk = evaluateStage5Action({ ...ctx.delivery, approvalValid: true });
    if (mandate.authority.kind !== 'auto_pr' || expected?.authority.kind !== 'auto_pr' ||
        mandate.authority.ruleRef !== expected.authority.ruleRef || ctx.review?.verdict !== 'pass' ||
        ctx.review.findingsLength !== 0 || !autoPrPathsAllowed(changedPaths, repository) ||
        !autoPrDiffAllowed(diff) || risk.kind !== 'allow' || risk.risk !== 'medium')
      return { effect: 'deny', ruleId: 'authorization:auto-pr', reason: 'Automatic PR candidate is outside the low-risk policy' };
  } },
];
