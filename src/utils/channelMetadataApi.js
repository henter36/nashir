import { getProductCatalogApiConfig } from "./productCatalogApi.js";

const statuses = new Set(["not_connected", "connected", "error", "expired"]);
const labels = {
  400: "تعذر قبول الطلب.", 401: "يلزم تسجيل الدخول.",
  403: "لا تملك الصلاحية، أو لم يتحقق الخادم من دور المالك أو المدير.",
  404: "القناة أو المصدر غير موجود أو غير متاح.",
  409: "تعارض الطلب. تحقق من السجل.", 422: "تعذر قبول بيانات القناة.",
  503: "خدمة البيانات غير متاحة مؤقتًا."
};
export class ChannelMetadataError extends Error {
  constructor(status, requestId = "", errorCode = "") {
    const codeLabels={
      "conflict.version_mismatch":"تغيرت القناة منذ فتحها. راجع النسخة الحالية.",
      "review.required":"يلزم تأكيد جديد ومطابق من المالك أو المدير."
    };
    super(Object.hasOwn(codeLabels,errorCode)?codeLabels[errorCode]:(labels[status]||"تعذر التحقق من نتيجة الطلب."));
    this.name = "ChannelMetadataError";
    this.status = status;
    this.errorCode = errorCode;
    this.requestId = typeof requestId === "string" && /^[A-Za-z0-9_.:-]{1,120}$/.test(requestId) ? requestId : "";
  }
}

const isText = value => typeof value === "string" && !!value.trim() && !value.includes("\u0000");
const date = value => typeof value === "string" && Number.isFinite(Date.parse(value));
const validVersion = value => Number.isInteger(value) && value >= 1 && value <= 2147483647;
const validId = value => isText(value) && value !== "." && value !== ".." &&
  !value.includes("/") && !value.includes("\\") && !value.includes("?") && !value.includes("#") &&
  [...value].every(char=>char.codePointAt(0)>31 && char.codePointAt(0)!==127);
const uuid = value => typeof value === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
const allowedKeys = (value, keys) => value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).every(key => keys.includes(key));
const metadataFields = ["displayName", "provider", "channelType", "dataSourceId"];
const rowFields = ["id","workspaceId",...metadataFields,"connectionStatus","capabilitySummary","createdAt","updatedAt","version"];
const previewFields = ["confirmationId","workspaceId","expiresAt","action"];

export function channelCreateBody(input) {
  const metadata = Object.fromEntries(metadataFields.slice(0,3).map(field => [field, typeof input[field] === "string" ? input[field].trim() : ""]));
  if (!Object.values(metadata).every(isText)) throw new ChannelMetadataError(422);
  const id = input.dataSourceId;
  if (id != null && id !== "" && !validId(id)) throw new ChannelMetadataError(422);
  return {...metadata, dataSourceId: id || null};
}
function validMetadata(value) {
  return allowedKeys(value,metadataFields) && metadataFields.slice(0,3).every(key=>isText(value[key])) &&
    (value.dataSourceId == null || validId(value.dataSourceId));
}
function metadataEqual(a,b) {
  return metadataFields.every(key=>key==="dataSourceId" ? (a[key]??null)===(b[key]??null) : a[key]===b[key]);
}
export function sameChannel(a,b) {
  return !!a && !!b && rowFields.every(key=>key==="dataSourceId" ? (a[key]??null)===(b[key]??null) : a[key]===b[key]);
}
function validChannel(row,workspaceId,id) {
  return allowedKeys(row,rowFields) && row.workspaceId===workspaceId && validId(row.id) &&
    (id===undefined || row.id===id) && metadataFields.slice(0,3).every(key=>isText(row[key])) &&
    (row.dataSourceId==null || validId(row.dataSourceId)) && statuses.has(row.connectionStatus) &&
    (row.capabilitySummary===null || typeof row.capabilitySummary==="string") &&
    date(row.createdAt) && date(row.updatedAt) && validVersion(row.version);
}
export function channelRemovable(channel) {
  return channel?.connectionStatus==="not_connected" && channel.capabilitySummary===null;
}
export const channelUnknown = error => !error?.status || error.status>=500 || [408,429].includes(error.status);
export const channelErrorText = error => (error?.message || "تعذر التحقق.")+(error?.requestId ? " (مرجع الطلب: "+error.requestId+")" : "");
export const channelRecoveryExpired = start => Date.now()-start>=23*60*60*1000;
export function newChannelKey(crypto=globalThis.crypto) {
  if (typeof crypto?.randomUUID==="function") return crypto.randomUUID();
  if (typeof crypto?.getRandomValues!=="function") throw new ChannelMetadataError(0);
  return "channel-"+Array.from(crypto.getRandomValues(new Uint8Array(16)),byte=>byte.toString(16).padStart(2,"0")).join("");
}

