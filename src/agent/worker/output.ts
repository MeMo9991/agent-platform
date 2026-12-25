import { z } from 'zod';
import { investigationVerdict, functionalVerificationEvidence, reviewEvidence, type Run } from './model.js';

const text = z.string().trim().min(1).refine(value => Buffer.byteLength(value, 'utf8') <= 8192,
  'Worker text exceeds 8 KiB');
export const workerOutcome = z.discriminatedUnion('kind', [
  z.strictObject({ version: z.literal(1), kind: z.literal('needs_input'), prompt: text }),
  z.strictObject({ version: z.literal(1), kind: z.literal('completed'), report: z.unknown() }),
  z.strictObject({ version: z.literal(1), kind: z.literal('failed'), reason: text }),
]);
export type WorkerOutcome = z.infer<typeof workerOutcome>;
export const workerReport = z.strictObject({ summary: text,
  evidence: z.array(text).optional(), decisions: z.array(text).optional(),
  assumptions: z.array(text).optional(), proposedChanges: z.array(text).optional() });
export const investigationReport = workerReport.extend({ verdict: investigationVerdict });
export type OutputContext = { stage: Run['stage']; protocol?: 1 };
export type WorkerOutputAdapter = (raw: string, context: OutputContext) => unknown;

export function renderWorkerReport(outcome: WorkerOutcome): string {
  if (outcome.kind === 'needs_input') return outcome.prompt;
  if (outcome.kind === 'failed') return outcome.reason;
  const report = workerReport.extend({ verdict: investigationVerdict.optional() }).parse(outcome.report);
  const sections: [string, string[] | undefined][] = [
    ['代码证据', report.evidence], ['已确认决定', report.decisions],
    ['待验证假设', report.assumptions], ['修改说明', report.proposedChanges],
  ];
  return [report.summary, ...sections.filter(([, values]) => values?.length)
    .map(([label, values]) => `${label}\n${values!.map(value => `- ${value}`).join('\n')}`)].join('\n\n');
}

function jsonCandidate(raw: string): unknown {
  try { return JSON.parse(raw.trim()); } catch { /* Inspect supported wrappers. */ }
  const lines = raw.trim().split(/\r?\n/);
  const blocks: { body: string; end: number }[] = [];
  let fence: { marker: string; language: string; start: number } | undefined;
  let outsideObjects = 0;
  for (const [index, line] of lines.entries()) {
    if (fence) {
      const closing = /^(`{3,})[ \t]*$/.exec(line);
      if (closing && closing[1]!.length >= fence.marker.length) {
        if (!fence.language || fence.language === 'json')
          blocks.push({ body: lines.slice(fence.start + 1, index).join('\n'), end: index });
        fence = undefined;
      }
    } else {
      const opening = /^(`{3,})([^`]*)$/.exec(line);
      if (opening) fence = { marker: opening[1]!, language: opening[2]!.trim().toLowerCase(), start: index };
      else if (line.startsWith('{')) outsideObjects++;
    }
  }
  if (fence) return undefined;
  const finalObjects = outsideObjects + blocks.reduce((count, block) => count +
    block.body.split('\n').filter(line => line.startsWith('{')).length, 0);
  if (finalObjects > 1)
    throw new Error('Worker output has multiple final JSON objects');
  if (blocks.length > 1) throw new Error('Worker output has multiple JSON result blocks');
  const candidates = [lines.at(-1)!];
  const last = blocks.at(-1);
  if (last && !lines.slice(last.end + 1).join('\n').trim()) candidates.push(last.body);
  for (const candidate of candidates) {
    try { return JSON.parse(candidate); } catch { /* Try the next supported JSON wrapper. */ }
  }
  return undefined;
}

function grillingPrompt(raw: string): string | undefined {
  const lines = raw.split(/\r?\n/);
  let fence: string | undefined;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!.trim();
    const marker = line.match(/^(`{3,}|~{3,})/)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = undefined;
      continue;
    }
    if (!fence && /^❓\s*(?:\*\*)?Q[1-9]\d*(?:\*\*)?\s*[-—:：]/.test(line))
      return lines.slice(index).join('\n');
  }
  return undefined;
}

export function validateWorkerOutcome(value: unknown, stage: Run['stage'], legacy = false): WorkerOutcome {
  const outcome = workerOutcome.parse(value);
  if (outcome.kind === 'needs_input' && !['investigate', 'develop'].includes(stage))
    throw new Error(`Worker questions are unsupported in stage ${stage}`);
  if (outcome.kind === 'completed') {
    const schema = stage === 'review' ? reviewEvidence : stage === 'functional_verify'
      ? functionalVerificationEvidence : stage === 'investigate' && !legacy ? investigationReport : workerReport;
    return { ...outcome, report: schema.parse(outcome.report) };
  }
  return outcome;
}

export function parseWorkerOutput(raw: string, context: OutputContext,
  adapter?: WorkerOutputAdapter): { outcome: WorkerOutcome; format: 'v1' | 'adapter' | 'legacy' } {
  if (!raw.trim() || Buffer.byteLength(raw, 'utf8') > 65_536)
    throw new Error('Worker output is empty or exceeds 64 KiB');
  const value = jsonCandidate(raw);
  if (value && typeof value === 'object' && ('version' in value || 'kind' in value && value.kind !== 'question'))
    return { outcome: validateWorkerOutcome(value, context.stage), format: 'v1' };
  if (adapter) return { outcome: validateWorkerOutcome(adapter(raw, context), context.stage), format: 'adapter' };
  if (context.protocol === 1) throw new Error('Worker output does not satisfy protocol v1');
  // shortcut: only Runs without a pinned protocol accept historic free-text conclusions.
  if (value && typeof value === 'object' && 'kind' in value && value.kind === 'question') {
    const question = z.strictObject({ kind: z.literal('question'), prompt: text }).parse(value);
    return { outcome: validateWorkerOutcome({ version: 1, kind: 'needs_input', prompt: question.prompt }, context.stage), format: 'legacy' };
  }
  const prompt = grillingPrompt(raw);
  if (prompt) return { outcome: validateWorkerOutcome({ version: 1, kind: 'needs_input', prompt }, context.stage), format: 'legacy' };
  const report = context.stage === 'review' ? parseReviewOutput(raw)
    : context.stage === 'functional_verify' ? value : { summary: raw.trim() };
  return { outcome: validateWorkerOutcome({ version: 1, kind: 'completed', report }, context.stage, true), format: 'legacy' };
}

export function parseReviewOutput(summary: string): z.infer<typeof reviewEvidence> {
  try { return reviewEvidence.parse(JSON.parse(summary)); }
  catch { /* Qoder may wrap its structured result in one JSON code block. */ }
  const lines = summary.split(/\r?\n/);
  const fences = lines.flatMap((line, index) => line.startsWith('```') ? [index] : []);
  if (!fences.length) {
    const starts = lines.flatMap((line, index) => line.startsWith('{') ? [index] : []);
    if (starts.length !== 1) throw new Error('Review result has no unique final JSON object');
    return reviewEvidence.parse(JSON.parse(lines.slice(starts[0]!).join('\n')));
  }
  if (fences.length !== 2 || !/^```json[ \t]*$/.test(lines[fences[0]!]!) ||
      !/^```[ \t]*$/.test(lines[fences[1]!]!) || fences[1]! <= fences[0]! + 1)
    throw new Error('Review result has no unique JSON code block');
  return reviewEvidence.parse(JSON.parse(lines.slice(fences[0]! + 1, fences[1]!).join('\n')));
}
