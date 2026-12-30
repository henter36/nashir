import process from "node:process";
import pg from "pg";
import type { FastifyInstance, InjectOptions } from "fastify";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi
} from "vitest";
import { buildApp } from "../../src/app.js";
import { AssetMetadataRepository } from "../../src/assets/asset-metadata-repository.js";
import {
  createLocalE2eAuthGuardHook,
  createLocalE2eWorkspaceMembershipResolver
} from "../../src/local-e2e-auth.js";
import {
  createLocalProductRuntimeDependencies,
  LOCAL_PRODUCT_RUNTIME_REQUEST_ENV
} from "../../src/local-product-runtime.js";
import { createLocalE2eTestApp } from "../helpers/local-e2e-test-app.js";

const A = "/workspaces/workspace-a/assets";
const B = "/workspaces/workspace-b/assets";
const READ = "nashir.assets.read";
const MANAGE = "nashir.assets.manage";
const headers = {
  "x-nashir-local-actor-id": "asset-actor",
  "x-nashir-local-workspaces": "workspace-a",
  "x-nashir-granted-permissions": READ + "," + MANAGE,
  "idempotency-key": "asset-http-key-1",
  "x-request-id": "asset-http-request"
};
const body = {
  name: "Local image",
  type: "image",
  linkedProductId: "product-a",
  linkedName: "forged display",
  url: "https://example.invalid/a",
  usageRights: "owned",
  status: "active"
};

describe("asset local route registration", () => {
  it("does not expose assets by default", async () => {
    const app = buildApp({ logger: false });
    try {
      expect((await app.inject({ method: "GET", url: A })).statusCode).toBe(
        404
      );
      expect(
        app.hasRoute({ method: "POST", url: "/workspaces/:workspaceId/assets" })
      ).toBe(false);
      expect(
        app.hasRoute({
          method: "PUT",
          url: "/workspaces/:workspaceId/assets/:assetId"
        })
      ).toBe(false);
    } finally {
      await app.close();
    }
  });
  it("refuses dependencies without explicit auth and membership, and in production", async () => {
    const pool = new pg.Pool();
    const repository = new AssetMetadataRepository(pool);
    try {
      expect(() =>
        buildApp({ logger: false, assetMetadataRepository: repository })
      ).toThrow(/explicit local E2E/);
      expect(() =>
        buildApp({
          logger: false,
          assetMetadataRepository: repository,
          localE2eAuthGuardHook: createLocalE2eAuthGuardHook()
        })
      ).toThrow(/explicit local E2E/);
      vi.stubEnv("NODE_ENV", "production");
      expect(() =>
        buildApp({
          logger: false,
          assetMetadataRepository: repository,
          localE2eAuthGuardHook: createLocalE2eAuthGuardHook(),
          workspaceMembershipResolver:
            createLocalE2eWorkspaceMembershipResolver()
        })
      ).toThrow(/explicit local E2E/);
    } finally {
      vi.unstubAllEnvs();
      await pool.end();
    }
  });
  it("does not enable assets in old unconditional Product mode", async () => {
    const runtime = createLocalProductRuntimeDependencies({
      env: {
        NODE_ENV: "test",
        DATABASE_URL: "postgresql://localhost/unused_test",
        [LOCAL_PRODUCT_RUNTIME_REQUEST_ENV]: "true"
      }
    });
    expect(runtime?.buildAppOptions.assetMetadataRepository).toBeUndefined();
    await runtime?.close();
  });
});

