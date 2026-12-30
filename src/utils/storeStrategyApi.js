import { getProductCatalogApiConfig } from "./productCatalogApi.js";

export const SOURCE_LABELS = {
  store_profile: "ملف المتجر", product_catalog: "المنتجات", asset_library: "الأصول",
  channel_readiness: "جاهزية القنوات", policies: "السياسات", social_intelligence: "رصد التواصل",
  analytics: "التحليلات", dated_strategy_inputs: "مدخلات الخطة",
};
export const MISSING_LABELS = {
  storeName: "اسم المتجر", businessCategory: "تصنيف النشاط", storeType: "نوع المتجر",
  salesChannels: "قنوات البيع", primarySalesChannel: "قناة البيع الأساسية",
  targetAudience: "الجمهور", audienceLocation: "موقع الجمهور", brandTone: "نبرة العلامة",
  preferredChannels: "قنوات التسويق المفضلة", product_catalog: "كتالوج المنتجات",
  asset_library: "مكتبة الأصول", policies: "السياسات", deliverySpeed: "مدة التوصيل", returnsPolicy: "سياسة الإرجاع",
};
const DIAGNOSIS = ["readinessStage", "identityStrength", "productClarity", "assetReadiness", "channelReadiness", "riskLevel"];
const LISTS = ["audienceStrategy", "messagingStrategy", "assetGaps", "risks", "limitations"];
const CHANNELS = ["primary", "secondary", "deferred"];
const PERIODS = ["days30", "days60", "days90"];
const object = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const string = v => typeof v === "string" && v.length > 0;
const nullable = v => v === null || string(v);
const dateTime = v => string(v) && Number.isFinite(Date.parse(v));
const strings = v => Array.isArray(v) && v.every(string);
const rows = (v, check) => Array.isArray(v) && v.every(item => check(item));
const keysOnly = (v, keys) => object(v) && Object.keys(v).every(k => keys.includes(k));
const currency = v => typeof v === "string" && Intl.supportedValuesOf("currency").includes(v);
function range(v, min, max, money = false) {
  return keysOnly(v, money ? ["lower", "upper", "currency"] : ["lower", "upper"]) &&
    Number.isFinite(v.lower) && Number.isFinite(v.upper) && v.lower >= min && v.lower <= v.upper &&
    v.upper <= max && (!money || currency(v.currency));
}
export function validDatedInputs(v, now = new Date()) {
  if (!keysOnly(v, ["asOf", "businessGoal", "monthlyMarketingBudget", "averageOrderValue", "currentConversionRate", "grossMargin"])) return false;
  const date = new Date(v.asOf + "T00:00:00.000Z");
  return typeof v.asOf === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v.asOf) &&
    Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === v.asOf &&
    v.asOf <= now.toISOString().slice(0, 10) && typeof v.businessGoal === "string" &&
    v.businessGoal.trim().length > 0 && v.businessGoal.length <= 1000 && !v.businessGoal.includes("\0") &&
    range(v.monthlyMarketingBudget, 0, Infinity, true) &&
    (v.averageOrderValue === null || range(v.averageOrderValue, 0, Infinity, true)) &&
    (v.currentConversionRate === null || range(v.currentConversionRate, 0, 100)) &&
    (v.grossMargin === undefined || v.grossMargin === null || range(v.grossMargin, -Infinity, 100));
}
function validSources(v) {
  return rows(v, s => keysOnly(s, ["source", "status", "asOf", "provenance"]) &&
    Object.hasOwn(SOURCE_LABELS, s.source) &&
    (s.status === "unavailable" ? s.asOf === null && s.provenance === "unavailable" :
      ["available", "partial", "stale"].includes(s.status) && dateTime(s.asOf) &&
      ["merchant_declared", "canonical_service", "derived", "assumption"].includes(s.provenance))) &&
    v.length === 8 && new Set(v.map(s => s.source)).size === 8;
}
function validApprovalDate(v) {
  if (v.status === "approved") return dateTime(v.approvedAt);
  if (v.status === "archived") return v.approvedAt === null || dateTime(v.approvedAt);
  return v.approvedAt === null;
}
function validPlan(v, workspaceId, planId) {
  return keysOnly(v, ["planId", "workspaceId", "storeProfileId", "version", "status", "diagnosis", ...LISTS,
    "productPriorities", "channelStrategy", "campaignSuggestions", "thirtySixtyNinetyPlan",
    "nextAction", "confidenceScores", "sourceInputsSummary", "generatedAt", "approvedAt"]) &&
    string(v.planId) && (!planId || v.planId === planId) && v.workspaceId === workspaceId && string(v.storeProfileId) &&
    Number.isSafeInteger(v.version) && v.version > 0 && ["draft", "ready_for_review", "approved", "archived"].includes(v.status) &&
    dateTime(v.generatedAt) && validApprovalDate(v) &&
    keysOnly(v.diagnosis, DIAGNOSIS) && DIAGNOSIS.every(k => nullable(v.diagnosis[k])) &&
    LISTS.every(k => strings(v[k])) &&
    rows(v.productPriorities, p => keysOnly(p, ["productId", "reason"]) && string(p.productId) && string(p.reason)) &&
    keysOnly(v.channelStrategy, CHANNELS) && CHANNELS.every(k => strings(v.channelStrategy[k])) &&
    rows(v.campaignSuggestions, p => keysOnly(p, ["suggestionId", "productId", "channels", "objective", "recommendation"]) &&
      string(p.suggestionId) && nullable(p.productId) && strings(p.channels) && string(p.objective) && string(p.recommendation)) &&
    keysOnly(v.thirtySixtyNinetyPlan, PERIODS) && PERIODS.every(k => strings(v.thirtySixtyNinetyPlan[k])) &&
    nullable(v.nextAction) && rows(v.confidenceScores, s => keysOnly(s, ["section", "score", "basis"]) &&
      string(s.section) && nullable(s.basis) && (s.score === null || (Number.isFinite(s.score) && s.score >= 0 && s.score <= 100 && string(s.basis)))) &&
    validSources(v.sourceInputsSummary);
}
export function validStrategyResponse(v, workspaceId, projection, planId) {
  if (!["approved", "review"].includes(projection) || !keysOnly(v, projection === "review" ?
    ["projection", "applicability", "data", "reviewEvidence"] : ["projection", "applicability", "data"]) ||
    v.projection !== projection || !["current", "stale", "unverified"].includes(v.applicability) ||
    !validPlan(v.data, workspaceId, planId)) return false;
  if (projection === "approved") return v.data.status === "approved";
  const e = v.reviewEvidence;
  return keysOnly(e, ["datedInputs", "recordedAt", "source", "missingRequiredInputs", "createdBy", "approvedBy", "selfApproved"]) &&
    validDatedInputs(e.datedInputs) && dateTime(e.recordedAt) && e.source === "merchant_declared" &&
    strings(e.missingRequiredInputs) && e.missingRequiredInputs.every(k => Object.hasOwn(MISSING_LABELS, k)) &&
    string(e.createdBy) && (v.data.status === "approved" ?
      string(e.approvedBy) && typeof e.selfApproved === "boolean" && e.selfApproved === (e.approvedBy === e.createdBy) :
      e.approvedBy === null && e.selfApproved === null);
}
const messages = {
  401: "يلزم تسجيل الدخول مجددًا.", 403: "لا تملك الصلاحية المطلوبة لهذه العملية.",
  404: "لا توجد خطة متاحة ضمن صلاحياتك.", 409: "رفض الخادم الانتقال. راجع الإصدار والأدلة وصلاحية الاعتماد.",
  400: "تعذر قبول الطلب. راجع المدخلات.", 422: "تعذر قبول الطلب. راجع المدخلات.",
};
export class StoreStrategyApiError extends Error {
  constructor(status = 0) {
    super(messages[status] ?? "تعذر التحقق من استجابة خدمة الخطة الاستراتيجية.");
    this.status = status;
    this.ambiguous = ![400, 401, 403, 404, 409, 422].includes(status);
  }
}
export function makeStoreStrategyApi(config, fetcher = fetch) {
  const base = config.baseUrl + "/workspaces/" + encodeURIComponent(config.workspaceId) + "/store-strategic-plans";
  async function request(suffix, projection, planId, body, key) {
    if (!config.configured) throw new StoreStrategyApiError();
    const headers = { Accept: "application/json" };
    if (config.accessToken) headers.Authorization = "Bearer " + config.accessToken;
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
      headers["Idempotency-Key"] = key;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    try {
      const r = await fetcher(base + suffix, { method: body === undefined ? "GET" : "POST", headers,
        body: body === undefined ? undefined : JSON.stringify(body), cache: "no-store", signal: controller.signal });
      if (!r.ok) throw new StoreStrategyApiError(r.status);
      const response = await r.json();
      if (!validStrategyResponse(response, config.workspaceId, projection, planId)) throw new StoreStrategyApiError();
      return response;
    } catch (e) {
      throw e instanceof StoreStrategyApiError ? e : new StoreStrategyApiError();
    } finally { clearTimeout(timer); }
  }
  return {
    read(projection, planId) {
      if (!["approved", "review"].includes(projection)) throw new StoreStrategyApiError(422);
      return request("/" + (planId ? encodeURIComponent(planId) : "latest") + "?projection=" + projection, projection, planId);
    },
    async create(body, key) {
      if (!validDatedInputs(body) || !string(key)) throw new StoreStrategyApiError(422);
      const response = await request("", "review", undefined, body, key);
      if (response.data.status !== "draft") throw new StoreStrategyApiError();
      return response;
    },
    async transition(action, planId, version, key) {
      if (!["review", "approve"].includes(action) || !string(planId) || !Number.isSafeInteger(version) || version <= 0 || !string(key)) throw new StoreStrategyApiError(422);
      const response = await request("/" + encodeURIComponent(planId) + "/" + action, "review", planId, { version }, key);
      const expected = action === "review" ? "ready_for_review" : "approved";
      if (response.data.version !== version || response.data.status !== expected) throw new StoreStrategyApiError();
      return response;
    },
  };
}
export const getStoreStrategyApi = () => makeStoreStrategyApi(getProductCatalogApiConfig());
