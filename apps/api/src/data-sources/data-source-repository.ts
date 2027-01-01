import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { components } from "../../../../src/generated/creator-studio-openapi-types/index.js";
import {
  AuditRepository,
  type PgQueryable,
  type PgTransactionProvider
} from "../audit/audit-repository.js";
import {
  assertMetadataVersionSchema,
  authorizeMetadataVersionWrite
} from "../connection-metadata-version.js";
import { IdempotencyRepository } from "../idempotency/idempotency-repository.js";
import type { JsonValue } from "../idempotency/idempotency-types.js";

type Source = components["schemas"]["DataSource"];
type Response = components["schemas"]["DataSourceResponse"];
type ListResponse = components["schemas"]["DataSourceListResponse"];
interface Row {
  id: string;
  workspace_id: string;
  type: string;
  provider: string;
  display_name: string;
  connection_status: Source["connectionStatus"];
  last_sync_status: string | null;
  created_at: Date;
  updated_at: Date;
  version: number;
  cursor_timestamp?: string;
}
function project(row: Row): Source {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    type: row.type,
    provider: row.provider,
    displayName: row.display_name,
    connectionStatus: row.connection_status,
    lastSyncStatus: row.last_sync_status,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    version: row.version
  };
}
const text = z
  .string()
  .min(1)
  .refine(
    (value) =>
      value.trim().length > 0 &&
      !value.includes("\u0000") &&
      Buffer.from(value, "utf8").toString("utf8") === value
  );
const createSchema = z
  .object({
    type: text,
    provider: text,
    displayName: text
  })
  .strict();
const updateSchema = z.object({ displayName: text.optional() }).strict();
const cursorSchema = z
  .object({
    timestamp: z
      .string()
      .datetime({ precision: 6 })
      .refine(
        (value) =>
          !value.startsWith("0000") && Number.isFinite(Date.parse(value))
      ),
    id: text
  })
  .strict();
const listSchema = z
  .object({
    limit: z.number().int().min(1).max(100).default(25),
    cursor: z.string().min(1).max(2048).optional()
  })
  .strict();

function parseCursor(input: string) {
  try {
    const decoded = Buffer.from(input, "base64url");
    if (decoded.toString("base64url") !== input) return null;
    return cursorSchema.parse(JSON.parse(decoded.toString("utf8")));
  } catch {
    return null;
  }
}

interface Actor {
  workspaceId: string;
  actorId: string;
  correlationId?: string;
}
type CreateParams = Actor & { idempotencyKey: string; body: unknown };
type UpdateParams = Actor & {
  id: string;
  body: unknown;
  expectedVersion: number;
};
type RemoveParams = Actor & { id: string; expectedVersion: number };
type Result =
  | { outcome: "ok"; response: Response }
  | {
      outcome: "invalid_input" | "not_found" | "conflict" | "version_conflict";
    };

function validActor(actor: Actor) {
  return (
    text.safeParse(actor.workspaceId).success &&
    text.safeParse(actor.actorId).success
  );
}
function validVersion(version: number) {
  return Number.isInteger(version) && version >= 1 && version <= 2147483647;
}
function auditState(row: Source) {
  // Record lifecycle and identity, not user-provided free text.
  return {
    id: row.id,
    connectionStatus: row.connectionStatus,
    lastSyncStatus: row.lastSyncStatus,
    version: row.version
  };
}

export class DataSourceRepository {
  private readonly audit: AuditRepository;
  constructor(private readonly db: PgQueryable & PgTransactionProvider) {
    this.audit = new AuditRepository(db);
  }

  async assertReady(): Promise<void> {
    await assertMetadataVersionSchema(this.db);
  }

  async get(workspaceId: string, id: string): Promise<Response | null> {
    const result = await this.db.query<Row>(
      "SELECT * FROM data_sources WHERE workspace_id=$1 AND id=$2",
      [workspaceId, id]
    );
    return result.rows[0] ? { data: project(result.rows[0]) } : null;
  }