const describeDb = process.env.TEST_DATABASE_URL ? describe : describe.skip;
describeDb("asset local HTTP contract with PostgreSQL", () => {
  let pool: pg.Pool;
  let app: FastifyInstance;
  let closeRuntime: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    const fixture = await createLocalE2eTestApp("asset HTTP routes");
    pool = fixture.pool;
    app = fixture.app;
    closeRuntime = fixture.close;
  });
  beforeEach(async () => {
    await pool.query(
      "INSERT INTO products (product_id,workspace_id,name) VALUES ('product-a','workspace-a','Canonical A'),('product-b','workspace-b','Private B')"
    );
  });
  afterEach(async () => {
    await pool.query(
      "TRUNCATE assets, store_strategic_plans, store_profiles, products, audit_events, idempotency_records"
    );
  });
  afterAll(async () => {
    await closeRuntime?.();
  });

  async function request(options: InjectOptions) {
    const response = await app.inject({
      ...options,
      headers: { ...headers, ...options.headers }
    });
    expect(response.headers["cache-control"]).toBe("no-store");
    return { status: response.statusCode, body: response.json() };
  }
  function create(overrides: Partial<InjectOptions> = {}) {
    return request({ method: "POST", url: A, payload: body, ...overrides });
  }
  async function expectError(
    result: { status: number; body: Record<string, unknown> },
    status: number,
    errorCode: string
  ) {
    expect(result.status).toBe(status);
    expect(result.body).toEqual({
      errorCode,
      message: expect.any(String),
      requestId: "asset-http-request",
      retryable: status === 500 || status === 503,
      status
    });
  }
  it("returns exact scoped creation, detail and list envelopes", async () => {
    const created = await create();
    expect(created.status).toBe(201);
    const data = created.body.data;
    expect(created.body).toEqual({
      data: {
        assetId: expect.any(String),
        workspaceId: "workspace-a",
        linkedProductId: "product-a",
        linkedName: "Canonical A",
        name: body.name,
        type: "image",
        url: body.url,
        previewUrl: null,
        rightsStatus: "needs_review",
        usageRights: "owned",
        source: null,
        quality: null,
        status: "active",
        version: "1",
        createdAt: expect.any(String),
        updatedAt: expect.any(String)
      },
      warnings: [
        {
          code: "asset.rights_unreviewed",
          message: expect.any(String),
          severity: "warning"
        }
      ]
    });
    expect(
      await request({ method: "GET", url: A + "/" + data.assetId })
    ).toEqual({ status: 200, body: created.body });
    expect(await request({ method: "GET", url: A })).toEqual({
      status: 200,
      body: {
        data: [data],
        meta: { count: 1, hasMore: false, nextCursor: null },
        warnings: created.body.warnings
      }
    });
    const audit = (await pool.query("SELECT * FROM audit_events")).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      request_id: "asset-http-request",
      workspace_id: "workspace-a",
      actor_id: "asset-actor",
      action_name: "asset.metadata_created"
    });
    expect(JSON.stringify(audit)).not.toContain(body.url);
  });
  it("checks permissions separately, before body parsing, and after idempotency replay", async () => {
    await expectError(
      await create({ headers: { "x-nashir-granted-permissions": READ } }),
      403,
      "permission.denied"
    );
    await expectError(
      await create({
        headers: {
          "x-nashir-granted-permissions": READ,
          "content-type": "application/json"
        },
        payload: "{bad"
      }),
      403,
      "permission.denied"
    );
    const result = await create({
      headers: { "x-nashir-granted-permissions": MANAGE }
    });
    expect(result.status).toBe(201);
    await expectError(
      await request({
        method: "GET",
        url: A,
        headers: { "x-nashir-granted-permissions": MANAGE }
      }),
      403,
      "permission.denied"
    );
    await expectError(
      await create({ headers: { "x-nashir-granted-permissions": READ } }),
      403,
      "permission.denied"
    );
    await expectError(
      await create({ headers: { "x-nashir-local-actor-id": "" } }),
      401,
      "permission.denied"
    );
    await expectError(
      await create({ headers: { "x-nashir-local-workspaces": "" } }),
      503,
      "service.unavailable"
    );
    expect((await pool.query("SELECT * FROM assets")).rowCount).toBe(1);
  });
  it("does not disclose foreign workspaces/products/assets", async () => {
    const a = await create();
    await expectError(
      await request({ method: "GET", url: B }),
      404,
      "workspace.not_found"
    );
    const b = await create({
      url: B,
      headers: { "x-nashir-local-workspaces": "workspace-b" },
      payload: { ...body, linkedProductId: "product-b" }
    });
    expect(b.status).toBe(201);
    const foreign = await request({
      method: "GET",
      url: A + "/" + b.body.data.assetId
    });
    const missing = await request({ method: "GET", url: A + "/missing" });
    expect(foreign).toEqual(missing);
    const failed = await create({
      headers: { "idempotency-key": "foreign-key-1" },
      payload: { ...body, linkedProductId: "product-b" }
    });
    expect(failed).toEqual(
      await create({
        headers: { "idempotency-key": "foreign-key-1" },
        payload: { ...body, linkedProductId: "missing" }
      })
    );
    await expectError(failed, 404, "resource.not_found");
    const list = await request({ method: "GET", url: A });
    expect(list.body.data).toEqual([a.body.data]);
    expect(
      (await pool.query("SELECT * FROM idempotency_records")).rowCount
    ).toBe(2);
  });
  it("replays concurrent requests exactly, scopes by actor and rejects changed intent", async () => {
    const [a, b] = await Promise.all([create(), create()]);
    expect(a.status).toBe(201);
    expect(b).toEqual(a);
    await expectError(
      await create({ payload: { ...body, name: "Changed" } }),
      409,
      "idempotency.conflict"
    );
    const differentActor = await create({
      headers: { "x-nashir-local-actor-id": "second" }
    });
    expect(differentActor.status).toBe(201);
    expect(differentActor.body.data.assetId).not.toBe(a.body.data.assetId);
    expect((await pool.query("SELECT * FROM assets")).rowCount).toBe(2);
    expect((await pool.query("SELECT * FROM audit_events")).rowCount).toBe(2);
  });
  it.each([
    { workspaceId: "workspace-b" },
    { rightsStatus: "approved" },
    { rightsStatus: "rejected" },
    { readiness: { score: 100 } },
    { url: "file:///private" },
    { url: "https://user:pass@example.invalid" }
  ])("rejects server-owned or unsafe metadata %j", async (patch) => {
    await expectError(
      await create({ payload: { ...body, ...patch } }),
      422,
      "validation.failed"
    );
    expect((await pool.query("SELECT * FROM assets")).rowCount).toBe(0);
    expect(
      (await pool.query("SELECT * FROM idempotency_records")).rowCount
    ).toBe(0);
  });
  it("rejects missing or invalid idempotency key and malformed JSON without disclosure", async () => {
    for (const key of ["", "short", "x".repeat(256)])
      await expectError(
        await create({ headers: { "idempotency-key": key } }),
        400,
        "validation.failed"
      );
    await expectError(
      await create({
        headers: { "content-type": "application/json" },
        payload: "{secret-invalid-json"
      }),
      400,
      "validation.failed"
    );
    await expectError(
      await create({ url: A + "?workspaceId=workspace-b" }),
      400,
      "validation.failed"
    );
    expect((await pool.query("SELECT * FROM assets")).rowCount).toBe(0);
  });
  it("paginates scoped rows and validates filters and malformed cursor", async () => {
    for (let i = 1; i <= 3; i++)
      expect(
        (
          await create({
            headers: { "idempotency-key": "list-key-" + i },
            payload: {
              ...body,
              name: "Image " + i,
              type: i === 3 ? "video" : "image"
            }
          })
        ).status
      ).toBe(201);
    const first = await request({
      method: "GET",
      url: A + "?limit=2&sort=updatedAt%3Aasc"
    });
    expect(first.body.meta).toMatchObject({
      count: 2,
      hasMore: true,
      nextCursor: expect.any(String)
    });
    const second = await request({
      method: "GET",
      url:
        A + "?limit=2&sort=updatedAt%3Aasc&cursor=" + first.body.meta.nextCursor
    });
    expect(second.body.meta).toEqual({
      count: 1,
      hasMore: false,
      nextCursor: null
    });
    expect(
      new Set(
        [...first.body.data, ...second.body.data].map((item) => item.assetId)
      ).size
    ).toBe(3);
    expect(
      (
        await request({
          method: "GET",
          url:
            A +
            "?type=image&status=active&linkedProductId=product-a&updatedAfter=2020-01-01T00:00:00Z"
        })
      ).body.data
    ).toHaveLength(2);
    const nulCursor = Buffer.from(
      JSON.stringify({ timestamp: "2026-01-01T00:00:00Z", id: "x\u0000y" })
    ).toString("base64url");
    for (const query of [
      "limit=0",
      "limit=101",
      "limit=1&limit=2",
      "sort=unsafe",
      "type=invalid",
      "workspaceId=workspace-b",
      "cursor=bad",
      "cursor=" + nulCursor,
      "updatedAfter=2026-02-30T00:00:00Z",
      "linkedProductId=x%00y"
    ]) {
      await expectError(
        await request({ method: "GET", url: A + "?" + query }),
        400,
        "validation.failed"
      );
    }
  });
  function update(
    assetId: string,
    payload: unknown,
    overrides: Partial<InjectOptions> = {}
  ) {
    return request({
      method: "PUT",
      url: A + "/" + assetId,
      payload: payload as InjectOptions["payload"],
      ...overrides,
      headers: Object.fromEntries(
        Object.entries({ "if-match": '"1"', ...overrides.headers }).filter(
          ([, value]) => value !== undefined
        )
      )
    });
  }

  it("updates metadata with canonical version and product identity, preserves omitted values", async () => {
    const created = await create();
    const id = created.body.data.assetId;
    await pool.query(
      "INSERT INTO products (product_id,workspace_id,name) VALUES ('product-a2','workspace-a','Canonical A')"
    );
    const result = await update(id, {
      name: "Edited",
      linkedProductId: "product-a2",
      linkedName: "forged",
      quality: "high"
    });
    expect(result.status).toBe(200);
    expect(result.body).toEqual({
      ...created.body,
      data: {
        ...created.body.data,
        name: "Edited",
        linkedProductId: "product-a2",
        linkedName: "Canonical A",
        quality: "high",
        version: "2",
        updatedAt: expect.any(String)
      }
    });
    expect(await request({ method: "GET", url: A + "/" + id })).toEqual(result);
    await expectError(
      await update(id, { name: "Stale" }),
      409,
      "conflict.version_mismatch"
    );
    const next = await update(
      id,
      { rightsStatus: "unknown", status: "archived" },
      { headers: { "if-match": undefined, "x-resource-version": "2" } }
    );
    expect(next.status).toBe(200);
    expect(next.body.data).toMatchObject({
      rightsStatus: "unknown",
      status: "archived",
      version: "3",
      usageRights: "owned",
      linkedProductId: "product-a2"
    });
    expect(await create()).toEqual(created);
    expect((await pool.query("SELECT * FROM audit_events")).rowCount).toBe(3);
  });
  it("requires an exact version and rejects invalid metadata without writing", async () => {
    const created = await create();
    const id = created.body.data.assetId;
    for (const token of ["", "*", 'W/"1"', "1,2", "-1", "2147483648"]) {
      await expectError(
        await update(id, { name: "No" }, { headers: { "if-match": token } }),
        400,
        "validation.failed"
      );
    }
    for (const h of [
      { "if-match": undefined },
      { "if-match": '"1"', "x-resource-version": "2" }
    ]) {
      await expectError(
        await update(id, { name: "No" }, { headers: h }),
        400,
        "validation.failed"
      );
    }
    for (const patch of [
      {},
      { linkedName: "hint" },
      { linkedProductId: null },
      { rightsStatus: "approved" },
      { rightsStatus: "rejected" },
      { workspaceId: "workspace-b" },
      { version: "9" },
      { url: "https://user:pass@example.invalid" }
    ]) {
      await expectError(await update(id, patch), 422, "validation.failed");
    }
    await expectError(
      await update(
        id,
        { name: "No" },
        { url: A + "/" + id + "?workspaceId=workspace-b" }
      ),
      400,
      "validation.failed"
    );
    expect(await request({ method: "GET", url: A + "/" + id })).toEqual({
      status: 200,
      body: created.body
    });
    expect((await pool.query("SELECT * FROM audit_events")).rowCount).toBe(1);
  });
  it("authorizes edits before parsing, never discloses foreign assets or product references", async () => {
    const a = await create();
    const b = await create({
      url: B,
      headers: { "x-nashir-local-workspaces": "workspace-b" },
      payload: { ...body, linkedProductId: "product-b" }
    });
    const id = a.body.data.assetId;
    await expectError(
      await update(id, "{invalid", {
        headers: {
          "x-nashir-granted-permissions": READ,
          "content-type": "application/json"
        }
      }),
      403,
      "permission.denied"
    );
    await expectError(
      await update(
        id,
        { name: "Denied" },
        { headers: { "x-nashir-local-actor-id": "" } }
      ),
      401,
      "permission.denied"
    );
    await expectError(
      await update(
        id,
        { name: "Denied" },
        { headers: { "x-nashir-local-workspaces": "workspace-b" } }
      ),
      404,
      "workspace.not_found"
    );
    const foreign = await update(b.body.data.assetId, { name: "Denied" });
    expect(foreign).toEqual(await update("missing", { name: "Denied" }));
    await expectError(foreign, 404, "resource.not_found");
    const foreignProduct = await update(id, { linkedProductId: "product-b" });
    expect(foreignProduct).toEqual(
      await update(id, { linkedProductId: "missing" })
    );
    await expectError(foreignProduct, 404, "resource.not_found");
    const valid = await update(
      id,
      { name: "Allowed" },
      { headers: { "x-nashir-granted-permissions": MANAGE } }
    );
    expect(valid.status).toBe(200);
    expect((await pool.query("SELECT * FROM audit_events")).rowCount).toBe(3);
  });
  it("concurrent HTTP updates produce exactly one conflict and one write", async () => {
    const created = await create();
    const id = created.body.data.assetId;
    const result = await Promise.all([
      update(id, { name: "First" }),
      update(id, { name: "Second" })
    ]);
    expect(result.map((r) => r.status).sort()).toEqual([200, 409]);
    const winner = result.find((r) => r.status === 200);
    expect(await request({ method: "GET", url: A + "/" + id })).toEqual(winner);
    expect((await pool.query("SELECT * FROM audit_events")).rowCount).toBe(2);
  });
  it("does not expose separate link, rights or implicit HEAD endpoints", async () => {
    for (const [method, url] of [
      ["POST", "/workspaces/:workspaceId/assets/:assetId/link-product"],
      ["POST", "/workspaces/:workspaceId/assets/:assetId/approve"],
      ["HEAD", "/workspaces/:workspaceId/assets"]
    ]) {
      expect(
        app.hasRoute({ method: method as "PUT" | "POST" | "HEAD", url })
      ).toBe(false);
    }
  });
});
