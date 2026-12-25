import type { DatabaseSync } from 'node:sqlite';

export function migratePrSubmissionStates(db: DatabaseSync): void {
  const trigger = db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='task_version_update'").get();
  if (typeof trigger?.sql !== 'string') throw new Error('Task version trigger is missing');
  // The enclosing migration transaction preserves version bindings for already queued work.
  db.exec('DROP TRIGGER task_version_update');
  for (const row of db.prepare("SELECT id,iteration,repo_key,base_ref FROM task WHERE state='ready_to_merge'").all()) {
    const latest = db.prepare(`SELECT commit_sha FROM run WHERE task_id=? AND iteration=?
      ORDER BY created_at DESC,rowid DESC LIMIT 1`).get(row.id!, row.iteration!);
    const review = db.prepare(`SELECT json_extract(payload_json,'$.subjectSha') AS sha FROM task_record
      WHERE task_id=? AND kind='review' ORDER BY at DESC,rowid DESC LIMIT 1`).get(row.id!);
    const sourceSha = latest?.commit_sha ?? review?.sha ?? row.base_ref;
    const effect = db.prepare(`SELECT status,payload_json FROM task_record
      WHERE task_id=? AND kind='effect' AND json_extract(payload_json,'$.action')='open_pr'
      AND rowid>COALESCE((SELECT max(rowid) FROM task_record WHERE task_id=? AND kind='manual_reopen'
        AND json_extract(payload_json,'$.previousState')<>'paused'),0)
      ORDER BY at DESC,id DESC LIMIT 1`).get(row.id!, row.id!);
    const value = effect && JSON.parse(String(effect.payload_json));
    const sameSource = sourceSha && value?.request?.sourceSha === sourceSha && value.request.repoKey === row.repo_key;
    const approved = db.prepare(`SELECT 1 FROM task_record request WHERE task_id=? AND kind='approval_request'
      AND status='approved' AND json_extract(payload_json,'$.request.kind')='action'
      AND json_extract(payload_json,'$.request.action')='open_pr'
      AND json_extract(payload_json,'$.request.sourceSha')=?
      AND rowid>COALESCE((SELECT max(rowid) FROM task_record WHERE task_id=? AND kind='manual_reopen'
        AND json_extract(payload_json,'$.previousState')<>'paused'),0)
      AND COALESCE(json_extract(payload_json,'$.request.iteration'),?)=? LIMIT 1`)
      .get(row.id!, sourceSha ?? null, row.id!, row.iteration!, row.iteration!);
    const submitted = sameSource && effect?.status === 'done' && value.receipt?.changeId &&
      value.receipt.observedSourceSha === sourceSha && value.receipt.observedTargetSha === value.request.targetSha;
    const state = submitted ? 'submitted'
      : (sameSource && ['pending', 'uncertain'].includes(String(effect?.status))) || approved ? 'submitting_pr' : 'waiting_human';
    db.prepare("UPDATE task SET state=?,payload_json=json_set(payload_json,'$.state',?) WHERE id=?")
      .run(state, state, row.id!);
  }
  db.exec(trigger.sql);
}
