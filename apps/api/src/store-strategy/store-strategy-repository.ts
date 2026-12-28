import { summarizeAssetMetadata } from "../assets/asset-evidence.js";
import { createHash, randomUUID } from "node:crypto";
import {
  AuditRepository,
  type PgQueryable,
  type PgTransactionProvider
} from "../audit/audit-repository.js";
import { IdempotencyRepository } from "../idempotency/idempotency-repository.js";
import { StoreProfileRepository } from "../store-profile/store-profile-repository.js";
import {
  constructDraft,
  type DraftEvidence,
  type DraftResponse,
  type ProductEvidence
} from "./store-strategy-draft.js";
import {
  parseStoreStrategicPlanInput,
  type StoreStrategicPlanInput
} from "./store-strategy-input.js";

interface DraftRow {
  id: string;
  workspace_id: string;
  store_id: string;
  version: number;
  status: "draft" | "ready_for_review" | "approved" | "archived";
  generated_at: Date;
  readiness_stage: string | null;
  identity_strength: string | null;
  product_clarity: string | null;
  asset_readiness: string | null;
  channel_readiness: string | null;
  risk_level: string | null;
  audience_strategy: DraftResponse["data"]["audienceStrategy"];
  channel_strategy: DraftResponse["data"]["channelStrategy"];
  messaging_strategy: DraftResponse["data"]["messagingStrategy"];
  product_priorities: DraftResponse["data"]["productPriorities"];
  asset_gaps: DraftResponse["data"]["assetGaps"];
  campaign_suggestions: DraftResponse["data"]["campaignSuggestions"];
  plan_30_60_90: DraftResponse["data"]["thirtySixtyNinetyPlan"];
  risks: DraftResponse["data"]["risks"];
  next_action: string | null;
  confidence: DraftResponse["data"]["confidenceScores"];
  limitations: DraftResponse["data"]["limitations"];
  source_summary: DraftResponse["data"]["sourceInputsSummary"];
  evidence_snapshot: DraftEvidence;
  created_by: string;
}

function draftProjection(row: DraftRow): DraftResponse {
  const evidence = row.evidence_snapshot;
  return {
    projection: "review",
    applicability: "unverified",
    data: {
      planId: row.id,
      workspaceId: row.workspace_id,
      storeProfileId: row.store_id,
      version: row.version,
      status: "draft",
      diagnosis: {
        readinessStage: row.readiness_stage,
        identityStrength: row.identity_strength,
        productClarity: row.product_clarity,
        assetReadiness: row.asset_readiness,
        channelReadiness: row.channel_readiness,
        riskLevel: row.risk_level
      },
      audienceStrategy: row.audience_strategy,
      channelStrategy: row.channel_strategy,
      messagingStrategy: row.messaging_strategy,
      productPriorities: row.product_priorities,
      assetGaps: row.asset_gaps,
      campaignSuggestions: row.campaign_suggestions,
      thirtySixtyNinetyPlan: row.plan_30_60_90,
      risks: row.risks,
      nextAction: row.next_action,
      confidenceScores: row.confidence,
      limitations: row.limitations,
      sourceInputsSummary: row.source_summary,
      generatedAt: row.generated_at.toISOString(),
      approvedAt: null
    },
    // Explicit private projection, not the internal snapshot. No product
    // source rows, profile raw text, or unrelated account data are exported.
    reviewEvidence: {
      datedInputs: evidence.datedInputs,
      recordedAt: evidence.recordedAt,
      source: evidence.source,
      missingRequiredInputs: evidence.missingRequiredInputs,
      createdBy: row.created_by,
      approvedBy: null,
      selfApproved: null
    }
  };
}

async function summarizeProducts(
  db: PgQueryable,
  workspaceId: string
): Promise<ProductEvidence> {
  const result = await db.query<ProductEvidence>(
    `
    SELECT count(*)::int AS total,
      count(*) FILTER (WHERE status = 'active')::int AS active,
      count(*) FILTER (WHERE status = 'active' AND nullif(btrim(description), '') IS NOT NULL)::int AS "activeWithDescription",
      count(*) FILTER (WHERE status = 'active' AND (
        nullif(btrim(image_url), '') IS NOT NULL OR nullif(btrim(video_url), '') IS NOT NULL
      ))::int AS "activeWithMediaReference",
      count(DISTINCT nullif(btrim(category), '')) FILTER (WHERE status = 'active')::int AS "activeCategories",
      max(updated_at)::text AS "latestUpdate"
    FROM products WHERE workspace_id = $1
  `,
    [workspaceId]
  );
  return result.rows[0];
}

