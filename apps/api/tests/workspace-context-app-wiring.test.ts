import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";

import type { AuthConfig } from "../src/auth-config.js";
import { buildApp, type BuildAppOptions } from "../src/app.js";
import type { JwksGetKey } from "../src/auth-guard.js";
import { WORKSPACE_ID_HEADER } from "../src/request-context.js";
import {
  createLocalE2eAuthGuardHook,
  createLocalE2eWorkspaceMembershipResolver
} from "../src/local-e2e-auth.js";
import {
  getVerifiedWorkspaceMembershipRole,
  type WorkspaceRole,
  type WorkspaceMembershipResolver,
  type WorkspaceMembershipResolverInput,
  type WorkspaceMembershipResolverResult
} from "../src/workspace-context-guard.js";

const kid = "workspace-app-wiring-key";
const issuer = "https://workspace-auth.example.com/";
const audience = "https://workspace-api.example.com";
const actorId = "auth0|workspace-actor";
const routeWorkspaceId = "workspace-route";
const harnessPath = `/internal/workspace-route-harness/${routeWorkspaceId}`;

let privateKey: CryptoKey;
let getKey: JwksGetKey;

const apps: FastifyInstance[] = [];

const authConfig: AuthConfig = {
  AUTH0_ISSUER_URL: issuer,
  AUTH0_AUDIENCE: audience,
  JWKS_CACHE_TTL_SECONDS: 600,
  JWKS_REFRESH_COOLDOWN_SECONDS: 30,
  TOKEN_LEEWAY_SECONDS: 0
};

beforeAll(async () => {
  const keys = await generateKeyPair("RS256", { modulusLength: 2048 });
  privateKey = keys.privateKey;

  const jwk = await exportJWK(keys.publicKey);
  Object.assign(jwk, { kid, alg: "RS256", use: "sig" });

  getKey = createLocalJWKSet({ keys: [jwk] });
});

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function token(claims: Record<string, unknown> = {}): Promise<string> {
  return new SignJWT({ ...claims, sub: actorId })
    .setProtectedHeader({ alg: "RS256", kid })
    .setIssuedAt()
    .setIssuer(issuer)
    .setAudience(audience)
    .setExpirationTime("5m")
    .sign(privateKey);
}

function member(
  calls: WorkspaceMembershipResolverInput[] = []
): WorkspaceMembershipResolver {
  return (input) => {
    calls.push(input);
    return { outcome: "member" };
  };
}

function outcome(
  value: WorkspaceMembershipResolverResult["outcome"]
): WorkspaceMembershipResolver {
  return () => ({ outcome: value });
}

function appWith(options: BuildAppOptions): FastifyInstance {
  const app = buildApp({ logger: false, jwksGetKey: getKey, ...options });
  apps.push(app);
  return app;
}

function guarded(resolver: WorkspaceMembershipResolver = member()) {
  return appWith({
    authConfig,
    enableInternalHarnessRoutes: true,
    workspaceMembershipResolver: resolver
  });
}

async function get(app: FastifyInstance, path = harnessPath) {
  const bearer = await token();

  const response = await app.inject({
    method: "GET",
    url: path,
    headers: {
      authorization: `Bearer ${bearer}`,
      [WORKSPACE_ID_HEADER]: "workspace-header"
    }
  });

  return { response, body: response.json() };
}

