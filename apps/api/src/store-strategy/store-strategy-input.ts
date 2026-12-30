import { z } from "zod";
import type { components } from "../../../../src/generated/creator-studio-openapi-types/index.js";

export type StoreStrategicPlanInput =
  components["schemas"]["StoreStrategicPlanCreateRequest"];

const acceptedCurrencies = new Set(Intl.supportedValuesOf("currency"));

const moneyRange = z
  .object({
    lower: z.number().finite().nonnegative(),
    upper: z.number().finite().nonnegative(),
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/u)
      .refine((value) => acceptedCurrencies.has(value))
  })
  .strict()
  .refine((value) => value.lower <= value.upper);

function percentageRange(minimum?: number) {
  const number = z.number().finite().max(100);
  const bound = minimum === undefined ? number : number.min(minimum);
  return z
    .object({ lower: bound, upper: bound })
    .strict()
    .refine((value) => value.lower <= value.upper);
}

function validAsOf(value: string, now: Date) {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return (
    Number.isFinite(date.getTime()) &&
    date.toISOString().slice(0, 10) === value &&
    value <= now.toISOString().slice(0, 10)
  );
}

const inputSchema = z
  .object({
    asOf: z.string(),
    businessGoal: z
      .string()
      .min(1)
      .max(1000)
      .refine((value) => !value.includes("\u0000") && value.trim().length > 0)
      .transform((value) => value.trim()),
    monthlyMarketingBudget: moneyRange,
    averageOrderValue: moneyRange.nullable(),
    currentConversionRate: percentageRange(0).nullable(),
    grossMargin: percentageRange().nullable().optional()
  })
  .strict();

export function parseStoreStrategicPlanInput(
  body: unknown,
  now = new Date()
): StoreStrategicPlanInput | null {
  const parsed = inputSchema.safeParse(body);
  return parsed.success && validAsOf(parsed.data.asOf, now)
    ? parsed.data
    : null;
}

// Exact reviewed plan identifier is in the route; the body carries only the
// immutable numeric version. No coercion or client-provided decision/actor.
const versionRequestSchema = z
  .object({
    version: z.number().int().positive().safe()
  })
  .strict();

export function parseStoreStrategicPlanVersion(body: unknown): number | null {
  const parsed = versionRequestSchema.safeParse(body);
  return parsed.success ? parsed.data.version : null;
}
