import type { SqliteStore } from '../storage/sqlite/store.js';

export type TaskResolutions = { day: number; count: number }[];

export function readTaskResolutions(store: SqliteStore, range: readonly string[]): TaskResolutions {
  if (range.length !== 2) return [];
  // shortcut: legacy tasks without transitions use their last update; backfill completion dates if exact historical reporting is needed.
  return store.db.prepare(`WITH resolved AS (
    SELECT COALESCE((SELECT min(change.at) FROM task_record change
      WHERE change.task_id=t.id AND change.kind='state_change'
      AND json_extract(change.payload_json,'$.to') IN ('submitted','closed','merged','released')
      AND change.at>=COALESCE((SELECT max(reopen.at) FROM task_record reopen
        WHERE reopen.task_id=t.id AND reopen.kind='manual_reopen'),t.created_at)),t.updated_at) AS resolved_at
    FROM task t WHERE t.state IN ('submitted','closed','merged','released')
  ) SELECT CAST((unixepoch(resolved_at)-unixepoch(?))/86400 AS INTEGER)+1 AS day, count(*) AS count
    FROM resolved WHERE resolved_at>=? AND resolved_at<? GROUP BY day ORDER BY day`)
    .all(range[0]!, ...range).map(row => ({ day: Number(row.day), count: Number(row.count) }));
}
