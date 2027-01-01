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
import { ChannelMetadataRepository } from "../../src/channel-connections/channel-metadata-repository.js";
import {
  createLocalE2eAuthGuardHook,
  createLocalE2eWorkspaceMembershipResolver
} from "../../src/local-e2e-auth.js";
import type { WorkspaceRole } from "../../src/workspace-context-guard.js";
import { createLocalE2eTestApp } from "../helpers/local-e2e-test-app.js";

const A = "/workspaces/workspace-a/channel-connections";
const B = "/workspaces/workspace-b/channel-connections";
const MANAGE = "nashir.channel_connections.manage",
  READ = "nashir.channel_connections.read";
const headers = {
  "x-nashir-local-actor-id": "channel-owner",
  "x-nashir-local-workspaces": "workspace-a,workspace-b",
  "x-nashir-granted-permissions": READ + "," + MANAGE,
  "x-request-id": "channel-request",
  "idempotency-key": "channel-create-001"
};
const metadata = {
  provider: "declared",
  channelType: "social",
  displayName: "قناتي",
  dataSourceId: null
};
const fakeUuid = "00000000-0000-4000-8000-000000000001";

describe("Channel metadata registration boundary", () => {
  it("default app has no ChannelConnection routes; production and missing auth reject wiring", async () => {
    const app = buildApp({ logger: false });
    const pool = new pg.Pool();
    const repository = new ChannelMetadataRepository(pool);
    try {
      expect((await app.inject(A)).statusCode).toBe(404);
      expect(() =>
        buildApp({ logger: false, channelMetadataRepository: repository })
      ).toThrow(/explicit local E2E/);
      vi.stubEnv("NODE_ENV", "production");
      expect(() =>
        buildApp({
          logger: false,
          channelMetadataRepository: repository,
          localE2eAuthGuardHook: createLocalE2eAuthGuardHook(),
          workspaceMembershipResolver:
            createLocalE2eWorkspaceMembershipResolver()
        })
      ).toThrow(/explicit local E2E/);
    } finally {
      vi.unstubAllEnvs();
      await app.close();
      await pool.end();
    }
  });
});

