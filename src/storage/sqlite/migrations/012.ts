export const migration12 = `
CREATE TABLE IF NOT EXISTS delivery_work (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL, operation TEXT NOT NULL, expected_version INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('queued','running','done','failed')),
  result TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS delivery_work_active ON delivery_work(task_id, operation)
  WHERE status IN ('queued','running');
CREATE INDEX IF NOT EXISTS delivery_work_status ON delivery_work(status);
CREATE INDEX IF NOT EXISTS delivery_work_task ON delivery_work(task_id);

INSERT OR IGNORE INTO kernel_inbox(id, task_id, idempotency_key, status, payload_json, kind)
SELECT work_id, task_id, work_id, 'pending',
  json_object('event', json_object('id',work_id,'kind',work_kind,'source','legacy','schemaVersion',1,
    'receivedAt',NULL,'idempotencyKey',work_id,
    'payload',json_object('commandId',id,'confirmed',json(CASE WHEN status='stop_confirmed' THEN 'true' ELSE 'false' END))),
    'status','pending'), work_kind
FROM (
  SELECT id, task_id, status,
    CASE WHEN status='pending' THEN 'stop-request:' ELSE 'stop-result:' END || id AS work_id,
    CASE WHEN status='pending' THEN 'task_stop_request' ELSE 'task_stop_result' END AS work_kind
  FROM kernel_inbox WHERE kind='task_stop' AND status IN ('pending','stop_confirmed','stop_unconfirmed')
);
`;
