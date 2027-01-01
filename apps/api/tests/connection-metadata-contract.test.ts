import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import Fastify from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

type Schema = {
  properties: Record<string, { readOnly?: boolean }>;
  additionalProperties?: boolean;
  required?: string[];
};

const require = createRequire(import.meta.url);
const contract = require("js-yaml").load(
  readFileSync(
    new URL("../../../docs/nashir_v1_openapi.yaml", import.meta.url),
    "utf8"
  )
) as { components: { schemas: Record<string, Schema> } };
const schemas = contract.components.schemas;

// Schema-only fixture, not a real connector or production route. Do not silently
// strip undeclared properties or coerce values when testing the write allowlists.
const app = Fastify({
  ajv: { customOptions: { removeAdditional: false, coerceTypes: false } }
});
const requests = [
  {
    name: "DataSourceCreateRequest",
    valid: { type: "store", provider: "manual", displayName: "Store" }
  },
  {
    name: "DataSourceUpdateRequest",
    valid: { displayName: "Store" }
  },
  {
    name: "ChannelConnectionCreateRequest",
    valid: {
      provider: "manual",
      channelType: "instagram",
      displayName: "Social",
      dataSourceId: null
    }
  },
  {
    name: "ChannelConnectionUpdateRequest",
    valid: { displayName: "Social" }
  }
];

beforeAll(async () => {
  for (const { name } of requests) {
    app.post("/" + name, { schema: { body: schemas[name] } }, async () => ({
      accepted: true
    }));
  }
  await app.ready();
});
afterAll(async () => {
  await app.close();
});

describe("connection metadata request contract", () => {
  for (const { name, valid } of requests) {
    it(name + " accepts declared metadata", async () => {
      expect(schemas[name].additionalProperties).toBe(false);
      const response = await app.inject({
        method: "POST",
        url: "/" + name,
        payload: valid
      });
      expect(response.statusCode).toBe(200);
    });

    const forbidden = {
      connectionStatus: "connected",
      lastSyncStatus: "success",
      capabilitySummary: "publish",
      workspaceId: "foreign",
      credentials: "not-a-real-secret",
      accessToken: "not-a-real-token",
      confidence: 100,
      unknownField: true
    };
    for (const [key, value] of Object.entries(forbidden)) {
      it(name + " rejects " + key, async () => {
        const response = await app.inject({
          method: "POST",
          url: "/" + name,
          payload: { ...valid, [key]: value }
        });
        expect(response.statusCode).toBe(400);
      });
    }
  }

  it("retains only displayName on both update contracts", () => {
    expect(Object.keys(schemas.DataSourceUpdateRequest.properties)).toEqual([
      "displayName"
    ]);
    expect(
      Object.keys(schemas.ChannelConnectionUpdateRequest.properties)
    ).toEqual(["displayName"]);
  });

  it("requires explicit nullable connection evidence in responses", () => {
    expect(schemas.DataSource.required).toContain("lastSyncStatus");
    expect(schemas.ChannelConnection.required).toContain("capabilitySummary");
  });

  it("marks verified response metadata as read-only", () => {
    expect(schemas.DataSource.properties.connectionStatus.readOnly).toBe(true);
    expect(schemas.DataSource.properties.lastSyncStatus.readOnly).toBe(true);
    expect(schemas.ChannelConnection.properties.connectionStatus.readOnly).toBe(
      true
    );
    expect(
      schemas.ChannelConnection.properties.capabilitySummary.readOnly
    ).toBe(true);
  });
});