  async list(
    workspaceId: string,
    query: unknown
  ): Promise<ListResponse | null> {
    const parsed = listSchema.safeParse(query);
    if (!parsed.success) return null;
    const { limit, cursor } = parsed.data;
    const point = cursor ? parseCursor(cursor) : null;
    if (cursor && !point) return null;
    // Immutable creation order prevents a rename from moving an unseen row
    // across the cursor. Keep original database microseconds.
    const result = await this.db.query<Row>(
      `SELECT *, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_timestamp
       FROM data_sources WHERE workspace_id=$1
       ${point ? "AND (created_at,id) < ($3::timestamptz,$4)" : ""}
       ORDER BY created_at DESC, id DESC LIMIT $2`,
      point
        ? [workspaceId, limit + 1, point.timestamp, point.id]
        : [workspaceId, limit + 1]
    );
    const rows = result.rows.slice(0, limit);
    const hasMore = result.rows.length > limit;
    const last = rows.at(-1);
    const nextCursor =
      hasMore && last
        ? Buffer.from(
            JSON.stringify({ timestamp: last.cursor_timestamp, id: last.id })
          ).toString("base64url")
        : null;
    return {
      data: rows.map(project),
      meta: { count: rows.length, hasMore, nextCursor }
    };
  }

  // Current membership and required permission are checked before any replay.
  async create(params: CreateParams): Promise<Result> {
    const input = createSchema.safeParse(params.body);
    const key = params.idempotencyKey.trim();
    if (
      !input.success ||
      !validActor(params) ||
      key.length < 8 ||
      key.length > 255 ||
      !text.safeParse(key).success
    )
      return { outcome: "invalid_input" };
    const scope = {
      workspaceId: params.workspaceId,
      actorId: params.actorId,
      operationName: "data_source.create",
      idempotencyKey: key
    };
    const fingerprint = createHash("sha256")
      .update(JSON.stringify(input.data))
      .digest("hex");
    return this.audit.withTransaction(async (db) => {
      const idempotency = new IdempotencyRepository(db);
      const reserved = await idempotency.reserveIdempotencyRecord({
        ...scope,
        requestFingerprint: fingerprint,
        expiresAt: new Date(Date.now() + 86_400_000).toISOString()
      });
      if (reserved.status === "existing") {
        const record = reserved.record;
        if (
          record.requestFingerprint !== fingerprint ||
          record.status !== "completed" ||
          record.responseStatusCode !== 201 ||
          !record.resourceId ||
          !record.responseBody
        )
          return { outcome: "conflict" };
        const original = record.responseBody as unknown as Response;
        if (
          original.data?.id !== record.resourceId ||
          original.data.workspaceId !== params.workspaceId ||
          (Object.hasOwn(original.data, "version") &&
            !validVersion(original.data.version))
        )
          throw new Error("Data source replay reference mismatch");
        // A genuine legacy receipt has only the historical create snapshot.
        // Its initial version is 1; migrated rows start at 2. Do not read
        // the current row or manufacture a current version for old metadata.
        const response = Object.hasOwn(original.data, "version")
          ? original
          : { data: { ...original.data, version: 1 } };
        return { outcome: "ok", response };
      }
      const created = await db.query<Row>(
        "INSERT INTO data_sources (id,workspace_id,type,provider,display_name,version) VALUES ($1,$2,$3,$4,$5,1) RETURNING *",
        [
          randomUUID(),
          params.workspaceId,
          input.data.type,
          input.data.provider,
          input.data.displayName
        ]
      );
      const data = project(created.rows[0]);
      await this.recordAudit(
        db,
        params,
        "created",
        data.id,
        null,
        auditState(data)
      );
      const response = { data };
      if (
        !(await idempotency.markIdempotencyRecordCompleted({
          ...scope,
          responseStatusCode: 201,
          resourceId: data.id,
          responseBody: response as unknown as JsonValue
        }))
      )
        throw new Error("Data source replay record was not completed");
      return { outcome: "ok", response };
    });
  }

