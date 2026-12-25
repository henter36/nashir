export const LEGACY_STORE_PROFILE_FIELDS = ["storeName", "storeUrl", "brandSummary", "targetMarketSummary", "defaultLanguage"];
export const EXPANDED_STORE_PROFILE_FIELDS = [
  "storeType", "activity", "businessCategory", "marketScope", "marketLocation",
  "salesChannels", "primarySalesChannel", "preferredChannels", "targetAudience",
  "audienceLocation", "brandTone", "useWords", "avoidWords", "policyAnswers",
  "deliverySpeed", "returnsPolicy",
];
export const STORE_PROFILE_FIELDS = [...LEGACY_STORE_PROFILE_FIELDS, ...EXPANDED_STORE_PROFILE_FIELDS];

export const SALES_CHANNELS = {
  online_store: "متجر إلكتروني", salla: "سلة", zid: "زد", shopify: "شوبيفاي",
  instagram: "إنستغرام", tiktok: "تيك توك", whatsapp: "واتساب", snapchat: "سناب شات",
  website: "موقع إلكتروني", marketplace: "سوق إلكتروني", physical_pos: "نقطة بيع فعلية", other: "أخرى",
};
export const MARKETING_CHANNELS = {
  ...SALES_CHANNELS,
  x: "إكس", facebook: "فيسبوك", linkedin: "لينكدإن", youtube: "يوتيوب",
  email: "بريد إلكتروني", google_ads: "إعلانات Google", meta_ads: "إعلانات Meta",
};
export const POLICY_QUESTIONS = {
  prohibitedPhrasesExist: "هل توجد عبارات ممنوعة؟",
  prohibitedClaimsExist: "هل توجد ادعاءات لا يجوز استخدامها؟",
  restrictedProductsExist: "هل توجد منتجات مقيدة؟",
  customerImagePolicy: "هل توجد سياسة لاستخدام صور العملاء؟",
  recognizableFacesAllowed: "هل يسمح باستخدام وجوه أشخاص؟",
  culturalOrRegulatorySensitivity: "هل توجد حساسية ثقافية أو تنظيمية؟",
};

const TEXT_FIELDS = [
  ...LEGACY_STORE_PROFILE_FIELDS.slice(1), "storeType", "activity", "businessCategory",
  "marketScope", "marketLocation", "audienceLocation", "useWords", "avoidWords",
  "deliverySpeed", "returnsPolicy",
];
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const textOrNull = (value) => value == null || typeof value === "string";
const knownCode = (options, value) => typeof value === "string" && Object.hasOwn(options, value);
const unique = (values) => new Set(values).size === values.length;

function validArray(value, predicate) {
  return value == null || (Array.isArray(value) && value.every((item) => predicate(item)) && unique(value));
}
function validSalesChannels(value) {
  if (value == null) return true;
  if (!Array.isArray(value)) return false;
  return value.every((entry) => isObject(entry) && knownCode(SALES_CHANNELS, entry.channel) &&
    textOrNull(entry.url) && Object.keys(entry).every((key) => ["channel", "url"].includes(key))) &&
    unique(value.map(({ channel }) => channel));
}
function validAudience(value) {
  return value == null || (isObject(value) && textOrNull(value.ageBand) && textOrNull(value.gender) &&
    validArray(value.purchaseMotives, (item) => typeof item === "string") &&
    Object.keys(value).every((key) => ["ageBand", "gender", "purchaseMotives"].includes(key)));
}
function validPolicies(value) {
  return value == null || (isObject(value) && Object.entries(value).every(([key, answer]) =>
    Object.hasOwn(POLICY_QUESTIONS, key) && ["yes", "no", "needs_review"].includes(answer)));
}
function validPrimary(profile) {
  const codes = (profile.salesChannels ?? []).map(({ channel }) => channel);
  if (codes.length === 1) return profile.primarySalesChannel === codes[0];
  if (profile.primarySalesChannel == null) return true;
  return codes.includes(profile.primarySalesChannel);
}

export function hasExpandedStoreProfile(value) {
  return value != null && EXPANDED_STORE_PROFILE_FIELDS.every((field) => Object.hasOwn(value, field));
}
export function validStoreProfile(value, workspaceId) {
  return isObject(value) && typeof value.id === "string" && value.id.length > 0 &&
    value.workspaceId === workspaceId && typeof value.storeName === "string" && value.storeName.trim().length > 0 &&
    ["active", "inactive"].includes(value.status) &&
    ["createdAt", "updatedAt"].every((field) => typeof value[field] === "string" && Number.isFinite(Date.parse(value[field]))) &&
    TEXT_FIELDS.every((field) => textOrNull(value[field])) && validSalesChannels(value.salesChannels) &&
    validPrimary(value) && validArray(value.preferredChannels, (code) => knownCode(MARKETING_CHANNELS, code)) &&
    validArray(value.brandTone, (item) => typeof item === "string") &&
    validAudience(value.targetAudience) && validPolicies(value.policyAnswers);
}
export function createStoreProfileDraft(value) {
  return Object.fromEntries(STORE_PROFILE_FIELDS.map((field) => [field, value?.[field] ?? (field === "storeName" ? "" : null)]));
}
export function buildStoreProfileRequest(draft, editedFields) {
  const edited = new Set(editedFields);
  const body = { storeName: draft.storeName.trim() };
  for (const field of STORE_PROFILE_FIELDS.slice(1)) {
    if (!edited.has(field)) continue;
    const value = draft[field];
    body[field] = value === "" ? null : value;
  }
  return body;
}
export function selectSalesChannels(current, channels) {
  const codes = (channels ?? []).map(({ channel }) => channel);
  const [only] = codes;
  let primarySalesChannel = null;
  if (codes.length === 1) primarySalesChannel = only;
  else if (codes.includes(current.primarySalesChannel)) primarySalesChannel = current.primarySalesChannel;
  return { salesChannels: channels, primarySalesChannel };
}
export function toggleChoice(current, value) {
  const selected = current ?? [];
  return selected.includes(value) ? selected.filter((item) => item !== value) : [...selected, value];
}
const strategyFields = {
  storeName: "اسم المتجر", storeType: "نوع المتجر", businessCategory: "تصنيف النشاط",
  primarySalesChannel: "قناة البيع الأساسية", audienceLocation: "موقع الجمهور",
  brandTone: "نبرة العلامة", preferredChannels: "قنوات التسويق المفضلة",
  deliverySpeed: "مدة التوصيل", returnsPolicy: "سياسة الإرجاع",
};
const isSpecified = (value) => typeof value === "string" ? Boolean(value.trim()) : Boolean(value?.length);
export function storeProfileStrategyGaps(profile) {
  if (!profile) return ["ملف المتجر غير محفوظ"];
  if (!hasExpandedStoreProfile(profile)) return ["الخادم لا يعرض الحقول الموسعة بعد"];
  const gaps = Object.entries(strategyFields).filter(([field]) => !isSpecified(profile[field])).map(([, label]) => label);
  const audience = profile.targetAudience;
  if (!audience?.ageBand || !audience?.gender || !audience?.purchaseMotives?.length) gaps.push("بيانات الجمهور");
  if (Object.keys(POLICY_QUESTIONS).some((key) => !["yes", "no"].includes(profile.policyAnswers?.[key]))) gaps.push("السياسات التي تحتاج مراجعة");
  return gaps;
}
