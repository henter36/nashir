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
import {
  parseAssetCreateInput,
  parseAssetUpdateInput,
  parseAssetExpectedVersion
} from "../../src/assets/asset-metadata-input.js";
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

describe("asset update validation", () => {
  it("preserves omitted create defaults and ignores a display hint", () => {
    expect(
      parseAssetUpdateInput({ name: "Updated", linkedName: "fake" })
    ).toEqual({ name: "Updated" });
    expect(
      parseAssetUpdateInput({
        status: "archived",
        usageRights: "licensed",
        rightsStatus: "unknown"
      })
    ).toEqual({
      status: "archived",
      usageRights: "licensed",
      rightsStatus: "unknown"
    });
  });
  it.each([
    {},
    { linkedName: "hint only" },
    { linkedProductId: null },
    { linkedProductId: "" },
    { workspaceId: "other" },
    { assetId: "fake" },
    { version: "2" },
    { rightsStatus: "approved" },
    { rightsStatus: "rejected" },
    { rightsStatus: null },
    { name: " " },
    { url: null },
    { previewUrl: "https://user:pw@example.invalid/a" },
    { quality: "x\u0000y" },
    [],
    null
  ])("rejects invalid or non-writable metadata: %j", (payload) => {
    expect(parseAssetUpdateInput(payload)).toBeNull();
  });
  it.each([
    ["1", undefined, 1],
    ['"2"', undefined, 2],
    [undefined, "3", 3],
    ['"4"', "4", 4],
    [undefined, undefined, null],
    ["*", undefined, null],
    ['W/"1"', undefined, null],
    ["1, 2", undefined, null],
    ["1", "2", null],
    ["0", undefined, null],
    ["01", undefined, null],
    ["2147483648", undefined, null],
    [undefined, '"1"', null],
    [["1", "1"], undefined, null]
  ])("validates exact version tokens (%j, %j)", (match, version, expected) => {
    expect(parseAssetExpectedVersion(match, version, [])).toBe(expected);
  });
  it("rejects duplicate headers even when the values agree", () => {
    expect(
      parseAssetExpectedVersion("1", undefined, [
        "If-Match",
        "1",
        "if-match",
        "1"
      ])
    ).toBeNull();
    expect(
      parseAssetExpectedVersion(undefined, "1", [
        "X-Resource-Version",
        "1",
        "x-resource-version",
        "1"
      ])
    ).toBeNull();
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
  const updateParams = {
    workspaceId: "workspace-a",
    actorId: "actor-a",
    expectedVersion: 1
  };
  it("updates canonical metadata and product link atomically, preserves omitted fields and create replay", async () => {
    const original = await create({
      body: {
        ...body,
        linkedProductId: "a1",
        url: "https://example.invalid/private",
        status: "active",
        usageRights: "owned",
        rightsStatus: "unknown"
      }
    });
    await pool.query(
      "INSERT INTO products (product_id,workspace_id,name) VALUES ('a2','workspace-a','Canonical name')"
    );
    const result = await repo.updateMetadata({
      ...updateParams,
      assetId: original.data.assetId,
      correlationId: "asset-edit-test",
      body: {
        name: "Changed asset",
        linkedProductId: "a2",
        linkedName: "forged"
      }
    });
    expect(result.outcome).toBe("updated");
    if (result.outcome !== "updated") throw new Error("Expected edit");
    expect(result.asset.data).toEqual({
      ...original.data,
      name: "Changed asset",
      linkedProductId: "a2",
      linkedName: "Canonical name",
      version: "2",
      updatedAt: expect.any(String)
    });
    expect(result.asset.warnings).toEqual(original.warnings);
    expect(await repo.getAsset("workspace-a", original.data.assetId)).toEqual(
      result.asset
    );
    expect(
      await create({
        body: {
          ...body,
          linkedProductId: "a1",
          url: "https://example.invalid/private",
          status: "active",
          usageRights: "owned",
          rightsStatus: "unknown"
        }
      })
    ).toEqual(original);
    const audit = (
      await pool.query(
        "SELECT * FROM audit_events WHERE action_name = 'asset.metadata_updated'"
      )
    ).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      request_id: "asset-edit-test",
      workspace_id: "workspace-a",
      actor_id: "actor-a",
      before_state: {
        version: "1",
        linkedProductId: "a1",
        status: "active",
        rightsStatus: "unknown"
      },
      after_state: {
        version: "2",
        linkedProductId: "a2",
        status: "active",
        rightsStatus: "unknown",
        updatedFields: ["name", "linkedProductId"]
      }
    });
    expect(JSON.stringify(audit)).not.toMatch(
      /private|Canonical name|Changed asset|forged/
    );
  });
  it("one of two concurrent edits succeeds, stale retry never mutates or audits again", async () => {
    const original = await create();
    const request = { ...updateParams, assetId: original.data.assetId };
    const results = await Promise.all([
      repo.updateMetadata({ ...request, body: { name: "A wins" } }),
      repo.updateMetadata({ ...request, body: { name: "B wins" } })
    ]);
    expect(results.map((r) => r.outcome).sort()).toEqual([
      "conflict",
      "updated"
    ]);
    const winner = results.find((r) => r.outcome === "updated");
    if (!winner) throw new Error("Missing winner");
    expect(await repo.getAsset("workspace-a", original.data.assetId)).toEqual(
      winner.asset
    );
    expect(
      await repo.updateMetadata({
        ...request,
        body: { name: winner.asset.data.name }
      })
    ).toEqual({ outcome: "conflict" });
    expect((await pool.query("SELECT * FROM audit_events")).rowCount).toBe(2);
  });
  it("rejects foreign or missing assets/products without mutation or disclosure and rolls back audit failure", async () => {
    const original = await create();
    const foreign = await create({ workspaceId: "workspace-b" });
    const request = { ...updateParams, assetId: original.data.assetId };
    for (const linkedProductId of ["b1", "missing"]) {
      expect(
        await repo.updateMetadata({ ...request, body: { linkedProductId } })
      ).toEqual({ outcome: "not_found" });
    }
    for (const assetId of [foreign.data.assetId, "missing"]) {
      expect(
        await repo.updateMetadata({
          ...request,
          assetId,
          body: { name: "Forbidden" }
        })
      ).toEqual({ outcome: "not_found" });
    }
    await pool.query(
      "ALTER TABLE audit_events ADD CONSTRAINT test_asset_update_audit_fail CHECK (action_name <> 'asset.metadata_updated')"
    );
    try {
      await expect(
        repo.updateMetadata({
          ...request,
          body: { name: "Will roll back", linkedProductId: "a1" }
        })
      ).rejects.toThrow(/check constraint/);
      expect(await repo.getAsset("workspace-a", original.data.assetId)).toEqual(
        original
      );
      expect((await pool.query("SELECT * FROM audit_events")).rowCount).toBe(2);
    } finally {
      await pool.query(
        "ALTER TABLE audit_events DROP CONSTRAINT test_asset_update_audit_fail"
      );
    }
    expect(
      (
        await repo.updateMetadata({
          ...request,
          body: { name: "Valid after rollback", linkedProductId: "a1" }
        })
      ).outcome
    ).toBe("updated");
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
    const activeAsset = await create({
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
        status: "available",
        provenance: "canonical_service"
      })
    );
    expect(latest.draft.reviewEvidence.missingRequiredInputs).not.toContain(
      "asset_library"
    );
    expect(
      await strategy.getDraft("workspace-a", first.draft.data.planId)
    ).toEqual(first.draft);
    expect(await strategy.createIdempotentDraft(draftParams)).toEqual(first);
    expect(latest.draft.data.assetGaps).toContain(
      "حقوق الاستخدام غير مراجعة؛ لا تستخدم الأصول قبل التحقق."
    );
    expect(latest.draft.data.campaignSuggestions).toEqual([]);
    expect(JSON.stringify(latest)).not.toContain("example.invalid");
    const edited = await repo.updateMetadata({
      ...updateParams,
      assetId: activeAsset.data.assetId,
      body: { status: "archived", linkedProductId: "a1" }
    });
    expect(edited.outcome).toBe("updated");
    const afterEdit = await strategy.createIdempotentDraft({
      ...draftParams,
      idempotencyKey: "draft-key-3"
    });
    if (afterEdit.outcome !== "created")
      throw new Error("Expected edited-source draft");
    expect(afterEdit.draft.data.diagnosis.assetReadiness).toContain("0 نشطًا");
    expect(afterEdit.draft.data.assetGaps).toContain(
      "لا توجد أصول نشطة في الحصر الحالي."
    );
    expect(afterEdit.draft.reviewEvidence.missingRequiredInputs).not.toContain(
      "asset_library"
    );
    expect(
      await strategy.getDraft("workspace-a", latest.draft.data.planId)
    ).toEqual(latest.draft);
    expect(
      await strategy.createIdempotentDraft({
        ...draftParams,
        idempotencyKey: "draft-key-2"
      })
    ).toEqual(latest);
  });
});
