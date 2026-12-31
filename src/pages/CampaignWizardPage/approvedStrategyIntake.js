import { channelOptions, goals } from "./constants.js";

// Only exact, existing wizard choices may be populated. Sales destinations,
// deferred channels and free-text audience/goal evidence are not campaign fields.
const CHANNEL_NAMES = {
  instagram: "Instagram", tiktok: "TikTok", snapchat: "Snapchat", x: "X",
  facebook: "Facebook", linkedin: "LinkedIn", youtube: "YouTube",
  whatsapp: "WhatsApp Business", email: "Email", google_ads: "Google Ads", meta_ads: "Meta Ads",
};

export function channelName(code) {
  return Object.hasOwn(CHANNEL_NAMES, code) ? CHANNEL_NAMES[code] : code;
}

export function currentApprovedPlan(response) {
  return response?.projection === "approved" && response.applicability === "current" &&
    response.data?.status === "approved" && !Object.hasOwn(response, "reviewEvidence")
    ? response.data : null;
}

export function canonicalProduct(products, workspaceId, productId) {
  const matches = products.filter(p => p.id === productId && p.productId === productId &&
    p.workspaceId === workspaceId && p.dataSource === "backend" && ["draft", "active"].includes(p.status));
  return matches.length === 1 ? matches[0] : null;
}

function uniqueSuggestion(plan, id) {
  const matches = plan?.campaignSuggestions.filter(s => s.suggestionId === id) ?? [];
  return matches.length === 1 ? matches[0] : null;
}

export function suggestionReference(plan, suggestion) {
  return {
    workspaceId: plan.workspaceId, planId: plan.planId, version: plan.version,
    suggestionId: suggestion.suggestionId,
    fingerprint: JSON.stringify([suggestion.productId, suggestion.channels, suggestion.objective, suggestion.recommendation]),
  };
}

export function matchingSuggestion(plan, reference) {
  if (!plan || !reference || plan.workspaceId !== reference.workspaceId ||
      plan.planId !== reference.planId || plan.version !== reference.version) return null;
  const suggestion = uniqueSuggestion(plan, reference.suggestionId);
  return suggestion && suggestionReference(plan, suggestion).fingerprint === reference.fingerprint ? suggestion : null;
}

function supportedChannels(plan, channels) {
  if (new Set(channels).size !== channels.length) return false;
  return channels.every(code => Object.hasOwn(CHANNEL_NAMES, code) &&
    channelOptions.includes(CHANNEL_NAMES[code]) && !plan.channelStrategy.deferred.includes(code));
}

export function suggestionCandidate(plan, id, catalog) {
  const suggestion = uniqueSuggestion(plan, id);
  if (!suggestion) return { reason: "معرّف التوصية غير متاح أو غير فريد." };
  if (catalog.status !== "ready") return { reason: "لم يتم التحقق من كتالوج المنتجات." };
  const product = suggestion.productId === null ? null : canonicalProduct(catalog.products, plan.workspaceId, suggestion.productId);
  if (suggestion.productId !== null && !product) return { reason: "المنتج المشار إليه غير متاح في الكتالوج الفعلي لهذه المساحة." };
  if (!supportedChannels(plan, suggestion.channels)) return { reason: "تتضمن التوصية قنوات مؤجلة أو غير قابلة للمطابقة مع خيارات المعالج." };

  const patch = {};
  if (product) patch.productId = product.productId;
  if (suggestion.channels.length) patch.channels = suggestion.channels.map(channelName);
  if (goals.includes(suggestion.objective)) patch.goal = suggestion.objective;
  if (!Object.keys(patch).length) return { reason: "لا توجد حقول قابلة للتعبئة المباشرة؛ استخدم الإدخال اليدوي." };
  return { reference: suggestionReference(plan, suggestion), patch };
}

export function activeIntake(response, reference, catalog) {
  const plan = currentApprovedPlan(response);
  if (!matchingSuggestion(plan, reference)) return null;
  const candidate = suggestionCandidate(plan, reference.suggestionId, catalog);
  return candidate.patch ? candidate : null;
}
