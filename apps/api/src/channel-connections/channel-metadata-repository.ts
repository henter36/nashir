import { randomUUID } from "node:crypto";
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
import {
  type Channel,
  type ChannelResponse,
  type ChannelList,
  type ConfirmationResponse,
  type ChannelRole,
  type CreateMetadata,
  text,
  createInput,
  updateInput,
  prepareInput,
  confirmationIdInput,
  validVersion,
  isChannelRole,
  fingerprint,
  listInput,
  parseCursor
} from "./channel-metadata-input.js";

interface Row {
  id: string;
  workspace_id: string;
  data_source_id: string | null;
  provider: string;
  channel_type: string;
  display_name: string;
  connection_status: Channel["connectionStatus"];
  capability_summary: string | null;
  created_at: Date;
  updated_at: Date;
  version: number;
  cursor_timestamp?: string;
}
interface ConfirmationRow {
  id: string;
  workspace_id: string;
  actor_id: string;
  membership_role: ChannelRole;
  action: "create" | "remove";
  intent_fingerprint: string;
  target_id: string | null;
  target_version: number | null;
  expires_at: Date;
  consumed_at: Date | null;
  consumed_resource_id: string | null;
  active: boolean;
}
interface Actor {
  workspaceId: string;
  actorId: string;
  correlationId?: string;
}
type ConfirmedActor = Actor & { verifiedRole: ChannelRole };
type Rejection =
  | "invalid_input"
  | "not_found"
  | "version_conflict"
  | "conflict"
  | "review_required";
type Result<T> = { outcome: "ok"; response: T } | { outcome: Rejection };
class Rejected extends Error {
  constructor(readonly outcome: Rejection) {
    super("Channel metadata write rejected");
  }
}
function reject(outcome: Rejection): never {
  throw new Rejected(outcome);
}
function project(row: Row): Channel {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    dataSourceId: row.data_source_id,
    provider: row.provider,
    channelType: row.channel_type,
    displayName: row.display_name,
    connectionStatus: row.connection_status,
    capabilitySummary: row.capability_summary,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    version: row.version
  };
}
function auditState(row: Channel) {
  return {
    id: row.id,
    dataSourceId: row.dataSourceId ?? null,
    connectionStatus: row.connectionStatus,
    capabilitySummary: row.capabilitySummary,
    version: row.version
  };
}
function validActor(actor: Actor): boolean {
  return (
    text.safeParse(actor.workspaceId).success &&
    text.safeParse(actor.actorId).success
  );
}
function removable(row: Row): boolean {
  return (
    row.connection_status === "not_connected" && row.capability_summary === null
  );
}
function createFingerprint(metadata: CreateMetadata): string {
  return fingerprint({ action: "create", metadata });
}
function removeFingerprint(row: Row): string {
  return fingerprint({ action: "remove", channel: project(row) });
}
function confirmationMatches(
  row: ConfirmationRow | undefined,
  actor: ConfirmedActor,
  action: "create" | "remove"
): row is ConfirmationRow {
  return (
    !!row && row.membership_role === actor.verifiedRole && row.action === action
  );
}

