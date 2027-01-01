import process from "node:process";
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
import { authorizeMetadataVersionWrite } from "../../src/connection-metadata-version.js";
import { DataSourceRepository } from "../../src/data-sources/data-source-repository.js";
import {
  createLocalE2eAuthGuardHook,
  createLocalE2eWorkspaceMembershipResolver
} from "../../src/local-e2e-auth.js";
import {
  createLocalProductRuntimeDependencies,
  LOCAL_PRODUCT_RUNTIME_REQUEST_ENV
} from "../../src/local-product-runtime.js";
import { createLocalE2eTestApp } from "../helpers/local-e2e-test-app.js";

const A = "/workspaces/workspace-a/data-sources";
const B = "/workspaces/workspace-b/data-sources";
const READ = "nashir.data_sources.read";
const MANAGE = "nashir.data_sources.manage";
const headers = {
  "x-nashir-local-actor-id": "source-actor",
  "x-nashir-local-workspaces": "workspace-a",
  "x-nashir-granted-permissions": READ + "," + MANAGE,
  "idempotency-key": "source-key-001",
  "x-request-id": "source-request",
  "x-resource-version": "1"
};
const body = {
  type: "store",
  provider: "declared-platform",
  displayName: "متجري"
};

describe("DataSource registration", () => {
  it("default application does not expose DataSource or ChannelConnection routes", async () => {
    const app = buildApp({ logger: false });
    try {
      expect((await app.inject(A)).statusCode).toBe(404);
      expect(
        app.hasRoute({
          method: "POST",
          url: "/workspaces/:workspaceId/data-sources"
        })
      ).toBe(false);
      expect(
        app.hasRoute({
          method: "POST",
          url: "/workspaces/:workspaceId/channel-connections"
        })
      ).toBe(false);
    } finally {
      await app.close();
    }
  });
  it("refuses missing verified local auth/membership and production registration", async () => {
    const pool = new pg.Pool();
    const repository = new DataSourceRepository(pool);
    try {
      expect(() =>
        buildApp({ logger: false, dataSourceRepository: repository })
      ).toThrow(/explicit local E2E/);
      expect(() =>
        buildApp({
          logger: false,
          dataSourceRepository: repository,
          localE2eAuthGuardHook: createLocalE2eAuthGuardHook()
        })
      ).toThrow(/explicit local E2E/);
      vi.stubEnv("NODE_ENV", "production");
      expect(() =>
        buildApp({
          logger: false,
          dataSourceRepository: repository,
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
  it("does not enable DataSource in unconditional Product shim", async () => {
    const runtime = createLocalProductRuntimeDependencies({
      env: {
        NODE_ENV: "test",
        DATABASE_URL: "postgresql://localhost/unused_test",
        [LOCAL_PRODUCT_RUNTIME_REQUEST_ENV]: "true"
      }
    });
    try {
      expect(runtime?.buildAppOptions.dataSourceRepository).toBeUndefined();
    } finally {
      await runtime?.close();
    }
  });
});

const describeDb = process.env.TEST_DATABASE_URL ? describe : describe.skip;
describeDb("DataSource local HTTP and PostgreSQL", () => {
  let app: FastifyInstance;
  let pool: pg.Pool;
  let close: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    const fixture = await createLocalE2eTestApp("DataSource runtime");
    ({ app, pool, close } = fixture);
  });
  afterEach(async () => {
    await pool.query(
      "TRUNCATE channel_connections, data_sources, audit_events, idempotency_records"
    );
  });
  afterAll(async () => {
    await close?.();
  });

  async function request(options: InjectOptions) {
    const response = await app.inject({
      ...options,
      headers: { ...headers, ...options.headers }
    });
    expect(response.headers["cache-control"]).toBe("no-store");
    return {
      status: response.statusCode,
      body: response.body ? response.json() : null
    };
  }
  function create(options: Partial<InjectOptions> = {}) {
    return request({ method: "POST", url: A, payload: body, ...options });
  }
  function patch(id: string, payload: Record<string, unknown>, version = 1) {
    return request({
      method: "PATCH",
      url: A + "/" + id,
      payload,
      headers: { "x-resource-version": String(version) }
    });
  }
  function expectError(
    result: { status: number; body: unknown },
    status: number,
    errorCode: string
  ) {
    expect(result.status).toBe(status);
    expect(result.body).toMatchObject({
      status,
      errorCode,
      message: expect.any(String),
      requestId: "source-request",
      retryable: status === 500
    });
  }
  async function counts() {
    return (
      await pool.query(`SELECT (SELECT count(*)::int FROM data_sources) AS sources,
      (SELECT count(*)::int FROM audit_events) AS audit,
      (SELECT count(*)::int FROM idempotency_records) AS replay`)
    ).rows[0];
  }
  it("refuses startup on a missing migration record or disabled metadata guard", async () => {
    const assertRefuses = async () => {
      const attempted = buildApp({
        logger: false,
        dataSourceRepository: new DataSourceRepository(pool),
        localE2eAuthGuardHook: createLocalE2eAuthGuardHook(),
        workspaceMembershipResolver: createLocalE2eWorkspaceMembershipResolver()
      });
      try {
        await expect(attempted.ready()).rejects.toThrow(
          /version migration required/
        );
      } finally {
        await attempted.close();
      }
    };
    await pool.query(
      "UPDATE schema_migrations SET filename='not-ready' WHERE filename='20260612000006_connection_metadata_versions.sql'"
    );
    try {
      await assertRefuses();
    } finally {
      await pool.query(
        "UPDATE schema_migrations SET filename='20260612000006_connection_metadata_versions.sql' WHERE filename='not-ready'"
      );
    }
    await pool.query(
      "ALTER TABLE channel_connections DISABLE TRIGGER guard_channel_connections_version"
    );
    try {
      await assertRefuses();
    } finally {
      await pool.query(
        "ALTER TABLE channel_connections ENABLE TRIGGER guard_channel_connections_version"
      );
    }
    const ready = buildApp({
      logger: false,
      dataSourceRepository: new DataSourceRepository(pool),
      localE2eAuthGuardHook: createLocalE2eAuthGuardHook(),
      workspaceMembershipResolver: createLocalE2eWorkspaceMembershipResolver()
    });
    try {
      await expect(ready.ready()).resolves.toBeDefined();
    } finally {
      await ready.close();
    }
  });
  it("replays a missing legacy receipt version without enabling a stale edit", async () => {
    const original = await create();
    const id = original.body.data.id;
    expect((await patch(id, { displayName: "Newer name" }, 1)).status).toBe(
      200
    );
    await pool.query(
      "UPDATE idempotency_records SET response_body=response_body #- '{data,version}' WHERE resource_id=$1",
      [id]
    );
    const replay = await create();
    expect(replay).toEqual(original);
    expectError(
      await patch(id, { displayName: "Stale" }, replay.body.data.version),
      409,
      "conflict.version_mismatch"
    );
    expect(await counts()).toEqual({ sources: 1, audit: 2, replay: 1 });
  });
  it("has five contracted operations, no unapproved channel operations or implicit HEAD", async () => {
    for (const method of ["GET", "POST"] as const)
      expect(
        app.hasRoute({ method, url: "/workspaces/:workspaceId/data-sources" })
      ).toBe(true);
    for (const method of ["GET", "PATCH", "DELETE"] as const)
      expect(
        app.hasRoute({
          method,
          url: "/workspaces/:workspaceId/data-sources/:dataSourceId"
        })
      ).toBe(true);
    expect(
      app.hasRoute({
        method: "HEAD",
        url: "/workspaces/:workspaceId/data-sources"
      })
    ).toBe(false);
    expect(
      app.hasRoute({
        method: "POST",
        url: "/workspaces/:workspaceId/channel-connections"
      })
    ).toBe(false);
  });
  it("persists exact envelopes, server-owned initial state, scoped list and audit", async () => {
    const empty = await request({ method: "GET", url: A });
    expect(empty).toEqual({
      status: 200,
      body: { data: [], meta: { count: 0, hasMore: false, nextCursor: null } }
    });
    const created = await create();
    expect(created.status).toBe(201);
    const data = created.body.data;
    expect(created.body).toEqual({
      data: {
        id: expect.any(String),
        workspaceId: "workspace-a",
        ...body,
        connectionStatus: "not_connected",
        lastSyncStatus: null,
        createdAt: expect.any(String),
        updatedAt: expect.any(String),
        version: 1
      }
    });
    expect(Number.isFinite(Date.parse(data.createdAt))).toBe(true);
    expect(await request({ method: "GET", url: A + "/" + data.id })).toEqual({
      status: 200,
      body: created.body
    });
    expect(await request({ method: "GET", url: A })).toEqual({
      status: 200,
      body: {
        data: [data],
        meta: { count: 1, hasMore: false, nextCursor: null }
      }
    });
    expect(
      (
        await pool.query(
          "SELECT connection_status,last_sync_status,display_name FROM data_sources"
        )
      ).rows
    ).toEqual([
      {
        connection_status: "not_connected",
        last_sync_status: null,
        display_name: body.displayName
      }
    ]);
    const audit = (await pool.query("SELECT * FROM audit_events")).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      workspace_id: "workspace-a",
      actor_id: "source-actor",
      action_name: "data_source.metadata_created",
      resource_id: data.id,
      request_id: "source-request",
      after_state: {
        id: data.id,
        connectionStatus: "not_connected",
        lastSyncStatus: null
      }
    });
    expect(await counts()).toEqual({ sources: 1, audit: 1, replay: 1 });
  });
  it("rejects forged verified state, all foreign keys, credentials, blank and nonstring inputs", async () => {
    for (const field of [
      "connectionStatus",
      "lastSyncStatus",
      "capabilitySummary",
      "workspaceId",
      "id",
      "credentials",
      "accessToken",
      "createdAt",
      "updatedAt"
    ]) {
      expectError(
        await create({ payload: { ...body, [field]: "forged" } }),
        422,
        "validation.failed"
      );
    }
    for (const invalid of [
      {},
      null,
      [],
      { ...body, displayName: "  " },
      { ...body, provider: 2 },
      { ...body, type: "x\u0000y" },
      { ...body, displayName: "\ud800" }
    ]) {
      expectError(
        await create({
          payload: invalid === null ? "null" : invalid,
          headers: { "content-type": "application/json" }
        }),
        422,
        "validation.failed"
      );
    }
    expect(await counts()).toEqual({ sources: 0, audit: 0, replay: 0 });
  });
  it("checks authorization before malformed JSON and before replay", async () => {
    const created = await create();
    expect(created.status).toBe(201);
    const unauthorized = await create({
      payload: "{malformed",
      headers: {
        "content-type": "application/json",
        "x-nashir-granted-permissions": READ
      }
    });
    expectError(unauthorized, 403, "permission.denied");
    expectError(
      await create({ headers: { "x-nashir-granted-permissions": READ } }),
      403,
      "permission.denied"
    );
    expectError(
      await request({
        method: "GET",
        url: A,
        headers: { "x-nashir-granted-permissions": MANAGE }
      }),
      403,
      "permission.denied"
    );
    expect(
      (
        await create({
          headers: { "x-nashir-local-workspaces": "workspace-b" }
        })
      ).status
    ).toBe(404);
    expect(
      (await create({ headers: { "x-nashir-local-actor-id": "" } })).status
    ).toBe(401);
    expect(await counts()).toEqual({ sources: 1, audit: 1, replay: 1 });
  });
  it("replays exact create, even after rename, rejects different intent; concurrent duplicates create once", async () => {
    const results = await Promise.all([create(), create()]);
    expect(results[0]).toEqual(results[1]);
    expect(results[0].status).toBe(201);
    const id = results[0].body.data.id;
    expect((await patch(id, { displayName: "Renamed" })).status).toBe(200);
    expect(await create()).toEqual(results[0]);
    expectError(
      await create({ payload: { ...body, displayName: "Different" } }),
      409,
      "idempotency.conflict"
    );
    expect(await counts()).toEqual({ sources: 1, audit: 2, replay: 1 });
  });
  it("expires create keys on the existing 24-hour convention and permits a new operation after expiry", async () => {
    const first = await create();
    expect(first.status).toBe(201);
    const lifetime = (
      await pool.query(
        "SELECT extract(epoch from (expires_at - created_at))::double precision AS seconds FROM idempotency_records"
      )
    ).rows[0].seconds;
    expect(lifetime).toBeGreaterThan(86390);
    expect(lifetime).toBeLessThan(86410);
    await pool.query(
      "UPDATE idempotency_records SET expires_at=now()-interval '1 second'"
    );
    const second = await create();
    expect(second.status).toBe(201);
    expect(second.body.data.id).not.toBe(first.body.data.id);
    expect(await counts()).toEqual({ sources: 2, audit: 2, replay: 1 });
  });
  it("rejects a stale waiting transaction without overwriting a newer commit or duplicating audit", async () => {
    const id = (await create()).body.data.id;
    let unblock!: () => void;
    let started!: () => void;
    const waiting = new Promise<void>((resolve) => {
      unblock = resolve;
    });
    const begun = new Promise<void>((resolve) => {
      started = resolve;
    });
    let attempts = 0;
    const delayed = new DataSourceRepository({
      query: pool.query.bind(pool),
      connect: async () => {
        const client = await pool.connect();
        attempts++;
        if (attempts !== 1) return client;
        return {
          query: async <T extends pg.QueryResultRow>(
            sql: string,
            values?: unknown[]
          ) => {
            const result = await client.query<T>(sql, values);
            if (sql === "BEGIN") {
              started();
              await waiting;
            }
            return result;
          },
          release: () => client.release()
        };
      }
    });
    const pending = delayed.update({
      workspaceId: "workspace-a",
      actorId: "source-actor",
      id,
      body: { displayName: "Older transaction" },
      expectedVersion: 1
    });
    await begun;
    let newer;
    try {
      newer = await patch(id, { displayName: "Later transaction" });
      expect(newer.status).toBe(200);
    } finally {
      unblock();
    }
    const result = await pending;
    expect(result.outcome).toBe("version_conflict");
    expect(attempts).toBe(1);
    expect(newer.body.data.version).toBe(2);
    expect(
      (await request({ method: "GET", url: A + "/" + id })).body.data
    ).toEqual(newer.body.data);
    expect(await counts()).toEqual({ sources: 1, audit: 2, replay: 1 });
  });
  it("fails closed with conflict instead of backdating if row timestamp remains ahead", async () => {
    await pool.query(
      "INSERT INTO data_sources (id,workspace_id,type,provider,display_name,updated_at,version) VALUES ('future','workspace-a','type','provider','Original',now()+interval '1 day',1)"
    );
    expectError(
      await patch("future", { displayName: "New" }),
      409,
      "unknown.error"
    );
    expect(
      (await request({ method: "GET", url: A + "/future" })).body.data
        .displayName
    ).toBe("Original");
    expect(await counts()).toEqual({ sources: 1, audit: 0, replay: 0 });
  });
  it("isolates actor and workspace replay keys and prevents cross-workspace resource access", async () => {
    const one = await create();
    const other = await create({
      url: B,
      headers: { "x-nashir-local-workspaces": "workspace-b" }
    });
    const third = await create({
      headers: { "x-nashir-local-actor-id": "another-actor" }
    });
    expect([one.status, other.status, third.status]).toEqual([201, 201, 201]);
    expect(
      new Set([one.body.data.id, other.body.data.id, third.body.data.id]).size
    ).toBe(3);
    const id = other.body.data.id;
    for (const method of ["GET", "PATCH", "DELETE"] as const) {
      expectError(
        await request({
          method,
          url: A + "/" + id,
          ...(method === "PATCH" ? { payload: { displayName: "forged" } } : {})
        }),
        404,
        "resource.not_found"
      );
    }
    const listing = await request({ method: "GET", url: A });
    expect(
      listing.body.data.map((row: { workspaceId: string }) => row.workspaceId)
    ).toEqual(["workspace-a", "workspace-a"]);
    expect(await counts()).toEqual({ sources: 3, audit: 3, replay: 3 });
  });
  it("PATCH only accepts displayName, leaves verified state and identity intact, allows empty PATCH", async () => {
    const original = (await create()).body.data;
    for (const field of [
      "connectionStatus",
      "lastSyncStatus",
      "provider",
      "type",
      "workspaceId",
      "id",
      "credentials"
    ]) {
      expectError(
        await patch(original.id, { [field]: "fake" }),
        422,
        "validation.failed"
      );
    }
    expectError(
      await patch(original.id, { displayName: " " }),
      422,
      "validation.failed"
    );
    const unchanged = await patch(original.id, {});
    expect(unchanged).toEqual({ status: 200, body: { data: original } });
    const changed = await patch(original.id, { displayName: "New" });
    expect(changed).toEqual({
      status: 200,
      body: {
        data: {
          ...original,
          displayName: "New",
          updatedAt: expect.any(String),
          version: 2
        }
      }
    });
    expect(
      (
        await pool.query(
          "SELECT after_state FROM audit_events WHERE action_name='data_source.metadata_updated' ORDER BY created_at"
        )
      ).rows.map((row) => row.after_state.updatedFields)
    ).toEqual([[], ["displayName"]]);
    expect(await counts()).toEqual({ sources: 1, audit: 3, replay: 1 });
  });
  it("requires a canonical version, prevents stale PATCH and DELETE, and increments only current mutations", async () => {
    const original = (await create()).body.data;
    for (const value of ["", "0", "01", "*", "1, 1", "1.0", "2147483648"]) {
      expectError(
        await request({
          method: "PATCH",
          url: A + "/" + original.id,
          headers: { "x-resource-version": value },
          payload: { displayName: "Invalid" }
        }),
        422,
        "validation.failed"
      );
    }
    const missing = { ...headers };
    Reflect.deleteProperty(missing, "x-resource-version");
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: A + "/" + original.id,
          headers: missing
        })
      ).statusCode
    ).toBe(422);
    const [left, right] = await Promise.all([
      patch(original.id, { displayName: "First" }),
      patch(original.id, { displayName: "Second" })
    ]);
    expect([left.status, right.status].sort()).toEqual([200, 409]);
    const winner = left.status === 200 ? left : right;
    expect(winner.body.data.version).toBe(2);
    expectError(
      await patch(original.id, { displayName: "Stale" }),
      409,
      "conflict.version_mismatch"
    );
    expectError(
      await request({ method: "DELETE", url: A + "/" + original.id }),
      409,
      "conflict.version_mismatch"
    );
    expect(await counts()).toEqual({ sources: 1, audit: 2, replay: 1 });
    expect(
      (await patch(original.id, { displayName: "Current" }, 2)).body.data
        .version
    ).toBe(3);
    expect(
      (
        await request({
          method: "DELETE",
          url: A + "/" + original.id,
          headers: { "x-resource-version": "3" }
        })
      ).status
    ).toBe(204);
  });
  it("restricts linked deletion without silently unlinking, then deletes unlinked and audits exactly once", async () => {
    const source = (await create()).body.data;
    await pool.query(
      "INSERT INTO channel_connections (id,workspace_id,data_source_id,provider,channel_type,display_name,version) VALUES ('link','workspace-a',$1,'declared','social','Link',1)",
      [source.id]
    );
    expectError(
      await request({ method: "DELETE", url: A + "/" + source.id }),
      409,
      "unknown.error"
    );
    expect(
      (await pool.query("SELECT data_source_id FROM channel_connections"))
        .rows[0].data_source_id
    ).toBe(source.id);
    expect(await counts()).toEqual({ sources: 1, audit: 1, replay: 1 });
    const fixture = await pool.connect();
    try {
      await fixture.query("BEGIN");
      await authorizeMetadataVersionWrite(
        fixture,
        "channel_connections",
        "DELETE",
        "workspace-a",
        "link",
        1
      );
      await fixture.query("DELETE FROM channel_connections WHERE id='link'");
      await fixture.query("COMMIT");
    } finally {
      fixture.release();
    }
    expect(
      await request({ method: "DELETE", url: A + "/" + source.id })
    ).toEqual({ status: 204, body: null });
    expectError(
      await request({ method: "DELETE", url: A + "/" + source.id }),
      404,
      "resource.not_found"
    );
    expectError(
      await request({ method: "GET", url: A + "/" + source.id }),
      404,
      "resource.not_found"
    );
    expect(await counts()).toEqual({ sources: 0, audit: 2, replay: 1 });
    expect(
      (
        await pool.query(
          "SELECT action_name FROM audit_events ORDER BY created_at"
        )
      ).rows
    ).toEqual([
      { action_name: "data_source.metadata_created" },
      { action_name: "data_source.metadata_removed" }
    ]);
  });
  it("rolls back create/replay reservation, patch and delete when audit fails", async () => {
    const existing = (await create()).body.data;
    await pool.query(
      "ALTER TABLE audit_events ADD CONSTRAINT reject_test_source_audit CHECK (action_name NOT LIKE 'data_source.%') NOT VALID"
    );
    try {
      expectError(
        await create({ headers: { "idempotency-key": "different-key" } }),
        500,
        "internal.error"
      );
      expectError(
        await patch(existing.id, { displayName: "Should not persist" }),
        500,
        "internal.error"
      );
      expectError(
        await request({ method: "DELETE", url: A + "/" + existing.id }),
        500,
        "internal.error"
      );
      expect(await counts()).toEqual({ sources: 1, audit: 1, replay: 1 });
      expect(
        await request({ method: "GET", url: A + "/" + existing.id })
      ).toEqual({ status: 200, body: { data: existing } });
    } finally {
      await pool.query(
        "ALTER TABLE audit_events DROP CONSTRAINT reject_test_source_audit"
      );
    }
    expect(
      (await create({ headers: { "idempotency-key": "different-key" } })).status
    ).toBe(201);
  });
  it("pages deterministically across microseconds and equal timestamps without cross-workspace rows", async () => {
    for (const [id, workspace, stamp] of [
      ["a", "workspace-a", "2026-12-01 00:00:00.000001+00"],
      ["b", "workspace-a", "2026-12-01 00:00:00.000002+00"],
      ["c", "workspace-a", "2026-12-01 00:00:00.000002+00"],
      ["d", "workspace-b", "2026-12-01 00:00:00.000002+00"]
    ])
      await pool.query(
        "INSERT INTO data_sources (id,workspace_id,type,provider,display_name,created_at,updated_at,version) VALUES ($1,$2,'type','provider','name',$3,$3,1)",
        [id, workspace, stamp]
      );
    let url = A + "?limit=1";
    for (const [index, id] of ["c", "b", "a"].entries()) {
      const result = await request({ method: "GET", url });
      expect(result.status).toBe(200);
      expect(result.body.data.map((row: { id: string }) => row.id)).toEqual([
        id
      ]);
      expect(result.body.meta).toEqual({
        count: 1,
        hasMore: index < 2,
        nextCursor: index < 2 ? expect.any(String) : null
      });
      if (index === 0)
        expect(
          (await patch("b", { displayName: "Renamed between pages" })).status
        ).toBe(200);
      url =
        A +
        "?limit=1&cursor=" +
        encodeURIComponent(result.body.meta.nextCursor);
    }
    for (const search of [
      "limit=0",
      "limit=101",
      "limit=1.2",
      "limit=1&limit=2",
      "cursor=invalid",
      "cursor=",
      "workspaceId=workspace-b"
    ])
      expectError(
        await request({ method: "GET", url: A + "?" + search }),
        400,
        "validation.failed"
      );
  });
  it("rejects idempotency omission, short keys, query mutation and delete body", async () => {
    expectError(
      await create({ headers: { "idempotency-key": "" } }),
      400,
      "validation.failed"
    );
    expectError(
      await create({ headers: { "idempotency-key": "short" } }),
      400,
      "validation.failed"
    );
    expectError(
      await create({ url: A + "?workspaceId=workspace-b" }),
      400,
      "validation.failed"
    );
    const existing = (await create()).body.data;
    expectError(
      await request({
        method: "DELETE",
        url: A + "/" + existing.id,
        payload: { workspaceId: "workspace-b" }
      }),
      400,
      "validation.failed"
    );
    expect(await counts()).toEqual({ sources: 1, audit: 1, replay: 1 });
  });
});
