import type { PgQueryable } from "../audit/audit-repository.js";

export interface AssetEvidence {
  total: number;
  active: number;
  activeWithReference: number;
  linkedToProducts: number;
  pendingReview: number;
  unknownRights: number;
  latestUpdate: string | null;
}

// Static SQL projection shared by the strategy inventory snapshot. Keep it
// metadata-only; no raw asset URLs, names or customer evidence are returned.
export const ASSET_EVIDENCE_FIELDS = `count(*)::int AS total,
      count(*) FILTER (WHERE status='active')::int AS active,
      count(*) FILTER (WHERE status='active' AND (url IS NOT NULL OR preview_url IS NOT NULL))::int AS "activeWithReference",
      count(*) FILTER (WHERE product_id IS NOT NULL)::int AS "linkedToProducts",
      count(*) FILTER (WHERE rights_status='needs_review')::int AS "pendingReview",
      count(*) FILTER (WHERE rights_status='unknown')::int AS "unknownRights",
      max(updated_at)::text AS "latestUpdate"`;

export async function summarizeAssetMetadata(
  db: PgQueryable,
  workspaceId: string
): Promise<AssetEvidence> {
  const result = await db.query<AssetEvidence>(
    `
    SELECT ${ASSET_EVIDENCE_FIELDS}
    FROM assets WHERE workspace_id=$1
  `,
    [workspaceId]
  );
  return result.rows[0];
}
