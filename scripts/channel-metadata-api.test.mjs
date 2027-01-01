import test from "node:test";
import assert from "node:assert/strict";
import {makeChannelMetadataApi,channelCreateBody,sameChannel,channelRemovable,channelUnknown,newChannelKey} from "../src/utils/channelMetadataApi.js";
const config={configured:true,baseUrl:"http://local.invalid",workspaceId:"workspace-a",accessToken:"token"};
const root=config.baseUrl+"/workspaces/workspace-a/channel-connections";
const meta={displayName:"Name",provider:"Declared",channelType:"social",dataSourceId:null};
const row={id:"channel-1",workspaceId:"workspace-a",...meta,connectionStatus:"not_connected",capabilitySummary:null,createdAt:"2026-12-01T00:00:00Z",updatedAt:"2026-12-01T00:00:00Z",version:1};
const confirmationId="00000000-0000-4000-8000-000000000001";
const common={confirmationId,workspaceId:"workspace-a",expiresAt:"2027-01-01T00:00:00Z"};
const createPreview={...common,action:"create",metadata:meta};
const removePreview={...common,action:"remove",channel:row};
const response=(value,status=200)=>new Response(status===204?null:JSON.stringify(value),{status});
test("declared metadata only; no client role, connection status or credentials",()=>{
  assert.deepEqual(channelCreateBody({...row,displayName:" Name ",credential:"secret",role:"owner"}),meta);
  assert.throws(()=>channelCreateBody({...meta,dataSourceId:"../../other"}),{status:422});
  assert.equal(channelRemovable(row),true);
  assert.equal(channelRemovable({...row,connectionStatus:"connected"}),false);
  assert.equal(channelRemovable({...row,capabilitySummary:"capability"}),false);
  assert.equal(sameChannel(row,{...row,version:2}),false);
});
test("six exact operations, preview separate from final mutation, version and confirmation headers",async()=>{
  const calls=[];
  const api=makeChannelMetadataApi(config,async(url,options)=>{
    calls.push({url,method:options.method??"GET",headers:options.headers,body:options.body&&JSON.parse(options.body)});
    if(url.endsWith("/confirmations")) return response({data:JSON.parse(options.body).action==="create"?createPreview:removePreview},201);
    if(options.method==="DELETE")return response(null,204);
    if(options.method==="PATCH")return response({data:{...row,displayName:"New",version:2}});
    if(options.method==="POST")return response({data:row},201);
    if(url.includes("?"))return response({data:[row],meta:{count:1,hasMore:false,nextCursor:null}});
    return response({data:row});
  });
  assert.deepEqual(await api.list(),{rows:[row],nextCursor:null});
  assert.deepEqual(await api.get(row.id),row);
  const preview=await api.prepareCreate(meta);
  assert.deepEqual(preview,createPreview);
  assert.deepEqual(await api.create(preview,"retry-key"),row);
  await api.create(preview,"retry-key");
  const renamed=await api.update(row.id,"New",1,row.displayName);
  assert.equal(renamed.version,2);
  const deletion=await api.prepareRemove(row.id);
  await api.remove(deletion);
  assert.deepEqual(calls.map(c=>[c.method,c.url]),[["GET",root+"?limit=50"],["GET",root+"/channel-1"],["POST",root+"/confirmations"],["POST",root],["POST",root],["PATCH",root+"/channel-1"],["POST",root+"/confirmations"],["DELETE",root+"/channel-1"]]);
  assert.deepEqual(calls[2].body,{action:"create",metadata:meta});
  assert.deepEqual(calls[3],calls[4]);
  assert.equal(calls[3].headers["X-Channel-Confirmation-Id"],confirmationId);
  assert.equal(calls[3].headers["Idempotency-Key"],"retry-key");
  assert.deepEqual(calls[5].body,{displayName:"New"});
  assert.equal(calls[5].headers["X-Resource-Version"],"1");
  assert.equal(calls[7].headers["X-Resource-Version"],"1");
  assert.equal(calls[7].headers["X-Channel-Confirmation-Id"],confirmationId);
  assert.equal(calls[7].body,undefined);
  assert.ok(calls.every(c=>c.headers.Authorization==="Bearer token"&&!Object.keys(c.headers).some(key=>key.toLowerCase().includes("role"))));
  await assert.rejects(api.update(row.id,"No",undefined,row.displayName),{status:422});
  assert.throws(()=>api.remove({...removePreview,channel:{...row,version:0}}),{status:422});
});
test("reject mismatched, malformed, foreign and credential-bearing response envelopes",async()=>{
  for(const bad of [{...row,workspaceId:"foreign"},{...row,version:undefined},{...row,credential:"no"},{...row,connectionStatus:"mock_connected"},{...row,capabilitySummary:undefined}]){
    await assert.rejects(makeChannelMetadataApi(config,async()=>response({data:bad})).get(row.id),{status:0});
  }
  for(const bad of [{...createPreview,workspaceId:"foreign"},{...createPreview,confirmationId:"not-id"},{...createPreview,metadata:{...meta,displayName:"Different"}},{...createPreview,metadata:{...meta,credential:"no"}},{...createPreview,action:"remove"}]){
    await assert.rejects(makeChannelMetadataApi(config,async()=>response({data:bad},201)).prepareCreate(meta),{status:0});
  }
  await assert.rejects(makeChannelMetadataApi(config,async()=>response({data:{...removePreview,channel:{...row,connectionStatus:"connected"}}},201)).prepareRemove(row.id),{status:0});
  await assert.rejects(makeChannelMetadataApi(config,async()=>response({data:{...row,displayName:"Wrong"}},201)).create(createPreview,"retry-key"),{status:0});
});
test("opaque cursor stays exact; reject repeated/foreign rows and impossible pagination",async()=>{
  const pages=[];
  const api=makeChannelMetadataApi(config,async url=>{
    pages.push(url);
    const cursor=new URL(url).searchParams.get("cursor");
    assert.equal(cursor,pages.length===1?null:"next+opaque");
    return response({data:[pages.length===1?row:{...row,id:"second"}],meta:{count:1,hasMore:pages.length===1,nextCursor:pages.length===1?"next+opaque":null}});
  });
  const first=await api.list();
  const next=await api.list(first.nextCursor,first.rows.map(r=>r.id));
  assert.equal(next.rows[0].id,"second");
  for(const data of [
    {data:[row,row],meta:{count:2,hasMore:false,nextCursor:null}},
    {data:[row],meta:{count:2,hasMore:false,nextCursor:null}},
    {data:[],meta:{count:0,hasMore:true,nextCursor:"x"}},
    {data:[row],meta:{count:1,hasMore:true,nextCursor:null}}
  ])await assert.rejects(makeChannelMetadataApi(config,async()=>response(data)).list(),{status:0});
  await assert.rejects(makeChannelMetadataApi(config,async()=>response({data:[row],meta:{count:1,hasMore:false,nextCursor:null}})).list("next",[row.id]),{status:0});
});
test("ambiguous responses remain ambiguous including 408, 429, 503 and lost transport",async()=>{
  for(const status of [401,403,404,408,409,422,429,500,503]){
    const api=makeChannelMetadataApi(config,async()=>response({requestId:"safe-req",errorCode:"review.required"},status));
    await assert.rejects(api.list(),error=>error.status===status&&error.requestId==="safe-req"&&channelUnknown(error)===[408,429,500,503].includes(status));
  }
  await assert.rejects(makeChannelMetadataApi(config,async()=>{throw Error("network");}).create(createPreview,"retry-key"),error=>channelUnknown(error));
});

