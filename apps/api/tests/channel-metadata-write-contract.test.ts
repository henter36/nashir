import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import Fastify from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
type GuardedOperation = {
  operationId: string;
  "x-permission": string;
  "x-human-review-required": boolean;
  "x-audit-required": boolean;
  "x-guard-chain": string[];
  parameters: { $ref: string }[];
  responses: Record<string, unknown>;
};
type Schema = {
  required?: string[];
  properties?: Record<string, unknown>;
  oneOf?: Array<Record<string, unknown>>;
};
type Header = {
  name: string;
  required: boolean;
  schema: Record<string, unknown>;
};
const contract = require("js-yaml").load(
  readFileSync(
    new URL("../../../docs/nashir_v1_openapi.yaml", import.meta.url),
    "utf8"
  )
) as {
  paths: Record<string, Record<string, GuardedOperation>>;
  components: {
    schemas: Record<string, Schema>;
    parameters: Record<string, Header>;
  };
};
const { paths, components } = contract;
const channel = "/workspaces/{workspaceId}/channel-connections";
const source = "/workspaces/{workspaceId}/data-sources";
const confirmationRef =
  "#/components/parameters/ChannelMetadataConfirmationIdHeader";
const versionRef =
  "#/components/parameters/RequiredMetadataResourceVersionHeader";
const metadata = {
  provider: "manual",
  channelType: "social",
  displayName: "Declared channel",
  dataSourceId: null
};
const create = { action: "create", metadata };
const remove = { action: "remove", channelConnectionId: "channel-id" };

// Only schema validation. This fixture implements no permission or persistence.
const app = Fastify({
  ajv: { customOptions: { removeAdditional: false, coerceTypes: false } }
});
beforeAll(async () => {
  app.addSchema({
    $id: "ChannelConnectionCreateRequest",
    ...components.schemas.ChannelConnectionCreateRequest
  });
  const schema = JSON.parse(
    JSON.stringify(
      components.schemas.ChannelMetadataConfirmationRequest
    ).replaceAll(
      "#/components/schemas/ChannelConnectionCreateRequest",
      "ChannelConnectionCreateRequest#"
    )
  ) as Schema;
  app.post("/confirmation", { schema: { body: schema } }, async () => ({
    schemaAccepted: true
  }));
  await app.ready();
});
afterAll(async () => app.close());

describe("channel metadata write safety contract", () => {
  it.each([create, remove])(
    "accepts exact declared intent %j",
    async (payload) => {
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/confirmation",
            payload
          })
        ).statusCode
      ).toBe(200);
    }
  );
  it.each([
    { ...create, actorId: "forged" },
    { ...remove, workspaceId: "foreign" },
    { ...create, role: "owner" },
    { ...create, approved: true },
    { ...remove, confirmationId: "forged" },
    { ...create, channelConnectionId: "unexpected" },
    { action: "create" },
    { action: "remove", channelConnectionId: "" },
    { action: "connect", metadata },
    { ...create, metadata: { ...metadata, capabilitySummary: "publish" } },
    { ...create, metadata: { ...metadata, connectionStatus: "connected" } },
    { ...create, metadata: { ...metadata, credentials: "test-only" } },
    { ...create, metadata: { ...metadata, version: 1 } }
  ])("rejects invalid or authority-bearing intent %j", async (payload) => {
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/confirmation",
          payload
        })
      ).statusCode
    ).toBe(400);
  });
  it("retains human-review/audit on create/remove and requires verified role and confirmation", () => {
    const prepare = paths[channel + "/confirmations"].post;
    expect(prepare.operationId).toBe("prepareChannelConnectionConfirmation");
    expect(prepare["x-permission"]).toBe("nashir.channel_connections.manage");
    expect(prepare["x-human-review-required"]).toBe(false);
    expect(prepare["x-guard-chain"]).toContain("verifiedWorkspaceRoleGuard");
    expect(prepare.responses).toHaveProperty("201");
    for (const op of [
      paths[channel].post,
      paths[channel + "/{channelConnectionId}"].delete
    ]) {
      expect(op["x-permission"]).toBe("nashir.channel_connections.manage");
      expect(op["x-human-review-required"]).toBe(true);
      expect(op["x-audit-required"]).toBe(true);
      expect(op["x-guard-chain"]).toContain("verifiedWorkspaceRoleGuard");
      expect(op["x-guard-chain"]).toContain("channelMetadataConfirmationGuard");
      expect(op.parameters).toContainEqual({ $ref: confirmationRef });
      expect(op.responses).toHaveProperty("409");
    }
    expect(
      components.parameters.ChannelMetadataConfirmationIdHeader
    ).toMatchObject({
      name: "X-Channel-Confirmation-Id",
      required: true,
      schema: { type: "string", format: "uuid" }
    });
    expect(
      paths[channel + "/{channelConnectionId}"].patch.parameters
    ).not.toContainEqual({ $ref: confirmationRef });
  });
  it("requires a version on metadata PATCH and DELETE, leaving list/create unchanged", () => {
    for (const [path, detail] of [
      [source, source + "/{dataSourceId}"],
      [channel, channel + "/{channelConnectionId}"]
    ]) {
      for (const method of ["patch", "delete"]) {
        const op = paths[detail][method];
        expect(op.parameters).toContainEqual({ $ref: versionRef });
        expect(op.responses).toHaveProperty("409");
        expect(op.responses).toHaveProperty("422");
      }
      for (const op of [paths[path].get, paths[path].post, paths[detail].get]) {
        expect(op.parameters).not.toContainEqual({ $ref: versionRef });
      }
    }
    expect(
      components.parameters.RequiredMetadataResourceVersionHeader
    ).toMatchObject({
      name: "X-Resource-Version",
      required: true,
      schema: { type: "string", maxLength: 10, pattern: expect.any(String) }
    });
    expect(components.parameters.ResourceVersionHeader.required).toBe(false);
  });
  it("version header accepts the full canonical int32 boundary and rejects out-of-range values", () => {
    const pattern = new RegExp(
      String(
        components.parameters.RequiredMetadataResourceVersionHeader.schema
          .pattern
      ),
      "u"
    );
    for (const value of [
      "1",
      "9",
      "999999999",
      "1000000000",
      "2099999999",
      "2147483646",
      "2147483647"
    ])
      expect(pattern.test(value)).toBe(true);
    for (const value of [
      "0",
      "01",
      "1.0",
      "-1",
      "+1",
      "2147483648",
      "2147483650",
      "9999999999",
      "10000000000",
      "*",
      "1,2"
    ])
      expect(pattern.test(value)).toBe(false);
  });
  it("returns a required server-owned version on both entities; never accepts it in bodies", () => {
    for (const name of ["DataSource", "ChannelConnection"]) {
      const schema = components.schemas[name];
      expect(schema.required).toContain("version");
      expect(schema.properties?.version).toMatchObject({
        type: "integer",
        minimum: 1,
        maximum: 2147483647,
        readOnly: true
      });
      for (const suffix of ["CreateRequest", "UpdateRequest"]) {
        expect(components.schemas[name + suffix].properties).not.toHaveProperty(
          "version"
        );
      }
    }
  });
});
