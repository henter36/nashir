import assert from "node:assert/strict";
import test from "node:test";
import {assetCreateBody,assetEditDraft,assetUpdateBody,fetchAssets} from "../src/utils/assetMetadataApi.js";

test("create body never forwards server-owned fields or human approval", () => {
  assert.deepEqual(assetCreateBody({name:" photo ",type:"image",linkedProductId:"p1",linkedName:"forged",workspaceId:"another",rightsStatus:"approved",status:"active",readiness:100,usageRights:"owned",url:""}),{name:"photo",type:"image",linkedProductId:"p1",usageRights:"owned"});
});
test("actual asset pagination preserves canonical IDs and represents true empty", async () => {
  const a={assetId:"a"},b={assetId:"b"};
  const pages=[{data:[a],meta:{hasMore:true,nextCursor:"next"}},{data:[b],meta:{hasMore:false,nextCursor:null}}];
  assert.deepEqual(await fetchAssets(async ({cursor})=>cursor?pages[1]:pages[0]),[a,b]);
  assert.deepEqual(await fetchAssets(async()=>({data:[],meta:{hasMore:false,nextCursor:null}})),[]);
});
test("rejected, duplicate and repeating-cursor lists fail closed", async () => {
  await assert.rejects(fetchAssets(async()=>{throw new Error("network");}));
  await assert.rejects(fetchAssets(async()=>({data:[{assetId:"duplicate"}],meta:{hasMore:true,nextCursor:"next"}})));
  await assert.rejects(fetchAssets(async()=>({data:[],meta:{hasMore:true,nextCursor:"next"}})));
  await assert.rejects(fetchAssets(async()=>({data:[],meta:{hasMore:true,nextCursor:"first"}}),1));
});

test("update sends only changed writable fields and preserves omitted data", () => {
  const asset = {name:"Saved",type:"image",url:"https://example.invalid/old",linkedProductId:"p1",usageRights:"owned",quality:null,status:"active",rightsStatus:"needs_review",version:"1"};
  const draft = assetEditDraft(asset);
  assert.deepEqual(assetUpdateBody(asset,draft),{});
  assert.deepEqual(assetUpdateBody(asset,{...draft,name:" Changed ",linkedProductId:"p2",workspaceId:"other",rightsStatus:"approved",version:"9",linkedName:"fake"}),{name:"Changed",linkedProductId:"p2"});
  assert.throws(()=>assetUpdateBody(asset,{...draft,linkedProductId:""}));
  assert.throws(()=>assetUpdateBody(asset,{...draft,url:""}));
  assert.throws(()=>assetUpdateBody(asset,{...draft,name:" "}));
});