  async update(params: UpdateParams): Promise<Result> {
    const input = updateSchema.safeParse(params.body);
    if (
      !input.success ||
      !validActor(params) ||
      !text.safeParse(params.id).success ||
      !validVersion(params.expectedVersion)
    )
      return { outcome: "invalid_input" };
    // The existing trigger uses transaction-start now(). If another writer
    // committed a later timestamp while this transaction waited, begin afresh.
    for (let attempt = 0; attempt < 3; attempt++) {
      const result = await this.updateOnce(params, input.data.displayName);
      if (result.outcome !== "retry") return result;
    }
    return { outcome: "conflict" };
  }

  private async updateOnce(
    params: UpdateParams,
    displayName: string | undefined
  ): Promise<Result | { outcome: "retry" }> {
    return this.audit.withTransaction(async (db) => {
      const selected = await db.query<Row>(
        "SELECT * FROM data_sources WHERE workspace_id=$1 AND id=$2 FOR UPDATE",
        [params.workspaceId, params.id]
      );
      const current = selected.rows[0];
      if (!current) return { outcome: "not_found" };
      if (current.version !== params.expectedVersion)
        return { outcome: "version_conflict" };
      // Empty PATCH is allowed by the contract; do not advance updated_at on a no-op.
      const changed =
        displayName !== undefined && displayName !== current.display_name;
      if (changed && current.version === 2147483647)
        return { outcome: "conflict" };
      if (changed)
        await authorizeMetadataVersionWrite(
          db,
          "data_sources",
          "UPDATE",
          params.workspaceId,
          params.id,
          params.expectedVersion
        );
      const next = changed
        ? (
            await db.query<Row>(
              "UPDATE data_sources SET display_name=$3,version=version+1 WHERE workspace_id=$1 AND id=$2 AND version=$4 AND updated_at <= now() RETURNING *",
              [
                params.workspaceId,
                params.id,
                displayName,
                params.expectedVersion
              ]
            )
          ).rows[0]
        : current;
      if (!next) return { outcome: "retry" };
      const data = project(next);
      await this.recordAudit(
        db,
        params,
        "updated",
        data.id,
        auditState(project(current)),
        { ...auditState(data), updatedFields: changed ? ["displayName"] : [] }
      );
      return { outcome: "ok", response: { data } };
    });
  }

  async remove(
    params: RemoveParams
  ): Promise<
    "removed" | "not_found" | "conflict" | "version_conflict" | "invalid_input"
  > {
    if (!validVersion(params.expectedVersion)) return "invalid_input";
    try {
      return await this.audit.withTransaction(async (db) => {
        const selected = await db.query<Row>(
          "SELECT * FROM data_sources WHERE workspace_id=$1 AND id=$2 FOR UPDATE",
          [params.workspaceId, params.id]
        );
        if (!selected.rows[0]) return "not_found";
        if (selected.rows[0].version !== params.expectedVersion)
          return "version_conflict";
        await authorizeMetadataVersionWrite(
          db,
          "data_sources",
          "DELETE",
          params.workspaceId,
          params.id,
          params.expectedVersion
        );
        const deleted = await db.query<Row>(
          "DELETE FROM data_sources WHERE workspace_id=$1 AND id=$2 AND version=$3 RETURNING *",
          [params.workspaceId, params.id, params.expectedVersion]
        );
        if (!deleted.rows[0]) return "not_found";
        await this.recordAudit(
          db,
          params,
          "removed",
          params.id,
          auditState(project(deleted.rows[0])),
          null
        );
        return "removed";
      });
    } catch (error) {
      // FK RESTRICT is authoritative and atomic, including concurrent channel links.
      if (
        error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "23503" &&
        "constraint" in error &&
        error.constraint ===
          "channel_connections_workspace_id_data_source_id_fkey"
      )
        return "conflict";
      throw error;
    }
  }

  private async recordAudit(
    db: PgQueryable,
    actor: Actor,
    action: "created" | "updated" | "removed",
    resourceId: string,
    beforeState: JsonValue,
    afterState: JsonValue
  ) {
    await this.audit.createAuditEvent(
      {
        workspaceId: actor.workspaceId,
        actorId: actor.actorId,
        action: "data_source.metadata_" + action,
        resourceType: "data_source",
        resourceId,
        correlationId: actor.correlationId,
        beforeState,
        afterState
      },
      db
    );
  }
}
