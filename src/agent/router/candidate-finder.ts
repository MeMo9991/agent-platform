import type { SourceFact } from '../../event/model.js';
import type { RouteDecision, TaskCandidateFinder } from './model.js';

export type CandidateRow = { id: string; title: string; eventId: string | null;
  eventTitle: string | null; eventBody: string | null; titleLength: number; scopeLength: number;
  eventTitleLength: number | null; eventBodyLength: number | null };

function pairs(value: string): Set<string> {
  const clean = Array.from(value.slice(0, 2048).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ''));
  return new Set(Array.from({ length: Math.max(clean.length - 1, 0) }, (_, index) => clean[index]! + clean[index + 1]!));
}

function similarity(left: Set<string>, right: Set<string>): { score: number; shared: number } {
  if (!left.size || !right.size) return { score: 0, shared: 0 };
  let shared = 0;
  for (const pair of left) if (right.has(pair)) shared++;
  return { score: 2 * shared / (left.size + right.size), shared };
}

export function createTaskCandidateFinder(store: { candidateRows(repoKey: string, excludedTaskId: string,
  limit: number): CandidateRow[] }): TaskCandidateFinder {
  return { find(event: SourceFact, repoKey: string, excludedTaskId = '') {
    const rows = store.candidateRows(repoKey, excludedTaskId, 501);
    const title = pairs(event.title);
    const body = pairs(event.body);
    const matches = rows.slice(0, 500).flatMap(row => {
      const oldTitle = pairs(row.eventTitle ?? row.title);
      const oldBody = pairs(row.eventBody ?? '');
      const titleMatch = similarity(title, oldTitle);
      const bodyMatch = similarity(body, oldBody);
      const titleHit = titleMatch.score >= 0.45 && titleMatch.shared > 0 &&
        titleMatch.shared >= Math.min(3, title.size, oldTitle.size);
      const bodyHit = bodyMatch.score >= 0.4 && bodyMatch.shared > 0 &&
        bodyMatch.shared >= Math.min(5, body.size, oldBody.size);
      const field = titleHit && (!bodyHit || titleMatch.score >= bodyMatch.score) ? 'title'
        : bodyHit ? 'body' : undefined;
      if (!field) return [];
      const match = field === 'title' ? titleMatch : bodyMatch;
      return [{ taskId: row.id, evidence: [{ kind: 'text_similarity',
        sourceRef: row.eventId ?? row.id,
        details: `${field} Dice score ${match.score.toFixed(3)}; ${match.shared} shared character pairs` }],
        score: match.score }];
    }).sort((left, right) => right.score - left.score || left.taskId.localeCompare(right.taskId));
    const byTask = new Map<string, Extract<RouteDecision, { kind: 'needs_human' }>['candidates'][number]>();
    for (const { taskId, evidence } of matches) {
      const prior = byTask.get(taskId);
      if (prior) prior.evidence.push(...evidence);
      else byTask.set(taskId, { taskId, evidence });
    }
    const candidates = [...byTask.values()].slice(0, 5);
    return { candidates, complete: rows.length <= 500 && (rows.length === 0 || title.size >= 3 || body.size >= 5) &&
      event.title.length <= 2048 &&
      event.body.length <= 2048 && rows.every(row => row.titleLength <= 2048 && row.scopeLength <= 2048 &&
      row.eventTitle !== null && row.eventBody !== null &&
      (pairs(row.eventTitle).size >= 3 || pairs(row.eventBody).size >= 5) &&
      row.eventTitleLength !== null && row.eventTitleLength <= 2048 &&
      row.eventBodyLength !== null && row.eventBodyLength <= 2048) };
  } };
}
