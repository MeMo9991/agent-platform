export const migration15 = `
CREATE TABLE IF NOT EXISTS worker_output (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES run(id) ON DELETE CASCADE,
  payload_json TEXT NOT NULL
);
`;
