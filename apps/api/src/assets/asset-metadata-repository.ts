import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import type { components } from "../../../../src/generated/creator-studio-openapi-types/index.js";
import {
  AuditRepository,
  type PgQueryable,
  type PgTransactionProvider
} from "../audit/audit-repository.js";
import { IdempotencyRepository } from "../idempotency/idempotency-repository.js";
import type { JsonValue } from "../idempotency/idempotency-types.js";
import {
  MAX_ASSET_VERSION,
  parseAssetCreateInput,
  parseAssetUpdateInput,
  validAssetVersion,
  type AssetMetadataInput,
  type AssetMetadataUpdateInput
} from "./asset-metadata-input.js";

type Asset = components["schemas"]["Asset"];
type AssetResponse = components["schemas"]["AssetResponse"];
type AssetListResponse = components["schemas"]["AssetListResponse"];

interface AssetRow {
  id: string;
  workspace_id: string;
  product_id: string | null;
  linked_name_snapshot: string | null;
  name: string;
  type: Asset["type"];
  url: string | null;
  preview_url: string | null;
  rights_status: Asset["rightsStatus"];
  usage_rights: Asset["usageRights"];
  source: string | null;
  quality: string | null;
  status: Asset["status"];
  version: number;
  created_at: Date;
  updated_at: Date;
  cursor_timestamp?: string;
}

function project(row: AssetRow): Asset {
  return {
    assetId: row.id,
    workspaceId: row.workspace_id,
    linkedProductId: row.product_id,
    linkedName: row.linked_name_snapshot,
    name: row.name,
    type: row.type,
    url: row.url,
    previewUrl: row.preview_url,
    rightsStatus: row.rights_status,
    usageRights: row.usage_rights,
    source: row.source,
    quality: row.quality,
    status: row.status,
    version: String(row.version),
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString()
  };
}
function warnings(): AssetResponse["warnings"] {
  return [
    {
      code: "asset.rights_unreviewed",
      message: "Metadata is not evidence of approved usage rights.",
      severity: "warning"
    }
  ];
}

type CreateParams = {
  workspaceId: string;
  actorId: string;
  idempotencyKey: string;
  body: unknown;
  correlationId?: string;
};
type CreateResult =
  | { outcome: "created"; asset: AssetResponse }
  | { outcome: "invalid_input" | "not_found" | "conflict" };
type UpdateParams = {
  workspaceId: string;
  actorId: string;
  assetId: string;
  expectedVersion: number;
  body: unknown;
  correlationId?: string;
};
type UpdateResult =
  | { outcome: "updated"; asset: AssetResponse }
  | { outcome: "invalid_input" | "not_found" | "conflict" };
class MissingProductError extends Error {}

async function canonicalProductName(
  db: PgQueryable,
  workspaceId: string,
  productId: string
): Promise<string> {
  const product = await db.query<{ name: string }>(
    "SELECT name FROM products WHERE workspace_id = $1 AND product_id = $2 FOR KEY SHARE",
    [workspaceId, productId]
  );
  if (!product.rows[0]) throw new MissingProductError();
  return product.rows[0].name;
}

function assetAuditState(asset: Asset) {
  return {
    assetId: asset.assetId,
    version: asset.version,
    status: asset.status,
    rightsStatus: asset.rightsStatus,
    linkedProductId: asset.linkedProductId ?? null
  };
}

const timestamp = z
  .string()
  .datetime({ offset: true })
  .refine(
    (value) =>
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/u.test(
        value
      ) &&
      !value.startsWith("0000") &&
      Number.isFinite(Date.parse(value)) &&
      (value.endsWith("Z") || Number(value.slice(-5, -3)) <= 14)
  );
const identifier = z
  .string()
  .min(1)
  .refine((value) => !value.includes("\u0000") && value.trim().length > 0);
const cursorSchema = z.object({ timestamp, id: identifier }).strict();
const listSchema = z
  .object({
    limit: z.number().int().min(1).max(100).default(25),
    sort: z.enum(["updatedAt:desc", "updatedAt:asc"]).default("updatedAt:desc"),
    cursor: z.string().min(1).max(2048).optional(),
    status: z.enum(["draft", "active", "archived"]).optional(),
    type: z.enum(["image", "video", "document", "audio", "other"]).optional(),
    linkedProductId: identifier.optional(),
    updatedAfter: timestamp.optional()
  })
  .strict();

