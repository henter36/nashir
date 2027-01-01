import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import Fastify from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
type Schema = Record<string, unknown>;
type Operation = {
  operationId: string;
  description: string;
  "x-permission": string;
  "x-workspace-scope": string;
  "x-membership-check": string;
  "x-human-review-required": boolean;
  "x-audit-required": boolean;
  "x-sensitive-operation": boolean;
  "x-guard-chain": string[];
  parameters: { $ref: string }[];
  requestBody?: unknown;
  responses: Record<string, Schema>;
};
const contract = require("js-yaml").load(
  readFileSync(
    new URL("../../../docs/nashir_v1_openapi.yaml", import.meta.url),
    "utf8"
  )
) as {
  paths: Record<string, Record<string, Operation>>;
  components: {
    parameters: Record<string, Schema>;
    schemas: Record<string, Schema>;
  };
};

const collection =
  "/workspaces/{workspaceId}/channel-connections/confirmations";
const detail = collection + "/{confirmationId}";
const discoverySchema = "ChannelMetadataConfirmationDiscoveryResponse";
const verificationSchema = "ChannelMetadataConfirmationVerificationResponse";
const committedSchema = "ChannelMetadataConfirmationCommittedReceipt";
const unconsumedSchema = "ChannelMetadataConfirmationUnconsumedReceipt";

function localSchema(name: string): Schema {
  return JSON.parse(
    JSON.stringify(contract.components.schemas[name]).replaceAll(
      "#/components/schemas/",
      ""
    )
  ) as Schema;
}

// Validation fixture only: exercising response schemas as request payloads
// avoids response serialization silently dropping forbidden evidence fields.
// This does not implement or claim authorization, locks, storage or routes.
const app = Fastify({
  ajv: { customOptions: { removeAdditional: false, coerceTypes: false } }
});
beforeAll(async () => {
  for (const name of [committedSchema, unconsumedSchema]) {
    app.addSchema({ $id: name, ...localSchema(name) });
  }
  for (const name of [discoverySchema, verificationSchema]) {
    app.post("/" + name, { schema: { body: localSchema(name) } }, async () => ({
      accepted: true
    }));
  }
  await app.ready();
});
afterAll(async () => app.close());

const base = {
  confirmationId: "a5c23e58-47ad-4a55-aeed-68df240de88a",
  workspaceId: "workspace-a",
  action: "create",
  issuedAt: "2027-01-01T00:00:00Z",
  expiresAt: "2027-01-01T00:10:00Z"
};
const committed = {
  ...base,
  state: "committed",
  consumedAt: "2027-01-01T00:01:00Z",
  resourceId: "channel-id"
};
const unresolved = {
  ...base,
  state: "unresolved",
  consumedAt: null,
  resourceId: null
};
function page(data: Schema[]) {
  return {
    data,
    meta: { count: data.length, hasMore: false, nextCursor: null }
  };
}
async function status(schema: string, payload: Schema) {
  return (await app.inject({ method: "POST", url: "/" + schema, payload }))
    .statusCode;
}

