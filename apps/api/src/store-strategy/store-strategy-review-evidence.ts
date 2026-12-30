import { isDeepStrictEqual } from "node:util";
import type { PgQueryable } from "../audit/audit-repository.js";
import { StoreProfileRepository } from "../store-profile/store-profile-repository.js";
import {
  missingProfileInputs,
  type DraftEvidence,
  type DraftResponse
} from "./store-strategy-draft.js";
import { parseStoreStrategicPlanInput } from "./store-strategy-input.js";
import { captureStrategyInventory } from "./store-strategy-inventory.js";

export interface CapturedReviewEvidence {
  workspaceId: string;
  storeId: string;
  evidence: DraftEvidence;
  sourceSummary: DraftResponse["data"]["sourceInputsSummary"];
}

export type ReviewApplicability = DraftResponse["applicability"];

const digestPattern = /^[a-f0-9]{64}$/u;

function validRequiredSource(
  summaries: CapturedReviewEvidence["sourceSummary"],
  source: string,
  provenance: string,
  allowPartial = false
): boolean {
  const matched = summaries.filter((summary) => summary.source === source);
  if (matched.length !== 1) return false;
  const item = matched[0];
  return (
    item.provenance === provenance &&
    typeof item.asOf === "string" &&
    Number.isFinite(Date.parse(item.asOf)) &&
    (item.status === "available" || (allowPartial && item.status === "partial"))
  );
}

function validCapturedProfile(
  evidence: DraftEvidence,
  storeId: string
): boolean {
  const profile = evidence.profileSnapshot;
  return Boolean(
    profile &&
    profile.id === storeId &&
    typeof profile.revision === "string" &&
    profile.revision.trim() &&
    Array.isArray(profile.missingRequiredInputs) &&
    profile.missingRequiredInputs.length === 0
  );
}

function validCapturedInventory(evidence: DraftEvidence): boolean {
  const revisions = evidence.inventoryRevisions;
  return Boolean(
    evidence.productSummary &&
    evidence.assetSummary &&
    revisions?.algorithm === "id-version-sha256-v1" &&
    typeof revisions.productCatalog === "string" &&
    typeof revisions.assetLibrary === "string" &&
    digestPattern.test(revisions.productCatalog) &&
    digestPattern.test(revisions.assetLibrary)
  );
}

const DECLARED = "merchant_declared";
const CANONICAL = "canonical_service";

// A legacy or incomplete capture can be read as a draft, not promoted by
// silently replacing its inputs with live values or reinterpreting its gaps.
export function hasCapturedReviewEvidence(
  captured: CapturedReviewEvidence
): boolean {
  const { evidence, sourceSummary, storeId } = captured;
  if (
    !validCapturedProfile(evidence, storeId) ||
    !validCapturedInventory(evidence) ||
    !Array.isArray(evidence.missingRequiredInputs) ||
    evidence.missingRequiredInputs.length !== 0 ||
    evidence.source !== DECLARED ||
    !parseStoreStrategicPlanInput(evidence.datedInputs) ||
    !Array.isArray(sourceSummary)
  )
    return false;
  return (
    validRequiredSource(sourceSummary, "store_profile", DECLARED) &&
    validRequiredSource(sourceSummary, "policies", DECLARED) &&
    validRequiredSource(sourceSummary, "product_catalog", CANONICAL) &&
    validRequiredSource(sourceSummary, "asset_library", CANONICAL) &&
    validRequiredSource(sourceSummary, "dated_strategy_inputs", DECLARED, true)
  );
}

// Caller must supply a transaction. Lock only the scoped profile row to
// preserve its revision through the check. The canonical inventory helper
// observes both catalogs in one MVCC statement, so an overlapping edit can
// be ordered after this observation; later reads/approval revalidate again.
// No global locks or cross-workspace dependencies.
export async function evaluateReviewApplicability(
  db: PgQueryable,
  captured: CapturedReviewEvidence
): Promise<ReviewApplicability> {
  if (!hasCapturedReviewEvidence(captured)) return "unverified";
  const { workspaceId, storeId, evidence } = captured;
  const result = await db.query<{ id: string; revision: string }>(
    "SELECT id, updated_at::text AS revision FROM store_profiles WHERE workspace_id=$1 AND id=$2 FOR SHARE",
    [workspaceId, storeId]
  );
  const current = result.rows[0];
  if (!current) return "unverified";
  if (current.revision !== evidence.profileSnapshot.revision) return "stale";
  const profile = await new StoreProfileRepository(db).get(workspaceId, db);
  if (!profile || profile.id !== storeId || profile.workspaceId !== workspaceId)
    return "unverified";
  if (
    missingProfileInputs(profile).length !== 0 ||
    !isDeepStrictEqual(
      profile.preferredChannels ?? [],
      evidence.profileSnapshot.declaredMarketingChannels
    )
  )
    return "stale";
  const inventory = await captureStrategyInventory(db, workspaceId);
  return isDeepStrictEqual(inventory.products, evidence.productSummary) &&
    isDeepStrictEqual(inventory.assets, evidence.assetSummary) &&
    isDeepStrictEqual(inventory.inventoryRevisions, evidence.inventoryRevisions)
    ? "current"
    : "stale";
}