function parseCursor(value: string) {
  try {
    const decoded = Buffer.from(value, "base64url");
    if (decoded.toString("base64url") !== value) return null;
    return cursorSchema.parse(JSON.parse(decoded.toString("utf8")));
  } catch {
    return null;
  }
}

export class AssetMetadataRepository {
  private readonly audit: AuditRepository;
  constructor(private readonly db: PgQueryable & PgTransactionProvider) {
    this.audit = new AuditRepository(db);
  }

  // Caller must enforce current scoped membership and RBAC before creation or replay.
  async createMetadata(params: CreateParams): Promise<CreateResult> {
    const input = parseAssetCreateInput(params.body);
    const key = params.idempotencyKey.trim();
    if (
      !input ||
      !params.workspaceId.trim() ||
      !params.actorId.trim() ||
      key.length < 8 ||
      key.length > 255 ||
      [key, params.workspaceId, params.actorId].some((value) =>
        value.includes("\u0000")
      )
    ) {
      return { outcome: "invalid_input" };
    }
    const scope = {
      workspaceId: params.workspaceId,
      actorId: params.actorId,
      operationName: "asset.create",
      idempotencyKey: key
    };
    const fingerprint = createHash("sha256")
      .update(JSON.stringify(input))
      .digest("hex");
    try {
      return await this.audit.withTransaction(
        async (db): Promise<CreateResult> => {
          const idempotency = new IdempotencyRepository(db);
          const reserved = await idempotency.reserveIdempotencyRecord({
            ...scope,
            requestFingerprint: fingerprint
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
            // Exact create response, not a mutable current asset projection.
            const original = record.responseBody as unknown as AssetResponse;
            if (
              original.data?.assetId !== record.resourceId ||
              original.data.workspaceId !== params.workspaceId
            )
              throw new Error("Asset replay reference mismatch");
            return { outcome: "created", asset: original };
          }
          const asset = await this.persist(db, params, input);
          const completed = await idempotency.markIdempotencyRecordCompleted({
            ...scope,
            responseStatusCode: 201,
            resourceId: asset.data.assetId,
            responseBody: asset as unknown as JsonValue
          });
          if (!completed)
            throw new Error("Asset replay record was not completed");
          return { outcome: "created", asset };
        }
      );
    } catch (error) {
      if (error instanceof MissingProductError) return { outcome: "not_found" };
      throw error;
    }
  }

  private async persist(
    db: PgQueryable,
    params: CreateParams,
    input: AssetMetadataInput
  ): Promise<AssetResponse> {
    const linkedName = input.linkedProductId
      ? await canonicalProductName(
          db,
          params.workspaceId,
          input.linkedProductId
        )
      : null;
    const result = await db.query<AssetRow>(
      `INSERT INTO assets (id,workspace_id,product_id,linked_name_snapshot,name,type,url,preview_url,rights_status,usage_rights,source,quality,status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
      [
        randomUUID(),
        params.workspaceId,
        input.linkedProductId ?? null,
        linkedName,
        input.name,
        input.type,
        input.url ?? null,
        input.previewUrl ?? null,
        input.rightsStatus,
        input.usageRights,
        input.source ?? null,
        input.quality ?? null,
        input.status
      ]
    );
    const data = project(result.rows[0]);
    await this.audit.createAuditEvent(
      {
        workspaceId: params.workspaceId,
        actorId: params.actorId,
        action: "asset.metadata_created",
        resourceType: "asset",
        resourceId: data.assetId,
        correlationId: params.correlationId,
        afterState: assetAuditState(data)
      },
      db
    );
    return { data, warnings: warnings() };
  }

  // Caller must enforce current scoped membership and the asset manage
  // permission before any mutation. Version check, edit and audit are atomic.
  async updateMetadata(params: UpdateParams): Promise<UpdateResult> {
    const input = parseAssetUpdateInput(params.body);
    if (
      !input ||
      !validAssetVersion(params.expectedVersion) ||
      [params.workspaceId, params.actorId, params.assetId].some(
        (value) => !value.trim() || value.includes("\u0000")
      )
    ) {
      return { outcome: "invalid_input" };
    }
    try {
      return await this.audit.withTransaction(
        async (db): Promise<UpdateResult> => {
          const selected = await db.query<AssetRow>(
            "SELECT * FROM assets WHERE workspace_id = $1 AND id = $2 FOR UPDATE",
            [params.workspaceId, params.assetId]
          );
          const current = selected.rows[0];
          if (!current) return { outcome: "not_found" };
          if (
            current.version !== params.expectedVersion ||
            current.version === MAX_ASSET_VERSION
          )
            return { outcome: "conflict" };
          const data = await this.persistUpdate(db, params, current, input);
          await this.audit.createAuditEvent(
            {
              workspaceId: params.workspaceId,
              actorId: params.actorId,
              action: "asset.metadata_updated",
              resourceType: "asset",
              resourceId: data.assetId,
              correlationId: params.correlationId,
              beforeState: assetAuditState(project(current)),
              afterState: {
                ...assetAuditState(data),
                updatedFields: Object.keys(input)
              }
            },
            db
          );
          return { outcome: "updated", asset: { data, warnings: warnings() } };
        }
      );
    } catch (error) {
      if (error instanceof MissingProductError) return { outcome: "not_found" };
      throw error;
    }
  }

  private async persistUpdate(
    db: PgQueryable,
    params: UpdateParams,
    current: AssetRow,
    input: AssetMetadataUpdateInput
  ): Promise<Asset> {
    const productId = input.linkedProductId ?? current.product_id;
    const linkedName = input.linkedProductId
      ? await canonicalProductName(
          db,
          params.workspaceId,
          input.linkedProductId
        )
      : current.linked_name_snapshot;
    const result = await db.query<AssetRow>(
      `UPDATE assets SET name=$1,type=$2,product_id=$3,linked_name_snapshot=$4,
        url=$5,preview_url=$6,rights_status=$7,usage_rights=$8,source=$9,quality=$10,
        status=$11,version=version+1
       WHERE workspace_id=$12 AND id=$13 AND version=$14 RETURNING *`,
      [
        input.name ?? current.name,
        input.type ?? current.type,
        productId,
        linkedName,
        input.url ?? current.url,
        input.previewUrl ?? current.preview_url,
        input.rightsStatus ?? current.rights_status,
        input.usageRights ?? current.usage_rights,
        input.source ?? current.source,
        input.quality ?? current.quality,
        input.status ?? current.status,
        params.workspaceId,
        params.assetId,
        params.expectedVersion
      ]
    );
    if (!result.rows[0])
      throw new Error("Locked asset update did not complete");
    return project(result.rows[0]);
  }

  async getAsset(
    workspaceId: string,
    assetId: string
  ): Promise<AssetResponse | null> {
    const result = await this.db.query<AssetRow>(
      "SELECT * FROM assets WHERE workspace_id = $1 AND id = $2",
      [workspaceId, assetId]
    );
    return result.rows[0]
      ? { data: project(result.rows[0]), warnings: warnings() }
      : null;
  }

  async listAssets(
    workspaceId: string,
    query: unknown = {}
  ): Promise<AssetListResponse | null> {
    const parsed = listSchema.safeParse(query);
    if (!parsed.success || !workspaceId.trim()) return null;
    const options = parsed.data;
    const cursor = options.cursor ? parseCursor(options.cursor) : null;
    if (options.cursor && !cursor) return null;
    const values: unknown[] = [workspaceId];
    const clauses = ["workspace_id = $1"];
    const bind = (value: unknown) => {
      values.push(value);
      return "$" + values.length;
    };
    if (options.status) clauses.push("status = " + bind(options.status));
    if (options.type) clauses.push("type = " + bind(options.type));
    if (options.linkedProductId)
      clauses.push("product_id = " + bind(options.linkedProductId));
    if (options.updatedAfter)
      clauses.push(
        "updated_at > " + bind(options.updatedAfter) + "::timestamptz"
      );
    const asc = options.sort === "updatedAt:asc";
    const direction = asc ? "ASC" : "DESC";
    if (cursor)
      clauses.push(
        `(updated_at, id) ${asc ? ">" : "<"} (${bind(cursor.timestamp)}::timestamptz, ${bind(cursor.id)})`
      );
    const result = await this.db.query<AssetRow>(
      `SELECT *, to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_timestamp FROM assets WHERE ${clauses.join(" AND ")}
       ORDER BY updated_at ${direction}, id ${direction} LIMIT ${bind(options.limit + 1)}`,
      values
    );
    const rows = result.rows.slice(0, options.limit);
    const hasMore = result.rows.length > options.limit;
    const last = rows.at(-1);
    const nextCursor =
      hasMore && last
        ? Buffer.from(
            JSON.stringify({ timestamp: last.cursor_timestamp, id: last.id })
          ).toString("base64url")
        : null;
    return {
      data: rows.map(project),
      meta: { count: rows.length, hasMore, nextCursor },
      warnings: warnings()
    };
  }
}
