import { createHash } from "node:crypto";
import type { components } from "../../../../src/generated/creator-studio-openapi-types/index.js";
import type { StoreProfile } from "../store-profile/store-profile-repository.js";
import type { CandidateProduct } from "./store-strategy-inventory.js";

type Schemas = components["schemas"];
type Channel = Schemas["StoreProfileMarketingChannelCode"];
type Objective = "رفع الوعي" | "زيادة المبيعات";

const organicChannels = new Set<Channel>([
  "instagram",
  "tiktok",
  "snapchat",
  "x",
  "facebook",
  "linkedin",
  "youtube"
]);

const maximumCandidates = 100;

function supportedObjective(goal: string): Objective | null {
  if (goal === "رفع الوعي" || goal === "زيادة المبيعات") return goal;
  return null;
}

function recommendationLimitations(params: {
  eligible: boolean;
  hasProducts: boolean;
  hasChannels: boolean;
  hasSuggestions: boolean;
  objective: Objective | null;
  truncated: boolean;
}): string[] {
  const {
    eligible,
    hasProducts,
    hasChannels,
    hasSuggestions,
    objective,
    truncated
  } = params;
  const limitations = [
    "المرشحون متساوون في أولوية المراجعة؛ لا يوجد ترتيب أداء أو تأكيد للمخزون الفعلي أو اتصال القنوات."
  ];
  if (!eligible)
    limitations.push(
      "لا ترشيحات قبل اكتمال البيانات وتصريح المتجر بعدم وجود منتجات مقيدة أو حساسية تنظيمية أو ثقافية."
    );
  else if (!hasProducts)
    limitations.push("لا يوجد منتج نشط بوصف مسجل ومخزون معلن متاح.");
  if (eligible && truncated)
    limitations.push(
      "اقتصر الاختيار على أول 100 مرشح بترتيب المعرف الثابت؛ لا يعني ذلك تفوقها على بقية الكتالوج."
    );
  if (hasProducts && !hasChannels)
    limitations.push(
      "لا توجد قناة تسويق عضوية معلنة ضمن القنوات المدعومة بالترشيح الداخلي."
    );
  if (hasProducts && !objective)
    limitations.push(
      "الهدف المعلن غير مطابق لهدف حملة مدعوم؛ لا يُحوّل النص الحر إلى اقتراح تلقائي."
    );
  if (
    hasProducts &&
    hasChannels &&
    objective === "زيادة المبيعات" &&
    !hasSuggestions
  )
    limitations.push(
      "لا توجد ضمن المرشحين منتجات بسعر موجب مسجل لهدف المبيعات."
    );
  return limitations;
}

// These are review candidates, not predictions, live stock confirmation,
// channel/asset eligibility, content authorization or spending commitments.
export function deriveRecommendations(params: {
  planId: string;
  complete: boolean;
  profile: StoreProfile;
  candidateProducts: CandidateProduct[];
  businessGoal: string;
}) {
  const { planId, complete, profile, candidateProducts, businessGoal } = params;
  const declared = [...new Set(profile.preferredChannels ?? [])];
  const policiesClear =
    profile.policyAnswers?.restrictedProductsExist === "no" &&
    profile.policyAnswers?.culturalOrRegulatorySensitivity === "no";
  const eligible = complete && policiesClear;
  const selected = eligible
    ? candidateProducts.slice(0, maximumCandidates)
    : [];
  const objective = supportedObjective(businessGoal);
  const secondary = selected.length
    ? declared.filter((channel) => organicChannels.has(channel))
    : [];
  const channelStrategy: Schemas["StoreStrategyChannelPlan"] = {
    primary: [],
    secondary,
    deferred: declared.filter((channel) => !secondary.includes(channel))
  };
  const productPriorities: Schemas["StoreStrategyProductPriority"][] =
    selected.map(({ productId }) => ({
      productId,
      reason:
        "نشط وله وصف مسجل وحالة مخزون معلنة متاحة؛ مرشح للمراجعة الداخلية دون إثبات الجاهزية أو الأداء."
    }));
  const campaignSuggestions: Schemas["StoreStrategyCampaignSuggestion"][] =
    objective && secondary.length
      ? selected
          .filter(
            (product) =>
              objective !== "زيادة المبيعات" || product.hasPositivePrice
          )
          .map(({ productId }) => ({
            suggestionId: createHash("sha256")
              .update(JSON.stringify([planId, productId, objective, secondary]))
              .digest("hex"),
            productId,
            objective,
            channels: secondary,
            recommendation:
              "اقتراح داخلي مشروط بمراجعة ملاءمة المنتج والهدف والقنوات المعلنة؛ لا اعتماد للمحتوى أو الأصول أو النشر أو الإنفاق."
          }))
      : [];
  const truncated = eligible && candidateProducts.length > maximumCandidates;
  const limitations = recommendationLimitations({
    eligible,
    hasProducts: selected.length > 0,
    hasChannels: secondary.length > 0,
    hasSuggestions: campaignSuggestions.length > 0,
    objective,
    truncated
  });
  return {
    productPriorities,
    channelStrategy,
    campaignSuggestions,
    limitations,
    evidence: {
      ruleVersion: "internal-candidates-v1" as const,
      policiesClear,
      objective,
      selectedProducts: selected,
      truncated
    }
  };
}
