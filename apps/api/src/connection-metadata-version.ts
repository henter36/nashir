import type { PgQueryable } from "./audit/audit-repository.js";

// Intentionally local per transaction; a missing/foreign/stale intent must
// never permit an UPDATE or DELETE, including from pre-version binaries.
export async function authorizeMetadataVersionWrite(
  db: PgQueryable,
  table: "data_sources" | "channel_connections",
  operation: "UPDATE" | "DELETE",
  workspaceId: string,
  id: string,
  expectedVersion: number
): Promise<void> {
  await db.query(
    "SELECT set_config('nashir.metadata_write_intent', jsonb_build_array($1::text,$2::text,$3::text,$4::text,$5::integer)::text, true)",
    [table, operation, workspaceId, id, expectedVersion]
  );
}

// Refuse local metadata registration before the version migration and its
// actual column/trigger protections are ready. No automatic migration here.
export async function assertMetadataVersionSchema(
  db: PgQueryable
): Promise<void> {
  try {
    const { rows } = await db.query<{ ready: boolean }>(`
      SELECT EXISTS (
        SELECT 1 FROM schema_migrations
        WHERE filename = '20260612000006_connection_metadata_versions.sql'
      ) AND (
        SELECT count(*) = 2
        FROM (VALUES ('data_sources','guard_data_sources_version'),
                     ('channel_connections','guard_channel_connections_version')) AS required(table_name, trigger_name)
        JOIN pg_class c ON c.oid = to_regclass(required.table_name)
        JOIN pg_attribute a ON a.attrelid=c.oid AND a.attname='version'
          AND a.atttypid='integer'::regtype AND a.attnotnull AND NOT a.atthasdef AND NOT a.attisdropped
        JOIN pg_trigger t ON t.tgrelid=c.oid AND t.tgname=required.trigger_name
          AND t.tgenabled IN ('O','A') AND t.tgtype=31
          AND t.tgfoid=to_regprocedure('enforce_connection_metadata_version()')
      ) AS ready
    `);
    if (rows[0]?.ready === true) return;
  } catch {
    // Deliberately avoid exposing database details during the startup check.
  }
  throw new Error(
    "Connection metadata version migration required before local API startup."
  );
}
