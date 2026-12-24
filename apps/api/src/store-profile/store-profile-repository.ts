import { randomUUID } from "node:crypto";
import type { PgQueryable } from "../audit/audit-repository.js";

export const STORE_PROFILE_OPTIONAL_FIELDS = [
  "storeUrl",
  "brandSummary",
  "targetMarketSummary",
  "defaultLanguage"
] as const;

export type StoreProfileInput = { storeName: string } & Partial<
  Record<(typeof STORE_PROFILE_OPTIONAL_FIELDS)[number], string | null>
>;

export interface StoreProfile {
  id: string;
  workspaceId: string;
  storeName: string;
  storeUrl: string | null;
  brandSummary: string | null;
  targetMarketSummary: string | null;
  defaultLanguage: string | null;
  status: "active" | "inactive";
  createdAt: string;
  updatedAt: string;
}

interface StoreProfileRow {
  id: string;
  workspace_id: string;
  store_name: string;
  store_url: string | null;
  brand_summary: string | null;
  target_market_summary: string | null;
  default_language: string | null;
  status: StoreProfile["status"];
  created_at: Date;
  updated_at: Date;
}

function publicProfile(row: StoreProfileRow): StoreProfile {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    storeName: row.store_name,
    storeUrl: row.store_url,
    brandSummary: row.brand_summary,
    targetMarketSummary: row.target_market_summary,
    defaultLanguage: row.default_language,
    status: row.status,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString()
  };
}

export class StoreProfileRepository {
  constructor(private readonly db: PgQueryable) {}

  async get(workspaceId: string, db = this.db): Promise<StoreProfile | null> {
    const result = await db.query<StoreProfileRow>(
      "SELECT * FROM store_profiles WHERE workspace_id = $1",
      [workspaceId]
    );
    return result.rows[0] ? publicProfile(result.rows[0]) : null;
  }

  async upsert(
    workspaceId: string,
    input: StoreProfileInput,
    db: PgQueryable
  ): Promise<StoreProfile> {
    // Omitted optional fields preserve the existing value; explicit null clears.
    // The unique workspace constraint and atomic UPSERT enforce one profile.
    const result = await db.query<StoreProfileRow>(
      `INSERT INTO store_profiles
          (id, workspace_id, store_name, store_url, brand_summary, target_market_summary, default_language)
        VALUES ($1, $2, $3, $4, $5, $6, $7)
        ON CONFLICT (workspace_id) DO UPDATE SET
          store_name = EXCLUDED.store_name,
          store_url = CASE WHEN $8 THEN EXCLUDED.store_url ELSE store_profiles.store_url END,
          brand_summary = CASE WHEN $9 THEN EXCLUDED.brand_summary ELSE store_profiles.brand_summary END,
          target_market_summary = CASE WHEN $10 THEN EXCLUDED.target_market_summary ELSE store_profiles.target_market_summary END,
          default_language = CASE WHEN $11 THEN EXCLUDED.default_language ELSE store_profiles.default_language END,
          updated_at = now()
        RETURNING *`,
      [
        randomUUID(),
        workspaceId,
        input.storeName,
        ...STORE_PROFILE_OPTIONAL_FIELDS.map((field) => input[field] ?? null),
        ...STORE_PROFILE_OPTIONAL_FIELDS.map((field) =>
          Object.hasOwn(input, field)
        )
      ]
    );
    return publicProfile(result.rows[0]);
  }
}