export class ChannelMetadataRepository {
  private readonly audit: AuditRepository;
  constructor(private readonly db: PgQueryable & PgTransactionProvider) {
    this.audit = new AuditRepository(db);
  }
  async assertReady(): Promise<void> {
    await assertMetadataVersionSchema(this.db);
    const result = await this.db.query<{ ready: boolean }>(
      `SELECT to_regclass('channel_metadata_confirmations') IS NOT NULL AND EXISTS (SELECT 1 FROM schema_migrations WHERE filename='20260612000007_channel_metadata_confirmations.sql') AS ready`
    );
    if (result.rows[0]?.ready !== true)
      throw Error(
        "Channel metadata confirmation migration required before local API startup."
      );
  }
  async get(workspaceId: string, id: string): Promise<ChannelResponse | null> {
    const row = (
      await this.db.query<Row>(
        "SELECT * FROM channel_connections WHERE workspace_id=$1 AND id=$2",
        [workspaceId, id]
      )
    ).rows[0];
    return row ? { data: project(row) } : null;
  }
  async list(workspaceId: string, input: unknown): Promise<ChannelList | null> {
    const parsed = listInput.safeParse(input);
    if (!parsed.success) return null;
    const { limit, cursor } = parsed.data,
      point = cursor ? parseCursor(cursor) : null;
    if (cursor && !point) return null;
    const result = await this.db.query<Row>(
      `SELECT *,to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_timestamp FROM channel_connections WHERE workspace_id=$1
    ${point ? "AND (created_at,id)<($3::timestamptz,$4)" : ""} ORDER BY created_at DESC,id DESC LIMIT $2`,
      point
        ? [workspaceId, limit + 1, point.timestamp, point.id]
        : [workspaceId, limit + 1]
    );
    const rows = result.rows.slice(0, limit),
      hasMore = result.rows.length > limit,
      last = rows.at(-1);
    return {
      data: rows.map(project),
      meta: {
        count: rows.length,
        hasMore,
        nextCursor:
          hasMore && last
            ? Buffer.from(
                JSON.stringify({
                  timestamp: last.cursor_timestamp,
                  id: last.id
                })
              ).toString("base64url")
            : null
      }
    };
  }
  private async transact<T>(
    operation: (db: PgQueryable) => Promise<Result<T>>
  ): Promise<Result<T>> {
    try {
      return await this.audit.withTransaction(operation);
    } catch (error) {
      if (error instanceof Rejected) return { outcome: error.outcome };
      throw error;
    }
  }
  private async scopedSource(
    db: PgQueryable,
    workspaceId: string,
    id: string | null
  ): Promise<void> {
    if (id === null) return;
    const result = await db.query(
      "SELECT id FROM data_sources WHERE workspace_id=$1 AND id=$2 FOR KEY SHARE",
      [workspaceId, id]
    );
    if (!result.rowCount) reject("not_found");
  }
  private async lockedChannel(
    db: PgQueryable,
    workspaceId: string,
    id: string
  ): Promise<Row> {
    const row = (
      await db.query<Row>(
        "SELECT * FROM channel_connections WHERE workspace_id=$1 AND id=$2 FOR UPDATE",
        [workspaceId, id]
      )
    ).rows[0];
    if (!row) reject("not_found");
    return row;
  }
  private async lockedConfirmation(
    db: PgQueryable,
    actor: ConfirmedActor,
    id: string
  ): Promise<ConfirmationRow | undefined> {
    return (
      await db.query<ConfirmationRow>(
        "SELECT *,expires_at>clock_timestamp() AS active FROM channel_metadata_confirmations WHERE id=$1 AND workspace_id=$2 AND actor_id=$3 FOR UPDATE",
        [id, actor.workspaceId, actor.actorId]
      )
    ).rows[0];
  }
  private async consume(
    db: PgQueryable,
    confirmation: ConfirmationRow,
    resourceId: string
  ): Promise<void> {
    const result = await db.query(
      `WITH stamp AS MATERIALIZED (SELECT clock_timestamp() AS consumed)
      UPDATE channel_metadata_confirmations SET consumed_at=stamp.consumed,consumed_resource_id=$2 FROM stamp
      WHERE id=$1 AND consumed_at IS NULL AND expires_at>stamp.consumed RETURNING id`,
      [confirmation.id, resourceId]
    );
    if (!result.rowCount) reject("review_required");
  }
  private async issue(
    db: PgQueryable,
    actor: ConfirmedActor,
    action: "create" | "remove",
    hash: string,
    target: Row | null
  ) {
    const id = randomUUID();
    const result = await db.query<{ expires_at: Date }>(
      `WITH stamp AS (SELECT clock_timestamp() AS issued)
      INSERT INTO channel_metadata_confirmations(id,workspace_id,actor_id,membership_role,action,intent_fingerprint,target_id,target_version,issued_at,expires_at)
      SELECT $1,$2,$3,$4,$5,$6,$7,$8,issued,issued+interval '10 minutes' FROM stamp RETURNING expires_at`,
      [
        id,
        actor.workspaceId,
        actor.actorId,
        actor.verifiedRole,
        action,
        hash,
        target?.id ?? null,
        target?.version ?? null
      ]
    );
    return {
      confirmationId: id,
      workspaceId: actor.workspaceId,
      expiresAt: result.rows[0].expires_at.toISOString()
    };
  }
  async prepare(
    actor: ConfirmedActor,
    body: unknown
  ): Promise<Result<ConfirmationResponse>> {
    const input = prepareInput.safeParse(body);
    if (
      !input.success ||
      !validActor(actor) ||
      !isChannelRole(actor.verifiedRole)
    )
      return { outcome: "invalid_input" };
    const intent = input.data;
    return this.transact<ConfirmationResponse>(async (db) => {
      if (intent.action === "create") {
        await this.scopedSource(
          db,
          actor.workspaceId,
          intent.metadata.dataSourceId
        );
        const preview = await this.issue(
          db,
          actor,
          "create",
          createFingerprint(intent.metadata),
          null
        );
        return {
          outcome: "ok",
          response: {
            data: { ...preview, action: "create", metadata: intent.metadata }
          }
        };
      }
      const row = await this.lockedChannel(
        db,
        actor.workspaceId,
        intent.channelConnectionId
      );
      if (!removable(row)) reject("review_required");
      const preview = await this.issue(
        db,
        actor,
        "remove",
        removeFingerprint(row),
        row
      );
      return {
        outcome: "ok",
        response: {
          data: { ...preview, action: "remove", channel: project(row) }
        }
      };
    });
  }
  async create(
    actor: ConfirmedActor,
    body: unknown,
    confirmationId: string,
    key: string
  ): Promise<Result<ChannelResponse>> {
    const input = createInput.safeParse(body),
      idemKey = key.trim();
    if (
      !input.success ||
      !validActor(actor) ||
      !isChannelRole(actor.verifiedRole) ||
      idemKey.length < 8 ||
      idemKey.length > 255 ||
      !text.safeParse(idemKey).success
    )
      return { outcome: "invalid_input" };
    if (!confirmationIdInput.safeParse(confirmationId).success)
      return { outcome: "review_required" };
    const metadata = input.data,
      hash = createFingerprint(metadata);
    return this.transact(async (db) => {
      const confirmed = await this.lockedConfirmation(
        db,
        actor,
        confirmationId
      );
      if (
        !confirmationMatches(confirmed, actor, "create") ||
        confirmed.intent_fingerprint !== hash
      )
        reject("review_required");
      const scope = {
        workspaceId: actor.workspaceId,
        actorId: actor.actorId,
        operationName: "channel_connection.create",
        idempotencyKey: idemKey
      };
      const requestFingerprint = fingerprint({ confirmationId, metadata });
      const idem = new IdempotencyRepository(db);
      const reservation = await idem.reserveIdempotencyRecord({
        ...scope,
        requestFingerprint,
        expiresAt: new Date(Date.now() + 86_400_000).toISOString()
      });
      if (reservation.status === "existing") {
        const record = reservation.record;
        if (
          record.requestFingerprint !== requestFingerprint ||
          record.status !== "completed" ||
          record.responseStatusCode !== 201
        )
          reject("conflict");
        const original = record.responseBody as unknown as ChannelResponse;
        if (
          !confirmed.consumed_at ||
          !record.resourceId ||
          confirmed.consumed_resource_id !== record.resourceId ||
          !original?.data ||
          original.data.id !== record.resourceId ||
          original.data.workspaceId !== actor.workspaceId ||
          !validVersion(original.data.version)
        )
          reject("review_required");
        return { outcome: "ok", response: original };
      }
      if (!confirmed.active || confirmed.consumed_at) reject("review_required");
      await this.scopedSource(db, actor.workspaceId, metadata.dataSourceId);
      const id = randomUUID();
      await this.consume(db, confirmed, id);
      const row = (
        await db.query<Row>(
          "INSERT INTO channel_connections(id,workspace_id,data_source_id,provider,channel_type,display_name,version) VALUES ($1,$2,$3,$4,$5,$6,1) RETURNING *",
          [
            id,
            actor.workspaceId,
            metadata.dataSourceId,
            metadata.provider,
            metadata.channelType,
            metadata.displayName
          ]
        )
      ).rows[0];
      const data = project(row),
        response = { data };
      await this.recordAudit(db, actor, "created", id, null, {
        ...auditState(data),
        confirmationId: confirmed.id,
        selfConfirmation: true
      });
      if (
        !(await idem.markIdempotencyRecordCompleted({
          ...scope,
          responseStatusCode: 201,
          resourceId: id,
          responseBody: response as unknown as JsonValue
        }))
      )
        throw Error("Channel create receipt was not completed");
      return { outcome: "ok", response };
    });
  }
  async update(
    actor: Actor,
    id: string,
    body: unknown,
    expectedVersion: number
  ): Promise<Result<ChannelResponse>> {
    const input = updateInput.safeParse(body);
    if (
      !input.success ||
      !validActor(actor) ||
      !text.safeParse(id).success ||
      !validVersion(expectedVersion)
    )
      return { outcome: "invalid_input" };
    for (let attempt = 0; attempt < 3; attempt++) {
      const result = await this.updateOnce(
        actor,
        id,
        input.data.displayName,
        expectedVersion
      );
      if (result !== null) return result;
    }
    return { outcome: "conflict" };
  }
  private async updateOnce(
    actor: Actor,
    id: string,
    displayName: string | undefined,
    version: number
  ): Promise<Result<ChannelResponse> | null> {
    try {
      return await this.audit.withTransaction(async (db) => {
        const current = await this.lockedChannel(db, actor.workspaceId, id);
        if (current.version !== version) reject("version_conflict");
        const changed =
          displayName !== undefined && displayName !== current.display_name;
        if (changed && version === 2147483647) reject("conflict");
        if (changed)
          await authorizeMetadataVersionWrite(
            db,
            "channel_connections",
            "UPDATE",
            actor.workspaceId,
            id,
            version
          );
        const next = changed
          ? (
              await db.query<Row>(
                "UPDATE channel_connections SET display_name=$3,version=version+1 WHERE workspace_id=$1 AND id=$2 AND version=$4 AND updated_at<=now() RETURNING *",
                [actor.workspaceId, id, displayName, version]
              )
            ).rows[0]
          : current;
        if (!next) return null;
        const data = project(next);
        await this.recordAudit(
          db,
          actor,
          "updated",
          id,
          auditState(project(current)),
          { ...auditState(data), updatedFields: changed ? ["displayName"] : [] }
        );
        return { outcome: "ok", response: { data } };
      });
    } catch (error) {
      if (error instanceof Rejected) return { outcome: error.outcome };
      throw error;
    }
  }
  async remove(
    actor: ConfirmedActor,
    id: string,
    version: number,
    confirmationId: string
  ): Promise<Result<null>> {
    if (
      !validActor(actor) ||
      !isChannelRole(actor.verifiedRole) ||
      !text.safeParse(id).success ||
      !validVersion(version)
    )
      return { outcome: "invalid_input" };
    if (!confirmationIdInput.safeParse(confirmationId).success)
      return { outcome: "review_required" };
    return this.transact(async (db) => {
      // Serialize on confirmation before locking its target, as create does.
      const confirmed = await this.lockedConfirmation(
        db,
        actor,
        confirmationId
      );
      if (
        confirmationMatches(confirmed, actor, "remove") &&
        confirmed.target_id === id &&
        confirmed.consumed_at
      )
        reject("review_required");
      const row = await this.lockedChannel(db, actor.workspaceId, id);
      if (row.version !== version) reject("version_conflict");
      if (
        !removable(row) ||
        !confirmationMatches(confirmed, actor, "remove") ||
        !confirmed.active ||
        confirmed.consumed_at ||
        confirmed.target_id !== id ||
        confirmed.target_version !== version ||
        confirmed.intent_fingerprint !== removeFingerprint(row)
      )
        reject("review_required");
      await this.consume(db, confirmed, id);
      await authorizeMetadataVersionWrite(
        db,
        "channel_connections",
        "DELETE",
        actor.workspaceId,
        id,
        version
      );
      const deleted = await db.query<Row>(
        "DELETE FROM channel_connections WHERE workspace_id=$1 AND id=$2 AND version=$3 RETURNING *",
        [actor.workspaceId, id, version]
      );
      if (!deleted.rowCount) reject("version_conflict");
      await this.recordAudit(
        db,
        actor,
        "removed",
        id,
        {
          ...auditState(project(row)),
          confirmationId: confirmed.id,
          selfConfirmation: true
        },
        null
      );
      return { outcome: "ok", response: null };
    });
  }
  private async recordAudit(
    db: PgQueryable,
    actor: Actor,
    action: "created" | "updated" | "removed",
    id: string,
    beforeState: JsonValue,
    afterState: JsonValue
  ) {
    await this.audit.createAuditEvent(
      {
        workspaceId: actor.workspaceId,
        actorId: actor.actorId,
        correlationId: actor.correlationId,
        action: "channel_connection.metadata_" + action,
        resourceType: "channel_connection",
        resourceId: id,
        beforeState,
        afterState
      },
      db
    );
  }
}
