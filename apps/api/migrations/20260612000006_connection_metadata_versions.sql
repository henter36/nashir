-- Existing metadata may already have changed. Give every pre-migration row a
-- conservative revision 2, so a historical create receipt tagged version 1
-- cannot authorize a stale mutation. New rows begin at version 1.
ALTER TABLE data_sources ADD COLUMN version integer NOT NULL DEFAULT 2 CHECK (version > 0);
ALTER TABLE data_sources ALTER COLUMN version SET DEFAULT 1;
ALTER TABLE channel_connections ADD COLUMN version integer NOT NULL DEFAULT 2 CHECK (version > 0);
ALTER TABLE channel_connections ALTER COLUMN version SET DEFAULT 1;

-- Preserve the original receipt and its expiry; append only the conservative
-- initial version to completed historical DataSource create receipts.
UPDATE idempotency_records
SET response_body = jsonb_set(response_body, '{data,version}', '1'::jsonb)
WHERE operation_name = 'data_source.create'
  AND status = 'completed' AND response_status_code = 201
  AND jsonb_typeof(response_body->'data') = 'object'
  AND NOT (response_body->'data' ? 'version')
  AND response_body->'data'->>'id' = resource_id
  AND response_body->'data'->>'workspaceId' = workspace_id;
