import { createHash, randomUUID } from "node:crypto";
import {
  AuditRepository,
  type PgQueryable,
  type PgTransactionProvider
} from "../audit/audit-repository.js";
import { IdempotencyRepository } from "../idempotency/idempotency-repository.js";
import type { WorkspaceRole } from "../workspace-context-guard.js";
import { StoreProfileRepository } from "../store-profile/store-profile-repository.js";
import { captureStrategyInventory } from "./store-strategy-inventory.js";
import {
  evaluateReviewApplicability,
  hasCapturedReviewEvidence,
  type CapturedReviewEvidence,
  type ReviewApplicability
} from "./store-strategy-review-evidence.js";
import type { components } from "../../../../src/generated/creator-studio-openapi-types/index.js";
import {
  constructDraft,
  type DraftEvidence,
  type DraftResponse
} from "./store-strategy-draft.js";
import {
  parseStoreStrategicPlanInput,
  parseStoreStrategicPlanVersion,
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
  approved_by: string | null;
  approved_at: Date | null;
  self_approved: boolean | null;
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

type SubmittedResponse =
  components["schemas"]["StoreStrategicPlanSubmittedResponse"];
type ReviewResponse = components["schemas"]["StoreStrategicPlanReviewResponse"];
type ApprovalResponse =
  components["schemas"]["StoreStrategicPlanApprovalResponse"];
type ApprovedResponse =
  components["schemas"]["StoreStrategicPlanApprovedResponse"];

function capturedEvidence(row: DraftRow): CapturedReviewEvidence {
  return {
    workspaceId: row.workspace_id,
    storeId: row.store_id,
    evidence: row.evidence_snapshot,
    sourceSummary: row.source_summary
  };
}

// Historical submission replay reconstructs ONLY the immutable projection
// and original applicability, never reads current status as a new decision.
function submittedProjection(
  row: DraftRow,
  applicability: ReviewApplicability
): SubmittedResponse {
  const original = draftProjection(row);
  return {
    ...original,
    applicability,
    data: { ...original.data, status: "ready_for_review", approvedAt: null }
  };
}

function approvalProjection(
  row: DraftRow,
  applicability: ReviewApplicability
): ApprovalResponse | null {
  if (
    row.status !== "approved" ||
    !row.approved_by?.trim() ||
    !row.approved_at ||
    row.approved_at < row.generated_at ||
    row.self_approved !== (row.created_by === row.approved_by)
  )
    return null;
  const original = draftProjection(row);
  return {
    ...original,
    applicability,
    data: {
      ...original.data,
      status: "approved",
      approvedAt: row.approved_at.toISOString()
    },
    reviewEvidence: {
      ...original.reviewEvidence,
      approvedBy: row.approved_by,
      selfApproved: row.self_approved
    }
  };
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

interface SubmitParams extends DraftParams {
  planId: string;
  idempotencyKey: string;
}

interface ApproveParams extends SubmitParams {
  // Only the route's existing workspace membership guard supplies this value.
  verifiedMembershipRole: WorkspaceRole | undefined;
}
type LifecycleFailure = {
  outcome: "invalid_input" | "not_found" | "conflict" | "version_conflict";
};
type LifecycleResult<T, O extends string> =
  | { outcome: O; plan: T }
  | LifecycleFailure;
type SubmitResult = LifecycleResult<SubmittedResponse, "submitted">;
type ApproveResult = LifecycleResult<ApprovalResponse, "approved">;
type LifecycleRejection = "not_found" | "version_conflict";
class LifecycleRejected extends Error {
  constructor(readonly outcome: LifecycleRejection) {
    super("Strategy lifecycle action rejected");
  }
}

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

  async submitForReview(params: SubmitParams): Promise<SubmitResult> {
    return this.executeLifecycle(
      params,
      "store_strategy.submit_review",
      "submitted",
      (db, version) =>
        this.readOriginalSubmission(
          db,
          params.workspaceId,
          params.planId,
          version
        ),
      (db, version) => this.persistSubmission(db, params, version)
    );
  }

  async approve(params: ApproveParams): Promise<ApproveResult> {
    return this.executeLifecycle(
      params,
      "store_strategy.approve",
      "approved",
      (db, version) => this.readOriginalApproval(db, params, version),
      (db, version) => this.persistApproval(db, params, version)
    );
  }

  // One idempotency/transaction boundary for the two exact-version actions.
  // The operation name keeps their keys independent even for the same plan.
  private async executeLifecycle<T, O extends string>(
    params: SubmitParams,
    operationName: string,
    success: O,
    replay: (db: PgQueryable, version: number) => Promise<T | null>,
    persist: (db: PgQueryable, version: number) => Promise<T>
  ): Promise<LifecycleResult<T, O>> {
    const version = parseStoreStrategicPlanVersion(params.body);
    const key = params.idempotencyKey.trim();
    if (
      version === null ||
      !params.actorId.trim() ||
      !params.workspaceId.trim() ||
      !params.planId.trim() ||
      params.planId.includes("\u0000") ||
      key.length < 8 ||
      key.length > 255
    )
      return { outcome: "invalid_input" };
    const scope = {
      workspaceId: params.workspaceId,
      actorId: params.actorId,
      operationName,
      idempotencyKey: key
    };
    const fingerprint = createHash("sha256")
      .update(JSON.stringify([params.planId, version]))
      .digest("hex");
    try {
      return await this.audit.withTransaction(
        async (db): Promise<LifecycleResult<T, O>> => {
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
              record.responseStatusCode !== 200 ||
              record.resourceId !== params.planId
            )
              return { outcome: "conflict" };
            const original = await replay(db, version);
            if (!original)
              throw new Error("Strategy lifecycle replay reference missing");
            return { outcome: success, plan: original };
          }
          const result = await persist(db, version);
          const completed = await idempotency.markIdempotencyRecordCompleted({
            ...scope,
            responseStatusCode: 200,
            responseBody: null,
            resourceId: params.planId
          });
          if (!completed)
            throw new Error(
              "Strategy lifecycle replay record was not completed"
            );
          return { outcome: success, plan: result };
        }
      );
    } catch (error) {
      if (error instanceof LifecycleRejected) return { outcome: error.outcome };
      throw error;
    }
  }

  private async readOriginalSubmission(
    db: PgQueryable,
    workspaceId: string,
    planId: string,
    version: number
  ): Promise<SubmittedResponse | null> {
    const result = await db.query<DraftRow>(
      "SELECT * FROM store_strategic_plans WHERE workspace_id=$1 AND id=$2 AND version=$3 AND status IN ('ready_for_review','approved')",
      [workspaceId, planId, version]
    );
    const row = result.rows[0];
    return row && hasCapturedReviewEvidence(capturedEvidence(row))
      ? submittedProjection(row, "current")
      : null;
  }

  private async persistSubmission(
    db: PgQueryable,
    params: SubmitParams,
    version: number
  ): Promise<SubmittedResponse> {
    const row = await this.lockVersion(db, params);
    if (
      row.version !== version ||
      row.status !== "draft" ||
      (await evaluateReviewApplicability(db, capturedEvidence(row))) !==
        "current"
    ) {
      throw new LifecycleRejected("version_conflict");
    }
    // Only lifecycle changes; the DB trigger independently protects the
    // immutable plan and evidence. The row lock gives different keys a
    // single winner, including concurrent actors; no automatic submission.
    const updated = await db.query<DraftRow>(
      "UPDATE store_strategic_plans SET status='ready_for_review' WHERE workspace_id=$1 AND id=$2 AND version=$3 AND status='draft' RETURNING *",
      [params.workspaceId, params.planId, version]
    );
    if (!updated.rows[0]) throw new LifecycleRejected("version_conflict");
    const identity = { planId: row.id, version: row.version };
    await this.audit.createAuditEvent(
      {
        workspaceId: params.workspaceId,
        actorId: params.actorId,
        action: "store_strategy.submitted_for_review",
        resourceType: "store_strategic_plan",
        resourceId: row.id,
        correlationId: params.correlationId,
        beforeState: { ...identity, status: "draft" },
        afterState: { ...identity, status: "ready_for_review" }
      },
      db
    );
    return submittedProjection(updated.rows[0], "current");
  }

  private async lockVersion(
    db: PgQueryable,
    params: SubmitParams
  ): Promise<DraftRow> {
    const result = await db.query<DraftRow>(
      "SELECT * FROM store_strategic_plans WHERE workspace_id=$1 AND id=$2 FOR UPDATE",
      [params.workspaceId, params.planId]
    );
    const row = result.rows[0];
    if (!row) throw new LifecycleRejected("not_found");
    return row;
  }

  private async readOriginalApproval(
    db: PgQueryable,
    params: ApproveParams,
    version: number
  ): Promise<ApprovalResponse | null> {
    const result = await db.query<DraftRow>(
      "SELECT * FROM store_strategic_plans WHERE workspace_id=$1 AND id=$2 AND version=$3 AND status='approved' AND approved_by=$4",
      [params.workspaceId, params.planId, version, params.actorId]
    );
    const row = result.rows[0];
    return row && hasCapturedReviewEvidence(capturedEvidence(row))
      ? approvalProjection(row, "current")
      : null;
  }

  private async persistApproval(
    db: PgQueryable,
    params: ApproveParams,
    version: number
  ): Promise<ApprovalResponse> {
    const row = await this.lockVersion(db, params);
    const selfApproved = row.created_by === params.actorId;
    const role = params.verifiedMembershipRole;
    const canSelfApprove = role === "owner" || role === "admin";
    if (
      row.version !== version ||
      row.status !== "ready_for_review" ||
      (selfApproved && !canSelfApprove) ||
      (await evaluateReviewApplicability(db, capturedEvidence(row))) !==
        "current"
    )
      throw new LifecycleRejected("version_conflict");

    // Approval time and selfApproved are server-derived, never caller input.
    const updated = await db.query<DraftRow>(
      "UPDATE store_strategic_plans SET status='approved', approved_by=$4, approved_at=clock_timestamp(), self_approved=$5 WHERE workspace_id=$1 AND id=$2 AND version=$3 AND status='ready_for_review' RETURNING *",
      [params.workspaceId, params.planId, version, params.actorId, selfApproved]
    );
    const approved =
      updated.rows[0] && approvalProjection(updated.rows[0], "current");
    if (!approved)
      throw new Error("Strategy approval metadata was not persisted");

    const identity = { planId: row.id, version: row.version };
    await this.audit.createAuditEvent(
      {
        workspaceId: params.workspaceId,
        actorId: params.actorId,
        action: "store_strategy.approved",
        resourceType: "store_strategic_plan",
        resourceId: row.id,
        correlationId: params.correlationId,
        beforeState: { ...identity, status: "ready_for_review" },
        afterState: {
          ...identity,
          status: "approved",
          approvedBy: params.actorId,
          approvedAt: approved.data.approvedAt,
          selfApproved,
          ...(selfApproved && canSelfApprove
            ? { verifiedMembershipRole: role }
            : {})
        }
      },
      db
    );
    return approved;
  }

  private async freshApplicability(
    row: DraftRow
  ): Promise<ReviewApplicability> {
    try {
      return await this.audit.withTransaction((db) =>
        evaluateReviewApplicability(db, capturedEvidence(row))
      );
    } catch {
      // Required live source is unavailable. Preserve historical lifecycle;
      // never claim current or fabricate empty inventory.
      return "unverified";
    }
  }

  private async reviewProjection(
    row: DraftRow | undefined
  ): Promise<ReviewResponse | null> {
    if (!row) return null;
    if (row.status === "draft") return draftProjection(row);
    if (!hasCapturedReviewEvidence(capturedEvidence(row))) return null;
    if (row.status === "ready_for_review")
      return submittedProjection(row, await this.freshApplicability(row));
    if (row.status === "approved")
      return approvalProjection(row, await this.freshApplicability(row));
    return null;
  }

  private async approvedProjection(
    row: DraftRow | undefined
  ): Promise<ApprovedResponse | null> {
    if (
      row?.status !== "approved" ||
      !hasCapturedReviewEvidence(capturedEvidence(row))
    )
      return null;
    const approved = approvalProjection(
      row,
      await this.freshApplicability(row)
    );
    if (!approved) return null;
    // Explicit allowlist of envelope fields; never spread the restricted review
    // projection, approval actor metadata, or raw source snapshot to readers.
    return {
      projection: "approved",
      applicability: approved.applicability,
      data: approved.data
    };
  }

  async getLatestReview(workspaceId: string): Promise<ReviewResponse | null> {
    const result = await this.db.query<DraftRow>(
      "SELECT * FROM store_strategic_plans WHERE workspace_id=$1 AND status <> 'archived' ORDER BY version DESC LIMIT 1",
      [workspaceId]
    );
    return this.reviewProjection(result.rows[0]);
  }

  async getReview(
    workspaceId: string,
    planId: string
  ): Promise<ReviewResponse | null> {
    const result = await this.db.query<DraftRow>(
      "SELECT * FROM store_strategic_plans WHERE workspace_id=$1 AND id=$2 AND status IN ('draft','ready_for_review','approved')",
      [workspaceId, planId]
    );
    return this.reviewProjection(result.rows[0]);
  }

  async getLatestApproved(
    workspaceId: string
  ): Promise<ApprovedResponse | null> {
    const result = await this.db.query<DraftRow>(
      "SELECT * FROM store_strategic_plans WHERE workspace_id=$1 AND status='approved' ORDER BY version DESC LIMIT 1",
      [workspaceId]
    );
    return this.approvedProjection(result.rows[0]);
  }

  async getApproved(
    workspaceId: string,
    planId: string
  ): Promise<ApprovedResponse | null> {
    const result = await this.db.query<DraftRow>(
      "SELECT * FROM store_strategic_plans WHERE workspace_id=$1 AND id=$2 AND status='approved'",
      [workspaceId, planId]
    );
    return this.approvedProjection(result.rows[0]);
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
    const inventory = await captureStrategyInventory(db, params.workspaceId);
    const { response, evidence } = constructDraft({
      planId: randomUUID(),
      version: versions.rows[0].version,
      actorId: params.actorId,
      profile,
      profileRevision: store.revision,
      ...inventory,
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
