import type { PgQueryable } from "../audit/audit-repository.js";
import {
  ASSET_EVIDENCE_FIELDS,
  type AssetEvidence
} from "../assets/asset-evidence.js";
import type { ProductEvidence } from "./store-strategy-draft.js";

// This private evidence version identifies the digest encoding, not the
// StoreStrategicPlan version. A legacy draft without these digests cannot
// prove current inventory revisions and must never be silently backfilled.
export interface InventoryRevisions {
  algorithm: "id-version-sha256-v1";
  productCatalog: string;
  assetLibrary: string;
}

export interface CandidateProduct {
  productId: string;
  hasPositivePrice: boolean;
}

export interface StrategyInventory {
  products: ProductEvidence;
  candidateProducts: CandidateProduct[];
  assets: AssetEvidence;
  inventoryRevisions: InventoryRevisions;
}

interface InventoryRow {
  products: ProductEvidence & { revision: string };
  candidateProducts: CandidateProduct[];
  assets: AssetEvidence & { revision: string };
}

// Both aggregates and digests are computed in one MVCC statement snapshot.
// A max(updated_at) alone misses older-started transactions committing late.
// Exact canonical ID + monotonic row version detects those updates. JSON
// tuples avoid separator ambiguity; C ordering makes the digest stable.
export async function captureStrategyInventory(
  db: PgQueryable,
  workspaceId: string
): Promise<StrategyInventory> {
  const result = await db.query<InventoryRow>(
    `
    WITH product_evidence AS (
      SELECT count(*)::int AS total,
        count(*) FILTER (WHERE status = 'active')::int AS active,
        count(*) FILTER (WHERE status = 'active' AND nullif(btrim(description), '') IS NOT NULL)::int AS "activeWithDescription",
        count(*) FILTER (WHERE status = 'active' AND (
          nullif(btrim(image_url), '') IS NOT NULL OR nullif(btrim(video_url), '') IS NOT NULL
        ))::int AS "activeWithMediaReference",
        count(DISTINCT nullif(btrim(category), '')) FILTER (WHERE status = 'active')::int AS "activeCategories",
        max(updated_at)::text AS "latestUpdate",
        encode(sha256(convert_to(coalesce(jsonb_agg(jsonb_build_array(product_id, version) ORDER BY product_id COLLATE "C"), '[]'::jsonb)::text, 'UTF8')), 'hex') AS revision
      FROM products WHERE workspace_id = $1
    ), candidates AS (
      SELECT product_id, coalesce(price > 0, false) AS has_price
      FROM products
      WHERE workspace_id = $1 AND status = 'active' AND stock_status = 'available'
        AND description ~ '[^[:space:]]'
      ORDER BY product_id COLLATE "C" LIMIT 101
    ), asset_evidence AS (
      SELECT ${ASSET_EVIDENCE_FIELDS},
        encode(sha256(convert_to(coalesce(jsonb_agg(jsonb_build_array(id, version) ORDER BY id COLLATE "C"), '[]'::jsonb)::text, 'UTF8')), 'hex') AS revision
      FROM assets WHERE workspace_id = $1
    )
    SELECT to_jsonb(product_evidence) AS products, to_jsonb(asset_evidence) AS assets,
      (SELECT coalesce(jsonb_agg(jsonb_build_object('productId', product_id, 'hasPositivePrice', has_price)
        ORDER BY product_id COLLATE "C"), '[]'::jsonb) FROM candidates) AS "candidateProducts"
    FROM product_evidence CROSS JOIN asset_evidence
    `,
    [workspaceId]
  );
  const row = result.rows[0];
  if (!row) throw new Error("Strategy inventory snapshot unavailable");
  const { revision: productCatalog, ...products } = row.products;
  const { revision: assetLibrary, ...assets } = row.assets;
  return {
    products,
    candidateProducts: row.candidateProducts,
    assets,
    inventoryRevisions: {
      algorithm: "id-version-sha256-v1",
      productCatalog,
      assetLibrary
    }
  };
}