test("creation keys use cryptographic uniqueness, with no time-based fallback",()=>{
  assert.equal(newChannelKey({randomUUID:()=>confirmationId}),confirmationId);
  const makeCrypto=byte=>({getRandomValues:values=>values.fill(byte)});
  assert.notEqual(newChannelKey(makeCrypto(1)),newChannelKey(makeCrypto(2)));
  assert.throws(()=>newChannelKey({}),{status:0});
});

test("confirmation envelopes reject unexpected top-level properties",async()=>{
  const api=makeChannelMetadataApi(config,async()=>response({data:createPreview,unexpected:"not in contract"},201));
  await assert.rejects(api.prepareCreate(meta),{status:0});
});
test("rename acknowledgement must match the expected revision, including a true no-op",async()=>{
  const readback=(version,name)=>makeChannelMetadataApi(config,async()=>response({data:{...row,version,displayName:name}}));
  assert.equal((await readback(3,"New").update(row.id,"New",2,"Name")).version,3);
  assert.equal((await readback(2,"Name").update(row.id," Name ",2,"Name")).version,2);
  for(const version of [1,2,4]){
    await assert.rejects(readback(version,"New").update(row.id,"New",2,"Name"),{status:0});
  }
  await assert.rejects(readback(3,"Name").update(row.id,"Name",2,"Name"),{status:0});
});
