import assert from "node:assert/strict";
import test from "node:test";
import { makeStoreStrategyApi, SOURCE_LABELS, validDatedInputs, validStrategyResponse } from "../src/utils/storeStrategyApi.js";

const config = { configured: true, workspaceId: "workspace-a", baseUrl: "http://127.0.0.1:5173", accessToken: "test-config-token" };
const inputs = { asOf: "2026-06-01", businessGoal: "private goal", monthlyMarketingBudget: { lower: 100, upper: 200, currency: "SAR" }, averageOrderValue: null, currentConversionRate: null };
const plan = { planId: "plan-a", workspaceId: "workspace-a", storeProfileId: "profile-a", version: 1, status: "draft",
  diagnosis: { readinessStage: null, identityStrength: null, productClarity: null, assetReadiness: null, channelReadiness: null, riskLevel: null },
  audienceStrategy: [], productPriorities: [], channelStrategy: { primary: [], secondary: [], deferred: [] },
  messagingStrategy: [], assetGaps: [], campaignSuggestions: [], thirtySixtyNinetyPlan: { days30: [], days60: [], days90: [] },
  risks: [], limitations: [], nextAction: null, confidenceScores: [],
  sourceInputsSummary: Object.keys(SOURCE_LABELS).map(source => ({ source, status: "unavailable", asOf: null, provenance: "unavailable" })),
  generatedAt: "2026-06-01T12:00:00Z", approvedAt: null };
const review = { projection: "review", applicability: "unverified", data: plan,
  reviewEvidence: { datedInputs: inputs, recordedAt: plan.generatedAt, source: "merchant_declared", missingRequiredInputs: [], createdBy: "creator", approvedBy: null, selfApproved: null } };
const safe = { projection: "approved", applicability: "stale", data: { ...plan, status: "approved", approvedAt: plan.generatedAt } };
const validate = (response, projection, planId = "plan-a") => validStrategyResponse(response, config.workspaceId, projection, planId);
test("private review and approved projection remain separate and workspace-bound", () => {
  assert.ok(validate(review, "review"));
  assert.ok(validate(safe, "approved"));
  assert.equal(validate({ ...safe, reviewEvidence: review.reviewEvidence }, "approved"), false);
  assert.equal(validate({ ...safe, data: { ...safe.data, datedInputs: inputs } }, "approved"), false);
  assert.equal(validate({ ...review, data: { ...plan, workspaceId: "different" } }, "review"), false);
  assert.equal(validate(review, "review", "other-plan"), false);
  assert.equal(validate({ ...review, reviewEvidence: undefined }, "review"), false);
  assert.equal(validate({ ...review, data: { ...plan, sourceInputsSummary: Array(8).fill(plan.sourceInputsSummary[0]) } }, "review"), false);
  assert.equal(validate({ ...safe, data: { ...safe.data, status: "draft" } }, "approved"), false);
});
test("dated estimates distinguish unknown/null and zero; reject inverted ranges and extra authority", () => {
  const now = new Date("2026-06-01T20:00:00Z");
  assert.ok(validDatedInputs(inputs, now));
  assert.ok(validDatedInputs({ ...inputs, grossMargin: { lower: -20, upper: 0 }, currentConversionRate: { lower: 0, upper: 0 } }, now));
  for (const bad of [
    { ...inputs, currentConversionRate: undefined }, { ...inputs, asOf: "2026-06-02" },
    { ...inputs, asOf: "2026-02-30" }, { ...inputs, monthlyMarketingBudget: { lower: 200, upper: 100, currency: "SAR" } },
    { ...inputs, monthlyMarketingBudget: { lower: 0, upper: 1, currency: "ZZZ" } },
    { ...inputs, approvedBy: "fake-owner" }, { ...inputs, businessGoal: " " },
  ]) assert.equal(validDatedInputs(bad, now), false);
});
test("adapter sends exact version and stable caller-selected idempotency key, no role or actor", async () => {
  const calls = [];
  const api = makeStoreStrategyApi(config, async (url, opts) => {
    calls.push({ url, opts });
    const result = url.endsWith("/approve") ? { ...review, data: safe.data, reviewEvidence: { ...review.reviewEvidence, approvedBy: "reviewer", selfApproved: false } } :
      url.endsWith("/review") ? { ...review, data: { ...plan, status: "ready_for_review" } } : url.includes("projection=approved") ? safe : review;
    return new Response(JSON.stringify(result), { status: 200 });
  });
  await api.read("approved");
  await api.read("review", "plan-a");
  await api.create(inputs, "stable-key");
  await api.transition("review", "plan-a", 1, "transition-key");
  await api.transition("approve", "plan-a", 1, "approve-key");
  assert.equal(calls[0].url, config.baseUrl + "/workspaces/workspace-a/store-strategic-plans/latest?projection=approved");
  assert.equal(calls[1].url, config.baseUrl + "/workspaces/workspace-a/store-strategic-plans/plan-a?projection=review");
  assert.equal(calls[2].opts.body, JSON.stringify(inputs));
  assert.equal(calls[2].opts.headers["Idempotency-Key"], "stable-key");
  assert.equal(calls[3].opts.body, JSON.stringify({ version: 1 }));
  assert.equal(calls[4].opts.headers.Authorization, "Bearer test-config-token");
  assert.equal(calls[4].opts.headers["x-nashir-role"], undefined);
  assert.ok(calls.every(c => c.opts.cache === "no-store"));
});
test("403 is conclusive and sanitized; network loss and invalid success response require same-intent retry", async () => {
  const denied = makeStoreStrategyApi(config, async () => new Response('{"message":"PRIVATE_ERROR"}', { status: 403 }));
  await assert.rejects(denied.read("review"), e => e.status === 403 && e.ambiguous === false && !e.message.includes("PRIVATE"));
  const network = makeStoreStrategyApi(config, async () => { throw new Error("PRIVATE_NETWORK"); });
  await assert.rejects(network.create(inputs, "same"), e => e.ambiguous && !e.message.includes("PRIVATE"));
  const malformed = makeStoreStrategyApi(config, async () => new Response(JSON.stringify(safe), { status: 200 }));
  await assert.rejects(malformed.create(inputs, "same"), e => e.ambiguous);
});
