import process from "node:process";
import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance, InjectOptions } from "fastify";
import { buildApp } from "../../src/app.js";
import { AuditRepository } from "../../src/audit/audit-repository.js";
import {
  createLocalE2eAuthGuardHook,
  createLocalE2eWorkspaceMembershipResolver
} from "../../src/local-e2e-auth.js";
import { StoreProfileRepository } from "../../src/store-profile/store-profile-repository.js";
import {
  getRequiredTestDatabaseUrl,
  resetDatabase,
  runMigrationsForTestDatabase
} from "../helpers/test-db.js";

const describeDb = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const A = "/workspaces/workspace-a/store-profile";
const B = "/workspaces/workspace-b/store-profile";
const read = "nashir.store_profile.read",
  update = "nashir.store_profile.update";
const headers = {
  "x-nashir-local-actor-id": "store-test-actor",
  "x-nashir-local-workspaces": "workspace-a",
  "x-nashir-granted-permissions": `${read},${update}`,
  "idempotency-key": "store-profile-test-key"
};
const draft = {
  storeName: "متجر اختبار",
  storeUrl: "https://example.invalid",
  brandSummary: "علامة اختبار",
  targetMarketSummary: "جمهور اختبار",
  defaultLanguage: "ar"
};

describeDb("StoreProfile runtime and persistence", () => {
  let pool: pg.Pool;
  let app: FastifyInstance;
  beforeAll(async () => {
    const url = getRequiredTestDatabaseUrl("StoreProfile tests");
    pool = new pg.Pool({ connectionString: url });
    await resetDatabase(pool);
    runMigrationsForTestDatabase(url);
    app = buildApp({
      logger: false,
      localE2eAuthGuardHook: createLocalE2eAuthGuardHook(),
      workspaceMembershipResolver: createLocalE2eWorkspaceMembershipResolver(),
      storeProfileRepository: new StoreProfileRepository(pool),
      auditRepository: new AuditRepository(pool)
    });
  });
  afterEach(async () => {
    await pool.query(
      "TRUNCATE store_strategic_plans, store_profiles, audit_events, idempotency_records"
    );
  });
  afterAll(async () => {
    await app?.close();
    if (pool) {
      await resetDatabase(pool);
      await pool.end();
    }
  });

  async function request(options: InjectOptions) {
    const response = await app.inject({
      ...options,
      headers: { ...headers, ...options.headers }
    });
    return { status: response.statusCode, body: response.json() };
  }

  it("keeps the route disabled without repository configuration", async () => {
    const disabled = buildApp({ logger: false });
    expect((await disabled.inject({ method: "GET", url: A })).statusCode).toBe(
      404
    );
    await disabled.close();
  });

  it("refuses route registration without verified auth and workspace guard", () => {
    expect(() =>
      buildApp({
        logger: false,
        storeProfileRepository: new StoreProfileRepository(pool),
        auditRepository: new AuditRepository(pool)
      })
    ).toThrow(/require verified auth/);
  });

  it("returns local authorized missing profile only after workspace and read permission", async () => {
    expect(await request({ method: "GET", url: A })).toMatchObject({
      status: 404,
      body: { errorCode: "store_profile.not_found" }
    });
    expect(await request({ method: "GET", url: B })).toMatchObject({
      status: 404,
      body: { errorCode: "workspace.not_found" }
    });
  });

  it("upserts then retrieves the accepted envelope and exact fields", async () => {
    const created = await request({ method: "PUT", url: A, payload: draft });
    expect(created.status).toBe(200);
    expect(created.body.data).toMatchObject({
      ...draft,
      workspaceId: "workspace-a",
      status: "active"
    });
    expect(await request({ method: "GET", url: A })).toEqual(created);
    const rows = await pool.query(
      "SELECT workspace_id, store_name FROM store_profiles"
    );
    expect(rows.rows).toEqual([
      { workspace_id: "workspace-a", store_name: draft.storeName }
    ]);
    const audits = await pool.query(
      "SELECT workspace_id, actor_id, action_name, resource_id FROM audit_events"
    );
    expect(audits.rows).toEqual([
      {
        workspace_id: "workspace-a",
        actor_id: "store-test-actor",
        action_name: "store_profile.upserted",
        resource_id: created.body.data.id
      }
    ]);
  });

  it("preserves a legacy profile with expanded fields unknown, not mock defaults", async () => {
    const created = await request({ method: "PUT", url: A, payload: draft });
    expect(created.status).toBe(200);
    expect(created.body.data).toMatchObject({
      storeType: null,
      activity: null,
      businessCategory: null,
      marketScope: null,
      marketLocation: null,
      salesChannels: null,
      primarySalesChannel: null,
      preferredChannels: null,
      targetAudience: null,
      audienceLocation: null,
      brandTone: null,
      useWords: null,
      avoidWords: null,
      policyAnswers: null,
      deliverySpeed: null,
      returnsPolicy: null
    });
  });

  it("persists all expanded fields and replays the same canonical response", async () => {
    const expanded = {
      ...draft,
      storeType: "خدمات",
      activity: "خدمة",
      businessCategory: "تعليم",
      marketScope: "السعودية",
      marketLocation: "الرياض",
      salesChannels: [
        {
          channel: "salla",
          url: "https://example.invalid/shop?utm_source=catalog"
        },
        { channel: "whatsapp" }
      ],
      primarySalesChannel: "salla",
      preferredChannels: ["instagram", "google_ads"],
      targetAudience: {
        ageBand: "25–34",
        gender: "نساء",
        purchaseMotives: ["جودة"]
      },
      audienceLocation: "الرياض",
      brandTone: ["ودية", "موثوقة"],
      useWords: "جودة",
      avoidWords: "مضمون",
      policyAnswers: {
        prohibitedClaimsExist: "yes",
        recognizableFacesAllowed: "needs_review"
      },
      deliverySpeed: "3 أيام",
      returnsPolicy: "حسب الشروط"
    };
    const created = await request({ method: "PUT", url: A, payload: expanded });
    expect(created.status).toBe(200);
    expect(created.body.data).toMatchObject(expanded);
    expect(await request({ method: "GET", url: A })).toEqual(created);
    expect(await request({ method: "PUT", url: A, payload: expanded })).toEqual(
      created
    );
    expect(
      (
        await pool.query(
          "SELECT sales_channels,preferred_channels,primary_sales_channel,policy_answers FROM store_profiles"
        )
      ).rows
    ).toEqual([
      {
        sales_channels: expanded.salesChannels,
        preferred_channels: expanded.preferredChannels,
        primary_sales_channel: expanded.primarySalesChannel,
        policy_answers: expanded.policyAnswers
      }
    ]);
    expect((await pool.query("SELECT * FROM audit_events")).rowCount).toBe(1);
  });

  it("keeps marketing preferences independent, preserves omissions and replaces structured fields", async () => {
    const created = await request({
      method: "PUT",
      url: A,
      payload: {
        ...draft,
        salesChannels: [{ channel: "salla" }],
        preferredChannels: ["instagram"],
        targetAudience: { ageBand: "25–34", gender: "نساء" }
      }
    });
    expect(created.body.data).toMatchObject({
      primarySalesChannel: "salla",
      salesChannels: [{ channel: "salla" }]
    });
    const updated = await request({
      method: "PUT",
      url: A,
      headers: { "idempotency-key": "new-setup-key-1" },
      payload: {
        storeName: "updated",
        preferredChannels: [],
        targetAudience: { gender: "الجميع" }
      }
    });
    expect(updated.body.data).toMatchObject({
      id: created.body.data.id,
      brandSummary: draft.brandSummary,
      primarySalesChannel: "salla",
      salesChannels: [{ channel: "salla" }],
      preferredChannels: [],
      targetAudience: { gender: "الجميع" }
    });
    expect(updated.body.data.targetAudience).not.toHaveProperty("ageBand");
    const cleared = await request({
      method: "PUT",
      url: A,
      headers: { "idempotency-key": "new-setup-key-2" },
      payload: {
        storeName: "updated",
        salesChannels: null,
        targetAudience: null,
        brandTone: []
      }
    });
    expect(cleared.body.data).toMatchObject({
      salesChannels: null,
      primarySalesChannel: null,
      preferredChannels: [],
      targetAudience: null,
      brandTone: []
    });
  });

  it("requires a valid explicit primary for multiple destinations and derives only one", async () => {
    const channels = [
      { channel: "salla" },
      { channel: "whatsapp" },
      { channel: "website" }
    ];
    const first = await request({
      method: "PUT",
      url: A,
      payload: { ...draft, salesChannels: channels }
    });
    expect(first.body.data.primarySalesChannel).toBeNull();
    const chosen = await request({
      method: "PUT",
      url: A,
      headers: { "idempotency-key": "choose-main-channel" },
      payload: { storeName: draft.storeName, primarySalesChannel: "whatsapp" }
    });
    expect(chosen.body.data.primarySalesChannel).toBe("whatsapp");
    const removed = await request({
      method: "PUT",
      url: A,
      headers: { "idempotency-key": "remove-main-channel" },
      payload: {
        storeName: draft.storeName,
        salesChannels: [channels[0], channels[2]]
      }
    });
    expect(removed.body.data.primarySalesChannel).toBeNull();
    const one = await request({
      method: "PUT",
      url: A,
      headers: { "idempotency-key": "single-main-channel" },
      payload: {
        storeName: draft.storeName,
        salesChannels: [channels[2]],
        primarySalesChannel: null
      }
    });
    expect(one.body.data.primarySalesChannel).toBe("website");
    const empty = await request({
      method: "PUT",
      url: A,
      headers: { "idempotency-key": "empty-main-channel" },
      payload: { storeName: draft.storeName, salesChannels: [] }
    });
    expect(empty.body.data).toMatchObject({
      salesChannels: [],
      primarySalesChannel: null
    });
  });

  it("rolls back an invalid effective primary and allows corrected retry with the same key", async () => {
    const input = {
      ...draft,
      salesChannels: [{ channel: "salla" }],
      primarySalesChannel: "website"
    };
    expect(
      await request({ method: "PUT", url: A, payload: input })
    ).toMatchObject({ status: 422, body: { errorCode: "validation.failed" } });
    expect((await pool.query("SELECT * FROM store_profiles")).rowCount).toBe(0);
    expect((await pool.query("SELECT * FROM audit_events")).rowCount).toBe(0);
    expect(
      (await pool.query("SELECT * FROM idempotency_records")).rowCount
    ).toBe(0);
    const corrected = await request({
      method: "PUT",
      url: A,
      payload: { ...input, primarySalesChannel: "salla" }
    });
    expect(corrected.body.data.primarySalesChannel).toBe("salla");
  });

  it("serializes concurrent channel removal and selection against effective state", async () => {
    await request({
      method: "PUT",
      url: A,
      payload: {
        ...draft,
        salesChannels: [
          { channel: "salla" },
          { channel: "website" },
          { channel: "whatsapp" }
        ],
        primarySalesChannel: "salla"
      }
    });
    const [removed, selected] = await Promise.all([
      request({
        method: "PUT",
        url: A,
        headers: { "idempotency-key": "concurrent-remove" },
        payload: {
          storeName: draft.storeName,
          salesChannels: [{ channel: "salla" }, { channel: "website" }]
        }
      }),
      request({
        method: "PUT",
        url: A,
        headers: { "idempotency-key": "concurrent-select" },
        payload: { storeName: draft.storeName, primarySalesChannel: "whatsapp" }
      })
    ]);
    expect(removed.status).toBe(200);
    expect([200, 422]).toContain(selected.status);
    const current = await request({ method: "GET", url: A });
    expect(current.body.data.salesChannels).toEqual([
      { channel: "salla" },
      { channel: "website" }
    ]);
    expect([null, "salla"]).toContain(current.body.data.primarySalesChannel);
  });

  it("preserves disjoint concurrent first writes in the same profile", async () => {
    const [a, b] = await Promise.all([
      request({
        method: "PUT",
        url: A,
        headers: { "idempotency-key": "first-write-a" },
        payload: { storeName: draft.storeName, brandTone: ["ودية"] }
      }),
      request({
        method: "PUT",
        url: A,
        headers: { "idempotency-key": "first-write-b" },
        payload: { storeName: draft.storeName, preferredChannels: ["email"] }
      })
    ]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(200);
    expect(a.body.data.id).toBe(b.body.data.id);
    expect((await request({ method: "GET", url: A })).body.data).toMatchObject({
      brandTone: ["ودية"],
      preferredChannels: ["email"],
      salesChannels: null,
      primarySalesChannel: null
    });
    expect((await pool.query("SELECT * FROM store_profiles")).rowCount).toBe(1);
  });

  it.each([
    {
      salesChannels: [
        { channel: "salla" },
        { channel: "salla", url: "https://example.invalid" }
      ]
    },
    {
      salesChannels: [
        { channel: "salla", url: "https://user:password@example.invalid" }
      ]
    },
    { salesChannels: [{ channel: "salla", url: "javascript:alert(1)" }] },
    {
      salesChannels: [
        { channel: "salla", url: "https://example.invalid?access_token=secret" }
      ]
    },
    {
      salesChannels: [
        { channel: "salla", url: "https://example.invalid/#api_key=secret" }
      ]
    },
    { salesChannels: [{ channel: "salla", accessToken: "secret" }] },
    { salesChannels: ["instagram"] },
    { preferredChannels: ["email", "email"] },
    { targetAudience: { unsupported: "x" } },
    { policyAnswers: { recognizableFacesAllowed: "approved" } },
    { policyAnswers: { "هل يوجد": "yes" } },
    { businessGoal: "sales" },
    { monthlyMarketingBudget: 100 },
    { storeType: "  " },
    { brandTone: ["ودية", "ودية"] }
  ])(
    "rejects invalid expanded structures without writing: %j",
    async (input) => {
      expect(
        await request({
          method: "PUT",
          url: A,
          payload: { ...draft, ...input }
        })
      ).toMatchObject({
        status: 422,
        body: { errorCode: "validation.failed" }
      });
      expect((await pool.query("SELECT * FROM store_profiles")).rowCount).toBe(
        0
      );
      expect((await pool.query("SELECT * FROM audit_events")).rowCount).toBe(0);
      expect(
        (await pool.query("SELECT * FROM idempotency_records")).rowCount
      ).toBe(0);
    }
  );

  it("replays the completed response without another audit and rejects changed payload", async () => {
    const created = await request({ method: "PUT", url: A, payload: draft });
    expect(await request({ method: "PUT", url: A, payload: draft })).toEqual(
      created
    );
    expect(
      await request({
        method: "PUT",
        url: A,
        payload: { ...draft, storeName: "changed" }
      })
    ).toMatchObject({
      status: 409,
      body: { errorCode: "idempotency.conflict" }
    });
    expect((await pool.query("SELECT * FROM store_profiles")).rowCount).toBe(1);
    expect((await pool.query("SELECT * FROM audit_events")).rowCount).toBe(1);
    expect(
      (await pool.query("SELECT status FROM idempotency_records")).rows
    ).toEqual([{ status: "completed" }]);
  });

  it("updates the same profile, preserves omitted fields and clears explicit null", async () => {
    const created = await request({ method: "PUT", url: A, payload: draft });
    const updated = await request({
      method: "PUT",
      url: A,
      headers: { "idempotency-key": "store-second-key" },
      payload: { storeName: "updated", storeUrl: null }
    });
    expect(updated.body.data).toMatchObject({
      id: created.body.data.id,
      storeName: "updated",
      storeUrl: null,
      brandSummary: draft.brandSummary
    });
    expect(updated.body.data.createdAt).toBe(created.body.data.createdAt);
    expect((await pool.query("SELECT * FROM store_profiles")).rowCount).toBe(1);
    expect((await pool.query("SELECT * FROM audit_events")).rowCount).toBe(2);
  });

  it("serializes parallel replays atomically", async () => {
    const results = await Promise.all([
      request({ method: "PUT", url: A, payload: draft }),
      request({ method: "PUT", url: A, payload: draft })
    ]);
    expect(results[0].status).toBe(200);
    expect(results[1]).toEqual(results[0]);
    expect((await pool.query("SELECT * FROM audit_events")).rowCount).toBe(1);
  });

  it("isolates two workspaces with separate keys and profile identities", async () => {
    const a = await request({ method: "PUT", url: A, payload: draft });
    expect(
      await request({ method: "PUT", url: B, payload: draft })
    ).toMatchObject({ status: 404 });
    const bHeaders = { "x-nashir-local-workspaces": "workspace-b" };
    const b = await request({
      method: "PUT",
      url: B,
      headers: bHeaders,
      payload: { storeName: "workspace B" }
    });
    expect(b.status).toBe(200);
    expect(b.body.data.id).not.toBe(a.body.data.id);
    expect(
      await request({ method: "GET", url: A, headers: bHeaders })
    ).toMatchObject({ status: 404 });
    expect(await request({ method: "GET", url: A })).toEqual(a);
  });

  it("rejects missing identity, denied read and denied write", async () => {
    expect((await app.inject({ method: "GET", url: A })).statusCode).toBe(401);
    expect(
      await request({
        method: "GET",
        url: A,
        headers: { "x-nashir-granted-permissions": "" }
      })
    ).toMatchObject({ status: 403 });
    expect(
      await request({
        method: "PUT",
        url: A,
        headers: { "x-nashir-granted-permissions": read },
        payload: draft
      })
    ).toMatchObject({ status: 403 });
    expect((await pool.query("SELECT * FROM store_profiles")).rowCount).toBe(0);
  });

  it.each([
    { payload: { ...draft, workspaceId: "workspace-b" } },
    { payload: { ...draft, workspace_id: "workspace-b" } },
    { payload: { ...draft, status: "inactive" } },
    { payload: { storeName: " " } },
    { payload: { ...draft, brandSummary: 1 } },
    { payload: [] },
    { payload: draft, headers: { "idempotency-key": "short" } }
  ])("rejects out-of-contract body or key: %j", async (extra) => {
    expect(await request({ method: "PUT", url: A, ...extra })).toMatchObject({
      status: 422,
      body: { errorCode: "validation.failed" }
    });
    expect((await pool.query("SELECT * FROM store_profiles")).rowCount).toBe(0);
    expect((await pool.query("SELECT * FROM audit_events")).rowCount).toBe(0);
  });

  it("rolls back profile and reservation if audit insert fails", async () => {
    await pool.query(
      "ALTER TABLE audit_events ADD CONSTRAINT deny_store_audit CHECK (action_name <> 'store_profile.upserted')"
    );
    try {
      expect(
        await request({ method: "PUT", url: A, payload: draft })
      ).toMatchObject({ status: 500 });
      expect((await pool.query("SELECT * FROM store_profiles")).rowCount).toBe(
        0
      );
      expect(
        (await pool.query("SELECT * FROM idempotency_records")).rowCount
      ).toBe(0);
    } finally {
      await pool.query(
        "ALTER TABLE audit_events DROP CONSTRAINT deny_store_audit"
      );
    }
    expect(
      (await request({ method: "PUT", url: A, payload: draft })).status
    ).toBe(200);
  });
});
