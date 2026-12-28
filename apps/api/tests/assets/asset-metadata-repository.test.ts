import process from "node:process";
import pg from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it
} from "vitest";
import { parseAssetCreateInput } from "../../src/assets/asset-metadata-input.js";
import { AssetMetadataRepository } from "../../src/assets/asset-metadata-repository.js";
import { summarizeAssetMetadata } from "../../src/assets/asset-evidence.js";
import { StoreStrategicPlanRepository } from "../../src/store-strategy/store-strategy-repository.js";
import {
  getRequiredTestDatabaseUrl,
  resetDatabase,
  runMigrationsForTestDatabase
} from "../helpers/test-db.js";

const body = { name: "Asset A", type: "image" };
describe("asset metadata input", () => {
  it("applies defaults and ignores display hint", () => {
    expect(
      parseAssetCreateInput({ ...body, linkedName: "not identity" })
    ).toEqual({
      ...body,
      rightsStatus: "needs_review",
      usageRights: "unknown",
      status: "draft"
    });
  });
  it.each([
    { rightsStatus: "approved" },
    { rightsStatus: "rejected" },
    { rightsStatus: null },
    { workspaceId: "other" },
    { assetId: "fake" },
    { readiness: { score: 100 } },
    { version: "1" },
    { name: "  " },
    { type: "invalid" },
    { linkedProductId: " " },
    { url: null },
    { url: "javascript:alert(1)" },
    { url: "data:image/png;base64,abc" },
    { url: "file:///tmp/a" },
    { url: "https://user:pass@example.invalid/a" },
    { url: "https://@example.invalid/a" },
    { url: "https://example.invalid\\evil" },
    { previewUrl: "https://bad host/a" },
    { source: "x\u0000y" }
  ])("rejects unsafe or noncontract input: %j", (patch) => {
    expect(parseAssetCreateInput({ ...body, ...patch })).toBeNull();
  });
});