describe("channel metadata recovery contract", () => {
  it("adds two read-only operations without changing the confirmation write", () => {
    expect(Object.keys(contract.paths[collection]).sort()).toEqual([
      "get",
      "post"
    ]);
    expect(Object.keys(contract.paths[detail])).toEqual(["get"]);
    const prepare = contract.paths[collection].post;
    expect(prepare.operationId).toBe("prepareChannelConnectionConfirmation");
    expect(prepare.responses).toHaveProperty("201");
    expect(contract.paths[collection].get.operationId).toBe(
      "listOwnChannelMetadataConfirmations"
    );
    expect(contract.paths[detail].get.operationId).toBe(
      "verifyOwnChannelMetadataConfirmation"
    );
    for (const path of [collection, detail]) {
      const op = contract.paths[path].get;
      expect(op).toMatchObject({
        "x-permission": "nashir.channel_connections.manage",
        "x-workspace-scope": "route",
        "x-membership-check": "non-disclosing",
        "x-human-review-required": false,
        "x-audit-required": false,
        "x-sensitive-operation": true,
        "x-guard-chain": [
          "authGuard",
          "workspaceContextGuard",
          "nonDisclosingMembershipCheck",
          "permissionGuard",
          "verifiedWorkspaceRoleGuard"
        ]
      });
      expect(op.requestBody).toBeUndefined();
      expect(op.description).toContain("non-cacheable");
      expect(Object.keys(op.responses).sort()).toEqual([
        "200",
        "400",
        "401",
        "403",
        "404",
        "503",
        "default"
      ]);
      expect(op.responses["200"]).toMatchObject({
        headers: {
          "Cache-Control": { required: true, schema: { const: "no-store" } }
        }
      });
    }
    expect(
      contract.paths[collection].get.parameters.map((p) => p.$ref)
    ).toEqual([
      "#/components/parameters/WorkspaceIdPath",
      "#/components/parameters/LimitQuery",
      "#/components/parameters/CursorQuery",
      "#/components/parameters/RequestIdHeader"
    ]);
    expect(contract.paths[detail].get.parameters.map((p) => p.$ref)).toEqual([
      "#/components/parameters/WorkspaceIdPath",
      "#/components/parameters/ChannelMetadataConfirmationIdPath",
      "#/components/parameters/RequestIdHeader"
    ]);
    expect(
      contract.components.parameters.ChannelMetadataConfirmationIdPath
    ).toMatchObject({
      name: "confirmationId",
      in: "path",
      required: true,
      schema: { type: "string", format: "uuid" }
    });
  });

  it("permits discovery of committed and unresolved evidence, but no terminal negative", async () => {
    expect(await status(discoverySchema, page([committed, unresolved]))).toBe(
      200
    );
    expect(await status(discoverySchema, page([]))).toBe(200);
    for (const state of ["awaiting_expiry", "expired_unused"]) {
      expect(
        await status(discoverySchema, page([{ ...unresolved, state }]))
      ).toBe(400);
    }
    const invalid = { data: [], meta: { count: 0, hasMore: false } };
    expect(await status(discoverySchema, invalid)).toBe(400);
  });

  it("permits only exact verified outcome states and a historical resource id for commits", async () => {
    expect(await status(verificationSchema, { data: committed })).toBe(200);
    expect(
      await status(verificationSchema, {
        data: { ...committed, action: "remove" }
      })
    ).toBe(200);
    for (const state of ["awaiting_expiry", "expired_unused"]) {
      expect(
        await status(verificationSchema, { data: { ...unresolved, state } })
      ).toBe(200);
    }
    for (const data of [
      unresolved,
      { ...committed, resourceId: null },
      { ...committed, consumedAt: null },
      { ...unresolved, state: "expired_unused", resourceId: "channel-id" },
      { ...unresolved, state: "awaiting_expiry", consumedAt: base.issuedAt },
      { ...committed, action: "connect" },
      { ...committed, confirmationId: "not-a-uuid" }
    ]) {
      expect(await status(verificationSchema, { data })).toBe(400);
    }
  });

  it("rejects extra private evidence and any implicit write authority in both projections", async () => {
    for (const forbidden of [
      "actorId",
      "membershipRole",
      "intentFingerprint",
      "idempotencyKey",
      "metadata",
      "auditBody",
      "credentials",
      "connectionStatus",
      "canCreate",
      "safeToRetry"
    ]) {
      const data = { ...committed, [forbidden]: "not exposed" };
      expect(await status(discoverySchema, page([data]))).toBe(400);
      expect(await status(verificationSchema, { data })).toBe(400);
    }
  });

  it("retains the exact lock/clock and non-disclosure boundaries in the authority", () => {
    const discover = contract.paths[collection].get.description;
    const verify = contract.paths[detail].get.description;
    expect(discover).toContain("unresolved regardless of the clock");
    expect(discover).toContain("never establishes non-commit from absence");
    expect(verify).toContain("database clock after lock acquisition");
    expect(verify).toContain("existing atomic consume predicate");
    expect(verify).toContain("404 never proves non-commit");
    expect(verify).toContain("Missing or unrelated evidence cannot authorize");
  });
});
