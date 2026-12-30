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
import {
  createLocalE2eAuthGuardHook,
  createLocalE2eWorkspaceMembershipResolver
} from "../../src/local-e2e-auth.js";
import {
  createLocalProductRuntimeDependencies,
  LOCAL_PRODUCT_RUNTIME_REQUEST_ENV
} from "../../src/local-product-runtime.js";
import { StoreStrategicPlanRepository } from "../../src/store-strategy/store-strategy-repository.js";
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

  beforeAll(async () => {
    const fixture = await createLocalE2eTestApp("store strategy routes");
    pool = fixture.pool;
    app = fixture.app;
    closeRuntime = fixture.close;
  });
  afterEach(async () => {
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
  async function counts() {
    return (
      await pool.query(
        "SELECT (SELECT count(*)::int FROM store_strategic_plans) AS plans, (SELECT count(*)::int FROM audit_events) AS audits, (SELECT count(*)::int FROM idempotency_records) AS reservations"
      )
    ).rows[0];
  }

  it("registers only accepted draft routes; no lifecycle actions or HEAD route", async () => {
    const path = "/workspaces/:workspaceId/store-strategic-plans";
    expect(app.hasRoute({ method: "POST", url: path })).toBe(true);
    expect(app.hasRoute({ method: "GET", url: path + "/latest" })).toBe(true);
    expect(app.hasRoute({ method: "GET", url: path + "/:planId" })).toBe(true);
    expect(app.hasRoute({ method: "HEAD", url: path + "/latest" })).toBe(false);
    for (const action of ["review", "approve"]) {
      expect(
        app.hasRoute({ method: "POST", url: path + "/:planId/" + action })
      ).toBe(false);
      expect(
        (
          await app.inject({
            method: "POST",
            url: A + "/unknown/" + action,
            headers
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

  it("does not silently select an older draft when the newest version is outside this slice", async () => {
    await seed();
    await create();
    const newer = await create({
      headers: { "idempotency-key": "strategy-key-0002" }
    });
    // Simulate a future DB state, without exposing any review/approval route.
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
