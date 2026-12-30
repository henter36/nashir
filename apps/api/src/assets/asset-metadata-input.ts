import { z } from "zod";

const text = z.string().refine((value) => !value.includes("\u0000"));
const nonempty = text.refine((value) => value.trim().length > 0);
const reference = text.refine((value) => {
  if (
    !/^https?:\/\/[^/?#@\s]+(?:[/?#]|$)/iu.test(value) ||
    /[\\\s]/u.test(value) ||
    Array.from(value).some((character) => (character.codePointAt(0) ?? 0) < 32)
  )
    return false;
  try {
    const parsed = new URL(value);
    return Boolean(parsed.hostname) && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
});

const createSchema = z
  .object({
    name: nonempty,
    type: z.enum(["image", "video", "document", "audio", "other"]),
    linkedProductId: nonempty.optional(),
    linkedName: text.optional(),
    url: reference.optional(),
    previewUrl: reference.optional(),
    rightsStatus: z.enum(["needs_review", "unknown"]).default("needs_review"),
    usageRights: z
      .enum(["owned", "licensed", "user_generated", "unknown"])
      .default("unknown"),
    source: text.optional(),
    quality: text.optional(),
    status: z.enum(["draft", "active", "archived"]).default("draft")
  })
  .strict();

export function parseAssetCreateInput(body: unknown) {
  const result = createSchema.safeParse(body);
  if (!result.success) return null;
  // The display hint is not canonical identity or material request intent.
  delete result.data.linkedName;
  return result.data;
}

export type AssetMetadataInput = NonNullable<
  ReturnType<typeof parseAssetCreateInput>
>;

// A PUT supplies only the fields to change and must never inherit create defaults.
const updateSchema = createSchema.partial().strict();

export function parseAssetUpdateInput(body: unknown) {
  const result = updateSchema.safeParse(body);
  if (!result.success) return null;
  delete result.data.linkedName;
  const input = result.data;
  return Object.values(input).some((value) => value !== undefined)
    ? input
    : null;
}

export type AssetMetadataUpdateInput = NonNullable<
  ReturnType<typeof parseAssetUpdateInput>
>;

export const MAX_ASSET_VERSION = 2147483647;
export function validAssetVersion(version: number): boolean {
  return (
    Number.isInteger(version) && version > 0 && version <= MAX_ASSET_VERSION
  );
}

function parseVersionToken(raw: unknown, allowQuoted: boolean): number | null {
  if (typeof raw !== "string") return null;
  const token = allowQuoted ? raw.replace(/^"([0-9]+)"$/u, "$1") : raw;
  if (!/^[1-9][0-9]*$/u.test(token)) return null;
  const version = Number(token);
  return validAssetVersion(version) ? version : null;
}

// Do not accept multiple conditional tokens, wildcards, weak ETags, or
// disagreeing headers. A single exact version is required for this asset.
export function parseAssetExpectedVersion(
  ifMatch: unknown,
  resourceVersion: unknown,
  rawHeaders: string[]
): number | null {
  const names = rawHeaders
    .filter((_value, index) => index % 2 === 0)
    .map((name) => name.toLowerCase());
  if (
    names.filter((name) => name === "if-match").length > 1 ||
    names.filter((name) => name === "x-resource-version").length > 1
  )
    return null;
  const match = parseVersionToken(ifMatch, true);
  const version = parseVersionToken(resourceVersion, false);
  if (ifMatch !== undefined && match === null) return null;
  if (resourceVersion !== undefined && version === null) return null;
  if (match !== null && version !== null && match !== version) return null;
  return match ?? version;
}
