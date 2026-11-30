export const migration14 = `
ALTER TABLE delivery_work ADD COLUMN effect_id TEXT;

UPDATE delivery_work SET status='failed', result='failed'
WHERE operation IN ('open_reconcile','merge_observe') AND status IN ('queued','running')
  AND NOT EXISTS (
    SELECT 1 FROM kernel_inbox WHERE kind='delivery_work_result' AND status='pending'
      AND json_extract(payload_json,'$.event.payload.workId')=delivery_work.id
  );
`;
