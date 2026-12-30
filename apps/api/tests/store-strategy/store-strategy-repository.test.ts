import process from "node:process";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { parseStoreStrategicPlanInput } from "../../src/store-strategy/store-strategy-input.js";
import type { DraftEvidence } from "../../src/store-strategy/store-strategy-draft.js";
import { StoreStrategicPlanRepository } from "../../src/store-strategy/store-strategy-repository.js";
import {
  getRequiredTestDatabaseUrl,
  resetDatabase,
  runMigrationsForTestDatabase
} from "../helpers/test-db.js";

const now = new Date("2026-12-28T12:00:00Z");
const body = {
  asOf: "2026-06-01",
  businessGoal: "private test goal",
  monthlyMarketingBudget: { lower: 0, upper: 0, currency: "SAR" },
  averageOrderValue: null,
  currentConversionRate: null,
  grossMargin: { lower: -25, upper: 0 }
};

describe("store strategy dated input", () => {
  it("preserves zero, negative margin, and explicit unknowns", () => {
    expect(parseStoreStrategicPlanInput(body, now)).toEqual(body);
  });
  it.each([
    { asOf: "2026-02-30" },
    { asOf: "2027-01-01" },
    { businessGoal: "   " },
    { businessGoal: "bad\u0000goal" },
    { monthlyMarketingBudget: { lower: 10, upper: 5, currency: "SAR" } },
    { monthlyMarketingBudget: { lower: -1, upper: 0, currency: "SAR" } },
    { monthlyMarketingBudget: { lower: 0, upper: 0, currency: "ZZZ" } },
    { currentConversionRate: { lower: 0, upper: 101 } },
    { currentConversionRate: { lower: -1, upper: 0 } },
    { averageOrderValue: undefined },
    { extra: true }
  ])("rejects malformed or unknown fields: %j", (patch) => {
    expect(parseStoreStrategicPlanInput({ ...body, ...patch }, now)).toBeNull();
  });
});

