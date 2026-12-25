import assert from "node:assert/strict";
import test from "node:test";
import { buildStoreProfileRequest, createStoreProfileDraft, selectSalesChannels, storeProfileStrategyGaps, validStoreProfile, EXPANDED_STORE_PROFILE_FIELDS } from "../src/utils/storeProfileFields.js";

const profile = {
  id: "profile-a", workspaceId: "workspace-a", storeName: "متجر",
  status: "active", createdAt: "2026-12-25T00:00:00Z", updatedAt: "2026-12-25T00:00:00Z",
  ...Object.fromEntries(EXPANDED_STORE_PROFILE_FIELDS.map((key) => [key, null])),
};
test("legacy payload, partial edit and explicit clear preserve independent ownership", () => {
  const draft = createStoreProfileDraft(profile);
  assert.deepEqual(buildStoreProfileRequest(draft, []), {storeName: "متجر"});
  draft.preferredChannels = ["instagram"];
  draft.policyAnswers = null;
  assert.deepEqual(buildStoreProfileRequest(draft, ["preferredChannels", "policyAnswers"]), {storeName:"متجر",preferredChannels:["instagram"],policyAnswers:null});
  assert.equal(draft.salesChannels, null);
});
test("one declared sales channel selects itself; more than one does not invent a primary", () => {
  const one = selectSalesChannels(profile, [{channel:"salla"}]);
  assert.equal(one.primarySalesChannel, "salla");
  const multiple = selectSalesChannels(profile, [{channel:"salla"},{channel:"whatsapp"}]);
  assert.equal(multiple.primarySalesChannel, null);
  const retained = selectSalesChannels(one, multiple.salesChannels);
  assert.equal(retained.primarySalesChannel, "salla");
  assert.deepEqual(selectSalesChannels(retained, []), {salesChannels:[],primarySalesChannel:null});
});
test("rejects invalid response identity, duplicate channel codes and malformed expanded data", () => {
  assert.equal(validStoreProfile(profile,"workspace-a"),true);
  assert.equal(validStoreProfile(profile,"workspace-b"),false);
  assert.equal(validStoreProfile({...profile, salesChannels:[{channel:"salla"},{channel:"salla"}], primarySalesChannel:"salla"},"workspace-a"),false);
  assert.equal(validStoreProfile({...profile, salesChannels:[{channel:"salla"}], primarySalesChannel:"whatsapp"},"workspace-a"),false);
  assert.equal(validStoreProfile({...profile, preferredChannels:["fake"]},"workspace-a"),false);
  assert.equal(validStoreProfile({...profile, policyAnswers:{prohibitedClaimsExist:"approved"}},"workspace-a"),false);
  assert.ok(storeProfileStrategyGaps(profile).includes("قناة البيع الأساسية"));
});
