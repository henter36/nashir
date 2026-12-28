import { z } from "zod";

const text = z.string().refine((value) => !value.includes("\u0000"));
const nonempty = text.refine((value) => value.trim().length > 0);
const reference = text.refine((value) => {
  if (
    !/^https?:\/\/[^/?#@\s]+(?:[/?#]|$)/iu.test(value) ||
    /[\\\s]/u.test(value) ||
    Array.from(value).some((character) => character.charCodeAt(0) < 32)
  )
    return false;
  try {
    const parsed = new URL(value);
    return Boolean(parsed.hostname) && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
});

const schema = z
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
  const result = schema.safeParse(body);
  if (!result.success) return null;
  // The display hint is not canonical identity or material request intent.
  const { linkedName: _hint, ...canonical } = result.data;
  void _hint;
  return canonical;
}

export type AssetMetadataInput = NonNullable<
  ReturnType<typeof parseAssetCreateInput>
>;
