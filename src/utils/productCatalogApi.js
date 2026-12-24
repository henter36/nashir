const PRODUCT_LIMIT = 50;
const REQUEST_TIMEOUT_MS = 30000;
let _idSeq = 0;

function trimTrailingSlashes(value) {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") {
    end -= 1;
  }
  return value.slice(0, end);
}
const NULLABLE_FIELDS = new Set(["category", "price", "sku", "imageUrl", "videoUrl", "description"]);
const CREATE_FIELDS = [
  "name",
  "category",
  "price",
  "sku",
  "stockStatus",
  "imageUrl",
  "videoUrl",
  "description",
];

function configuredValue(name) {
  const value = import.meta.env[name];
  return typeof value === "string" ? value.trim() : "";
}

function apiConfig() {
  const baseUrl = trimTrailingSlashes(configuredValue("VITE_NASHIR_BACKEND_URL"));
  const workspaceId = configuredValue("VITE_NASHIR_WORKSPACE_ID");
  const accessToken = configuredValue("VITE_NASHIR_ACCESS_TOKEN");

  return {
    accessToken,
    baseUrl,
    configured: Boolean(baseUrl && workspaceId),
    workspaceId,
  };
}

function productPath(config, productId = "") {
  const workspace = encodeURIComponent(config.workspaceId);
  const suffix = productId ? `/${encodeURIComponent(productId)}` : "";
  return `${config.baseUrl}/workspaces/${workspace}/products${suffix}`;
}

function publicMessage(status) {
  if (status === 401) return "انتهت الجلسة أو يلزم تسجيل الدخول.";
  if (status === 403) return "لا تملك الصلاحية المطلوبة.";
  if (status === 404) return "المنتج غير متاح أو غير موجود.";
  if (status === 409) return "تعارضت العملية مع نسخة أحدث. راجع البيانات وحاول مجددًا.";
  if (status === 400 || status === 422) return "تعذر قبول بيانات المنتج. راجع الحقول وحاول مجددًا.";
  return "تعذر الاتصال بخدمة المنتجات. حاول مجددًا.";
}

export class ProductCatalogApiError extends Error {
  constructor(status, requestId = "") {
    super(publicMessage(status));
    this.name = "ProductCatalogApiError";
    this.status = status;
    this.requestId = requestId;
  }
}

function requireConfigured(config) {
  if (!config.configured) throw new ProductCatalogApiError(0);
}

async function request(config, path, options = {}) {
  const headers = {
    Accept: "application/json",
    ...options.headers,
  };
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  if (config.accessToken) headers.Authorization = `Bearer ${config.accessToken}`;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  let response;
  try {
    response = await fetch(path, { ...options, headers, signal: controller.signal });
  } catch {
    throw new ProductCatalogApiError(0);
  } finally {
    clearTimeout(timeoutId);
  }

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new ProductCatalogApiError(response.status, payload?.requestId);
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new ProductCatalogApiError(0);
  }
  return payload;
}

function isProduct(value, workspaceId, productId) {
  return value && typeof value === "object" &&
    typeof value.productId === "string" && value.productId.length > 0 &&
    value.workspaceId === workspaceId && (!productId || value.productId === productId) &&
    typeof value.name === "string" && value.name.trim().length > 0 &&
    ["draft", "active", "archived"].includes(value.status) &&
    typeof value.version === "string" && /^\d+$/.test(value.version) && Number(value.version) > 0 &&
    typeof value.createdAt === "string" && typeof value.updatedAt === "string" &&
    [...NULLABLE_FIELDS].every((field) => value[field] == null ||
      (field === "price" ? typeof value[field] === "number" && Number.isFinite(value[field]) && value[field] >= 0 : typeof value[field] === "string")) &&
    (value.stockStatus === undefined || ["available", "limited", "out_of_stock", "unknown"].includes(value.stockStatus));
}

function requireProduct(payload, config, productId) {
  if (!isProduct(payload.product, config.workspaceId, productId)) {
    throw new ProductCatalogApiError(0);
  }
  return payload.product;
}

function allowlistedBody(input, fields = CREATE_FIELDS) {
  return Object.fromEntries(
    fields
      .filter((field) => Object.hasOwn(input, field))
      .filter((field) => input[field] !== "" && input[field] !== undefined)
      .filter((field) => !["imageUrl", "videoUrl"].includes(field) || !String(input[field]).startsWith("إرفاق تجريبي:"))
      .map((field) => [field, input[field]])
  );
}

export function getProductCatalogApiConfig() {
  return apiConfig();
}

export function createProductRequestBody(input) {
  return allowlistedBody(input);
}

export function updateProductRequestBody(input, original) {
  const next = allowlistedBody(input);
  // A cleared existing nullable field is an explicit null in the accepted API.
  // A field already absent/empty remains omitted; no synthetic values are saved.
  for (const field of NULLABLE_FIELDS) {
    if (Object.hasOwn(input, field) && input[field] === "" &&
        original[field] != null && original[field] !== "") {
      next[field] = null;
    }
  }
  return Object.fromEntries(
    Object.entries(next).filter(([field, value]) => value !== original[field])
  );
}

export function createIdempotencyKey() {
  _idSeq += 1;
  return globalThis.crypto?.randomUUID?.() ?? `product-${Date.now()}-${_idSeq}`;
}

export async function listProducts({ cursor = null } = {}) {
  const config = apiConfig();
  if (!config.configured) return null;

  const query = new URLSearchParams({
    limit: String(PRODUCT_LIMIT),
    sort: "updatedAt:desc",
  });
  if (cursor) query.set("cursor", cursor);

  const payload = await request(config, `${productPath(config)}?${query}`);
  if (!Array.isArray(payload.products) ||
      !payload.products.every((product) => isProduct(product, config.workspaceId)) ||
      !Number.isInteger(payload.count) || payload.count < 0 ||
      typeof payload.hasMore !== "boolean" ||
      !(payload.nextCursor === null || typeof payload.nextCursor === "string") ||
      (payload.hasMore && !payload.nextCursor)) {
    throw new ProductCatalogApiError(0);
  }
  return {
    products: payload.products,
    count: payload.count,
    hasMore: payload.hasMore,
    nextCursor: payload.nextCursor,
  };
}

export async function createProduct(body, idempotencyKey) {
  const config = apiConfig();
  requireConfigured(config);
  const payload = await request(config, productPath(config), {
    method: "POST",
    headers: { "Idempotency-Key": idempotencyKey },
    body: JSON.stringify(body),
  });
  return requireProduct(payload, config);
}

export async function getProduct(productId) {
  const config = apiConfig();
  requireConfigured(config);
  const payload = await request(config, productPath(config, productId));
  return requireProduct(payload, config, productId);
}

export async function updateProduct(productId, version, body) {
  const config = apiConfig();
  requireConfigured(config);
  if (version === null || version === undefined || version === "") {
    throw new ProductCatalogApiError(400);
  }
  const payload = await request(config, productPath(config, productId), {
    method: "PUT",
    headers: { "If-Match": String(version) },
    body: JSON.stringify(body),
  });
  return requireProduct(payload, config, productId);
}