const describeDb = process.env.TEST_DATABASE_URL ? describe : describe.skip;
describeDb("store strategic plan draft persistence", () => {
  let pool: pg.Pool;
  let repository: StoreStrategicPlanRepository;

  beforeAll(async () => {
    const url = getRequiredTestDatabaseUrl("strategy repository");
    pool = new pg.Pool({ connectionString: url });
    await resetDatabase(pool);
    runMigrationsForTestDatabase(url);
    repository = new StoreStrategicPlanRepository(pool);
  });
  afterEach(async () => {
    await pool.query(
      "TRUNCATE assets, store_strategic_plans, store_profiles, products, audit_events, idempotency_records"
    );
  });
  afterAll(async () => {
    if (pool) {
      await resetDatabase(pool);
      await pool.end();
    }
  });

  async function seed() {
    await pool.query(`INSERT INTO store_profiles (id,workspace_id,store_name)
      VALUES ('store-a','workspace-a','private profile A'),('store-b','workspace-b','private profile B')`);
    await pool.query(`INSERT INTO products (product_id,workspace_id,name,category,status,description,image_url)
      VALUES ('a1','workspace-a','private product A','cat','active','description','https://example.invalid/a'),
      ('a2','workspace-a','unlisted','cat','draft',null,null),
      ('a3','workspace-a','archived','other','archived',null,null),
      ('b1','workspace-b','private other tenant','other','active','description','https://example.invalid/b')`);
  }
  async function create(workspaceId = "workspace-a") {
    const result = await repository.createDraft({
      workspaceId,
      actorId: "actor-a",
      body,
      correlationId: "test-request"
    });
    if (result.outcome !== "created")
      throw new Error("Expected draft creation");
    return result.draft;
  }

  it("rejects missing canonical profile and invalid input without writing", async () => {
    expect(
      await repository.createDraft({
        workspaceId: "workspace-a",
        actorId: "actor-a",
        body
      })
    ).toEqual({ outcome: "not_found" });
    await seed();
    expect(
      await repository.createDraft({
        workspaceId: "workspace-a",
        actorId: "actor-a",
        body: { ...body, extra: true }
      })
    ).toEqual({ outcome: "invalid_input" });
    expect(
      (await pool.query("SELECT * FROM store_strategic_plans")).rowCount
    ).toBe(0);
    expect((await pool.query("SELECT * FROM audit_events")).rowCount).toBe(0);
  });

  it("reads actual scoped catalog, persists private evidence, and exposes only the review projection", async () => {
    await seed();
    const draft = await create();
    expect(draft).toMatchObject({
      projection: "review",
      applicability: "unverified",
      data: {
        workspaceId: "workspace-a",
        storeProfileId: "store-a",
        version: 1,
        status: "draft",
        approvedAt: null,
        assetGaps: expect.any(Array),
        productPriorities: [],
        campaignSuggestions: []
      },
      reviewEvidence: {
        datedInputs: body,
        source: "merchant_declared",
        missingRequiredInputs: expect.arrayContaining([
          "businessCategory",
          "policies"
        ]),
        createdBy: "actor-a",
        approvedBy: null,
        selfApproved: null
      }
    });
    expect(draft.reviewEvidence.missingRequiredInputs).not.toContain(
      "asset_library"
    );
    expect(draft.data.assetGaps).toContain("لا توجد سجلات أصول في المكتبة.");
    expect(draft.data.sourceInputsSummary).toHaveLength(8);
    expect(draft.data.sourceInputsSummary).toContainEqual({
      source: "asset_library",
      status: "available",
      asOf: expect.any(String),
      provenance: "canonical_service"
    });
    expect(draft.data.sourceInputsSummary).toContainEqual(
      expect.objectContaining({
        source: "product_catalog",
        status: "available",
        provenance: "canonical_service"
      })
    );
    expect(JSON.stringify(draft.data)).not.toContain(body.businessGoal);
    expect(JSON.stringify(draft)).not.toMatch(
      /private profile|private product|private other tenant/
    );
    const stored = (
      await pool.query(
        "SELECT evidence_snapshot FROM store_strategic_plans WHERE id = $1",
        [draft.data.planId]
      )
    ).rows[0].evidence_snapshot;
    expect(stored.productSummary).toMatchObject({
      total: 3,
      active: 1,
      activeWithDescription: 1,
      activeWithMediaReference: 1,
      activeCategories: 1
    });
    const events = (await pool.query("SELECT * FROM audit_events")).rows;
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      action_name: "store_strategy.draft_created",
      workspace_id: "workspace-a",
      actor_id: "actor-a",
      resource_id: draft.data.planId,
      after_state: { planId: draft.data.planId, version: 1, status: "draft" }
    });
    expect(JSON.stringify(events)).not.toContain(body.businessGoal);
    expect(await repository.getDraft("workspace-a", draft.data.planId)).toEqual(
      draft
    );
    expect(
      await repository.getDraft("workspace-b", draft.data.planId)
    ).toBeNull();
  });

  it("serializes concurrent versions, preserves old snapshots and isolates workspaces", async () => {
    await seed();
    const drafts = await Promise.all(Array.from({ length: 4 }, () => create()));
    expect(drafts.map((d) => d.data.version).sort()).toEqual([1, 2, 3, 4]);
    const old = drafts.find((d) => d.data.version === 1)!;
    const other = await create("workspace-b");
    expect(other.data.version).toBe(1);
    await pool.query(
      "UPDATE store_profiles SET store_name='changed' WHERE id='store-a'"
    );
    await pool.query(
      "UPDATE products SET status='active' WHERE product_id='a2'"
    );
    const newer = await create();
    expect(newer.data.version).toBe(5);
    expect(newer.data.diagnosis.productClarity).not.toEqual(
      old.data.diagnosis.productClarity
    );
    expect(await repository.getDraft("workspace-a", old.data.planId)).toEqual(
      old
    );
    expect((await pool.query("SELECT * FROM audit_events")).rowCount).toBe(6);
  });

  async function storedEvidence(planId: string): Promise<DraftEvidence> {
    const result = await pool.query<{ evidence_snapshot: DraftEvidence }>(
      "SELECT evidence_snapshot FROM store_strategic_plans WHERE id=$1",
      [planId]
    );
    return result.rows[0].evidence_snapshot;
  }

  it("records stable private revision digests for verified empty inventories and isolates other workspaces", async () => {
    await pool.query(
      "INSERT INTO store_profiles (id,workspace_id,store_name) VALUES ('store-a','workspace-a','Empty A'),('store-b','workspace-b','Other B')"
    );
    const first = await create();
    const before = await storedEvidence(first.data.planId);
    expect(before.inventoryRevisions).toEqual({
      algorithm: "id-version-sha256-v1",
      productCatalog: expect.stringMatching(/^[a-f0-9]{64}$/u),
      assetLibrary: expect.stringMatching(/^[a-f0-9]{64}$/u)
    });
    expect(before.productSummary.total).toBe(0);
    expect(before.assetSummary?.total).toBe(0);
    await pool.query(
      "INSERT INTO products (product_id,workspace_id,name) VALUES ('foreign-product','workspace-b','Other')"
    );
    await pool.query(
      "INSERT INTO assets (id,workspace_id,name,type,usage_rights) VALUES ('foreign-asset','workspace-b','Other','image','unknown')"
    );
    const second = await storedEvidence((await create()).data.planId);
    expect(second.inventoryRevisions).toEqual(before.inventoryRevisions);
    await pool.query(
      "INSERT INTO products (product_id,workspace_id,name) VALUES ('local-product','workspace-a','Local')"
    );
    const third = await storedEvidence((await create()).data.planId);
    expect(third.inventoryRevisions?.productCatalog).not.toEqual(
      before.inventoryRevisions?.productCatalog
    );
    expect(third.inventoryRevisions?.assetLibrary).toEqual(
      before.inventoryRevisions?.assetLibrary
    );
    expect(JSON.stringify(first)).not.toContain("inventoryRevisions");
    expect(JSON.stringify(first)).not.toContain(
      before.inventoryRevisions!.productCatalog
    );
  });

  it("detects committed older-transaction updates that leave both scope aggregates and max timestamps unchanged", async () => {
    await seed();
    await pool.query(
      "INSERT INTO assets (id,workspace_id,name,type,usage_rights,status,url) VALUES ('asset-one','workspace-a','First','image','owned','active','https://example.invalid/old')"
    );
    const earlier = await pool.connect();
    try {
      await earlier.query("BEGIN");
      const earlyTime = (await earlier.query("SELECT now()::text AS started"))
        .rows[0].started;
      // A later transaction creates the highest updated_at in each catalog.
      await pool.query(
        "INSERT INTO products (product_id,workspace_id,name,status,description) VALUES ('later-product','workspace-a','Later','active','later')"
      );
      await pool.query(
        "INSERT INTO assets (id,workspace_id,name,type,usage_rights,status,url) VALUES ('later-asset','workspace-a','Later','image','owned','active','https://example.invalid/later')"
      );
      const params = {
        workspaceId: "workspace-a",
        actorId: "actor-a",
        body,
        idempotencyKey: "revision-race-original"
      };
      const original = await repository.createIdempotentDraft(params);
      if (original.outcome !== "created")
        throw new Error("Expected original draft");
      const before = await storedEvidence(original.draft.data.planId);
      expect(before.productSummary.latestUpdate! > earlyTime).toBe(true);
      expect(before.assetSummary!.latestUpdate! > earlyTime).toBe(true);
      await earlier.query(
        "UPDATE products SET description='changed description',version=version+1 WHERE product_id='a1'"
      );
      await earlier.query(
        "UPDATE assets SET url='https://example.invalid/changed',version=version+1 WHERE id='asset-one'"
      );
      await earlier.query("COMMIT");

      const newer = await create();
      const after = await storedEvidence(newer.data.planId);
      // The previous summary-only comparison could not detect either change.
      expect(after.productSummary).toEqual(before.productSummary);
      expect(after.assetSummary).toEqual(before.assetSummary);
      expect(after.inventoryRevisions?.productCatalog).not.toEqual(
        before.inventoryRevisions?.productCatalog
      );
      expect(after.inventoryRevisions?.assetLibrary).not.toEqual(
        before.inventoryRevisions?.assetLibrary
      );
      expect(await storedEvidence(original.draft.data.planId)).toEqual(before);
      expect(await repository.createIdempotentDraft(params)).toEqual(original);
      expect(JSON.stringify(original)).not.toContain("inventoryRevisions");
      expect(JSON.stringify(newer)).not.toContain("inventoryRevisions");
      expect(
        JSON.stringify((await pool.query("SELECT * FROM audit_events")).rows)
      ).not.toContain(before.inventoryRevisions!.productCatalog);
    } finally {
      await earlier.query("ROLLBACK");
      earlier.release();
    }
  });

  it("enforces database scope, unique version, immutable snapshot and lifecycle integrity", async () => {
    await seed();
    const {
      data: { planId }
    } = await create();
    const clone = `INSERT INTO store_strategic_plans SELECT (jsonb_populate_record(NULL::store_strategic_plans,to_jsonb(p)||$2::jsonb)).* FROM store_strategic_plans p WHERE id=$1`;
    await expect(
      pool.query(clone, [
        planId,
        JSON.stringify({
          id: "foreign",
          workspace_id: "workspace-b",
          version: 2
        })
      ])
    ).rejects.toMatchObject({ code: "23503" });
    await expect(
      pool.query(clone, [planId, JSON.stringify({ id: "duplicate" })])
    ).rejects.toMatchObject({ code: "23505" });
    await expect(
      pool.query(
        "UPDATE store_strategic_plans SET evidence_snapshot='{}'::jsonb WHERE id=$1",
        [planId]
      )
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      pool.query(
        "UPDATE store_strategic_plans SET status='approved',approved_by='actor-a',approved_at=now(),self_approved=true WHERE id=$1",
        [planId]
      )
    ).rejects.toMatchObject({ code: "23514" });
    expect(
      (await repository.getDraft("workspace-a", planId))?.data.status
    ).toBe("draft");
  });

  it("rolls back the draft and version allocation when the audit insert fails", async () => {
    await seed();
    await pool.query(
      "ALTER TABLE audit_events ADD CONSTRAINT test_reject_strategy CHECK (action_name <> 'store_strategy.draft_created')"
    );
    try {
      await expect(create()).rejects.toMatchObject({ code: "23514" });
      expect(
        (await pool.query("SELECT * FROM store_strategic_plans")).rowCount
      ).toBe(0);
    } finally {
      await pool.query(
        "ALTER TABLE audit_events DROP CONSTRAINT test_reject_strategy"
      );
    }
    expect((await create()).data.version).toBe(1);
  });
});
