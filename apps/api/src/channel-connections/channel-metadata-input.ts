import { createHash } from "node:crypto";
import { z } from "zod";
import type { components } from "../../../../src/generated/creator-studio-openapi-types/index.js";

export type Channel = components["schemas"]["ChannelConnection"];
export type ChannelResponse =
  components["schemas"]["ChannelConnectionResponse"];
export type ChannelList =
  components["schemas"]["ChannelConnectionListResponse"];
export type ConfirmationResponse =
  components["schemas"]["ChannelMetadataConfirmationResponse"];
export type ChannelRole = "owner" | "admin";

export const text = z
  .string()
  .min(1)
  .refine(
    (value) =>
      value.trim().length > 0 &&
      !value.includes("\u0000") &&
      Buffer.from(value, "utf8").toString("utf8") === value
  );
export const createInput = z
  .object({
    provider: text,
    channelType: text,
    displayName: text,
    dataSourceId: text.nullable().optional()
  })
  .strict()
  .transform((input) => ({
    provider: input.provider,
    channelType: input.channelType,
    displayName: input.displayName,
    dataSourceId: input.dataSourceId ?? null
  }));
export type CreateMetadata = z.infer<typeof createInput>;
export const updateInput = z.object({ displayName: text.optional() }).strict();
export const prepareInput = z.discriminatedUnion("action", [
  z.object({ action: z.literal("create"), metadata: createInput }).strict(),
  z.object({ action: z.literal("remove"), channelConnectionId: text }).strict()
]);
export const confirmationIdInput = z.string().uuid();
export function validVersion(value: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= 2147483647;
}
export function isChannelRole(role: unknown): role is ChannelRole {
  return role === "owner" || role === "admin";
}
export function fingerprint(intent: unknown): string {
  return createHash("sha256").update(JSON.stringify(intent)).digest("hex");
}
// Canonically round-trip the calendar through ISO without truncating the
// original six fractional digits passed to Postgres. Date.parse alone may
// normalize an impossible calendar date.
export function isCanonicalCursorTimestamp(value: string): boolean {
  const milliseconds = Date.parse(value);
  return (
    !value.startsWith("0000") &&
    Number.isFinite(milliseconds) &&
    new Date(milliseconds).toISOString() === value.slice(0, 23) + "Z"
  );
}
const cursorInput = z
  .object({
    timestamp: z
      .string()
      .datetime({ precision: 6 })
      .refine(isCanonicalCursorTimestamp),
    id: text
  })
  .strict();
export const listInput = z
  .object({
    limit: z.number().int().min(1).max(100).default(25),
    cursor: z.string().min(1).max(2048).optional()
  })
  .strict();
export function parseCursor(input: string) {
  try {
    const decoded = Buffer.from(input, "base64url");
    if (decoded.toString("base64url") !== input) return null;
    return cursorInput.parse(JSON.parse(decoded.toString("utf8")));
  } catch {
    return null;
  }
}
