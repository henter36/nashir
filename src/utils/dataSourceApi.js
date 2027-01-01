import { getProductCatalogApiConfig } from "./productCatalogApi.js";

const statuses = new Set(["not_connected", "connected", "error", "expired"]);
const messages = {
  400: "تعذر قبول الطلب. راجع البيانات.",
  401: "يلزم تسجيل الدخول للوصول إلى المصادر.",
  403: "لا تملك الصلاحية المطلوبة للمصادر.",
  404: "المصدر غير موجود أو غير متاح.",
  409: "تعارضت العملية أو أن المصدر مرتبط بقناة. راجع البيانات.",
  422: "تعذر قبول بيانات المصدر."
};

export class DataSourceApiError extends Error {
  constructor(status, requestId = "", errorCode = "") {
    super(errorCode === "conflict.version_mismatch" ? "تغير المصدر منذ فتحه. راجع النسخة الحالية قبل إعادة المحاولة." : messages[status] || "تعذر التحقق من نتيجة الطلب. أعد المحاولة.");
    this.name = "DataSourceApiError";
    this.status = status;
    this.errorCode = errorCode;
    this.requestId = typeof requestId === "string" && /^[A-Za-z0-9_.:-]{1,120}$/.test(requestId) ? requestId : "";
  }
}

export function sourceCreateBody(input) {
  return Object.fromEntries(["displayName", "type", "provider"].map(field => {
    const value = typeof input[field] === "string" ? input[field].trim() : "";
    if (!value) throw new DataSourceApiError(422);
    return [field, value];
  }));
}
export function sourceUpdateBody(displayName) {
  if (typeof displayName !== "string" || !displayName.trim()) throw new DataSourceApiError(422);
  return { displayName: displayName.trim() };
}
export {createIdempotencyKey as newSourceKey} from "./productCatalogApi.js";
export const sourceIntentTime = () => Date.now();
export const sourceIntentExpired = time => sourceIntentTime()-time >= 23*60*60*1000;

function validVersion(version) { return Number.isInteger(version) && version >= 1 && version <= 2147483647; }
function versionHeader(version) {
  if (!validVersion(version)) throw new DataSourceApiError(422);
  return {"X-Resource-Version":String(version)};
}
function validSource(source, workspaceId, id) {
  return source && typeof source === "object" &&
    source.workspaceId === workspaceId && (!id || source.id === id) &&
    ["id", "displayName", "type", "provider"].every(field => typeof source[field] === "string" && source[field].trim()) &&
    statuses.has(source.connectionStatus) && validVersion(source.version) &&
    (source.lastSyncStatus === null || typeof source.lastSyncStatus === "string") &&
    ["createdAt", "updatedAt"].every(field => typeof source[field] === "string" && Number.isFinite(Date.parse(source[field])));
}
function exactSource(payload, config, id) {
  if (!validSource(payload?.data, config.workspaceId, id)) throw new DataSourceApiError(0);
  return payload.data;
}

export async function fetchSourceBatch(listPage, maxPages = 100, initialCursor = null, knownIds = []) {
  const rows = [], ids = new Set(knownIds), cursors = new Set([initialCursor]);
  let cursor = initialCursor;
  for (let i = 0; i < maxPages; i += 1) {
    const result = await listPage(cursor);
    for (const row of result.data) {
      if (ids.has(row.id)) throw new DataSourceApiError(0);
      rows.push(row);
      ids.add(row.id);
    }
    if (!result.meta.hasMore) return {rows,nextCursor:null};
    cursor = result.meta.nextCursor;
    if (!cursor || cursors.has(cursor) || !result.data.length) throw new DataSourceApiError(0);
    cursors.add(cursor);
  }
  return {rows,nextCursor:cursor};
}

export function makeDataSourceApi(config = getProductCatalogApiConfig(), fetchImpl = globalThis.fetch) {
  const collection = config.baseUrl + "/workspaces/" + encodeURIComponent(config.workspaceId) + "/data-sources";
  function detailPath(id) {
    if (typeof id !== "string" || !id.trim()) throw new DataSourceApiError(400);
    return collection + "/" + encodeURIComponent(id);
  }
  async function request(path, expectedStatus, options = {}) {
    if (!config.configured) throw new DataSourceApiError(0);
    const headers = { Accept: "application/json", ...options.headers };
    if (options.body !== undefined) headers["Content-Type"] = "application/json";
    if (config.accessToken) headers.Authorization = "Bearer " + config.accessToken;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30000);
    try {
      const response = await fetchImpl(path, { ...options, headers, signal: controller.signal });
      if (!response.ok) {
        const error = await response.json().catch(() => null);
        throw new DataSourceApiError(response.status, error?.requestId, error?.errorCode);
      }
      if (response.status !== expectedStatus) throw new DataSourceApiError(0);
      return expectedStatus === 204 ? null : await response.json();
    } catch (error) {
      if (error instanceof DataSourceApiError) throw error;
      throw new DataSourceApiError(0);
    } finally {
      clearTimeout(timeout);
    }
  }
  async function listPage(cursor) {
    const query = new URLSearchParams({limit: "50"});
    if (cursor) query.set("cursor", cursor);
    const payload = await request(collection + "?" + query, 200);
    const meta = payload?.meta;
    if (!Array.isArray(payload?.data) || !payload.data.every(row => validSource(row, config.workspaceId)) ||
        !meta || meta.count !== payload.data.length || typeof meta.hasMore !== "boolean" ||
        (meta.hasMore ? typeof meta.nextCursor !== "string" || !meta.nextCursor : meta.nextCursor !== null))
      throw new DataSourceApiError(0);
    return payload;
  }
  return {
    list: (cursor = null, knownIds = []) => fetchSourceBatch(listPage, 100, cursor, knownIds),
    page: (cursor = null, knownIds = []) => fetchSourceBatch(listPage, 1, cursor, knownIds),
    get: async id => exactSource(await request(detailPath(id), 200), config, id),
    create: async (input, key) => exactSource(await request(collection, 201, {
      method: "POST", headers: {"Idempotency-Key": key}, body: JSON.stringify(sourceCreateBody(input))
    }), config),
    update: async (id, name, version) => exactSource(await request(detailPath(id), 200, {
      method: "PATCH", headers:versionHeader(version), body: JSON.stringify(sourceUpdateBody(name))
    }), config, id),
    remove: (id,version) => request(detailPath(id), 204, {method: "DELETE",headers:versionHeader(version)})
  };
}