type DraftResult =
  | { outcome: "created"; draft: DraftResponse }
  | { outcome: "invalid_input" | "not_found" };

type IdempotentDraftResult = DraftResult | { outcome: "conflict" };
interface DraftParams {
  workspaceId: string;
  actorId: string;
  body: unknown;
  correlationId?: string;
}

class MissingStoreProfileError extends Error {}

function validatedInputs(params: DraftParams): StoreStrategicPlanInput | null {
  if (!params.actorId.trim() || !params.workspaceId.trim()) return null;
  return parseStoreStrategicPlanInput(params.body);
}

export class StoreStrategicPlanRepository {
  private readonly audit: AuditRepository;
  private readonly profiles: StoreProfileRepository;

  constructor(private readonly db: PgQueryable & PgTransactionProvider) {
    this.audit = new AuditRepository(db);
    this.profiles = new StoreProfileRepository(db);
  }

  // Internal persistence entry remains available for repository tests; routes
  // must use the idempotent entry after live membership and permission checks.
  async createDraft(params: DraftParams): Promise<DraftResult> {
    const datedInputs = validatedInputs(params);
    if (!datedInputs) return { outcome: "invalid_input" };
    return this.audit.withTransaction((db) =>
      this.persistDraft(db, params, datedInputs)
    );
  }

