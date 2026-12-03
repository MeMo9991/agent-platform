export const migration13 = `
CREATE TABLE task_stop_work (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL, idempotency_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL, payload_json TEXT NOT NULL
);
CREATE INDEX task_stop_work_status ON task_stop_work(status);
CREATE INDEX task_stop_work_task ON task_stop_work(task_id);

INSERT INTO task_stop_work(id,task_id,idempotency_key,status,payload_json)
SELECT id,task_id,idempotency_key,status,payload_json FROM kernel_inbox WHERE kind='task_stop' ORDER BY rowid;
DELETE FROM kernel_inbox WHERE kind='task_stop';

CREATE TABLE delivery_dispatch (
  record_id TEXT PRIMARY KEY REFERENCES task_record(id),
  kind TEXT NOT NULL CHECK(kind IN ('open_pr','external_approval')),
  status TEXT NOT NULL CHECK(status IN ('queued','running')),
  payload_json TEXT NOT NULL
);
CREATE INDEX delivery_dispatch_claim ON delivery_dispatch(kind,status);

INSERT INTO delivery_dispatch(record_id,kind,status,payload_json)
SELECT id,'open_pr',json_extract(payload_json,'$.dispatch.status'),json_extract(payload_json,'$.dispatch')
FROM task_record WHERE kind='effect' AND status IN ('pending','uncertain')
  AND json_extract(payload_json,'$.action')='open_pr'
  AND json_extract(payload_json,'$.dispatch.status') IN ('queued','running') ORDER BY rowid;
INSERT INTO delivery_dispatch(record_id,kind,status,payload_json)
SELECT id,'external_approval','running','{}' FROM task_record
WHERE kind='external_approval' AND status='pending' ORDER BY rowid;
UPDATE task_record SET payload_json=json_remove(payload_json,'$.dispatch')
WHERE kind='effect' AND json_type(payload_json,'$.dispatch') IS NOT NULL;
DROP INDEX IF EXISTS task_record_open_dispatch;
`;