describe("workspace context app wiring", () => {
  it("keeps health and disabled harness boundaries", async () => {
    const health = await guarded().inject({ method: "GET", url: "/health" });
    expect(health.statusCode).toBe(200);

    const disabled = await get(appWith({ authConfig }));
    expect(disabled.response.statusCode).toBe(404);
    expect(disabled.body.errorCode).toBe("resource.not_found");
  });

  it("keeps harness unguarded without resolver", async () => {
    const { response, body } = await get(
      appWith({ authConfig, enableInternalHarnessRoutes: true })
    );

    expect(response.statusCode).toBe(200);
    expect(body.requestContext).toEqual({ workspaceId: null, actorId: null });
  });

  it("emits route workspace context after membership succeeds", async () => {
    const calls: WorkspaceMembershipResolverInput[] = [];
    const { response, body } = await get(guarded(member(calls)));

    expect(response.statusCode).toBe(200);
    expect(calls).toEqual([{ actorId, workspaceId: routeWorkspaceId }]);
    expect(body.requestContext).toEqual({
      actorId,
      workspaceId: routeWorkspaceId
    });
  });

  it.each([
    ["workspace_not_found", 404, "workspace.not_found"],
    ["not_member", 404, "workspace.not_found"],
    ["unavailable", 503, "service.unavailable"]
  ] as const)("maps %s resolver result", async (result, status, errorCode) => {
    const { response, body } = await get(guarded(outcome(result)));

    expect(response.statusCode).toBe(status);
    expect(body.errorCode).toBe(errorCode);
    expect(body.status).toBe(status);
  });

  it("maps thrown resolver errors without leaking details", async () => {
    const resolver: WorkspaceMembershipResolver = () => {
      throw new Error("private membership failure");
    };

    const { response, body } = await get(guarded(resolver));

    expect(response.statusCode).toBe(503);
    expect(body.errorCode).toBe("service.unavailable");
    expect(body.status).toBe(503);
    expect(JSON.stringify(body)).not.toContain("private membership failure");
  });

  it("requires auth before workspace context and rejects invalid route workspaceId", async () => {
    const missingAuth = await guarded().inject({
      method: "GET",
      url: harnessPath,
      headers: { [WORKSPACE_ID_HEADER]: "workspace-header" }
    });

    expect(missingAuth.statusCode).toBe(401);
    expect(missingAuth.json().errorCode).toBe("permission.denied");

    const invalid = await get(
      guarded(),
      "/internal/workspace-route-harness/%20%20%20"
    );

    expect(invalid.response.statusCode).toBe(400);
    expect(invalid.body.errorCode).toBe("validation.failed");
  });

  it("does not attach roles or permissions to request context", async () => {
    const { body } = await get(guarded());
    const keys = Object.keys(body.requestContext).sort((left, right) =>
      left.localeCompare(right)
    );

    expect(keys).toEqual(["actorId", "workspaceId"]);
    expect(body.requestContext).not.toHaveProperty("permissions");
    expect(body.requestContext).not.toHaveProperty("roles");
    expect(body.requestContext).not.toHaveProperty("grantedPermissions");
  });

  it("keeps transitional header mode isolated when authConfig is absent", async () => {
    const app = appWith({
      enableInternalHarnessRoutes: true,
      enableTransitionalRequestContextHeaders: true,
      workspaceMembershipResolver: member()
    });

    const response = await app.inject({
      method: "GET",
      url: harnessPath,
      headers: {
        [WORKSPACE_ID_HEADER]: "workspace-from-header",
        "x-nashir-actor-id": "actor-from-header"
      }
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().requestContext).toEqual({
      workspaceId: "workspace-from-header",
      actorId: "actor-from-header"
    });
  });
});

describe("trusted membership role propagation through actual Fastify wiring", () => {
  it("ignores signed token role claims and never publishes role evidence in the harness response", async () => {
    let observed: WorkspaceRole | undefined;
    const app = guarded(() => ({ outcome: "member", role: "reviewer" }));
    app.addHook("onSend", (request, _reply, payload, done) => {
      observed = getVerifiedWorkspaceMembershipRole(request);
      done(null, payload);
    });
    const bearer = await token({ roles: ["owner"], role: "owner" });
    const response = await app.inject({
      method: "GET",
      url: harnessPath + "?role=owner",
      headers: { authorization: `Bearer ${bearer}`, "x-nashir-role": "owner" }
    });
    expect(response.statusCode).toBe(200);
    expect(observed).toBe("reviewer");
    expect(response.json().requestContext).toEqual({
      actorId,
      workspaceId: routeWorkspaceId
    });
    expect(response.body).not.toContain("reviewer");
  });

  it("keeps ordinary header-driven local E2E membership roleless", async () => {
    let observed: WorkspaceRole | undefined = "owner";
    const app = appWith({
      enableInternalHarnessRoutes: true,
      localE2eAuthGuardHook: createLocalE2eAuthGuardHook(),
      workspaceMembershipResolver: createLocalE2eWorkspaceMembershipResolver()
    });
    app.addHook("onSend", (request, _reply, payload, done) => {
      observed = getVerifiedWorkspaceMembershipRole(request);
      done(null, payload);
    });
    const response = await app.inject({
      method: "GET",
      url: harnessPath,
      headers: {
        "x-nashir-local-actor-id": "actor-local",
        "x-nashir-local-workspaces": routeWorkspaceId,
        "x-nashir-local-role": "owner",
        "x-nashir-granted-permissions": "nashir.store_strategy.approve"
      }
    });
    expect(response.statusCode).toBe(200);
    expect(observed).toBeUndefined();
  });

  it("binds evidence to the correct actor and workspace during concurrent loopback HTTP requests", async () => {
    // Server-provided fixture, not a configurable request header or production resolver.
    const app = appWith({
      enableInternalHarnessRoutes: true,
      localE2eAuthGuardHook: createLocalE2eAuthGuardHook(),
      workspaceMembershipResolver: async ({ actorId: actor, workspaceId }) => {
        await Promise.resolve();
        if (actor === "actor-a" && workspaceId === "workspace-a")
          return { outcome: "member", role: "owner" };
        if (actor === "actor-a" && workspaceId === "workspace-b")
          return { outcome: "member", role: "reviewer" };
        if (actor === "actor-b" && workspaceId === "workspace-a")
          return { outcome: "member", role: "viewer" };
        return { outcome: "not_member" };
      }
    });
    const observed = new Map<string, WorkspaceRole | undefined>();
    app.addHook("onSend", (request, _reply, payload, done) => {
      observed.set(
        request.correlationId!,
        getVerifiedWorkspaceMembershipRole(request)
      );
      done(null, payload);
    });
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const cases = [
      {
        actor: "actor-a",
        workspace: "workspace-a",
        status: 200,
        role: "owner"
      },
      {
        actor: "actor-a",
        workspace: "workspace-b",
        status: 200,
        role: "reviewer"
      },
      {
        actor: "actor-b",
        workspace: "workspace-a",
        status: 200,
        role: "viewer"
      },
      {
        actor: "actor-b",
        workspace: "workspace-b",
        status: 404,
        role: undefined
      }
    ] as const;
    await Promise.all(
      cases.map(async ({ actor, workspace, status, role }, index) => {
        const correlation = `role-test-${index}`;
        const response = await fetch(
          `${address}/internal/workspace-route-harness/${workspace}`,
          {
            headers: {
              "x-nashir-local-actor-id": actor,
              "x-nashir-local-workspaces": "workspace-a,workspace-b",
              "x-nashir-local-role": "owner",
              "x-nashir-granted-permissions": "nashir.store_strategy.approve",
              "x-nashir-correlation-id": correlation
            }
          }
        );
        expect(response.status).toBe(status);
        const body = await response.json();
        expect(observed.has(correlation)).toBe(true);
        expect(observed.get(correlation)).toBe(role);
        if (status === 200)
          expect(body.requestContext).toEqual({
            actorId: actor,
            workspaceId: workspace
          });
        else expect(body.errorCode).toBe("workspace.not_found");
      })
    );
  });
});