const describeDb = process.env.TEST_DATABASE_URL ? describe : describe.skip;
describeDb("asset metadata persistence", () => {
  let pool: pg.Pool;
  let repo: AssetMetadataRepository;
  beforeAll(async () => {
    const url = getRequiredTestDatabaseUrl("asset metadata");
    pool = new pg.Pool({ connectionString: url });
    await resetDatabase(pool);
    runMigrationsForTestDatabase(url);
    repo = new AssetMetadataRepository(pool);
  });
  beforeEach(async () => {
    await pool.query(`INSERT INTO products (product_id,workspace_id,name)
      VALUES ('a1','workspace-a','Canonical name'),('b1','workspace-b','Foreign name')`);
    await pool.query(`INSERT INTO store_profiles (id,workspace_id,store_name)
      VALUES ('store-a','workspace-a','Store A'),('store-b','workspace-b','Store B')`);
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
  const params = {
    workspaceId: "workspace-a",
    actorId: "actor-a",
    idempotencyKey: "asset-key-1",
    body
  };
  async function create(
    patch: Partial<
      Parameters<AssetMetadataRepository["createMetadata"]>[0]
    > = {}
  ) {
    const result = await repo.createMetadata({ ...params, ...patch });
    if (result.outcome !== "created")
      throw new Error("Expected creation: " + result.outcome);
    return result.asset;
  }
  it("creates canonical scoped metadata, with actual product name and minimal audit", async () => {
    const asset = await create({
      body: {
        ...body,
        linkedProductId: "a1",
        linkedName: "spoofed",
        url: "https://example.invalid/private",
        usageRights: "owned",
        status: "active"
      }
    });
    expect(asset.data).toMatchObject({
      workspaceId: "workspace-a",
      linkedProductId: "a1",
      linkedName: "Canonical name",
      rightsStatus: "needs_review",
      usageRights: "owned",
      status: "active",
      version: "1"
    });
    expect(asset.data).not.toHaveProperty("readiness");
    expect(await repo.getAsset("workspace-a", asset.data.assetId)).toEqual(
      asset
    );
    expect(await repo.getAsset("workspace-b", asset.data.assetId)).toBeNull();
    const audit = (await pool.query("SELECT * FROM audit_events")).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      workspace_id: "workspace-a",
      actor_id: "actor-a",
      resource_id: asset.data.assetId,
      action_name: "asset.metadata_created"
    });
    expect(JSON.stringify(audit)).not.toMatch(
      /private|Canonical name|Asset A|spoofed/
    );
  });
  it("returns indistinguishable missing product result and rolls back reservation", async () => {
    for (const linkedProductId of ["b1", "missing"]) {
      expect(
        await repo.createMetadata({
          ...params,
          body: { ...body, linkedProductId }
        })
      ).toEqual({ outcome: "not_found" });
    }
    expect((await pool.query("SELECT * FROM assets")).rowCount).toBe(0);
    expect(
      (await pool.query("SELECT * FROM idempotency_records")).rowCount
    ).toBe(0);
    expect((await pool.query("SELECT * FROM audit_events")).rowCount).toBe(0);
    expect((await create()).data.linkedName).toBeNull();
  });
  it("replays identical concurrent requests, detects conflict, and isolates actor and store", async () => {
    const [one, two] = await Promise.all([
      create(),
      create({
        body: { ...body, rightsStatus: "needs_review", linkedName: "ignored" }
      })
    ]);
    expect(two).toEqual(one);
    expect(
      await repo.createMetadata({
        ...params,
        body: { ...body, name: "changed" }
      })
    ).toEqual({ outcome: "conflict" });
    await pool.query("UPDATE assets SET name='later name' WHERE id=$1", [
      one.data.assetId
    ]);
    expect(await create()).toEqual(one);
    expect((await create({ actorId: "actor-b" })).data.assetId).not.toBe(
      one.data.assetId
    );
    expect(
      (await create({ workspaceId: "workspace-b" })).data.assetId
    ).not.toBe(one.data.assetId);
    expect((await pool.query("SELECT * FROM assets")).rowCount).toBe(3);
    expect((await pool.query("SELECT * FROM audit_events")).rowCount).toBe(3);
  });
  it("enforces foreign keys, paired product identity and unreviewed rights at database boundary", async () => {
    await expect(
      pool.query(
        "INSERT INTO assets (id,workspace_id,name,type,usage_rights,rights_status) VALUES ('x','workspace-a','x','image','unknown','approved')"
      )
    ).rejects.toThrow(/check constraint/);
    await expect(
      pool.query(
        "INSERT INTO assets (id,workspace_id,name,type,usage_rights,product_id,linked_name_snapshot) VALUES ('x','workspace-a','x','image','unknown','b1','foreign')"
      )
    ).rejects.toThrow(/foreign key constraint/);
    await expect(
      pool.query(
        "INSERT INTO assets (id,workspace_id,name,type,usage_rights,linked_name_snapshot) VALUES ('x','workspace-a','x','image','unknown','orphan')"
      )
    ).rejects.toThrow(/check constraint/);
    await expect(
      pool.query(
        "INSERT INTO assets (id,workspace_id,name,type,usage_rights,url) VALUES ('x','workspace-a','x','image','unknown','file:///secret')"
      )
    ).rejects.toThrow(/check constraint/);
  });
  it("rolls back asset and reservation if auditing fails", async () => {
    await pool.query(
      "ALTER TABLE audit_events ADD CONSTRAINT test_asset_audit_fail CHECK (action_name <> 'asset.metadata_created')"
    );
    try {
      await expect(create()).rejects.toThrow(/check constraint/);
      expect((await pool.query("SELECT * FROM assets")).rowCount).toBe(0);
      expect(
        (await pool.query("SELECT * FROM idempotency_records")).rowCount
      ).toBe(0);
    } finally {
      await pool.query(
        "ALTER TABLE audit_events DROP CONSTRAINT test_asset_audit_fail"
      );
    }
    expect((await create()).data.name).toBe(body.name);
  });
  it("paginates within workspace and filters canonical metadata", async () => {
    await create();
    await create({
      idempotencyKey: "asset-key-2",
      body: {
        ...body,
        status: "active",
        linkedProductId: "a1",
        url: "https://example.invalid/a"
      }
    });
    await create({
      idempotencyKey: "asset-key-3",
      body: { ...body, type: "video", rightsStatus: "unknown" }
    });
    await create({ workspaceId: "workspace-b" });
    for (const sort of ["updatedAt:asc", "updatedAt:desc"]) {
      const first = await repo.listAssets("workspace-a", { limit: 2, sort });
      expect(first?.meta).toMatchObject({
        count: 2,
        hasMore: true,
        nextCursor: expect.any(String)
      });
      const second = await repo.listAssets("workspace-a", {
        limit: 2,
        sort,
        cursor: first?.meta.nextCursor
      });
      expect(second?.meta).toEqual({
        count: 1,
        hasMore: false,
        nextCursor: null
      });
      expect(
        new Set(
          [...(first?.data ?? []), ...(second?.data ?? [])].map(
            (a) => a.assetId
          )
        ).size
      ).toBe(3);
      expect(second?.data[0].workspaceId).toBe("workspace-a");
    }
    expect(
      (
        await repo.listAssets("workspace-a", {
          type: "image",
          status: "active",
          linkedProductId: "a1"
        })
      )?.data
    ).toHaveLength(1);
    expect(
      await repo.listAssets("workspace-a", { cursor: "invalid" })
    ).toBeNull();
    expect(
      await repo.listAssets("workspace-a", { sort: "arbitrary SQL" })
    ).toBeNull();
    expect(await summarizeAssetMetadata(pool, "workspace-a")).toMatchObject({
      total: 3,
      active: 1,
      activeWithReference: 1,
      linkedToProducts: 1,
      pendingReview: 2,
      unknownRights: 1
    });
  });
  it("uses actual scoped aggregates without implying rights approval or changing earlier drafts", async () => {
    const strategy = new StoreStrategicPlanRepository(pool);
    const draftParams = {
      workspaceId: "workspace-a",
      actorId: "actor-a",
      idempotencyKey: "draft-key-1",
      body: {
        asOf: "2026-06-01",
        businessGoal: "test",
        monthlyMarketingBudget: { lower: 0, upper: 0, currency: "SAR" },
        averageOrderValue: null,
        currentConversionRate: null
      }
    };
    const first = await strategy.createIdempotentDraft(draftParams);
    if (first.outcome !== "created") throw new Error("Expected initial draft");
    expect(first.draft.data.diagnosis.assetReadiness).toContain("0 سجلًا");
    await create({
      body: {
        ...body,
        status: "active",
        url: "https://example.invalid/a",
        usageRights: "owned"
      }
    });
    await create({ workspaceId: "workspace-b" });
    const latest = await strategy.createIdempotentDraft({
      ...draftParams,
      idempotencyKey: "draft-key-2"
    });
    if (latest.outcome !== "created") throw new Error("Expected later draft");
    expect(latest.draft.data.diagnosis.assetReadiness).toContain("1 سجلًا");
    expect(latest.draft.data.sourceInputsSummary).toContainEqual(
      expect.objectContaining({
        source: "asset_library",
        status: "partial",
        provenance: "canonical_service"
      })
    );
    expect(latest.draft.reviewEvidence.missingRequiredInputs).toContain(
      "asset_library"
    );
    expect(
      await strategy.getDraft("workspace-a", first.draft.data.planId)
    ).toEqual(first.draft);
    expect(await strategy.createIdempotentDraft(draftParams)).toEqual(first);
    expect(JSON.stringify(latest)).not.toContain("example.invalid");
  });
});
