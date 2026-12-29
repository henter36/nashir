import { test } from "node:test";
import assert from "node:assert/strict";
import { assetCountLabel, linkedMetadata, summarizeMetadata } from "../src/utils/assetMetadataReadModel.js";

const assets = [
  { assetId: "a1", linkedProductId: "p1", linkedName: "Same name", type: "image", rightsStatus: "needs_review", usageRights: "owned" },
  { assetId: "a2", linkedProductId: "p2", linkedName: "Same name", type: "video", rightsStatus: "unknown" },
  { assetId: "a3", linkedName: "Same name", type: "image", rightsStatus: "rejected" },
  { assetId: "a4", linkedProductId: "p2", type: "document", rightsStatus: "approved" },
];

test("links use canonical ID exclusively, not display name or absence of link", () => {
  assert.deepEqual(linkedMetadata(assets, "p1").map((a) => a.assetId), ["a1"]);
  assert.deepEqual(linkedMetadata(assets, "p2").map((a) => a.assetId), ["a2", "a4"]);
  assert.deepEqual(linkedMetadata(assets, "Same name"), []);
  assert.deepEqual(linkedMetadata(assets, undefined), []);
});
test("metadata counts preserve rights status and do not infer approval from ownership", () => {
  assert.deepEqual(summarizeMetadata(assets), {total:4, images:2, videos:1, unconfirmed:3});
  assert.deepEqual(summarizeMetadata([]), {total:0, images:0, videos:0, unconfirmed:0});
});
test("unknown and failed never display a numeric zero or incomplete count", () => {
  assert.equal(assetCountLabel("loading", 0), "جاري التحميل");
  assert.equal(assetCountLabel("failed", 4), "غير متاح");
  assert.equal(assetCountLabel("ready", 0), "0");
  assert.equal(assetCountLabel("ready", 52), "52");
});
