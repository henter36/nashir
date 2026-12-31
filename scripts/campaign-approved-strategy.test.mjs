import assert from "node:assert/strict";
import test from "node:test";
import { activeIntake, currentApprovedPlan, matchingSuggestion, suggestionCandidate, suggestionReference } from "../src/pages/CampaignWizardPage/approvedStrategyIntake.js";

const suggestion = { suggestionId: "s1", productId: "p1", channels: ["instagram", "whatsapp"], objective: "رفع الوعي", recommendation: "إرشاد معتمد" };
const plan = { workspaceId: "w", planId: "plan", version: 2, status: "approved",
  channelStrategy: { primary: ["instagram"], secondary: ["whatsapp"], deferred: ["email"] }, campaignSuggestions: [suggestion] };
const response = { projection: "approved", applicability: "current", data: plan };
const product = { id: "p1", productId: "p1", workspaceId: "w", dataSource: "backend", status: "active", name: "Actual" };
const catalog = { status: "ready", products: [product] };
const ref = suggestionReference(plan, suggestion);
const changed = patch => ({ ...plan, campaignSuggestions: [{ ...suggestion, ...patch }] });

test("only approved, current, privacy-safe data produces a candidate", () => {
  assert.ok(currentApprovedPlan(response));
  for (const bad of [
    { ...response, applicability: "stale" }, { ...response, applicability: "unverified" },
    { ...response, projection: "review" }, { ...response, reviewEvidence: {} },
    { ...response, data: { ...plan, status: "draft" } }, null,
  ]) assert.equal(activeIntake(bad, ref, catalog), null);
  assert.deepEqual(activeIntake(response, ref, catalog).patch, {
    productId: "p1", channels: ["Instagram", "WhatsApp Business"], goal: "رفع الوعي",
  });
});
test("exact immutable reference cannot be reused against version, workspace, id or recommendation drift", () => {
  for (const altered of [
    { ...plan, version: 3 }, { ...plan, workspaceId: "other" }, { ...plan, planId: "other" },
    changed({ recommendation: "changed" }), changed({ suggestionId: "s2" }),
    { ...plan, campaignSuggestions: [suggestion, suggestion] },
  ]) assert.equal(matchingSuggestion(altered, ref), null);
  assert.equal(matchingSuggestion(plan, ref), suggestion);
});
test("product match uses canonical workspace identity, not name, mock or historical status", () => {
  for (const wrong of [
    { ...product, workspaceId: "different" }, { ...product, id: "p2" }, { ...product, productId: "p2" },
    { ...product, dataSource: "fallback" }, { ...product, status: "archived" },
  ]) assert.ok(suggestionCandidate(plan, "s1", { ...catalog, products: [wrong] }).reason);
  assert.ok(suggestionCandidate(plan, "s1", { ...catalog, products: [] }).reason);
  assert.ok(suggestionCandidate(plan, "s1", { ...catalog, products: [product, product] }).reason);
  assert.ok(suggestionCandidate(plan, "s1", { ...catalog, status: "failed" }).reason);
});
test("no fuzzy mapping, deferred or unsupported channels, or fabricated goal/fields", () => {
  for (const channels of [["instagram", "email"], ["online_store"], ["instagram", "instagram"], ["WhatsApp Business"]]) {
    assert.ok(suggestionCandidate(changed({ channels }), "s1", catalog).reason);
  }
  const unmatchedGoal = suggestionCandidate(changed({ objective: "هدف نصي آخر" }), "s1", catalog);
  assert.equal(Object.hasOwn(unmatchedGoal.patch, "goal"), false);
  assert.deepEqual(suggestionCandidate(changed({ productId: null }), "s1", catalog).patch, { channels: ["Instagram", "WhatsApp Business"], goal: "رفع الوعي" });
  assert.ok(suggestionCandidate(changed({ productId: null, channels: [], objective: "غير مطابق" }), "s1", catalog).reason);
  assert.ok(suggestionCandidate({ ...plan, campaignSuggestions: [] }, "s1", catalog).reason);
});