const describeDb = process.env.TEST_DATABASE_URL ? describe : describe.skip;
describeDb(
  "actual ChannelConnection metadata API and PostgreSQL confirmation transaction",
  () => {
    let app: FastifyInstance, pool: pg.Pool, close: () => Promise<void>;
    let ownerRole: WorkspaceRole | undefined = "owner";
    beforeAll(async () => {
      const membership = createLocalE2eWorkspaceMembershipResolver();
      const fixture = await createLocalE2eTestApp(
        "Channel metadata runtime",
        async (input) => {
          const result = await membership(input);
          if (result.outcome !== "member") return result;
          // Fixed server-side fixture mapping; never read a role from headers.
          const role =
            input.actorId === "channel-owner"
              ? ownerRole
              : input.actorId === "channel-admin"
                ? "admin"
                : input.actorId === "channel-editor"
                  ? "editor"
                  : undefined;
          return { outcome: "member", role };
        }
      );
      ({ app, pool, close } = fixture);
    });
    afterEach(async () => {
      ownerRole = "owner";
      await pool.query(
        "TRUNCATE channel_metadata_confirmations,channel_connections,data_sources,audit_events,idempotency_records"
      );
    });
    afterAll(async () => close?.());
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
    async function prepare(
      payload: unknown = { action: "create", metadata },
      override: Partial<InjectOptions> = {}
    ) {
      return request({
        method: "POST",
        url: A + "/confirmations",
        payload: payload as object,
        ...override
      });
    }
    async function create(
      id: string | undefined,
      payload: unknown = metadata,
      override: Partial<InjectOptions> = {}
    ) {
      return request({
        method: "POST",
        url: A,
        payload: payload as object,
        ...override,
        headers: {
          ...(id === undefined ? {} : { "x-channel-confirmation-id": id }),
          ...override.headers
        }
      });
    }
    async function patch(
      id: string,
      version: string | undefined = "1",
      payload: unknown = { displayName: "New" }
    ) {
      return request({
        method: "PATCH",
        url: A + "/" + id,
        payload: payload as object,
        headers: version === undefined ? {} : { "x-resource-version": version }
      });
    }
    async function remove(
      id: string,
      confirmation: string | undefined,
      version: string | undefined = "1",
      override: Partial<InjectOptions> = {}
    ) {
      return request({
        method: "DELETE",
        url: A + "/" + id,
        ...override,
        headers: {
          ...(confirmation === undefined
            ? {}
            : { "x-channel-confirmation-id": confirmation }),
          ...(version === undefined ? {} : { "x-resource-version": version }),
          ...override.headers
        }
      });
    }
    async function counts() {
      return (
        await pool.query(`SELECT (SELECT count(*)::int FROM channel_connections) AS channels,
      (SELECT count(*)::int FROM channel_metadata_confirmations) AS confirmations,
      (SELECT count(*)::int FROM channel_metadata_confirmations WHERE consumed_at IS NOT NULL) AS consumed,
      (SELECT count(*)::int FROM audit_events WHERE resource_type='channel_connection') AS audit,
      (SELECT count(*)::int FROM idempotency_records WHERE operation_name='channel_connection.create') AS receipts`)
      ).rows[0];
    }
    function error(
      result: { status: number; body: unknown },
      status: number,
      errorCode: string
    ) {
      expect(result.status).toBe(status);
      expect(result.body).toMatchObject({
        status,
        errorCode,
        requestId: "channel-request",
        retryable: status === 500 || status === 503
      });
    }
    async function readyChannel() {
      const p = await prepare();
      expect(p.status).toBe(201);
      const c = await create(p.body.data.confirmationId);
      expect(c.status).toBe(201);
      return c.body.data;
    }
    it("registers only six contracted operations and empty read envelopes", async () => {
      for (const [method, path] of [
        ["GET", "/workspaces/:workspaceId/channel-connections"],
        ["POST", "/workspaces/:workspaceId/channel-connections"],
        ["POST", "/workspaces/:workspaceId/channel-connections/confirmations"],
        [
          "GET",
          "/workspaces/:workspaceId/channel-connections/:channelConnectionId"
        ],
        [
          "PATCH",
          "/workspaces/:workspaceId/channel-connections/:channelConnectionId"
        ],
        [
          "DELETE",
          "/workspaces/:workspaceId/channel-connections/:channelConnectionId"
        ]
      ] as const)
        expect(app.hasRoute({ method, url: path })).toBe(true);
      expect(
        app.hasRoute({
          method: "HEAD",
          url: "/workspaces/:workspaceId/channel-connections"
        })
      ).toBe(false);
      expect(await request({ method: "GET", url: A })).toEqual({
        status: 200,
        body: { data: [], meta: { count: 0, hasMore: false, nextCursor: null } }
      });
      expect(await counts()).toEqual({
        channels: 0,
        confirmations: 0,
        consumed: 0,
        audit: 0,
        receipts: 0
      });
    });
    it("requires current server role and permission; role headers do not grant authority", async () => {
      for (const actor of ["channel-editor", "channel-unknown"]) {
        const override = {
          headers: {
            "x-nashir-local-actor-id": actor,
            "x-nashir-role": "owner"
          }
        };
        error(await prepare(undefined, override), 403, "permission.denied");
        error(
          await create(fakeUuid, metadata, override),
          403,
          "permission.denied"
        );
        error(
          await remove("absent", fakeUuid, "1", override),
          403,
          "permission.denied"
        );
      }
      error(
        await prepare(undefined, {
          headers: { "x-nashir-granted-permissions": READ }
        }),
        403,
        "permission.denied"
      );
      error(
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
          await prepare(undefined, {
            headers: { "x-nashir-local-actor-id": "channel-admin" }
          })
        ).status
      ).toBe(201);
      const p = await prepare();
      ownerRole = "admin";
      error(await create(p.body.data.confirmationId), 409, "review.required");
      expect(await counts()).toEqual({
        channels: 0,
        confirmations: 2,
        consumed: 0,
        audit: 0,
        receipts: 0
      });
    });
    it("binds normalized create metadata, persists only on explicit consume and audits exact confirmation", async () => {
      const p = await prepare({
        action: "create",
        metadata: {
          provider: "declared",
          channelType: "social",
          displayName: "قناتي"
        }
      });
      expect(p.status).toBe(201);
      expect(p.body.data).toMatchObject({
        workspaceId: "workspace-a",
        action: "create",
        metadata,
        confirmationId: expect.any(String),
        expiresAt: expect.any(String)
      });
      expect(
        (
          await pool.query(
            "SELECT extract(epoch FROM expires_at-issued_at)::int AS lifetime FROM channel_metadata_confirmations"
          )
        ).rows[0].lifetime
      ).toBe(600);
      expect(await counts()).toEqual({
        channels: 0,
        confirmations: 1,
        consumed: 0,
        audit: 0,
        receipts: 0
      });
      error(await create(undefined), 409, "review.required");
      error(
        await create(p.body.data.confirmationId, {
          ...metadata,
          displayName: "Changed"
        }),
        409,
        "review.required"
      );
      error(
        await create(p.body.data.confirmationId, metadata, {
          headers: { "x-nashir-local-actor-id": "channel-admin" }
        }),
        409,
        "review.required"
      );
      error(
        await create(p.body.data.confirmationId, metadata, { url: B }),
        409,
        "review.required"
      );
      const c = await create(p.body.data.confirmationId);
      expect(c.status).toBe(201);
      expect(c.body.data).toMatchObject({
        ...metadata,
        workspaceId: "workspace-a",
        connectionStatus: "not_connected",
        capabilitySummary: null,
        version: 1,
        id: expect.any(String)
      });
      expect(c.body.data).not.toHaveProperty("credentials");
      expect(
        await request({ method: "GET", url: A + "/" + c.body.data.id })
      ).toEqual({ status: 200, body: c.body });
      const audit = (
        await pool.query(
          "SELECT actor_id,workspace_id,resource_id,after_state FROM audit_events WHERE resource_type='channel_connection'"
        )
      ).rows[0];
      expect(audit).toMatchObject({
        actor_id: "channel-owner",
        workspace_id: "workspace-a",
        resource_id: c.body.data.id,
        after_state: {
          confirmationId: p.body.data.confirmationId,
          selfConfirmation: true,
          version: 1
        }
      });
      expect(await counts()).toEqual({
        channels: 1,
        confirmations: 1,
        consumed: 1,
        audit: 1,
        receipts: 1
      });
    });
    it("replays exact persisted create once even after later rename; another key or changed confirmation cannot mutate", async () => {
      const p = await prepare(),
        id = p.body.data.confirmationId;
      const pair = await Promise.all([create(id), create(id)]);
      expect(pair[0]).toEqual(pair[1]);
      expect(pair[0].status).toBe(201);
      const channel = pair[0].body.data;
      expect((await patch(channel.id)).status).toBe(200);
      expect(await create(id)).toEqual(pair[0]);
      error(
        await create(id, metadata, {
          headers: { "idempotency-key": "channel-other-002" }
        }),
        409,
        "review.required"
      );
      const another = await prepare();
      error(
        await create(another.body.data.confirmationId),
        409,
        "idempotency.conflict"
      );
      expect(await counts()).toEqual({
        channels: 1,
        confirmations: 2,
        consumed: 1,
        audit: 2,
        receipts: 1
      });
    });
    it("serializes distinct keys against one confirmation and replays the winning receipt after preview expiry", async () => {
      const preview = await prepare();
      const id = preview.body.data.confirmationId;
      const keys = ["channel-race-one", "channel-race-two"];
      const attempts = await Promise.all(
        keys.map((key) =>
          create(id, metadata, { headers: { "idempotency-key": key } })
        )
      );
      expect(attempts.map((result) => result.status).sort()).toEqual([
        201, 409
      ]);
      const winner = attempts.findIndex((result) => result.status === 201);
      error(attempts[1 - winner], 409, "review.required");
      await pool.query(
        "WITH stamp AS MATERIALIZED (SELECT clock_timestamp() AS t) UPDATE channel_metadata_confirmations SET issued_at=t-interval '11 minutes',expires_at=t-interval '1 minute',consumed_at=t-interval '2 minutes' FROM stamp WHERE id=$1",
        [id]
      );
      expect(
        await create(id.toUpperCase(), metadata, {
          headers: { "idempotency-key": keys[winner] }
        })
      ).toEqual(attempts[winner]);
      expect(await counts()).toEqual({
        channels: 1,
        confirmations: 1,
        consumed: 1,
        audit: 1,
        receipts: 1
      });
    });
    it("enforces version preconditions on no-op writes and rejects duplicate version headers", async () => {
      const data = await readyChannel();
      const empty = await patch(data.id, "1", {});
      expect(empty.body.data).toEqual(data);
      expect((await counts()).audit).toBe(2);
      error(
        await request({ method: "PATCH", url: A + "/" + data.id, payload: {} }),
        422,
        "validation.failed"
      );
      error(
        await request({
          method: "PATCH",
          url: A + "/" + data.id,
          payload: {},
          headers: { "x-resource-version": ["1", "1"] }
        }),
        422,
        "validation.failed"
      );
      expect((await patch(data.id, "1")).status).toBe(200);
      error(await patch(data.id, "1", {}), 409, "conflict.version_mismatch");
      expect((await counts()).audit).toBe(3);
    });
    it("rejects expired confirmations and permits retry with same key after rejected reservation", async () => {
      const p = await prepare();
      await pool.query(
        "WITH stamp AS MATERIALIZED (SELECT clock_timestamp() AS t) UPDATE channel_metadata_confirmations SET issued_at=t-interval '11 minutes',expires_at=t-interval '1 minute' FROM stamp WHERE id=$1",
        [p.body.data.confirmationId]
      );
      error(await create(p.body.data.confirmationId), 409, "review.required");
      expect(await counts()).toEqual({
        channels: 0,
        confirmations: 1,
        consumed: 0,
        audit: 0,
        receipts: 0
      });
      const fresh = await prepare();
      expect((await create(fresh.body.data.confirmationId)).status).toBe(201);
    });
    it("rejects caller-owned status, identity, credentials, version and empty display metadata", async () => {
      for (const invalid of [
        { ...metadata, workspaceId: "foreign" },
        { ...metadata, connectionStatus: "connected" },
        { ...metadata, capabilitySummary: "publish" },
        { ...metadata, credentials: "fixture" },
        { ...metadata, version: 1 },
        { ...metadata, displayName: " " }
      ])
        error(
          await prepare({ action: "create", metadata: invalid }),
          422,
          "validation.failed"
        );
      error(
        await prepare({ action: "create", metadata, approved: true }),
        422,
        "validation.failed"
      );
      expect(await counts()).toEqual({
        channels: 0,
        confirmations: 0,
        consumed: 0,
        audit: 0,
        receipts: 0
      });
    });
    it("links only an existing same-workspace source, never inherits capability or connection status", async () => {
      await pool.query(
        "INSERT INTO data_sources(id,workspace_id,type,provider,display_name,version) VALUES ('source-a','workspace-a','store','manual','A',1),('source-b','workspace-b','store','manual','B',1)"
      );
      error(
        await prepare({
          action: "create",
          metadata: { ...metadata, dataSourceId: "source-b" }
        }),
        404,
        "resource.not_found"
      );
      error(
        await prepare({
          action: "create",
          metadata: { ...metadata, dataSourceId: "absent" }
        }),
        404,
        "resource.not_found"
      );
      const body = { ...metadata, dataSourceId: "source-a" },
        p = await prepare({ action: "create", metadata: body });
      const c = await create(p.body.data.confirmationId, body);
      expect(c.status).toBe(201);
      expect(c.body.data).toMatchObject({
        dataSourceId: "source-a",
        connectionStatus: "not_connected",
        capabilitySummary: null
      });
      expect((await request({ method: "GET", url: B })).body.data).toEqual([]);
      error(
        await request({ method: "GET", url: B + "/" + c.body.data.id }),
        404,
        "resource.not_found"
      );
    });
    it("requires exact current version on rename and delete; stale remove preview never authorizes a newer row", async () => {
      const data = await readyChannel();
      const preview = await prepare({
        action: "remove",
        channelConnectionId: data.id
      });
      expect(preview.body.data).toMatchObject({
        action: "remove",
        channel: data
      });
      const attempts = await Promise.all([
        patch(data.id, "1", { displayName: "One" }),
        patch(data.id, "1", { displayName: "Two" })
      ]);
      expect(attempts.map((x) => x.status).sort()).toEqual([200, 409]);
      error(
        await remove(data.id, preview.body.data.confirmationId, "1"),
        409,
        "conflict.version_mismatch"
      );
      error(
        await remove(data.id, preview.body.data.confirmationId, "2"),
        409,
        "review.required"
      );
      error(await remove(data.id, undefined, "2"), 409, "review.required");
      error(await patch(data.id, "2147483648"), 422, "validation.failed");
      const next = await prepare({
        action: "remove",
        channelConnectionId: data.id
      });
      expect(next.body.data.channel.version).toBe(2);
      const deletion = await remove(
        data.id,
        next.body.data.confirmationId,
        "2"
      );
      expect(deletion).toEqual({ status: 204, body: null });
      error(
        await remove(data.id, next.body.data.confirmationId, "2"),
        409,
        "review.required"
      );
      expect(await counts()).toEqual({
        channels: 0,
        confirmations: 3,
        consumed: 2,
        audit: 3,
        receipts: 1
      });
    });
    it("rolls back creation, removal and confirmation consumption when audit fails", async () => {
      const p = await prepare();
      await pool.query(
        "ALTER TABLE audit_events ADD CONSTRAINT channel_audit_fixture CHECK (resource_type<>'channel_connection')"
      );
      try {
        error(await create(p.body.data.confirmationId), 500, "internal.error");
        expect(await counts()).toEqual({
          channels: 0,
          confirmations: 1,
          consumed: 0,
          audit: 0,
          receipts: 0
        });
      } finally {
        await pool.query(
          "ALTER TABLE audit_events DROP CONSTRAINT channel_audit_fixture"
        );
      }
      const c = await create(p.body.data.confirmationId),
        data = c.body.data;
      const confirmation = await prepare({
        action: "remove",
        channelConnectionId: data.id
      });
      await pool.query(
        "ALTER TABLE audit_events ADD CONSTRAINT channel_audit_fixture CHECK (action_name<>'channel_connection.metadata_removed') NOT VALID"
      );
      try {
        error(
          await remove(data.id, confirmation.body.data.confirmationId),
          500,
          "internal.error"
        );
        expect(await counts()).toEqual({
          channels: 1,
          confirmations: 2,
          consumed: 1,
          audit: 1,
          receipts: 1
        });
      } finally {
        await pool.query(
          "ALTER TABLE audit_events DROP CONSTRAINT channel_audit_fixture"
        );
      }
      expect(
        (await remove(data.id, confirmation.body.data.confirmationId)).status
      ).toBe(204);
    });
    it("bounds blocked database writes, responds with a sanitized 503, and rolls back before reuse", async () => {
      const channel = await readyChannel();
      const lock = await pool.connect();
      try {
        await lock.query("BEGIN");
        await lock.query(
          "SELECT id FROM channel_connections WHERE id=$1 FOR UPDATE",
          [channel.id]
        );
        const start = Date.now();
        const result = await patch(channel.id);
        expect(Date.now() - start).toBeLessThan(9000);
        error(result, 503, "service.unavailable");
        expect(result.body).not.toHaveProperty("details");
        expect(JSON.stringify(result.body)).not.toContain("statement timeout");
        expect((await counts()).audit).toBe(1);
      } finally {
        await lock.query("ROLLBACK");
        lock.release();
      }
      const detail = await request({
        method: "GET",
        url: A + "/" + channel.id
      });
      expect(detail.body.data).toEqual(channel);
      expect((await patch(channel.id)).status).toBe(200);
      expect((await counts()).audit).toBe(2);
    }, 15000);
    it("rejects impossible calendar cursor timestamps and preserves valid leap-day microseconds", async () => {
      const cursor = (timestamp: string) =>
        Buffer.from(JSON.stringify({ timestamp, id: "first" })).toString(
          "base64url"
        );
      for (const timestamp of [
        "2025-02-31T00:00:00.000000Z",
        "2025-02-29T00:00:00.000000Z",
        "2024-04-31T00:00:00.000000Z",
        "0000-01-01T00:00:00.000000Z",
        "2024-01-01T24:00:00.000000Z"
      ]) {
        error(
          await request({
            method: "GET",
            url: A + "?cursor=" + cursor(timestamp)
          }),
          400,
          "validation.failed"
        );
      }
      expect(
        (
          await request({
            method: "GET",
            url: A + "?cursor=" + cursor("2024-02-29T00:00:00.000001Z")
          })
        ).status
      ).toBe(200);
      await pool.query(
        "INSERT INTO channel_connections(id,workspace_id,provider,channel_type,display_name,version,created_at,updated_at) VALUES ('first','workspace-a','manual','social','First',1,'2024-02-29T00:00:00.000001Z','2024-02-29T00:00:00.000001Z'),('second','workspace-a','manual','social','Second',1,'2024-02-29T00:00:00.000002Z','2024-02-29T00:00:00.000002Z')"
      );
      const first = await request({ method: "GET", url: A + "?limit=1" });
      expect(first.body.data[0].id).toBe("second");
      expect(
        JSON.parse(
          Buffer.from(first.body.meta.nextCursor, "base64url").toString()
        ).timestamp
      ).toBe("2024-02-29T00:00:00.000002Z");
      const second = await request({
        method: "GET",
        url: A + "?limit=1&cursor=" + first.body.meta.nextCursor
      });
      expect(second.body.data[0].id).toBe("first");
      expect(second.body.meta.hasMore).toBe(false);
    });
    it("lists scoped pages using opaque cursors; rejects invalid limits and foreign writes", async () => {
      await pool.query(
        "INSERT INTO channel_connections(id,workspace_id,provider,channel_type,display_name,version) VALUES ('first','workspace-a','manual','social','First',1),('second','workspace-a','manual','social','Second',1),('foreign','workspace-b','manual','social','Foreign',1)"
      );
      const first = await request({ method: "GET", url: A + "?limit=1" });
      expect(first.body.meta).toMatchObject({
        count: 1,
        hasMore: true,
        nextCursor: expect.any(String)
      });
      const second = await request({
        method: "GET",
        url:
          A +
          "?limit=1&cursor=" +
          encodeURIComponent(first.body.meta.nextCursor)
      });
      expect(second.body.meta).toEqual({
        count: 1,
        hasMore: false,
        nextCursor: null
      });
      expect([first.body.data[0].id, second.body.data[0].id].sort()).toEqual([
        "first",
        "second"
      ]);
      expect(
        (await request({ method: "GET", url: A + "?cursor=bad" })).status
      ).toBe(400);
      error(await patch("foreign"), 404, "resource.not_found");
      error(
        await prepare({ action: "remove", channelConnectionId: "foreign" }),
        404,
        "resource.not_found"
      );
    });
  }
);
