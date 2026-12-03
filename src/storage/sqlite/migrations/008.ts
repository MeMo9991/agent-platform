export const migration8 = `
CREATE TABLE kernel_inbox (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL, idempotency_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL, payload_json TEXT NOT NULL
);
CREATE INDEX kernel_inbox_status ON kernel_inbox(status);
CREATE INDEX kernel_inbox_task ON kernel_inbox(task_id);
`;
