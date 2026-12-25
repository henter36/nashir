import { randomUUID } from "node:crypto";
import type { PgQueryable } from "../audit/audit-repository.js";
import {
  resolvePrimarySalesChannel,
  type StoreProfileDetails,
  type StoreProfileInput
} from "./store-profile-input.js";

export interface StoreProfile extends StoreProfileDetails {
  id: string;
  workspaceId: string;
  storeName: string;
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
  store_type: string | null;
  activity: string | null;
  business_category: string | null;
  market_scope: string | null;
  market_location: string | null;
  sales_channels: StoreProfile["salesChannels"];
  primary_sales_channel: StoreProfile["primarySalesChannel"];
  preferred_channels: StoreProfile["preferredChannels"];
  target_audience: StoreProfile["targetAudience"];
  audience_location: string | null;
  brand_tone: StoreProfile["brandTone"];
  use_words: string | null;
  avoid_words: string | null;
  policy_answers: StoreProfile["policyAnswers"];
  delivery_speed: string | null;
  returns_policy: string | null;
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
    storeType: row.store_type,
    activity: row.activity,
    businessCategory: row.business_category,
    marketScope: row.market_scope,
    marketLocation: row.market_location,
    salesChannels: row.sales_channels,
    primarySalesChannel: row.primary_sales_channel,
    preferredChannels: row.preferred_channels,
    targetAudience: row.target_audience,
    audienceLocation: row.audience_location,
    brandTone: row.brand_tone,
    useWords: row.use_words,
    avoidWords: row.avoid_words,
    policyAnswers: row.policy_answers,
    deliverySpeed: row.delivery_speed,
    returnsPolicy: row.returns_policy,
    status: row.status,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString()
  };
}

function structuredParameter(value: unknown): string | null {
  return value == null ? null : JSON.stringify(value);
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

  // Called only within the existing reservation/profile/audit transaction.
  // Create-if-absent plus row lock handles first and concurrent writes without
  // a stale read. Invalid effective state throws and rolls back the stub too.
  async upsert(
    workspaceId: string,
    input: StoreProfileInput,
    db: PgQueryable
  ): Promise<StoreProfile> {
    await db.query(
      `INSERT INTO store_profiles (id, workspace_id, store_name)
       VALUES ($1, $2, $3) ON CONFLICT (workspace_id) DO NOTHING`,
      [randomUUID(), workspaceId, input.storeName]
    );
    const locked = await db.query<StoreProfileRow>(
      "SELECT * FROM store_profiles WHERE workspace_id = $1 FOR UPDATE",
      [workspaceId]
    );
    const row = locked.rows[0];
    if (!row) throw new Error("StoreProfile row lock failed");
    const previous = publicProfile(row);
    const next: StoreProfile = {
      ...previous,
      ...input,
      primarySalesChannel: resolvePrimarySalesChannel(previous, input)
    };
    const result = await db.query<StoreProfileRow>(
      `UPDATE store_profiles SET
        store_name = $2, store_url = $3, brand_summary = $4,
        target_market_summary = $5, default_language = $6,
        store_type = $7, activity = $8, business_category = $9,
        market_scope = $10, market_location = $11,
        sales_channels = $12::jsonb, primary_sales_channel = $13,
        preferred_channels = $14::jsonb, target_audience = $15::jsonb,
        audience_location = $16, brand_tone = $17::jsonb, use_words = $18,
        avoid_words = $19, policy_answers = $20::jsonb, delivery_speed = $21,
        returns_policy = $22, updated_at = now()
        WHERE workspace_id = $1 RETURNING *`,
      [
        workspaceId,
        next.storeName,
        next.storeUrl,
        next.brandSummary,
        next.targetMarketSummary,
        next.defaultLanguage,
        next.storeType,
        next.activity,
        next.businessCategory,
        next.marketScope,
        next.marketLocation,
        structuredParameter(next.salesChannels),
        next.primarySalesChannel,
        structuredParameter(next.preferredChannels),
        structuredParameter(next.targetAudience),
        next.audienceLocation,
        structuredParameter(next.brandTone),
        next.useWords,
        next.avoidWords,
        structuredParameter(next.policyAnswers),
        next.deliverySpeed,
        next.returnsPolicy
      ]
    );
    return publicProfile(result.rows[0]);
  }
}
