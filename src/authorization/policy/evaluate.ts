import { createHash } from 'node:crypto';
import { policyContractVersion, reviewConfig } from './config.js';
import { mandatoryHooks } from './mandatory.js';
import { policyDecision } from './model.js';
import type { Decision, Effect, PolicyApproval, PolicyContext, PolicyHook } from './model.js';
import type { ResolvedReview } from './config.js';
import { builtinHooks } from './hooks.js';

import type { AuditSink } from './model.js';
export const policyModes = ['off', 'shadow', 'warn', 'enforce'] as const;
export type PolicyMode = typeof policyModes[number];
export type PolicyOutcome = { decision: Decision; enforced: boolean; mode: PolicyMode; fingerprint: string; matches: readonly Decision[]; requirements: readonly Decision[];
  approval: PolicyApproval; satisfiedRuleIds: readonly string[] };

const rank: Record<Effect, number> = { allow: 0, 'require-approval': 1, deny: 2 };

function warningDecision(outcome: PolicyOutcome): Decision {
  return outcome.matches.filter(item => !outcome.satisfiedRuleIds.includes(item.ruleId)).reduce((left, right) =>
    rank[right.effect] > rank[left.effect] ? right : left,
    { effect: 'allow', ruleId: outcome.decision.ruleId, reason: outcome.decision.reason } as Decision);
}

export function shouldWarn(outcome?: PolicyOutcome): boolean {
  return Boolean(outcome && outcome.mode === 'warn' && warningDecision(outcome).effect !== 'allow');
}

export function policyWarning(ctx: PolicyContext, outcome: PolicyOutcome) {
  const decision = outcome.mode === 'warn' ? warningDecision(outcome) : outcome.decision;
  return { gate: ctx.gate, ruleId: decision.ruleId, effect: decision.effect, reason: decision.reason };
}

export function policyDecisionRecord(ctx: PolicyContext & { taskId: string }, outcome: PolicyOutcome,
  id: string, at: string): Extract<import('../../agent/task/model.js').TaskRecord, { kind: 'policy_decision' }> {
  return { id, at, taskId: ctx.taskId, runId: ctx.runId, kind: 'policy_decision', gate: ctx.gate,
    ...outcome.decision, fingerprint: outcome.fingerprint, matches: [...outcome.matches],
    requirements: [...outcome.requirements], satisfiedRuleIds: [...outcome.satisfiedRuleIds], subject: outcome.approval.subject };
}


function gateDecision(ctx: PolicyContext, config: ResolvedReview['config']): Decision {
  if (ctx.gate === 'merge')
    return { effect: 'require-approval', ruleId: 'gate:merge', reason: '合并必须人工审批' };
  if (ctx.gate === 'edit')
    return config.gates.edit === 'approval'
      ? { effect: 'require-approval', ruleId: 'gate:edit', reason: '仓库策略要求改代码前审批' }
      : { effect: 'allow', ruleId: 'gate:edit', reason: '允许自动改代码' };
  if (ctx.gate === 'openPr')
    return config.gates.openPr === 'approval'
      ? { effect: 'require-approval', ruleId: 'gate:openPr', reason: '仓库策略要求提交 PR 前审批' }
      : { effect: 'allow', ruleId: 'gate:openPr', reason: '允许自动提交 PR' };
  return { effect: 'allow', ruleId: `gate:${ctx.gate}`, reason: '无额外门禁' };
}

export function intakePolicyContext(task: import('../../agent/task/model.js').Task): PolicyContext & { taskId: string } {
  return { gate: 'intake', repoKey: task.repoKey, taskId: task.id, iteration: task.iteration,
    policyVersion: task.mandate.policyVersion, authorization: { mandate: task.mandate, risk: 'low' } };
}

export function editPolicyContext(task: import('../../agent/task/model.js').Task,
  risk: 'low' | 'medium' | 'high' | 'unknown', policyVersion: string): PolicyContext & { taskId: string } {
  return { gate: 'edit', repoKey: task.repoKey, taskId: task.id, iteration: task.iteration,
    policyVersion, baseSha: task.baseRef, authorization: { mandate: task.mandate, risk } };
}

