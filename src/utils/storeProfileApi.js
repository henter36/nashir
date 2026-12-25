import { getProductCatalogApiConfig } from "./productCatalogApi.js";

import { validStoreProfile } from "./storeProfileFields.js";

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
    if (!validStoreProfile(payload?.data, config.workspaceId)) throw new StoreProfileApiError(0);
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

export function upsertStoreProfile(body, key) {
  return request("PUT", body, key);
}
