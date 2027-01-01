-- Existing metadata may already have changed. Give every pre-migration row a
-- conservative revision 2, so a historical create receipt tagged version 1
-- cannot authorize a stale mutation. New writes must explicitly supply 1:
-- legacy INSERT statements without version must fail after migration.
ALTER TABLE data_sources ADD COLUMN version integer NOT NULL DEFAULT 2 CHECK (version > 0);
ALTER TABLE data_sources ALTER COLUMN version DROP DEFAULT;
ALTER TABLE channel_connections ADD COLUMN version integer NOT NULL DEFAULT 2 CHECK (version > 0);
ALTER TABLE channel_connections ALTER COLUMN version DROP DEFAULT;

-- Guard old and accidental writers at the database boundary. The intent
-- is transaction-local, exact to table/operation/workspace/id/old version,
-- and is set only after the authenticated repository checks the caller's
-- observed version under a row lock. This is a write-protocol guard, not
-- a substitute for application authorization or DB-role isolation.
CREATE OR REPLACE FUNCTION enforce_connection_metadata_version()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  intended jsonb;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.version IS DISTINCT FROM 1 THEN
      RAISE EXCEPTION 'Metadata insert requires explicit initial version' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  intended := NULLIF(current_setting('nashir.metadata_write_intent', true), '')::jsonb;
  IF intended IS DISTINCT FROM jsonb_build_array(TG_TABLE_NAME, TG_OP, OLD.workspace_id, OLD.id, OLD.version) THEN
    RAISE EXCEPTION 'Metadata write requires exact version intent' USING ERRCODE = '23514';
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;

  IF NEW.workspace_id IS DISTINCT FROM OLD.workspace_id
    OR NEW.id IS DISTINCT FROM OLD.id
    OR NEW.version::bigint IS DISTINCT FROM OLD.version::bigint + 1 THEN
    RAISE EXCEPTION 'Metadata update requires immutable identity and next version' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER guard_data_sources_version
BEFORE INSERT OR UPDATE OR DELETE ON data_sources
FOR EACH ROW EXECUTE FUNCTION enforce_connection_metadata_version();

CREATE TRIGGER guard_channel_connections_version
BEFORE INSERT OR UPDATE OR DELETE ON channel_connections
FOR EACH ROW EXECUTE FUNCTION enforce_connection_metadata_version();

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
