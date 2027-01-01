import test from "node:test";
import assert from "node:assert/strict";
import { makeDataSourceApi, sourceCreateBody, sourceUpdateBody, fetchSourceBatch } from "../src/utils/dataSourceApi.js";

const config={baseUrl:"http://local.invalid",workspaceId:"workspace-a",configured:true,accessToken:"test-token"};
const row={id:"id-a",workspaceId:"workspace-a",displayName:"Name",type:"Store",provider:"Declared",connectionStatus:"not_connected",lastSyncStatus:null,version:1,createdAt:"2026-12-01T00:00:00Z",updatedAt:"2026-12-01T00:00:00Z"};
function response(data,status=200) {
  return new Response(status===204?null:JSON.stringify(data),{status});
}

test("body permits only declared metadata and trim; no verified states or identity",()=>{
  assert.deepEqual(sourceCreateBody({...row,displayName:" Name ",connectionStatus:"connected",credential:"secret"}),{displayName:"Name",type:"Store",provider:"Declared"});
  assert.deepEqual(sourceUpdateBody(" New "),{displayName:"New"});
  assert.throws(()=>sourceCreateBody({displayName:"Name",type:"",provider:4}));
  assert.throws(()=>sourceUpdateBody(" "));
});
test("data source API exact HTTP methods, envelope, scoped headers and idempotent key",async()=>{
  const calls=[];
  const api=makeDataSourceApi(config,async (url,options)=>{
    calls.push({url,method:options.method||"GET",headers:options.headers,body:options.body});
    if (options.method==="DELETE") return response(null,204);
    return response({data:row},options.method==="POST"?201:200);
  });
  await api.create(row,"retry-key");
  await api.get(row.id);
  await api.update(row.id,"New",1);
  await api.remove(row.id,2);
  assert.deepEqual(calls.map(c=>[c.method,c.url]),[
    ["POST","http://local.invalid/workspaces/workspace-a/data-sources"],
    ["GET","http://local.invalid/workspaces/workspace-a/data-sources/id-a"],
    ["PATCH","http://local.invalid/workspaces/workspace-a/data-sources/id-a"],
    ["DELETE","http://local.invalid/workspaces/workspace-a/data-sources/id-a"]
  ]);
  assert.deepEqual(JSON.parse(calls[0].body),{displayName:"Name",type:"Store",provider:"Declared"});
  assert.equal(calls[0].headers["Idempotency-Key"],"retry-key");
  assert.equal(calls[0].headers.Authorization,"Bearer test-token");
  assert.deepEqual(JSON.parse(calls[2].body),{displayName:"New"});
  assert.equal(calls[3].body,undefined);
  assert.equal(calls[2].headers["X-Resource-Version"],"1");
  assert.equal(calls[3].headers["X-Resource-Version"],"2");
  await assert.rejects(api.update(row.id,"Unsafe",undefined),{status:422});
  assert.throws(()=>api.remove(row.id,0),{status:422});
  assert.equal(calls.length,4);
});
test("real envelope list follows cursor and preserves genuine empty; rejects wrong workspace, fabricated shape and bad metadata",async()=>{
  const pages=[];
  const api=makeDataSourceApi(config,async url=>{
    pages.push(url);
    const cursor=new URL(url).searchParams.get("cursor");
    assert.equal(cursor,pages.length===1?null:"opaque");
    const second=cursor==="opaque";
    return response({data:[second?{...row,id:"b"}:row],meta:{count:1,hasMore:!second,nextCursor:second?null:"opaque"}});
  });
  assert.deepEqual((await api.list()).rows.map(r=>r.id),["id-a","b"]);
  assert.equal(pages.length,2);
  const empty=makeDataSourceApi(config,async()=>response({data:[],meta:{count:0,hasMore:false,nextCursor:null}}));
  assert.deepEqual(await empty.list(),{rows:[],nextCursor:null});
  for(const invalid of [{...row,workspaceId:"another"},{...row,connectionStatus:"scan_completed"},{...row,lastSyncStatus:undefined},{...row,id:""},{...row,version:undefined},{...row,version:0}]){
    const bad=makeDataSourceApi(config,async()=>response({data:[invalid],meta:{count:1,hasMore:false,nextCursor:null}}));
    await assert.rejects(bad.list(),{status:0});
  }
  await assert.rejects(makeDataSourceApi(config,async()=>response({data:{...row,id:"wrong"}})).get(row.id),{status:0});
  await assert.rejects(makeDataSourceApi(config,async()=>response({data:[row],meta:{count:2,hasMore:false,nextCursor:null}})).list(),{status:0});
});
test("repeat IDs, repeated cursors, incomplete traversal and network errors fail closed",async()=>{
  for(const page of [
    {data:[row],meta:{hasMore:true,nextCursor:"again"}},
    {data:[],meta:{hasMore:true,nextCursor:"again"}}
  ]) await assert.rejects(fetchSourceBatch(async()=>page),{status:0});
  const first=await fetchSourceBatch(async()=>({data:[row],meta:{hasMore:true,nextCursor:"opaque-next"}}),1);
  assert.deepEqual(first,{rows:[row],nextCursor:"opaque-next"});
  const second=await fetchSourceBatch(async cursor=>{
    assert.equal(cursor,"opaque-next");
    return {data:[{...row,id:"b"}],meta:{hasMore:false,nextCursor:null}};
  },1,first.nextCursor,first.rows.map(r=>r.id));
  assert.deepEqual(second,{rows:[{...row,id:"b"}],nextCursor:null});
  await assert.rejects(fetchSourceBatch(async()=>({data:[row],meta:{hasMore:false,nextCursor:null}}),1,first.nextCursor,[row.id]),{status:0});
  for(const status of [401,403,404,408,409,422,500]){
    await assert.rejects(makeDataSourceApi(config,async()=>response({requestId:"r"},status)).list(),{status,requestId:"r"});
  }
  await assert.rejects(makeDataSourceApi(config,async()=>response({errorCode:"conflict.version_mismatch",requestId:"r"},409)).update(row.id,"Stale",1),{status:409,errorCode:"conflict.version_mismatch"});
  await assert.rejects(makeDataSourceApi(config,async()=>{throw Error("network");}).list(),{status:0});
  await assert.rejects(makeDataSourceApi(config,async()=>response({},200)).remove(row.id,1),{status:0});
});

test("optional source picker requests only one page and follows opaque continuation",async()=>{
  const calls=[];
  const api=makeDataSourceApi(config,async url=>{
    calls.push(new URL(url).searchParams.get("cursor"));
    return response({data:[calls.length===1?row:{...row,id:"next"}],meta:{count:1,hasMore:calls.length===1,nextCursor:calls.length===1?"opaque":null}});
  });
  const first=await api.page();
  assert.deepEqual(calls,[null]);
  assert.equal(first.nextCursor,"opaque");
  assert.deepEqual((await api.page(first.nextCursor,first.rows.map(r=>r.id))).rows.map(r=>r.id),["next"]);
  assert.deepEqual(calls,[null,"opaque"]);
});
