import type { SqliteStore } from '../storage/sqlite/store.js';

export type WorkerUsage = { kind: string; credits: number | null; totalRuns: number; reportedRuns: number; daily: { day: number; credits: number | null }[] };

export function readWorkerUsage(store: SqliteStore, kinds: readonly string[], range: readonly string[]): WorkerUsage[] {
  if (!kinds.length) return [];
  const runDate = "COALESCE(json_extract(r.payload_json,'$.startedAt'),r.created_at)";
  const taskDate = "COALESCE((SELECT max(feedback.at) FROM task_record feedback WHERE feedback.task_id=t.id AND feedback.kind='manual_reopen'),t.created_at)";
  const dateFilter = range.length ? ` AND ${taskDate}>=? AND ${taskDate}<? AND ${runDate}>=? AND ${runDate}<?` : '';
  const daily = store.db.prepare(`SELECT r.agent_kind AS kind,
    CAST((unixepoch(${runDate})-unixepoch(?))/86400 AS INTEGER)+1 AS day,
    COUNT(*) AS totalRuns,
    COUNT(CASE WHEN json_extract(r.usage,'$.kind')='credits' THEN 1 END) AS reportedRuns,
    SUM(CASE WHEN json_extract(r.usage,'$.kind')='credits' THEN json_extract(r.usage,'$.credits') END) AS credits
    FROM run r JOIN task t ON t.id=r.task_id WHERE r.agent_kind IS NOT NULL${dateFilter}
    GROUP BY r.agent_kind,day ORDER BY r.agent_kind,day`).all(range[0] ?? '1970-01-01T00:00:00.000Z', ...range, ...range);
  const grouped = new Map<string, WorkerUsage>();
  for (const row of daily) {
    const kind = String(row.kind);
    const worker: WorkerUsage = grouped.get(kind) ?? { kind, credits: null, totalRuns: 0, reportedRuns: 0, daily: [] };
    const credits = row.credits == null ? null : Number(row.credits);
    if (credits !== null) worker.credits = (worker.credits ?? 0) + credits;
    worker.totalRuns += Number(row.totalRuns);
    worker.reportedRuns += Number(row.reportedRuns);
    worker.daily.push({ day: Number(row.day), credits });
    grouped.set(kind, worker);
  }
  return [...new Set(kinds)].map(kind => grouped.get(kind) ?? { kind, credits: 0, totalRuns: 0, reportedRuns: 0, daily: [] });
}
