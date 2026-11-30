export const migration9 = `
ALTER TABLE kernel_inbox ADD COLUMN kind TEXT NOT NULL DEFAULT 'pause';
CREATE INDEX kernel_inbox_kind_status ON kernel_inbox(kind,status);
INSERT INTO kernel_inbox(id,task_id,idempotency_key,status,payload_json,kind)
SELECT 'source:' || id, '', lower(hex(randomblob(16))), 'pending',
  json_object('id','source:' || id,'input',json_object('kind','source_event','eventId',id),'status','pending'),
  'source_event'
FROM source_event WHERE status IN ('pending','routing') ORDER BY received_at,id;
`;
