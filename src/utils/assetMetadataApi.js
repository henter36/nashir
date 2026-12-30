import { getProductCatalogApiConfig, createIdempotencyKey } from "./productCatalogApi.js";

export const ASSET_TYPES = ["image", "video", "document", "audio", "other"];
export const ASSET_RIGHTS = ["needs_review", "unknown", "approved", "rejected"];
export const ASSET_USAGE = ["owned", "licensed", "user_generated", "unknown"];
export const ASSET_STATUSES = ["draft", "active", "archived"];
const STATUSES = new Set(ASSET_STATUSES);
const optionalText = ["url", "previewUrl", "linkedProductId", "linkedName", "source", "quality"];

const messages = {
  400: "تعذر قبول طلب الأصول. راجع البيانات.",
  401: "يلزم تسجيل الدخول للوصول إلى مكتبة الأصول.",
  403: "لا تملك الصلاحية المطلوبة لمكتبة الأصول.",
  404: "الأصل أو المنتج المرتبط غير موجود أو غير متاح.",
  409: "تعارض طلب الحفظ مع طلب سابق. راجع المكتبة قبل المتابعة.",
  422: "تعذر قبول بيانات الأصل. راجع الحقول.",
};
export class AssetMetadataApiError extends Error {
  constructor(status, requestId = "") {
    super(messages[status] || "تعذر التحقق من نتيجة الطلب. أعد المحاولة.");
    this.name = "AssetMetadataApiError";
    this.status = status;
    this.requestId = requestId;
  }
}
function path(config, id = "") {
  const collection = config.baseUrl + "/workspaces/" + encodeURIComponent(config.workspaceId) + "/assets";
  return id ? collection + "/" + encodeURIComponent(id) : collection;
}
async function request(config, url, options = {}) {
  if (!config.configured) throw new AssetMetadataApiError(0);
  const headers = { Accept: "application/json", ...options.headers };
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  if (config.accessToken) headers.Authorization = "Bearer " + config.accessToken;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30000);
  try {
    const response = await fetch(url, { ...options, headers, signal: controller.signal });
    const payload = await response.json().catch(() => null);
    if (!response.ok) throw new AssetMetadataApiError(response.status, payload?.requestId);
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new AssetMetadataApiError(0);
    return payload;
  } catch (error) {
    if (error instanceof AssetMetadataApiError) throw error;
    throw new AssetMetadataApiError(0);
  } finally {
    clearTimeout(timeout);
  }
}
function validAsset(asset, workspaceId, id) {
  return asset && typeof asset.assetId === "string" && asset.assetId.length > 0 &&
    asset.workspaceId === workspaceId && (!id || asset.assetId === id) &&
    typeof asset.name === "string" && asset.name.trim().length > 0 &&
    ASSET_TYPES.includes(asset.type) && ASSET_RIGHTS.includes(asset.rightsStatus) &&
    STATUSES.has(asset.status) && (asset.usageRights === undefined || ASSET_USAGE.includes(asset.usageRights)) &&
    typeof asset.version === "string" && /^\d+$/.test(asset.version) && Number(asset.version) > 0 &&
    ["createdAt", "updatedAt"].every((field) => typeof asset[field] === "string" && Number.isFinite(Date.parse(asset[field]))) &&
    optionalText.every((field) => asset[field] == null || typeof asset[field] === "string");
}
function validWarnings(warnings) {
  return Array.isArray(warnings) && warnings.every((warning) => warning && typeof warning.code === "string" &&
    typeof warning.message === "string" && ["info", "warning", "critical"].includes(warning.severity));
}
function exactAsset(payload, config, id) {
  if (!validAsset(payload.data, config.workspaceId, id) || !validWarnings(payload.warnings)) throw new AssetMetadataApiError(0);
  return payload.data;
}
export function newAssetKey() {
  return createIdempotencyKey();
}
export function assetCreateBody(input) {
  const body = { name: input.name.trim(), type: input.type, usageRights: input.usageRights || "unknown" };
  for (const field of ["url", "linkedProductId", "quality"]) if (input[field]) body[field] = input[field];
  // No approval status, workspace identity, readiness, or product display-name writes.
  return body;
}
export async function listAssetPage({ cursor = null } = {}) {
  const config = getProductCatalogApiConfig();
  const query = new URLSearchParams({ limit: "50", sort: "updatedAt:desc" });
  if (cursor) query.set("cursor", cursor);
  const payload = await request(config, path(config) + "?" + query);
  const meta = payload.meta;
  if (!Array.isArray(payload.data) || !payload.data.every((asset) => validAsset(asset, config.workspaceId)) ||
      !validWarnings(payload.warnings) || !meta || meta.count !== payload.data.length ||
      typeof meta.hasMore !== "boolean" || (meta.hasMore ? typeof meta.nextCursor !== "string" || !meta.nextCursor : meta.nextCursor !== null))
    throw new AssetMetadataApiError(0);
  return payload;
}
export async function fetchAssets(listPage = listAssetPage, maxPages = 100) {
  const rows = [], ids = new Set(), cursors = new Set();
  let cursor = null;
  for (let page = 0; page < maxPages; page += 1) {
    const result = await listPage({ cursor });
    for (const asset of result.data) {
      if (ids.has(asset.assetId)) throw new AssetMetadataApiError(0);
      ids.add(asset.assetId);
      rows.push(asset);
    }
    if (!result.meta.hasMore) return rows;
    cursor = result.meta.nextCursor;
    if (!cursor || cursors.has(cursor)) throw new AssetMetadataApiError(0);
    cursors.add(cursor);
  }
  throw new AssetMetadataApiError(0);
}
export async function getAsset(assetId) {
  const config = getProductCatalogApiConfig();
  return exactAsset(await request(config, path(config, assetId)), config, assetId);
}
export async function createAsset(body, key) {
  const config = getProductCatalogApiConfig();
  return exactAsset(await request(config, path(config), {
    method: "POST", headers: {"Idempotency-Key":key}, body: JSON.stringify(body),
  }), config);
}

export function assetEditDraft(asset) {
  return {
    name: asset.name, type: asset.type, url: asset.url ?? "",
    linkedProductId: asset.linkedProductId ?? "", usageRights: asset.usageRights || "unknown",
    quality: asset.quality ?? "", status: asset.status,
  };
}

export function assetUpdateBody(asset, draft) {
  const original = assetEditDraft(asset);
  const body = {};
  if (!draft.name.trim()) throw new Error("أدخل اسم الأصل.");
  if (original.linkedProductId && !draft.linkedProductId) throw new Error("فك ارتباط الأصل غير متاح في هذا المسار.");
  if (original.url && !draft.url) throw new Error("حذف الرابط غير متاح في هذا المسار؛ يمكنك استبداله.");
  for (const field of Object.keys(original)) {
    if (draft[field] !== original[field]) body[field] = field === "name" ? draft.name.trim() : draft[field];
  }
  return body;
}

export async function updateAsset(assetId, version, body) {
  if (!/^[1-9]\d*$/u.test(version) || !Number.isSafeInteger(Number(version))) throw new AssetMetadataApiError(400);
  const config = getProductCatalogApiConfig();
  const asset = exactAsset(await request(config, path(config, assetId), {
    method: "PUT", headers: {"X-Resource-Version":version}, body: JSON.stringify(body),
  }), config, assetId);
  if (asset.version !== String(Number(version) + 1)) throw new AssetMetadataApiError(0);
  return asset;
}