/** Only facts identifying the operation belong in the approval subject; Run leases and approvals do not. */
export function policyApproval(ctx: PolicyContext, fingerprint: string, ruleIds: string[]): PolicyApproval {
  const { approvals, runId, delivery, ...facts } = ctx;
  const deliveryFacts = delivery && { ...delivery, approvalValid: undefined };
  return { repoKey: ctx.repoKey, iteration: ctx.iteration ?? 1, policyVersion: ctx.policyVersion ?? '',
    fingerprint, gate: ctx.gate, ruleIds,
    subject: createHash('sha256').update(JSON.stringify({ ...facts, delivery: deliveryFacts }, (_key, value) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value)).digest('hex') };
}

export function authorizationFingerprint(policyVersion: string): string {
  return createHash('sha256').update(JSON.stringify([policyContractVersion, policyVersion])).digest('hex');
}

/** Internal authorization rules cannot be replaced by injected review hooks or disabled by review.mode. */
export function decide(ctx: PolicyContext, resolved: ResolvedReview | undefined,
  hooks: readonly PolicyHook[] | undefined = undefined, sink?: AuditSink): PolicyOutcome | undefined {
  resolved = resolved?.repositories?.[ctx.repoKey] ?? resolved;
  const audit = sink ?? resolved?.audit;
  const config = resolved?.config ?? reviewConfig.parse({ mode: 'off' });
  const fingerprint = resolved?.fingerprint ?? authorizationFingerprint(ctx.policyVersion ?? '');
  const matches: Decision[] = [];
  const effective: Decision[] = [];
  let failed = false;
  function evaluate(hook: PolicyHook, mandatory: boolean) {
    if (!hook.gates.includes(ctx.gate)) return;
    try {
      const result = hook.evaluate(ctx, config);
      const decisions = result ? Array.isArray(result) ? result : [result] : [];
      for (const value of decisions) {
        policyDecision.parse(value);
        matches.push(value);
        if (mandatory || config.mode === 'enforce') effective.push(value);
      }
    } catch (error) {
      const failure: Decision = { effect: 'deny', ruleId: hook.id,
        reason: `钩子执行失败：${error instanceof Error ? error.message : String(error)}` };
      matches.push(failure);
      effective.push(failure);
      failed = true;
    }
  }
  mandatoryHooks.forEach(hook => evaluate(hook, true));
  const hasMandatoryDecision = effective.some(item => item.effect !== 'allow');
  if (config.mode !== 'off') {
    (hooks ?? resolved?.hooks ?? builtinHooks).forEach(hook => evaluate(hook, false));
    const gate = gateDecision(ctx, config);
    matches.push(gate);
    if (config.mode === 'enforce') effective.push(gate);
  }
  if (!matches.length) return undefined;
  const binding = policyApproval(ctx, fingerprint, []);
  const satisfiedRuleIds = new Set<string>();
  for (const approval of ctx.approvals ?? []) {
    if (approval.repoKey === binding.repoKey && approval.iteration === binding.iteration &&
        approval.policyVersion === binding.policyVersion && approval.fingerprint === fingerprint &&
        approval.gate === ctx.gate && approval.subject === binding.subject &&
        (!approval.expiresAt || Date.parse(approval.expiresAt) > Date.now()))
      approval.ruleIds.forEach(id => satisfiedRuleIds.add(id));
  }
  const pending = effective.filter(item => item.effect !== 'require-approval' ||
    item.approvalKind === 'scope_change' || !satisfiedRuleIds.has(item.ruleId));
  const strictest = (values: readonly Decision[]) => values.reduce((left, right) =>
    rank[right.effect] > rank[left.effect] ? right : left,
    { effect: 'allow', ruleId: `gate:${ctx.gate}`, reason: '授权与策略检查通过' } as Decision);
  const enforced = failed || hasMandatoryDecision || config.mode === 'enforce';
  const decision = strictest(enforced ? pending : matches);
  const requirements = pending.filter(item => item.effect === 'require-approval');
  const approval = { ...binding, ruleIds: requirements.filter(item => item.approvalKind !== 'scope_change').map(item => item.ruleId) };
  audit?.({ at: new Date().toISOString(), gate: ctx.gate, repoKey: ctx.repoKey, taskId: ctx.taskId,
    runId: ctx.runId, ...decision, matches: matches.map(item => item.ruleId), requirements,
    satisfiedRuleIds: [...satisfiedRuleIds], fingerprint, bundle: config.bundle, mode: config.mode,
    files: ctx.paths?.length, hasDiff: Boolean(ctx.diff) });
  return { decision, enforced, mode: config.mode, fingerprint, matches, requirements, approval,
    satisfiedRuleIds: [...satisfiedRuleIds] };
}
