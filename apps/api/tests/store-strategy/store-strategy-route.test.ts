import process from "node:process";
import { Writable } from "node:stream";
import pg from "pg";
import type { FastifyInstance, InjectOptions } from "fastify";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi
} from "vitest";
import { buildApp } from "../../src/app.js";
import type { WorkspaceRole } from "../../src/workspace-context-guard.js";
import {
  createLocalE2eAuthGuardHook,
  createLocalE2eWorkspaceMembershipResolver
} from "../../src/local-e2e-auth.js";
import {
  createLocalProductRuntimeDependencies,
  LOCAL_PRODUCT_RUNTIME_REQUEST_ENV
} from "../../src/local-product-runtime.js";
import { StoreStrategicPlanRepository } from "../../src/store-strategy/store-strategy-repository.js";
import { captureStrategyInventory } from "../../src/store-strategy/store-strategy-inventory.js";
import { createLocalE2eTestApp } from "../helpers/local-e2e-test-app.js";

const A = "/workspaces/workspace-a/store-strategic-plans";
const B = "/workspaces/workspace-b/store-strategic-plans";
const REVIEW = "?projection=review";
const READ = "nashir.store_strategy.read";
const MANAGE = "nashir.store_strategy.manage";
const APPROVE = "nashir.store_strategy.approve";
const headers = {
  "x-nashir-local-actor-id": "strategy-actor",
  "x-nashir-local-workspaces": "workspace-a",
  "x-nashir-granted-permissions": `${READ},${MANAGE}`,
  "idempotency-key": "strategy-key-0001",
  "x-nashir-correlation-id": "strategy-test-request"
};
const privateGoal = "CONFIDENTIAL_TEST_GOAL";
const input = {
  asOf: "2026-06-01",
  businessGoal: privateGoal,
  monthlyMarketingBudget: { lower: 100, upper: 200, currency: "SAR" },
  averageOrderValue: null,
  currentConversionRate: null
};

describe("strategy route gating", () => {
  it("does not register any strategy routes in a normal app", async () => {
    const app = buildApp({ logger: false });
    try {
      await app.ready();
      expect(
        app.hasRoute({
          method: "POST",
          url: "/workspaces/:workspaceId/store-strategic-plans"
        })
      ).toBe(false);
      expect(
        (await app.inject({ method: "GET", url: A + "/latest" })).statusCode
      ).toBe(404);
    } finally {
      await app.close();
    }
  });

  it("refuses strategy registration without explicit local auth and workspace resolution", async () => {
    const pool = new pg.Pool();
    try {
      const repository = new StoreStrategicPlanRepository(pool);
      expect(() =>
        buildApp({ logger: false, storeStrategyRepository: repository })
      ).toThrow(/require explicit local E2E/);
      expect(() =>
        buildApp({
          logger: false,
          storeStrategyRepository: repository,
          localE2eAuthGuardHook: createLocalE2eAuthGuardHook()
        })
      ).toThrow(/require explicit local E2E/);
    } finally {
      await pool.end();
    }
  });
  it("rejects an explicitly injected local strategy repository in production", async () => {
    const pool = new pg.Pool();
    try {
      vi.stubEnv("NODE_ENV", "production");
      expect(() =>
        buildApp({
          logger: false,
          storeStrategyRepository: new StoreStrategicPlanRepository(pool),
          localE2eAuthGuardHook: createLocalE2eAuthGuardHook(),
          workspaceMembershipResolver:
            createLocalE2eWorkspaceMembershipResolver()
        })
      ).toThrow(/require explicit local E2E/);
    } finally {
      vi.unstubAllEnvs();
      await pool.end();
    }
  });

  it("does not add strategy dependencies to the old unconditional local runtime", async () => {
    const runtime = createLocalProductRuntimeDependencies({
      env: {
        NODE_ENV: "test",
        DATABASE_URL: "postgresql://localhost/unused_test",
        [LOCAL_PRODUCT_RUNTIME_REQUEST_ENV]: "true"
      }
    });
    expect(runtime?.buildAppOptions.storeStrategyRepository).toBeUndefined();
    await runtime?.close();
  });
});

