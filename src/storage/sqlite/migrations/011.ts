export const migration11 = `
CREATE INDEX IF NOT EXISTS task_record_open_dispatch ON task_record(json_extract(payload_json,'$.dispatch.status'))
WHERE kind='effect' AND status IN ('pending','uncertain') AND json_extract(payload_json,'$.action')='open_pr'
  AND json_extract(payload_json,'$.dispatch.status') IS NOT NULL;
`;
