import { z } from "zod";

export const SALES_CHANNEL_CODES = [
  "online_store",
  "salla",
  "zid",
  "shopify",
  "instagram",
  "tiktok",
  "whatsapp",
  "snapchat",
  "website",
  "marketplace",
  "physical_pos",
  "other"
] as const;
export const MARKETING_CHANNEL_CODES = [
  ...SALES_CHANNEL_CODES,
  "x",
  "facebook",
  "linkedin",
  "youtube",
  "email",
  "google_ads",
  "meta_ads"
] as const;

const noNul = (value: string) => !value.includes("\u0000");
const declaredText = z
  .string()
  .min(1)
  .refine((value) => noNul(value) && value.trim().length > 0);
const optionalText = declaredText.nullable().optional();
const legacyText = z.string().refine(noNul).nullable().optional();

function uniqueStrings(values: string[]): boolean {
  return new Set(values).size === values.length;
}
const descriptors = z
  .array(declaredText)
  .refine(uniqueStrings)
  .nullable()
  .optional();

const CREDENTIAL_PARAMETER_NAMES = new Set([
  "access_token",
  "refresh_token",
  "id_token",
  "token",
  "api_key",
  "apikey",
  "client_secret",
  "secret",
  "password",
  "authorization",
  "auth",
  "signature",
  "sig",
  "code"
]);

function containsCredentialParameter(params: URLSearchParams): boolean {
  return Array.from(params.keys()).some((key) =>
    CREDENTIAL_PARAMETER_NAMES.has(key.toLowerCase())
  );
}

function isPublicHttpUrl(value: string): boolean {
  if (!/^https?:\/\//u.test(value) || !noNul(value)) return false;
  try {
    const url = new URL(value);
    return (
      !url.username &&
      !url.password &&
      !containsCredentialParameter(url.searchParams) &&
      !containsCredentialParameter(new URLSearchParams(url.hash.slice(1)))
    );
  } catch {
    return false;
  }
}

const declaredChannel = z
  .object({
    channel: z.enum(SALES_CHANNEL_CODES),
    url: z.string().refine(isPublicHttpUrl).nullable().optional()
  })
  .strict();

const policyAnswer = z.enum(["yes", "no", "needs_review"]);
const policyAnswers = z
  .object({
    prohibitedPhrasesExist: policyAnswer.optional(),
    prohibitedClaimsExist: policyAnswer.optional(),
    restrictedProductsExist: policyAnswer.optional(),
    customerImagePolicy: policyAnswer.optional(),
    recognizableFacesAllowed: policyAnswer.optional(),
    culturalOrRegulatorySensitivity: policyAnswer.optional()
  })
  .strict();

const inputSchema = z
  .object({
    storeName: declaredText.transform((value) => value.trim()),
    // Legacy optional text retains the exact five-field parser semantics.
    storeUrl: legacyText,
    brandSummary: legacyText,
    targetMarketSummary: legacyText,
    defaultLanguage: legacyText,
    storeType: optionalText,
    activity: optionalText,
    businessCategory: optionalText,
    marketScope: optionalText,
    marketLocation: optionalText,
    salesChannels: z
      .array(declaredChannel)
      .refine((channels) =>
        uniqueStrings(channels.map(({ channel }) => channel))
      )
      .nullable()
      .optional(),
    primarySalesChannel: z.enum(SALES_CHANNEL_CODES).nullable().optional(),
    preferredChannels: z
      .array(z.enum(MARKETING_CHANNEL_CODES))
      .refine(uniqueStrings)
      .nullable()
      .optional(),
    targetAudience: z
      .object({
        ageBand: optionalText,
        gender: optionalText,
        purchaseMotives: descriptors
      })
      .strict()
      .nullable()
      .optional(),
    audienceLocation: optionalText,
    brandTone: descriptors,
    useWords: optionalText,
    avoidWords: optionalText,
    policyAnswers: policyAnswers.nullable().optional(),
    deliverySpeed: optionalText,
    returnsPolicy: optionalText
  })
  .strict();

export type StoreProfileInput = z.infer<typeof inputSchema>;
export type StoreProfileDetails = Required<
  Omit<StoreProfileInput, "storeName">
>;

export function parseStoreProfileInput(
  body: unknown
): StoreProfileInput | null {
  const parsed = inputSchema.safeParse(body);
  return parsed.success ? parsed.data : null;
}

export class InvalidPrimarySalesChannelError extends Error {
  constructor() {
    super("Primary sales channel is not in the effective sales channels.");
    this.name = "InvalidPrimarySalesChannelError";
  }
}

export function resolvePrimarySalesChannel(
  existing: Pick<StoreProfileDetails, "primarySalesChannel" | "salesChannels">,
  input: Pick<StoreProfileInput, "primarySalesChannel" | "salesChannels">
): StoreProfileDetails["primarySalesChannel"] {
  const effective =
    input.salesChannels === undefined
      ? existing.salesChannels
      : input.salesChannels;
  const codes = (effective ?? []).map(({ channel }) => channel);
  const requested = input.primarySalesChannel;
  if (
    requested !== null &&
    requested !== undefined &&
    !codes.includes(requested)
  ) {
    throw new InvalidPrimarySalesChannelError();
  }
  const [only] = codes;
  if (codes.length === 1) return only;
  if (codes.length === 0) return null;
  if (requested !== undefined) return requested;
  const previous = existing.primarySalesChannel;
  return previous && codes.includes(previous) ? previous : null;
}