function requireVersion(version) {
  if (!validVersion(version)) throw new ChannelMetadataError(422);
  return {"X-Resource-Version":String(version)};
}
function requireConfirmation(id) {
  if (!uuid(id)) throw new ChannelMetadataError(409,"","review.required");
  return {"X-Channel-Confirmation-Id":id};
}
export function makeChannelMetadataApi(config=getProductCatalogApiConfig(),fetchImpl=globalThis.fetch) {
  const root=config.baseUrl+"/workspaces/"+encodeURIComponent(config.workspaceId)+"/channel-connections";
  function detailPath(id) {
    if (!validId(id) || id==="confirmations") throw new ChannelMetadataError(400);
    return root+"/"+encodeURIComponent(id);
  }
  async function request(path,expected,options={}) {
    if (!config.configured) throw new ChannelMetadataError(0);
    const headers={Accept:"application/json",...options.headers};
    if (options.body!==undefined) headers["Content-Type"]="application/json";
    if (config.accessToken) headers.Authorization="Bearer "+config.accessToken;
    const controller=new AbortController();
    const timeout=setTimeout(()=>controller.abort(),30000);
    try {
      const response=await fetchImpl(path,{...options,headers,signal:controller.signal});
      if (!response.ok) {
        const error=await response.json().catch(()=>null);
        throw new ChannelMetadataError(response.status,error?.requestId,error?.errorCode);
      }
      if (response.status!==expected) throw new ChannelMetadataError(0);
      return expected===204 ? null : await response.json();
    } catch(error) {
      if (error instanceof ChannelMetadataError) throw error;
      throw new ChannelMetadataError(0);
    } finally { clearTimeout(timeout); }
  }
  function channel(payload,id) {
    if (!validChannel(payload?.data,config.workspaceId,id)) throw new ChannelMetadataError(0);
    return payload.data;
  }
  async function prepare(intent) {
    const payload=await request(root+"/confirmations",201,{method:"POST",body:JSON.stringify(intent)});
    const p=payload?.data;
    if (!allowedKeys(payload,["data"]) || !allowedKeys(p,[...previewFields,intent.action==="create"?"metadata":"channel"]) ||
      p.workspaceId!==config.workspaceId || p.action!==intent.action || !uuid(p.confirmationId) || !date(p.expiresAt)) throw new ChannelMetadataError(0);
    if (intent.action==="create") {
      if (!validMetadata(p.metadata) || !metadataEqual(p.metadata,intent.metadata)) throw new ChannelMetadataError(0);
    } else if (!validChannel(p.channel,config.workspaceId,intent.channelConnectionId) || !channelRemovable(p.channel)) throw new ChannelMetadataError(0);
    return p;
  }
  async function list(cursor=null,knownIds=[]) {
    const query=new URLSearchParams({limit:"50"});
    if (cursor) query.set("cursor",cursor);
    const payload=await request(root+"?"+query,200);
    const meta=payload?.meta;
    const rows=payload?.data;
    if (!Array.isArray(rows) || !rows.every(row=>validChannel(row,config.workspaceId)) ||
      meta?.count!==rows.length || typeof meta.hasMore!=="boolean" ||
      (meta.hasMore ? !isText(meta.nextCursor) || meta.nextCursor===cursor || !rows.length : meta.nextCursor!==null)) throw new ChannelMetadataError(0);
    const ids=new Set(knownIds);
    for (const row of rows) {
      if (ids.has(row.id)) throw new ChannelMetadataError(0);
      ids.add(row.id);
    }
    return {rows,nextCursor:meta.nextCursor};
  }
  return {
    list,
    get: async id=>channel(await request(detailPath(id),200),id),
    prepareCreate: input=>prepare({action:"create",metadata:channelCreateBody(input)}),
    prepareRemove: id => { detailPath(id); return prepare({action:"remove",channelConnectionId:id}); },
    create: async (preview,key) => {
      if (preview?.action!=="create" || preview.workspaceId!==config.workspaceId || !validMetadata(preview.metadata) || !isText(key)) throw new ChannelMetadataError(422);
      const body=preview.metadata;
      const record=channel(await request(root,201,{method:"POST",headers:{...requireConfirmation(preview.confirmationId),"Idempotency-Key":key},body:JSON.stringify(body)}));
      if (!metadataEqual(record,body) || !channelRemovable(record) || record.version!==1) throw new ChannelMetadataError(0);
      return record;
    },
    update: async (id,name,version,previousName) => {
      if (!isText(name) || !isText(previousName)) throw new ChannelMetadataError(422);
      const displayName=name.trim();
      // A successful write is exactly one revision ahead; a no-op retains the revision.
      const expectedVersion=version+Number(displayName!==previousName);
      const record=channel(await request(detailPath(id),200,{method:"PATCH",headers:requireVersion(version),body:JSON.stringify({displayName})}),id);
      if (record.displayName!==displayName || record.version!==expectedVersion) throw new ChannelMetadataError(0);
      return record;
    },
    remove: preview => {
      if (preview?.action!=="remove" || preview.workspaceId!==config.workspaceId || !validChannel(preview.channel,config.workspaceId) || !channelRemovable(preview.channel)) throw new ChannelMetadataError(422);
      return request(detailPath(preview.channel.id),204,{method:"DELETE",headers:{...requireVersion(preview.channel.version),...requireConfirmation(preview.confirmationId)}});
    }
  };
}
