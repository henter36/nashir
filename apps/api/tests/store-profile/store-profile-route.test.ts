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
      "TRUNCATE store_profiles, audit_events, idempotency_records"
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
