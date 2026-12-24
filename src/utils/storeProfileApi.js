import { getProductCatalogApiConfig } from "./productCatalogApi.js";

export const STORE_PROFILE_FIELDS = ["storeName", "storeUrl", "brandSummary", "targetMarketSummary", "defaultLanguage"];

export class StoreProfileApiError extends Error {
  constructor(status, errorCode = "") {
    const messages = {
      401: "يلزم تسجيل الدخول.",
      403: "لا تملك الصلاحية المطلوبة لملف المتجر.",
      404: "ملف المتجر أو مساحة العمل غير متاح.",
      409: "تعارض طلب الحفظ. راجع البيانات وحاول مجددًا.",
      422: "تعذر قبول بيانات ملف المتجر.",
    };
    super(messages[status] || "تعذر الاتصال بخدمة ملف المتجر. حاول مجددًا.");
    this.status = status;
    this.errorCode = errorCode;
  }
}

function validProfile(value, workspaceId) {
  return value && typeof value === "object" &&
    typeof value.id === "string" && value.id.length > 0 && value.workspaceId === workspaceId &&
    typeof value.storeName === "string" && value.storeName.trim().length > 0 &&
    ["active", "inactive"].includes(value.status) &&
    ["createdAt", "updatedAt"].every((field) => typeof value[field] === "string" && Number.isFinite(Date.parse(value[field]))) &&
    STORE_PROFILE_FIELDS.slice(1).every((field) => value[field] == null || typeof value[field] === "string");
}

async function request(method, body, key) {
  const config = getProductCatalogApiConfig();
  if (!config.configured) throw new StoreProfileApiError(0);
  const headers = { Accept: "application/json" };
  if (config.accessToken) headers.Authorization = `Bearer ${config.accessToken}`;
  if (method === "PUT") {
    headers["Content-Type"] = "application/json";
    headers["Idempotency-Key"] = key;
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30000);
  try {
    const response = await fetch(`${config.baseUrl}/workspaces/${encodeURIComponent(config.workspaceId)}/store-profile`, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: controller.signal,
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok) throw new StoreProfileApiError(response.status, payload?.errorCode);
    if (!validProfile(payload?.data, config.workspaceId)) throw new StoreProfileApiError(0);
    return payload.data;
  } catch (error) {
    if (error instanceof StoreProfileApiError) throw error;
    throw new StoreProfileApiError(0);
  } finally {
    clearTimeout(timeout);
  }
}

export function getStoreProfile() {
  return request("GET");
}

export function upsertStoreProfile(draft, key) {
  const body = Object.fromEntries(STORE_PROFILE_FIELDS.map((field) => [
    field, field === "storeName" ? draft[field].trim() : draft[field] === "" ? null : draft[field],
  ]));
  return request("PUT", body, key);
}