const describeDb = process.env.TEST_DATABASE_URL ? describe : describe.skip;
describeDb("local strategy routes with real PostgreSQL", () => {
  let pool: pg.Pool;
  let app: FastifyInstance;
  let closeRuntime: (() => Promise<void>) | undefined;
  // Server-controlled test membership authority; never derives role from HTTP.
  const roles = new Map<string, WorkspaceRole>();
  const localMembership = createLocalE2eWorkspaceMembershipResolver();

  beforeAll(async () => {
    const fixture = await createLocalE2eTestApp(
      "store strategy routes",
      async (identity) => {
        const membership = await localMembership(identity);
        if (membership.outcome !== "member") return membership;
        return {
          outcome: "member",
          role: roles.get(identity.workspaceId + ":" + identity.actorId)
        };
      }
    );
    pool = fixture.pool;
    app = fixture.app;
    closeRuntime = fixture.close;
  });
  afterEach(async () => {
    roles.clear();
    await pool.query(
      "TRUNCATE assets, store_strategic_plans, store_profiles, products, audit_events, idempotency_records"
    );
  });
  afterAll(async () => {
    await closeRuntime?.();
  });

  async function seed() {
    await pool.query(
      "INSERT INTO store_profiles (id, workspace_id, store_name) VALUES ('store-a','workspace-a','Private A'),('store-b','workspace-b','Private B')"
    );
    await pool.query(
      "INSERT INTO products (product_id,workspace_id,name,status,description) VALUES ('product-a','workspace-a','Private A product','active','test'),('product-b','workspace-b','Private B product','active','test')"
    );
  }

  async function request(options: InjectOptions) {
    const response = await app.inject({
      ...options,
      headers: { ...headers, ...options.headers }
    });
    expect(response.headers["cache-control"]).toBe("no-store");
    return { status: response.statusCode, body: response.json() };
  }
  function create(overrides: Partial<InjectOptions> = {}) {
    return request({ method: "POST", url: A, payload: input, ...overrides });
  }
  function latest(overrides: Partial<InjectOptions> = {}) {
    return request({
      method: "GET",
      url: A + "/latest" + REVIEW,
      ...overrides
    });
  }
  async function completeProfile() {
    const profile = await app.inject({
      method: "PUT",
      url: "/workspaces/workspace-a/store-profile",
      headers: {
        ...headers,
        "x-nashir-granted-permissions":
          "nashir.store_profile.read,nashir.store_profile.update",
        "idempotency-key": "strategy-profile-complete"
      },
      payload: {
        storeName: "Complete store",
        storeType: "online",
        businessCategory: "Retail",
        salesChannels: [{ channel: "online_store" }],
        preferredChannels: ["instagram"],
        targetAudience: {
          ageBand: "25-34",
          gender: "all",
          purchaseMotives: ["quality"]
        },
        audienceLocation: "Riyadh",
        brandTone: ["professional"],
        deliverySpeed: "2 days",
        returnsPolicy: "14 days",
        policyAnswers: {
          prohibitedPhrasesExist: "no",
          prohibitedClaimsExist: "no",
          restrictedProductsExist: "no",
          customerImagePolicy: "yes",
          recognizableFacesAllowed: "no",
          culturalOrRegulatorySensitivity: "no"
        }
      }
    });
    expect(profile.statusCode).toBe(200);
  }

  function submit(
    planId: string,
    version: number,
    overrides: Partial<InjectOptions> = {}
  ) {
    return request({
      method: "POST",
      url: A + "/" + planId + "/review",
      payload: { version },
      ...overrides,
      headers: {
        "idempotency-key": "strategy-submit-0001",
        ...overrides.headers
      }
    });
  }

  function approve(
    planId: string,
    version: number,
    overrides: Partial<InjectOptions> = {}
  ) {
    return request({
      method: "POST",
      url: A + "/" + planId + "/approve",
      payload: { version },
      ...overrides,
      headers: {
        "x-nashir-local-actor-id": "strategy-reviewer",
        "x-nashir-granted-permissions": `${READ},${APPROVE}`,
        "idempotency-key": "strategy-approve-0001",
        ...overrides.headers
      }
    });
  }

  async function readyPlan() {
    await seed();
    await completeProfile();
    const draft = await create();
    expect(draft.status).toBe(201);
    const { planId, version } = draft.body.data;
    const submitted = await submit(planId, version);
    expect(submitted.status).toBe(200);
    return { draft, submitted, planId, version };
  }

  function approvedRead(
    planId?: string,
    overrides: Partial<InjectOptions> = {}
  ) {
    return request({
      method: "GET",
      url: A + "/" + (planId ?? "latest"),
      ...overrides,
      headers: { "x-nashir-granted-permissions": READ, ...overrides.headers }
    });
  }

  async function counts() {
    return (
      await pool.query(
        "SELECT (SELECT count(*)::int FROM store_strategic_plans) AS plans, (SELECT count(*)::int FROM audit_events) AS audits, (SELECT count(*)::int FROM idempotency_records) AS reservations"
      )
    ).rows[0];
  }

  it("registers draft, exact review and approval routes but no HEAD route", async () => {
    const path = "/workspaces/:workspaceId/store-strategic-plans";
    expect(app.hasRoute({ method: "POST", url: path })).toBe(true);
    expect(app.hasRoute({ method: "GET", url: path + "/latest" })).toBe(true);
    expect(app.hasRoute({ method: "GET", url: path + "/:planId" })).toBe(true);
    expect(app.hasRoute({ method: "HEAD", url: path + "/latest" })).toBe(false);
    for (const action of ["review", "approve"]) {
      expect(
        app.hasRoute({ method: "POST", url: path + "/:planId/" + action })
      ).toBe(true);
      expect(
        (
          await app.inject({
            method: "POST",
            url: A + "/unknown/" + action,
            headers: {
              ...headers,
              "x-nashir-granted-permissions": `${READ},${MANAGE},${APPROVE}`
            },
            payload: { version: 1 }
          })
        ).statusCode
      ).toBe(404);
    }
  });

  it("performs a real HTTP POST then exact detail/latest reads with canonical evidence", async () => {
    await seed();
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    // Use the actual listening Fastify server, not only inject.
    const response = await fetch(address + A, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify(input)
    });
    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const created = await response.json();
    expect(created).toMatchObject({
      projection: "review",
      applicability: "unverified",
      data: {
        workspaceId: "workspace-a",
        storeProfileId: "store-a",
        version: 1,
        status: "draft",
        approvedAt: null
      },
      reviewEvidence: {
        datedInputs: input,
        createdBy: "strategy-actor",
        selfApproved: null,
        missingRequiredInputs: expect.arrayContaining([
          "businessCategory",
          "policies"
        ])
      }
    });
    expect(created.reviewEvidence.missingRequiredInputs).not.toContain(
      "asset_library"
    );
    expect(created.data.sourceInputsSummary).toContainEqual(
      expect.objectContaining({ source: "asset_library", status: "available" })
    );
    expect(JSON.stringify(created.data)).not.toContain(privateGoal);
    expect(JSON.stringify(created)).not.toContain("Private B");
    expect(await latest()).toEqual({ status: 200, body: created });
    expect(
      await request({
        method: "GET",
        url: A + "/" + created.data.planId + REVIEW
      })
    ).toEqual({ status: 200, body: created });
    expect(await counts()).toEqual({ plans: 1, audits: 1, reservations: 1 });
  });

  it("accepts complete scoped inventory for internal draft readiness independently of rights", async () => {
    await seed();
    await completeProfile();
    // The other workspace's populated library must not affect this verified empty one.
    await pool.query(
      "INSERT INTO assets (id,workspace_id,name,type,usage_rights) VALUES ('outside','workspace-b','Other asset','image','unknown')"
    );
    const empty = await create();
    expect(empty.status).toBe(201);
    expect(empty.body.reviewEvidence.missingRequiredInputs).toEqual([]);
    expect(empty.body.data).toMatchObject({
      status: "draft",
      approvedAt: null,
      diagnosis: {
        readinessStage: "مسودة مكتملة المصادر المطلوبة؛ تحتاج مراجعة بشرية"
      },
      campaignSuggestions: []
    });
    expect(empty.body.data.assetGaps).toContain(
      "لا توجد سجلات أصول في المكتبة."
    );
    // Create real metadata using the accepted Asset endpoint, not an invented fixture response.
    const asset = await app.inject({
      method: "POST",
      url: "/workspaces/workspace-a/assets",
      headers: {
        ...headers,
        "x-nashir-granted-permissions":
          "nashir.assets.read,nashir.assets.manage",
        "idempotency-key": "strategy-asset-add"
      },
      payload: {
        name: "Declared asset",
        type: "image",
        status: "active",
        usageRights: "owned",
        url: "https://example.invalid/asset"
      }
    });
    expect(asset.statusCode).toBe(201);
    expect(asset.json().data.rightsStatus).toBe("needs_review");
    const populated = await create({
      headers: { "idempotency-key": "strategy-key-populated" }
    });
    expect(populated.status).toBe(201);
    expect(populated.body.reviewEvidence.missingRequiredInputs).toEqual([]);
    expect(populated.body.data.sourceInputsSummary).toContainEqual(
      expect.objectContaining({
        source: "asset_library",
        status: "available",
        provenance: "canonical_service"
      })
    );
    expect(populated.body.data.diagnosis.assetReadiness).toContain("1 سجلًا");
    expect(populated.body.data.assetGaps).toContain(
      "حقوق الاستخدام غير مراجعة؛ لا تستخدم الأصول قبل التحقق."
    );
    expect(populated.body.data.campaignSuggestions).toEqual([]);
    expect(JSON.stringify(populated.body)).not.toContain("example.invalid");
    expect(await create()).toEqual(empty);
    expect(
      (await request({ method: "GET", url: A + "/latest?projection=approved" }))
        .status
    ).toBe(404);
    // An unrelated required policy remains a blocker even with available assets.
    await pool.query(
      "UPDATE store_profiles SET policy_answers = NULL WHERE workspace_id='workspace-a'"
    );
    const incomplete = await create({
      headers: { "idempotency-key": "strategy-key-incomplete" }
    });
    expect(incomplete.body.reviewEvidence.missingRequiredInputs).toEqual([
      "policies"
    ]);
    expect(incomplete.body.data.diagnosis.readinessStage).toBe(
      "مسودة غير مكتملة المصادر المطلوبة"
    );
  });

  it("derives scoped internal recommendations without leaking private inputs and invalidates on source change", async () => {
    await seed();
    await completeProfile();
    await pool.query(
      `UPDATE store_profiles SET preferred_channels='["instagram","email","google_ads","salla"]'::jsonb WHERE workspace_id='workspace-a'`
    );
    await pool.query(
      "UPDATE products SET stock_status='available',price=849.37 WHERE product_id IN ('product-a','product-b')"
    );
    await pool.query(`INSERT INTO products (product_id,workspace_id,name,status,description,stock_status)
      VALUES ('no-price','workspace-a','SECRET product','active','described','available'),
        ('no-description','workspace-a','Blank','active','   ','available'),
        ('limited','workspace-a','Limited','active','described','limited'),
        ('draft','workspace-a','Draft','draft','described','available'),
        ('out','workspace-a','Out','active','described','out_of_stock')`);
    const salesInput = { ...input, businessGoal: "زيادة المبيعات" };
    const draft = await create({ payload: salesInput });
    expect(draft.status).toBe(201);
    const {
      planId,
      version,
      productPriorities,
      channelStrategy,
      campaignSuggestions
    } = draft.body.data;
    expect(
      productPriorities.map((p: { productId: string }) => p.productId)
    ).toEqual(["no-price", "product-a"]);
    expect(channelStrategy).toEqual({
      primary: [],
      secondary: ["instagram"],
      deferred: ["email", "google_ads", "salla"]
    });
    expect(campaignSuggestions).toEqual([
      expect.objectContaining({
        productId: "product-a",
        objective: "زيادة المبيعات",
        channels: ["instagram"],
        suggestionId: expect.stringMatching(/^[a-f0-9]{64}$/u)
      })
    ]);
    expect(await create({ payload: salesInput })).toEqual(draft);
    expect((await approvedRead()).status).toBe(404);
    const stored = (
      await pool.query(
        "SELECT evidence_snapshot FROM store_strategic_plans WHERE id=$1",
        [planId]
      )
    ).rows[0].evidence_snapshot;
    expect(stored.recommendationEvidence).toMatchObject({
      ruleVersion: "internal-candidates-v1",
      selectedProducts: [
        { productId: "no-price", hasPositivePrice: false },
        { productId: "product-a", hasPositivePrice: true }
      ]
    });
    expect((await submit(planId, version)).status).toBe(200);
    expect((await approve(planId, version)).status).toBe(200);
    const approved = await approvedRead(planId);
    expect(approved.status).toBe(200);
    expect(approved.body).toMatchObject({
      projection: "approved",
      applicability: "current",
      data: { campaignSuggestions, productPriorities }
    });
    expect(JSON.stringify(approved.body)).not.toMatch(
      /849\.37|monthlyMarketingBudget|recommendationEvidence|reviewEvidence|SECRET product|Private B|product-b/
    );
    await pool.query(
      "UPDATE products SET stock_status='out_of_stock',version=version+1 WHERE product_id='product-a'"
    );
    const stale = await approvedRead(planId);
    expect(stale.body.applicability).toBe("stale");
    expect(stale.body.data.campaignSuggestions).toEqual(campaignSuggestions);
    const awareness = await create({
      payload: { ...input, businessGoal: "رفع الوعي" },
      headers: { "idempotency-key": "strategy-awareness" }
    });
    expect(awareness.body.data.campaignSuggestions).toEqual([
      expect.objectContaining({ productId: "no-price", objective: "رفع الوعي" })
    ]);
    const unknown = await create({
      headers: { "idempotency-key": "strategy-unknown-goal" }
    });
    expect(unknown.body.data.campaignSuggestions).toEqual([]);
    expect(unknown.body.data.productPriorities).toHaveLength(1);
    expect(JSON.stringify(unknown.body.data)).not.toContain(privateGoal);
    await pool.query(
      `UPDATE store_profiles SET policy_answers=jsonb_set(policy_answers,'{restrictedProductsExist}','"yes"') WHERE workspace_id='workspace-a'`
    );
    const restricted = await create({
      payload: salesInput,
      headers: { "idempotency-key": "strategy-restricted" }
    });
    expect(restricted.body.data.productPriorities).toEqual([]);
    expect(restricted.body.data.campaignSuggestions).toEqual([]);
    expect(restricted.body.data.channelStrategy.secondary).toEqual([]);
  });

  it("bounds candidate lists and discloses the deterministic selection limit", async () => {
    await seed();
    await completeProfile();
    await pool.query(`INSERT INTO products (product_id,workspace_id,name,status,description,stock_status)
      SELECT 'candidate-' || lpad(n::text,3,'0'),'workspace-a','Test','active','described','available'
      FROM generate_series(1,105) AS n`);
    const draft = await create({
      payload: { ...input, businessGoal: "رفع الوعي" }
    });
    expect(draft.status).toBe(201);
    expect(draft.body.data.productPriorities).toHaveLength(100);
    expect(draft.body.data.campaignSuggestions).toHaveLength(100);
    expect(draft.body.data.productPriorities[99].productId).toBe(
      "candidate-100"
    );
    expect(draft.body.data.limitations).toContainEqual(
      expect.stringContaining("أول 100 مرشح")
    );
  });

  it("fails closed when the canonical inventory cannot be read and permits a deliberate retry", async () => {
    await seed();
    // Isolated test database: simulate real source unavailability; never interpret a failed SQL read as empty.
    await pool.query("ALTER TABLE assets RENAME TO unavailable_assets");
    try {
      const failed = await create();
      expect(failed).toMatchObject({
        status: 500,
        body: { errorCode: "internal.error" }
      });
      expect(JSON.stringify(failed)).not.toContain("unavailable_assets");
      expect(await counts()).toEqual({ plans: 0, audits: 0, reservations: 0 });
    } finally {
      await pool.query("ALTER TABLE unavailable_assets RENAME TO assets");
    }
    const recovered = await create();
    expect(recovered.status).toBe(201);
    expect(recovered.body.data.sourceInputsSummary).toContainEqual(
      expect.objectContaining({ source: "asset_library", status: "available" })
    );
    expect(await counts()).toEqual({ plans: 1, audits: 1, reservations: 1 });
  });

  it("requires auth and non-disclosing membership before permission and body validation", async () => {
    await seed();
    expect(
      (
        await request({
          method: "POST",
          url: A,
          headers: { "x-nashir-local-actor-id": "" },
          payload: input
        })
      ).status
    ).toBe(401);
    const foreign = await create({ url: B });
    const unknown = await create({
      url: "/workspaces/unknown/store-strategic-plans"
    });
    expect(foreign).toEqual(unknown);
    expect(foreign.status).toBe(404);
    // An invalid body/permission does not distinguish a foreign workspace.
    expect(
      await create({
        url: B,
        headers: { "x-nashir-granted-permissions": "" },
        payload: { bad: true }
      })
    ).toEqual(foreign);
    expect(
      (await create({ headers: { "x-nashir-local-workspaces": "" } })).status
    ).toBe(503);
    expect(await counts()).toEqual({ plans: 0, audits: 0, reservations: 0 });
  });

  it.each([
    READ,
    MANAGE,
    APPROVE,
    `${READ},${APPROVE}`,
    "nashir.content.approve,nashir.store_profile.update",
    ""
  ])(
    "denies creation without both exact strategy permissions: %s",
    async (permissions) => {
      await seed();
      expect(
        await create({
          headers: { "x-nashir-granted-permissions": permissions }
        })
      ).toMatchObject({
        status: 403,
        body: { errorCode: "permission.denied" }
      });
      expect(await counts()).toEqual({ plans: 0, audits: 0, reservations: 0 });
    }
  );

  it("does not expose review evidence to general readers, and authorizes an approver read without write access", async () => {
    await seed();
    const { body: created } = await create();
    const id = created.data.planId;
    const readOnly = { "x-nashir-granted-permissions": READ };
    for (const url of [
      A + "/latest",
      A + "/" + id,
      A + "/latest?projection=approved",
      A + "/" + id + "?projection=approved"
    ]) {
      expect(
        await request({ method: "GET", url, headers: readOnly })
      ).toMatchObject({
        status: 404,
        body: { errorCode: "resource.not_found" }
      });
    }
    const forbidden = await request({
      method: "GET",
      url: A + "/" + id + REVIEW,
      headers: readOnly
    });
    expect(forbidden.status).toBe(403);
    expect(
      await request({
        method: "GET",
        url: A + "/unknown" + REVIEW,
        headers: readOnly
      })
    ).toEqual(forbidden);
    expect(
      (await latest({ headers: { "x-nashir-granted-permissions": MANAGE } }))
        .status
    ).toBe(403);
    expect(
      await latest({
        headers: { "x-nashir-granted-permissions": `${READ},${APPROVE}` }
      })
    ).toEqual({ status: 200, body: created });
    expect(JSON.stringify(forbidden)).not.toContain(privateGoal);
  });

  it("never exposes another workspace's plan even to a member of both workspaces", async () => {
    await seed();
    const both = { "x-nashir-local-workspaces": "workspace-a,workspace-b" };
    const { body: created } = await create({ url: B, headers: both });
    const hidden = await request({
      method: "GET",
      url: A + "/" + created.data.planId + REVIEW,
      headers: both
    });
    expect(hidden.status).toBe(404);
    expect(
      await request({
        method: "GET",
        url: A + "/unknown" + REVIEW,
        headers: both
      })
    ).toEqual(hidden);
    expect((await latest()).status).toBe(404);
    expect(
      await request({
        method: "GET",
        url: B + "/latest" + REVIEW,
        headers: both
      })
    ).toEqual({ status: 200, body: created });
  });

  it.each([
    { workspaceId: "workspace-b" },
    { actorId: "forged" },
    { status: "approved" },
    { planId: "forged" },
    { asOf: "2026-02-30" },
    { monthlyMarketingBudget: { lower: 20, upper: 10, currency: "SAR" } }
  ])("rejects caller-owned or invalid input %j", async (patch) => {
    await seed();
    expect(await create({ payload: { ...input, ...patch } })).toMatchObject({
      status: 422,
      body: { errorCode: "validation.failed" }
    });
    expect(await counts()).toEqual({ plans: 0, audits: 0, reservations: 0 });
  });

  it("rejects invalid idempotency keys, projection, query identity, and malformed JSON", async () => {
    await seed();
    for (const key of ["", "short", "x".repeat(256)]) {
      expect(
        (await create({ headers: { "idempotency-key": key } })).status
      ).toBe(422);
    }
    for (const query of [
      "?projection=unknown",
      "?projection=review&projection=approved",
      "?projection=review&workspaceId=workspace-b"
    ]) {
      expect(
        (await request({ method: "GET", url: A + "/latest" + query })).status
      ).toBe(422);
    }
    expect((await create({ url: A + "?workspaceId=workspace-b" })).status).toBe(
      422
    );
    const malformed = await create({
      headers: { "content-type": "application/json" },
      payload: '{"businessGoal":"' + privateGoal
    });
    expect(malformed.status).toBe(422);
    expect(JSON.stringify(malformed)).not.toContain(privateGoal);
    expect(await counts()).toEqual({ plans: 0, audits: 0, reservations: 0 });
  });

  it("returns no profile as a non-disclosing 404 and rolls back the idempotency reservation", async () => {
    expect(await create()).toMatchObject({
      status: 404,
      body: { errorCode: "resource.not_found" }
    });
    expect(await counts()).toEqual({ plans: 0, audits: 0, reservations: 0 });
    await seed();
    expect((await create()).status).toBe(201);
  });

  it("replays the exact version after a new draft and after source changes; changed intent conflicts", async () => {
    await seed();
    const first = await create();
    await pool.query(
      "UPDATE products SET status='archived' WHERE product_id='product-a'"
    );
    const second = await create({
      headers: { "idempotency-key": "strategy-key-0002" }
    });
    expect(second.body.data.version).toBe(2);
    expect(await latest()).toEqual({ status: 200, body: second.body });
    expect(await create()).toEqual(first);
    expect(
      await create({
        payload: {
          currentConversionRate: null,
          averageOrderValue: null,
          monthlyMarketingBudget: { currency: "SAR", upper: 200, lower: 100 },
          businessGoal: ` ${privateGoal} `,
          asOf: input.asOf
        }
      })
    ).toEqual(first);
    expect(
      await create({ payload: { ...input, businessGoal: "different intent" } })
    ).toMatchObject({
      status: 409,
      body: { errorCode: "idempotency.conflict" }
    });
    expect(await counts()).toEqual({ plans: 2, audits: 2, reservations: 2 });
    const reservations = (await pool.query("SELECT * FROM idempotency_records"))
      .rows;
    for (const row of reservations) {
      expect(row).toMatchObject({
        operation_name: "store_strategy.create",
        status: "completed",
        response_status_code: 201,
        response_body: null,
        expires_at: null
      });
      expect(row.resource_id).toBeTruthy();
    }
    expect(JSON.stringify(reservations)).not.toContain(privateGoal);
    const audits = (await pool.query("SELECT * FROM audit_events")).rows;
    expect(JSON.stringify(audits)).not.toContain(privateGoal);
  });

  it("rechecks current membership and permissions before returning any replay", async () => {
    await seed();
    const first = await create();
    expect(first.status).toBe(201);
    expect(
      (await create({ headers: { "x-nashir-granted-permissions": READ } }))
        .status
    ).toBe(403);
    expect(
      (
        await create({
          headers: { "x-nashir-local-workspaces": "workspace-b" }
        })
      ).status
    ).toBe(404);
    expect(await create()).toEqual(first);
    expect(await counts()).toEqual({ plans: 1, audits: 1, reservations: 1 });
  });

  it("serializes concurrent same-key retries while isolating key scopes per actor and workspace", async () => {
    await seed();
    const results = await Promise.all(
      Array.from({ length: 6 }, () => create())
    );
    expect(results.every((r) => r.status === 201)).toBe(true);
    for (const result of results) expect(result).toEqual(results[0]);
    const actor = await create({
      headers: { "x-nashir-local-actor-id": "other-actor" }
    });
    const tenant = await create({
      url: B,
      headers: { "x-nashir-local-workspaces": "workspace-b" }
    });
    expect(actor.body.data.version).toBe(2);
    expect(tenant.body.data.version).toBe(1);
    expect(await counts()).toEqual({ plans: 3, audits: 3, reservations: 3 });
  });

  it("rolls back draft, audit and reservation if audit or replay completion fails", async () => {
    await seed();
    await pool.query(
      "ALTER TABLE audit_events ADD CONSTRAINT test_reject_route_audit CHECK (action_name <> 'store_strategy.draft_created')"
    );
    try {
      const failed = await create();
      expect(failed).toMatchObject({
        status: 500,
        body: { errorCode: "internal.error" }
      });
      expect(JSON.stringify(failed)).not.toContain(privateGoal);
      expect(await counts()).toEqual({ plans: 0, audits: 0, reservations: 0 });
    } finally {
      await pool.query(
        "ALTER TABLE audit_events DROP CONSTRAINT test_reject_route_audit"
      );
    }
    await pool.query(
      "ALTER TABLE idempotency_records ADD CONSTRAINT test_reject_route_completion CHECK (status <> 'completed')"
    );
    try {
      expect((await create()).status).toBe(500);
      expect(await counts()).toEqual({ plans: 0, audits: 0, reservations: 0 });
    } finally {
      await pool.query(
        "ALTER TABLE idempotency_records DROP CONSTRAINT test_reject_route_completion"
      );
    }
    expect((await create()).body.data.version).toBe(1);
    expect(await counts()).toEqual({ plans: 1, audits: 1, reservations: 1 });
  });

  it("honors the contract X-Request-Id before authorization and records it in the audit trail", async () => {
    await seed();
    const tracking = {
      "x-nashir-correlation-id": "",
      "x-request-id": "contract-tracking-id"
    };
    const missingActor = await create({
      headers: { ...tracking, "x-nashir-local-actor-id": "" }
    });
    expect(missingActor).toMatchObject({
      status: 401,
      body: { requestId: "contract-tracking-id" }
    });
    expect((await create({ headers: tracking })).status).toBe(201);
    expect(
      (await pool.query("SELECT request_id FROM audit_events")).rows
    ).toEqual([{ request_id: "contract-tracking-id" }]);
  });

  it("redacts private inputs and SQL error details from strategy logs", async () => {
    await seed();
    const logs: string[] = [];
    const stream = new Writable({
      write(chunk, _encoding, done) {
        logs.push(String(chunk));
        done();
      }
    });
    const loggingApp = buildApp({
      logger: { level: "info", stream },
      localE2eAuthGuardHook: createLocalE2eAuthGuardHook(),
      workspaceMembershipResolver: createLocalE2eWorkspaceMembershipResolver(),
      storeStrategyRepository: new StoreStrategicPlanRepository(pool)
    });
    try {
      const malformed = await loggingApp.inject({
        method: "POST",
        url: A,
        headers: { ...headers, "content-type": "application/json" },
        payload: '{"businessGoal":"' + privateGoal
      });
      expect(malformed.statusCode).toBe(422);
      await pool.query(
        "ALTER TABLE store_strategic_plans ADD CONSTRAINT test_reject_strategy_draft CHECK (version < 1)"
      );
      try {
        const failure = await loggingApp.inject({
          method: "POST",
          url: A,
          headers,
          payload: input
        });
        expect(failure.statusCode).toBe(500);
      } finally {
        await pool.query(
          "ALTER TABLE store_strategic_plans DROP CONSTRAINT test_reject_strategy_draft"
        );
      }
      expect(logs.join("")).toContain("Store strategy request failed.");
      expect(logs.join("")).not.toContain(privateGoal);
      expect(logs.join("")).not.toContain("test_reject_strategy_draft");
      expect(await counts()).toEqual({ plans: 0, audits: 0, reservations: 0 });
    } finally {
      await loggingApp.close();
      stream.end();
    }
  });

  it("submits the exact complete version via actual HTTP and revalidates only on fresh reads", async () => {
    await seed();
    await completeProfile();
    const draft = await create();
    const { planId, version } = draft.body.data;
    if (!app.server.listening) await app.listen({ host: "127.0.0.1", port: 0 });
    const serverAddress = app.server.address();
    if (!serverAddress || typeof serverAddress === "string")
      throw new Error("Expected listening test server");
    const response = await fetch(
      "http://127.0.0.1:" + serverAddress.port + A + "/" + planId + "/review",
      {
        method: "POST",
        headers: {
          ...headers,
          "idempotency-key": "strategy-submit-0001",
          "content-type": "application/json"
        },
        body: JSON.stringify({ version })
      }
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const submitted = await response.json();
    expect(submitted).toMatchObject({
      projection: "review",
      applicability: "current",
      data: {
        ...draft.body.data,
        status: "ready_for_review",
        approvedAt: null
      },
      reviewEvidence: {
        ...draft.body.reviewEvidence,
        selfApproved: null,
        missingRequiredInputs: []
      }
    });
    expect(JSON.stringify(submitted)).not.toContain("inventoryRevisions");
    expect(JSON.stringify(submitted.data)).not.toContain(privateGoal);
    const original = { status: 200, body: submitted };
    expect(await submit(planId, version)).toEqual(original);
    expect(await latest()).toEqual(original);
    const audit = (
      await pool.query(
        "SELECT * FROM audit_events WHERE action_name='store_strategy.submitted_for_review'"
      )
    ).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      actor_id: "strategy-actor",
      workspace_id: "workspace-a"
    });
    expect(JSON.stringify(audit)).not.toContain(privateGoal);
    const reservations = (
      await pool.query(
        "SELECT * FROM idempotency_records WHERE operation_name='store_strategy.submit_review'"
      )
    ).rows;
    expect(reservations).toHaveLength(1);
    expect(reservations[0]).toMatchObject({
      status: "completed",
      resource_id: planId,
      response_status_code: 200,
      response_body: null
    });
    expect(await create()).toEqual(draft);
    // Other workspace changes never invalidate the capture.
    await pool.query(
      "UPDATE products SET version=version+1 WHERE product_id='product-b'"
    );
    expect(await latest()).toEqual(original);
    // Metadata-only same-count edit changes the scoped digest.
    await pool.query(
      "UPDATE products SET description='changed', version=version+1 WHERE product_id='product-a'"
    );
    expect(await latest()).toEqual({
      status: 200,
      body: { ...submitted, applicability: "stale" }
    });
    expect(await submit(planId, version)).toEqual(original);
    const before = await counts();
    expect(await submit(planId, version + 1)).toMatchObject({
      status: 409,
      body: { errorCode: "idempotency.conflict" }
    });
    expect(
      (
        await submit(planId, version, {
          headers: { "idempotency-key": "strategy-other-submit" }
        })
      ).status
    ).toBe(409);
    expect(
      (
        await submit(planId, version, {
          headers: { "x-nashir-granted-permissions": READ }
        })
      ).status
    ).toBe(403);
    expect(
      (
        await submit(planId, version, {
          headers: { "x-nashir-local-workspaces": "workspace-b" }
        })
      ).status
    ).toBe(404);
    expect(
      (await request({ method: "GET", url: A + "/" + planId })).status
    ).toBe(404);
    expect(await counts()).toEqual(before);
  });

  it.each(["product", "asset", "profile"])(
    "blocks submission after an observed %s revision changes",
    async (source) => {
      await seed();
      await completeProfile();
      await pool.query(
        "INSERT INTO assets (id,workspace_id,name,type,usage_rights) VALUES ('asset-a','workspace-a','Local asset','image','unknown')"
      );
      const { body: draft } = await create();
      const { planId, version } = draft.data;
      expect(draft.reviewEvidence.missingRequiredInputs).toEqual([]);
      if (source === "product")
        await pool.query(
          "UPDATE products SET description='new',version=version+1 WHERE product_id='product-a'"
        );
      if (source === "asset")
        await pool.query(
          "UPDATE assets SET url='https://example.invalid/new',version=version+1 WHERE id='asset-a'"
        );
      if (source === "profile")
        await pool.query(
          "UPDATE store_profiles SET store_name='Changed',updated_at=clock_timestamp() WHERE workspace_id='workspace-a'"
        );
      const before = await counts();
      expect((await submit(planId, version)).status).toBe(409);
      expect(await counts()).toEqual(before);
      expect(await latest()).toEqual({ status: 200, body: draft });
    }
  );

  it("rejects submission and approval after late-committed catalog edits even when aggregate summaries are identical", async () => {
    await seed();
    await completeProfile();
    await pool.query(
      "INSERT INTO assets (id,workspace_id,name,type,usage_rights,status,url) VALUES ('asset-one','workspace-a','First','image','owned','active','https://example.invalid/old')"
    );
    const earlier = await pool.connect();
    try {
      await earlier.query("BEGIN");
      await earlier.query("SELECT now()");
      await pool.query(
        "INSERT INTO products (product_id,workspace_id,name,status,description) VALUES ('later-product','workspace-a','Later','active','later')"
      );
      await pool.query(
        "INSERT INTO assets (id,workspace_id,name,type,usage_rights,status,url) VALUES ('later-asset','workspace-a','Later','image','owned','active','https://example.invalid/later')"
      );
      const draft = (await create()).body;
      const reviewDraft = (
        await create({
          headers: { "idempotency-key": "strategy-race-review-draft" }
        })
      ).body;
      const review = await submit(
        reviewDraft.data.planId,
        reviewDraft.data.version,
        { headers: { "idempotency-key": "strategy-race-review-submit" } }
      );
      expect(review.status).toBe(200);
      const before = await captureStrategyInventory(pool, "workspace-a");
      await earlier.query(
        "UPDATE products SET description='changed',version=version+1 WHERE product_id='product-a'"
      );
      await earlier.query(
        "UPDATE assets SET url='https://example.invalid/changed',version=version+1 WHERE id='asset-one'"
      );
      await earlier.query("COMMIT");
      const after = await captureStrategyInventory(pool, "workspace-a");
      expect(after.products).toEqual(before.products);
      expect(after.assets).toEqual(before.assets);
      expect(after.inventoryRevisions.productCatalog).not.toEqual(
        before.inventoryRevisions.productCatalog
      );
      expect(after.inventoryRevisions.assetLibrary).not.toEqual(
        before.inventoryRevisions.assetLibrary
      );
      const countBefore = await counts();
      expect(await submit(draft.data.planId, draft.data.version)).toMatchObject(
        { status: 409, body: { errorCode: "conflict.version_mismatch" } }
      );
      expect(
        await approve(reviewDraft.data.planId, reviewDraft.data.version)
      ).toMatchObject({
        status: 409,
        body: { errorCode: "conflict.version_mismatch" }
      });
      expect(await counts()).toEqual(countBefore);
      expect(await latest()).toEqual({
        status: 200,
        body: { ...review.body, applicability: "stale" }
      });
    } finally {
      await earlier.query("ROLLBACK");
      earlier.release();
    }
  });

  it("does not promote or backfill a complete legacy draft lacking exact inventory revisions", async () => {
    await seed();
    await completeProfile();
    const draft = (await create()).body;
    expect(draft.reviewEvidence.missingRequiredInputs).toEqual([]);
    // Insert a separate historical version without the #277 private fields.
    await pool.query(
      "INSERT INTO store_strategic_plans SELECT (jsonb_populate_record(NULL::store_strategic_plans, to_jsonb(p) || jsonb_build_object('id','legacy-plan','version',2,'evidence_snapshot',p.evidence_snapshot-'inventoryRevisions'))).* FROM store_strategic_plans p WHERE id=$1",
      [draft.data.planId]
    );
    const before = await counts();
    const legacy = await latest();
    expect(legacy.body.data).toMatchObject({
      planId: "legacy-plan",
      status: "draft",
      version: 2
    });
    expect(legacy.body.reviewEvidence.missingRequiredInputs).toEqual([]);
    expect(await submit("legacy-plan", 2)).toMatchObject({
      status: 409,
      body: { errorCode: "conflict.version_mismatch" }
    });
    expect(await counts()).toEqual(before);
    await pool.query(
      "UPDATE store_strategic_plans SET status='ready_for_review' WHERE id='legacy-plan'"
    );
    expect(await approve("legacy-plan", 2)).toMatchObject({
      status: 409,
      body: { errorCode: "conflict.version_mismatch" }
    });
    expect(await counts()).toEqual(before);
    const actual = await pool.query(
      "SELECT evidence_snapshot FROM store_strategic_plans WHERE id='legacy-plan'"
    );
    expect(actual.rows[0].evidence_snapshot).not.toHaveProperty(
      "inventoryRevisions"
    );
  });

  it("rejects incomplete captures, invalid versions, forged input and foreign identities without writes", async () => {
    await seed();
    const draft = (await create()).body;
    const { planId, version } = draft.data;
    const before = await counts();
    for (const payload of [
      { version: 0 },
      { version: -1 },
      { version: 1.2 },
      { version: "1" },
      { version, status: "approved" },
      { version, workspaceId: "workspace-b" },
      {}
    ]) {
      expect((await submit(planId, version, { payload })).status).toBe(422);
    }
    expect(
      (
        await submit(planId, version, {
          headers: { "idempotency-key": "short" }
        })
      ).status
    ).toBe(422);
    expect(
      (
        await submit(planId, version, {
          url: A + "/" + planId + "/review?workspaceId=workspace-b"
        })
      ).status
    ).toBe(422);
    expect((await submit(planId, version + 1)).status).toBe(409);
    expect((await submit(planId, version)).status).toBe(409);
    const both = { "x-nashir-local-workspaces": "workspace-a,workspace-b" };
    const outside = await submit(planId, version, {
      url: B + "/" + planId + "/review",
      headers: both
    });
    expect(outside.status).toBe(404);
    expect(
      await submit("unknown", version, {
        url: B + "/unknown/review",
        headers: both
      })
    ).toEqual(outside);
    expect(
      (
        await submit(planId, version, {
          payload: {},
          headers: { "x-nashir-granted-permissions": READ }
        })
      ).status
    ).toBe(403);
    expect(await counts()).toEqual(before);
  });

  it("serializes concurrent submission and rolls back both reservation and transition on audit failure", async () => {
    await seed();
    await completeProfile();
    const { body: draft } = await create();
    const { planId, version } = draft.data;
    const before = await counts();
    await pool.query(
      "ALTER TABLE audit_events ADD CONSTRAINT test_reject_submission CHECK (action_name <> 'store_strategy.submitted_for_review')"
    );
    try {
      expect((await submit(planId, version)).status).toBe(500);
      expect(await counts()).toEqual(before);
      expect(await latest()).toEqual({ status: 200, body: draft });
    } finally {
      await pool.query(
        "ALTER TABLE audit_events DROP CONSTRAINT test_reject_submission"
      );
    }
    const [first, replay, competing] = await Promise.all([
      submit(planId, version),
      submit(planId, version),
      submit(planId, version, {
        headers: { "idempotency-key": "strategy-competing-submit" }
      })
    ]);
    // Exactly one distinct intent wins the row lock; same-key callers agree.
    expect(first).toEqual(replay);
    expect([first.status, competing.status].sort()).toEqual([200, 409]);
    expect(await counts()).toEqual({
      ...before,
      audits: before.audits + 1,
      reservations: before.reservations + 1
    });
  });

  it("does not interpret unavailable live inventory as proof, including after submission", async () => {
    await seed();
    await completeProfile();
    const { body: draft } = await create();
    const { planId, version } = draft.data;
    const before = await counts();
    await pool.query("ALTER TABLE assets RENAME TO unavailable_assets");
    try {
      expect(await submit(planId, version)).toMatchObject({
        status: 500,
        body: { errorCode: "internal.error" }
      });
      expect(await counts()).toEqual(before);
    } finally {
      await pool.query("ALTER TABLE unavailable_assets RENAME TO assets");
    }
    const submitted = await submit(planId, version);
    expect(submitted.status).toBe(200);
    await pool.query("ALTER TABLE assets RENAME TO unavailable_assets");
    try {
      expect(await latest()).toEqual({
        status: 200,
        body: { ...submitted.body, applicability: "unverified" }
      });
      expect(await submit(planId, version)).toEqual(submitted);
    } finally {
      await pool.query("ALTER TABLE unavailable_assets RENAME TO assets");
    }
    expect(await latest()).toEqual(submitted);
  });

  it("approves another creator's exact version through TCP and preserves safe projections and historical replays", async () => {
    const { draft, submitted, planId, version } = await readyPlan();
    roles.set("workspace-a:strategy-reviewer", "reviewer");
    if (!app.server.listening) await app.listen({ host: "127.0.0.1", port: 0 });
    const server = app.server.address();
    if (!server || typeof server === "string")
      throw new Error("Expected listening test server");
    const response = await fetch(
      "http://127.0.0.1:" + server.port + A + "/" + planId + "/approve",
      {
        method: "POST",
        headers: {
          ...headers,
          "x-nashir-local-actor-id": "strategy-reviewer",
          "x-nashir-granted-permissions": `${READ},${APPROVE}`,
          "idempotency-key": "strategy-approve-0001",
          "content-type": "application/json"
        },
        body: JSON.stringify({ version })
      }
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const result = await response.json();
    expect(result).toMatchObject({
      projection: "review",
      applicability: "current",
      data: {
        ...submitted.body.data,
        status: "approved",
        approvedAt: expect.any(String)
      },
      reviewEvidence: {
        ...submitted.body.reviewEvidence,
        approvedBy: "strategy-reviewer",
        selfApproved: false
      }
    });
    expect(Date.parse(result.data.approvedAt)).toBeGreaterThanOrEqual(
      Date.parse(result.data.generatedAt)
    );
    const historical = { status: 200, body: result };
    const safe = {
      status: 200,
      body: {
        projection: "approved",
        applicability: "current",
        data: result.data
      }
    };
    expect(await approvedRead(planId)).toEqual(safe);
    expect(await approvedRead()).toEqual(safe);
    expect(JSON.stringify(safe)).not.toContain(privateGoal);
    expect(JSON.stringify(safe)).not.toContain("monthlyMarketingBudget");
    expect(JSON.stringify(safe)).not.toContain("reviewEvidence");
    expect(JSON.stringify(safe)).not.toContain("strategy-reviewer");
    expect(JSON.stringify(safe)).not.toContain("inventoryRevisions");
    expect(await latest()).toEqual(historical);
    expect(
      (await approvedRead(planId, { url: A + "/" + planId + REVIEW })).status
    ).toBe(403);
    expect(await approve(planId, version)).toEqual(historical);
    expect(await submit(planId, version)).toEqual(submitted);
    expect(await create()).toEqual(draft);

    const audit = (
      await pool.query(
        "SELECT * FROM audit_events WHERE action_name='store_strategy.approved'"
      )
    ).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      actor_id: "strategy-reviewer",
      workspace_id: "workspace-a",
      resource_id: planId,
      before_state: { planId, version, status: "ready_for_review" },
      after_state: {
        planId,
        version,
        status: "approved",
        approvedAt: result.data.approvedAt,
        approvedBy: "strategy-reviewer",
        selfApproved: false
      }
    });
    const reservations = (
      await pool.query(
        "SELECT * FROM idempotency_records WHERE operation_name='store_strategy.approve'"
      )
    ).rows;
    expect(reservations).toHaveLength(1);
    expect(reservations[0]).toMatchObject({
      resource_id: planId,
      status: "completed",
      response_body: null
    });
    expect(JSON.stringify({ audit, reservations })).not.toContain(privateGoal);
    const newer = await create({
      headers: { "idempotency-key": "strategy-new-draft" }
    });
    expect(newer.body.data.version).toBe(version + 1);
    expect(await latest()).toEqual({ status: 200, body: newer.body });
    expect(await approvedRead()).toEqual(safe);
    expect((await approvedRead(newer.body.data.planId)).status).toBe(404);
    await pool.query(
      "UPDATE products SET version=version+1 WHERE product_id='product-b'"
    );
    expect(await approvedRead()).toEqual(safe);
    await pool.query(
      "UPDATE products SET description='changed',version=version+1 WHERE product_id='product-a'"
    );
    expect(await approvedRead()).toEqual({
      status: 200,
      body: { ...safe.body, applicability: "stale" }
    });
    expect(await approve(planId, version)).toEqual(historical);
    expect(await submit(planId, version)).toEqual(submitted);
    expect(await create()).toEqual(draft);
    const before = await counts();
    expect(await approve(planId, version + 1)).toMatchObject({
      status: 409,
      body: { errorCode: "idempotency.conflict" }
    });
    expect(
      (
        await approve(planId, version, {
          headers: { "idempotency-key": "strategy-other-approval" }
        })
      ).status
    ).toBe(409);
    expect(
      (
        await approve(planId, version, {
          headers: { "x-nashir-granted-permissions": READ }
        })
      ).status
    ).toBe(403);
    expect(
      (
        await approve(planId, version, {
          headers: { "x-nashir-local-workspaces": "workspace-b" }
        })
      ).status
    ).toBe(404);
    expect(await counts()).toEqual(before);
    const outside = await approvedRead(planId, {
      url: B + "/" + planId,
      headers: { "x-nashir-local-workspaces": "workspace-a,workspace-b" }
    });
    expect(outside.status).toBe(404);
    expect(
      await approvedRead("unknown", {
        url: B + "/unknown",
        headers: { "x-nashir-local-workspaces": "workspace-a,workspace-b" }
      })
    ).toEqual(outside);

    const fresh = (
      await create({
        headers: { "idempotency-key": "strategy-fresh-after-change" }
      })
    ).body;
    expect(
      (
        await submit(fresh.data.planId, fresh.data.version, {
          headers: { "idempotency-key": "strategy-submit-fresh" }
        })
      ).status
    ).toBe(200);
    const freshApproval = await approve(fresh.data.planId, fresh.data.version, {
      headers: { "idempotency-key": "strategy-approve-fresh" }
    });
    expect(freshApproval.status).toBe(200);
    expect(await approvedRead()).toEqual({
      status: 200,
      body: {
        projection: "approved",
        applicability: "current",
        data: freshApproval.body.data
      }
    });
    expect(await approvedRead(planId)).toEqual({
      status: 200,
      body: { ...safe.body, applicability: "stale" }
    });
  });

  it.each(["owner", "admin"] as const)(
    "allows only a verified %s to explicitly self-approve, even when forged roles are sent",
    async (role) => {
      const { planId, version, submitted } = await readyPlan();
      const self = {
        "x-nashir-local-actor-id": "strategy-actor",
        "x-nashir-granted-permissions": `${READ},${MANAGE},${APPROVE}`,
        "x-nashir-role": "owner"
      };
      const before = await counts();
      expect((await approve(planId, version, { headers: self })).status).toBe(
        409
      );
      // Authority for another workspace must not grant self-approval here.
      roles.set("workspace-b:strategy-actor", role);
      expect((await approve(planId, version, { headers: self })).status).toBe(
        409
      );
      for (const denied of [
        "reviewer",
        "editor",
        "publisher",
        "analyst",
        "viewer"
      ] as const) {
        roles.set("workspace-a:strategy-actor", denied);
        expect((await approve(planId, version, { headers: self })).status).toBe(
          409
        );
      }
      expect(await counts()).toEqual(before);
      expect(await latest()).toEqual(submitted);
      roles.set("workspace-a:strategy-actor", role);
      const result = await approve(planId, version, { headers: self });
      expect(result).toMatchObject({
        status: 200,
        body: {
          reviewEvidence: {
            createdBy: "strategy-actor",
            approvedBy: "strategy-actor",
            selfApproved: true
          }
        }
      });
      const audit = (
        await pool.query(
          "SELECT * FROM audit_events WHERE action_name='store_strategy.approved'"
        )
      ).rows;
      expect(audit).toHaveLength(1);
      expect(audit[0].after_state).toMatchObject({
        selfApproved: true,
        verifiedMembershipRole: role
      });
      expect(await counts()).toEqual({
        ...before,
        audits: before.audits + 1,
        reservations: before.reservations + 1
      });
      roles.delete("workspace-a:strategy-actor");
      // Historical result is not a new self-action; current membership and
      // projection permission are still enforced by the route.
      expect(await approve(planId, version, { headers: self })).toEqual(result);
      expect(
        (
          await approve(planId, version, {
            headers: { ...self, "x-nashir-granted-permissions": READ }
          })
        ).status
      ).toBe(403);
    }
  );

  it("denies draft, wrong version, forbidden permissions, forged payloads and cross-workspace approval before writes", async () => {
    await seed();
    await completeProfile();
    const { body: draft } = await create();
    const { planId, version } = draft.data;
    const before = await counts();
    expect((await approve(planId, version)).status).toBe(409);
    expect(await counts()).toEqual(before);
    expect((await submit(planId, version)).status).toBe(200);
    const afterSubmit = await counts();
    for (const payload of [
      { version: "1" },
      { version: 0 },
      { version, selfApproved: true },
      { version, role: "owner" },
      { version, approvedBy: "forged" },
      { version, workspaceId: "workspace-b" },
      {}
    ])
      expect((await approve(planId, version, { payload })).status).toBe(422);
    for (const permissions of [
      READ,
      APPROVE,
      `${READ},${MANAGE}`,
      "nashir.content.approve"
    ])
      expect(
        (
          await approve(planId, version, {
            headers: { "x-nashir-granted-permissions": permissions },
            payload: {}
          })
        ).status
      ).toBe(403);
    expect((await approve(planId, version + 1)).status).toBe(409);
    expect(
      (
        await approve(planId, version, {
          headers: { "idempotency-key": "short" }
        })
      ).status
    ).toBe(422);
    expect(
      (
        await approve(planId, version, {
          url: A + "/" + planId + "/approve?role=owner"
        })
      ).status
    ).toBe(422);
    const both = { "x-nashir-local-workspaces": "workspace-a,workspace-b" };
    const foreign = await approve(planId, version, {
      url: B + "/" + planId + "/approve",
      headers: both
    });
    expect(foreign.status).toBe(404);
    expect(
      await approve("unknown", version, {
        url: B + "/unknown/approve",
        headers: both
      })
    ).toEqual(foreign);
    expect(await counts()).toEqual(afterSubmit);
  });

  it.each(["product", "asset", "profile"])(
    "refuses approval when %s evidence changes after submission",
    async (source) => {
      const { planId, version, submitted } = await readyPlan();
      if (source === "product")
        await pool.query(
          "UPDATE products SET description='changed',version=version+1 WHERE product_id='product-a'"
        );
      if (source === "asset")
        await pool.query(
          "INSERT INTO assets (id,workspace_id,name,type,usage_rights) VALUES ('changed-asset','workspace-a','Changed','image','unknown')"
        );
      if (source === "profile")
        await pool.query(
          "UPDATE store_profiles SET store_name='Changed',updated_at=clock_timestamp() WHERE workspace_id='workspace-a'"
        );
      const before = await counts();
      expect(await approve(planId, version)).toMatchObject({
        status: 409,
        body: { errorCode: "conflict.version_mismatch" }
      });
      expect(await counts()).toEqual(before);
      expect(await latest()).toEqual({
        status: 200,
        body: { ...submitted.body, applicability: "stale" }
      });
      expect((await approvedRead()).status).toBe(404);
    }
  );

  it("rolls back approval and reservation on audit failure; concurrent distinct approval intents have one winner", async () => {
    const { planId, version, submitted } = await readyPlan();
    const before = await counts();
    await pool.query(
      "ALTER TABLE audit_events ADD CONSTRAINT test_reject_approval CHECK (action_name <> 'store_strategy.approved')"
    );
    try {
      expect((await approve(planId, version)).status).toBe(500);
      expect(await counts()).toEqual(before);
      expect(await latest()).toEqual(submitted);
      expect((await approvedRead()).status).toBe(404);
    } finally {
      await pool.query(
        "ALTER TABLE audit_events DROP CONSTRAINT test_reject_approval"
      );
    }
    const [first, replay, competitor] = await Promise.all([
      approve(planId, version),
      approve(planId, version),
      approve(planId, version, {
        headers: {
          "x-nashir-local-actor-id": "competing-actor",
          "idempotency-key": "strategy-approval-other"
        }
      })
    ]);
    expect(first).toEqual(replay);
    expect([first.status, competitor.status].sort()).toEqual([200, 409]);
    expect(await counts()).toEqual({
      ...before,
      audits: before.audits + 1,
      reservations: before.reservations + 1
    });
  });

  it("does not interpret unavailable evidence as approval readiness, and revalidates the approved read independently", async () => {
    const { planId, version, submitted } = await readyPlan();
    const before = await counts();
    await pool.query("ALTER TABLE assets RENAME TO unavailable_assets");
    try {
      expect((await approve(planId, version)).status).toBe(500);
      expect(await counts()).toEqual(before);
      expect((await approvedRead()).status).toBe(404);
    } finally {
      await pool.query("ALTER TABLE unavailable_assets RENAME TO assets");
    }
    expect(await latest()).toEqual(submitted);
    const result = await approve(planId, version);
    expect(result.status).toBe(200);
    await pool.query("ALTER TABLE assets RENAME TO unavailable_assets");
    try {
      expect(await approvedRead()).toEqual({
        status: 200,
        body: {
          projection: "approved",
          data: result.body.data,
          applicability: "unverified"
        }
      });
      expect(await latest()).toEqual({
        status: 200,
        body: { ...result.body, applicability: "unverified" }
      });
      expect(await approve(planId, version)).toEqual(result);
    } finally {
      await pool.query("ALTER TABLE unavailable_assets RENAME TO assets");
    }
    expect((await approvedRead()).body.applicability).toBe("current");
  });

  it("does not silently select an older draft when a submitted row lacks sufficient evidence", async () => {
    await seed();
    await create();
    const newer = await create({
      headers: { "idempotency-key": "strategy-key-0002" }
    });
    // Simulate an invalid submitted row without sufficient captured review evidence.
    await pool.query(
      "UPDATE store_strategic_plans SET status='ready_for_review' WHERE id=$1",
      [newer.body.data.planId]
    );
    expect((await latest()).status).toBe(404);
    expect(
      (
        await request({
          method: "GET",
          url: A + "/" + newer.body.data.planId + REVIEW
        })
      ).status
    ).toBe(404);
    expect(
      await create({ headers: { "idempotency-key": "strategy-key-0002" } })
    ).toEqual(newer);
  });
});