  async createIdempotentDraft(
    params: DraftParams & { idempotencyKey: string }
  ): Promise<IdempotentDraftResult> {
    const datedInputs = validatedInputs(params);
    const key = params.idempotencyKey.trim();
    if (!datedInputs || key.length < 8 || key.length > 255)
      return { outcome: "invalid_input" };
    const fingerprint = createHash("sha256")
      .update(JSON.stringify(datedInputs))
      .digest("hex");
    const scope = {
      workspaceId: params.workspaceId,
      actorId: params.actorId,
      operationName: "store_strategy.create",
      idempotencyKey: key
    };
    try {
      return await this.audit.withTransaction(
        async (db): Promise<IdempotentDraftResult> => {
          const idempotency = new IdempotencyRepository(db);
          // No silent timeout/reuse for an immutable version. Retention is a
          // separate launch decision. Store only an ID, not confidential inputs.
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
              !record.resourceId
            )
              return { outcome: "conflict" };
            const original = await this.readOriginalDraft(
              db,
              params.workspaceId,
              params.actorId,
              record.resourceId
            );
            if (!original) throw new Error("Strategy replay reference missing");
            return { outcome: "created", draft: original };
          }
          const result = await this.persistDraft(db, params, datedInputs);
          // Throw to roll back the reservation when canonical input is missing.
          if (result.outcome === "not_found")
            throw new MissingStoreProfileError();
          if (result.outcome !== "created")
            throw new Error("Unexpected strategy draft result");
          const completed = await idempotency.markIdempotencyRecordCompleted({
            ...scope,
            responseStatusCode: 201,
            responseBody: null,
            resourceId: result.draft.data.planId
          });
          if (!completed)
            throw new Error("Strategy replay record was not completed");
          return result;
        }
      );
    } catch (error) {
      if (error instanceof MissingStoreProfileError)
        return { outcome: "not_found" };
      throw error;
    }
  }

  private async persistDraft(
    db: PgQueryable,
    params: DraftParams,
    datedInputs: StoreStrategicPlanInput
  ): Promise<DraftResult> {
    const locked = await db.query<{ id: string; revision: string }>(
      "SELECT id, updated_at::text AS revision FROM store_profiles WHERE workspace_id = $1 FOR UPDATE",
      [params.workspaceId]
    );
    const store = locked.rows[0];
    if (!store) return { outcome: "not_found" };
    const profile = await this.profiles.get(params.workspaceId, db);
    if (!profile || profile.id !== store.id)
      throw new Error("Store profile snapshot could not be resolved");
    // Serialize allocation on the locked canonical profile row. No
    // existing plan is rewritten; the unique pair is a database backstop.
    const versions = await db.query<{ version: number }>(
      "SELECT COALESCE(max(version), 0) + 1 AS version FROM store_strategic_plans WHERE workspace_id = $1 AND store_id = $2",
      [params.workspaceId, store.id]
    );
    const products = await summarizeProducts(db, params.workspaceId);
    const assets = await summarizeAssetMetadata(db, params.workspaceId);
    const { response, evidence } = constructDraft({
      planId: randomUUID(),
      version: versions.rows[0].version,
      actorId: params.actorId,
      profile,
      profileRevision: store.revision,
      products,
      assets,
      datedInputs,
      recordedAt: new Date().toISOString()
    });
    const plan = response.data;
    const diagnosis = plan.diagnosis;
    const result = await db.query<DraftRow>(
      `
        INSERT INTO store_strategic_plans (
          id, workspace_id, store_id, version, generated_at, created_by,
          readiness_stage, identity_strength, product_clarity, asset_readiness,
          channel_readiness, risk_level, audience_strategy, channel_strategy,
          messaging_strategy, product_priorities, asset_gaps, campaign_suggestions,
          plan_30_60_90, risks, next_action, confidence, limitations,
          source_summary, evidence_snapshot
        ) VALUES (
          $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14::jsonb,
          $15::jsonb,$16::jsonb,$17::jsonb,$18::jsonb,$19::jsonb,$20::jsonb,
          $21,$22::jsonb,$23::jsonb,$24::jsonb,$25::jsonb
        ) RETURNING *
      `,
      [
        plan.planId,
        plan.workspaceId,
        plan.storeProfileId,
        plan.version,
        plan.generatedAt,
        params.actorId,
        diagnosis.readinessStage,
        diagnosis.identityStrength,
        diagnosis.productClarity,
        diagnosis.assetReadiness,
        diagnosis.channelReadiness,
        diagnosis.riskLevel,
        JSON.stringify(plan.audienceStrategy),
        JSON.stringify(plan.channelStrategy),
        JSON.stringify(plan.messagingStrategy),
        JSON.stringify(plan.productPriorities),
        JSON.stringify(plan.assetGaps),
        JSON.stringify(plan.campaignSuggestions),
        JSON.stringify(plan.thirtySixtyNinetyPlan),
        JSON.stringify(plan.risks),
        plan.nextAction,
        JSON.stringify(plan.confidenceScores),
        JSON.stringify(plan.limitations),
        JSON.stringify(plan.sourceInputsSummary),
        JSON.stringify(evidence)
      ]
    );
    await this.audit.createAuditEvent(
      {
        workspaceId: params.workspaceId,
        actorId: params.actorId,
        action: "store_strategy.draft_created",
        resourceType: "store_strategic_plan",
        resourceId: plan.planId,
        correlationId: params.correlationId,
        // Deliberately no raw input ranges, goal text, or evidence payload.
        afterState: {
          planId: plan.planId,
          version: plan.version,
          status: "draft"
        }
      },
      db
    );
    return { outcome: "created", draft: draftProjection(result.rows[0]) };
  }

  // The original response is reconstructed only from the immutable snapshot,
  // scoped to the original actor and workspace. Current authorization is
  // checked by the route before replay. Never copy the restricted evidence
  // into the general idempotency table.
  private async readOriginalDraft(
    db: PgQueryable,
    workspaceId: string,
    actorId: string,
    planId: string
  ): Promise<DraftResponse | null> {
    const result = await db.query<DraftRow>(
      "SELECT * FROM store_strategic_plans WHERE workspace_id = $1 AND id = $2 AND created_by = $3",
      [workspaceId, planId, actorId]
    );
    return result.rows[0] ? draftProjection(result.rows[0]) : null;
  }

  // Non-draft states and cross-workspace ids are invisible in this slice.
  async getLatestDraft(workspaceId: string): Promise<DraftResponse | null> {
    const result = await this.db.query<DraftRow>(
      "SELECT * FROM store_strategic_plans WHERE workspace_id = $1 AND status <> 'archived' ORDER BY version DESC LIMIT 1",
      [workspaceId]
    );
    const row = result.rows[0];
    // Do not silently fall back to an older draft if the newest visible
    // version is in a lifecycle state not implemented by this slice.
    return row?.status === "draft" ? draftProjection(row) : null;
  }

  // Non-draft states and cross-workspace ids are indistinguishable from missing drafts.
  async getDraft(
    workspaceId: string,
    planId: string
  ): Promise<DraftResponse | null> {
    const result = await this.db.query<DraftRow>(
      "SELECT * FROM store_strategic_plans WHERE workspace_id = $1 AND id = $2 AND status = 'draft'",
      [workspaceId, planId]
    );
    return result.rows[0] ? draftProjection(result.rows[0]) : null;
  }
}
