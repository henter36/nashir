import type { components } from "../../../../src/generated/creator-studio-openapi-types/index.js";
import type { AssetEvidence } from "../assets/asset-evidence.js";
import type { StoreProfile } from "../store-profile/store-profile-repository.js";
import type { StoreStrategicPlanInput } from "./store-strategy-input.js";
import type {
  CandidateProduct,
  InventoryRevisions
} from "./store-strategy-inventory.js";
import { deriveRecommendations } from "./store-strategy-recommendations.js";

type Schemas = components["schemas"];
export type DraftResponse = Schemas["StoreStrategicPlanDraftResponse"];
type MissingInput = Schemas["StoreStrategyMissingInputCode"];
type SourceCode = Schemas["StoreStrategySourceCode"];
type SourceSummary = Schemas["StoreStrategySourceSummary"];

export interface ProductEvidence {
  total: number;
  active: number;
  activeWithDescription: number;
  activeWithMediaReference: number;
  activeCategories: number;
  latestUpdate: string | null;
}

export interface DraftEvidence {
  datedInputs: StoreStrategicPlanInput;
  recordedAt: string;
  source: "merchant_declared";
  missingRequiredInputs: MissingInput[];
  // Only normalized facts actually used by this bounded internal strategy. Never
  // copy arbitrary profile/product text, URLs, prices or provider payloads.
  profileSnapshot: {
    id: string;
    revision: string;
    missingRequiredInputs: MissingInput[];
    declaredMarketingChannels: Schemas["StoreProfileMarketingChannelCode"][];
  };
  productSummary: ProductEvidence;
  assetSummary?: AssetEvidence;
  recommendationEvidence?: ReturnType<typeof deriveRecommendations>["evidence"];
  // Optional only for historical versions captured before the revision proof.
  inventoryRevisions?: InventoryRevisions;
}

const policyKeys = [
  "prohibitedPhrasesExist",
  "prohibitedClaimsExist",
  "restrictedProductsExist",
  "customerImagePolicy",
  "recognizableFacesAllowed",
  "culturalOrRegulatorySensitivity"
] as const;

function present(value: string | null | undefined): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

export function missingProfileInputs(profile: StoreProfile): MissingInput[] {
  const required: [MissingInput, boolean][] = [
    ["storeName", present(profile.storeName)],
    ["businessCategory", present(profile.businessCategory)],
    ["storeType", present(profile.storeType)],
    ["salesChannels", Boolean(profile.salesChannels?.length)],
    ["primarySalesChannel", Boolean(profile.primarySalesChannel)],
    [
      "targetAudience",
      Boolean(
        present(profile.targetAudience?.ageBand) &&
        present(profile.targetAudience?.gender) &&
        profile.targetAudience?.purchaseMotives?.length
      )
    ],
    ["audienceLocation", present(profile.audienceLocation)],
    ["brandTone", Boolean(profile.brandTone?.length)],
    ["preferredChannels", Boolean(profile.preferredChannels?.length)],
    ["deliverySpeed", present(profile.deliverySpeed)],
    ["returnsPolicy", present(profile.returnsPolicy)],
    [
      "policies",
      policyKeys.every((key) => {
        const answer = profile.policyAnswers?.[key];
        return answer === "yes" || answer === "no";
      })
    ]
  ];
  return required.filter(([, supplied]) => !supplied).map(([key]) => key);
}

function unavailable(source: SourceCode): SourceSummary {
  return {
    source,
    status: "unavailable",
    asOf: null,
    provenance: "unavailable"
  };
}

function sourceSummary(
  source: SourceCode,
  asOf: string,
  status: "available" | "partial",
  provenance: "merchant_declared" | "canonical_service"
): SourceSummary {
  return { source, asOf, status, provenance };
}

export function constructDraft(params: {
  planId: string;
  version: number;
  actorId: string;
  profile: StoreProfile;
  profileRevision: string;
  products: ProductEvidence;
  candidateProducts: CandidateProduct[];
  assets: AssetEvidence;
  inventoryRevisions: InventoryRevisions;
  datedInputs: StoreStrategicPlanInput;
  recordedAt: string;
}): { response: DraftResponse; evidence: DraftEvidence } {
  const {
    profile,
    products,
    assets,
    inventoryRevisions,
    datedInputs,
    recordedAt
  } = params;
  const profileGaps = missingProfileInputs(profile);
  const recommendations = deriveRecommendations({
    planId: params.planId,
    complete: profileGaps.length === 0,
    profile,
    candidateProducts: params.candidateProducts,
    businessGoal: datedInputs.businessGoal
  });
  // The scoped SQL aggregate is a complete inventory, even when empty.
  // Availability is not asset-use eligibility: metadata never proves rights.
  // An unavailable query fails before construction; never synthesize zero.
  const missingRequiredInputs: MissingInput[] = [...profileGaps];
  const declaredMarketingChannels = profile.preferredChannels ?? [];
  const sourceInputsSummary: SourceSummary[] = [
    sourceSummary(
      "store_profile",
      profile.updatedAt,
      profileGaps.length ? "partial" : "available",
      "merchant_declared"
    ),
    sourceSummary(
      "product_catalog",
      recordedAt,
      "available",
      "canonical_service"
    ),
    sourceSummary(
      "asset_library",
      recordedAt,
      "available",
      "canonical_service"
    ),
    unavailable("channel_readiness"),
    sourceSummary(
      "policies",
      profile.updatedAt,
      profileGaps.includes("policies") ||
        profileGaps.includes("deliverySpeed") ||
        profileGaps.includes("returnsPolicy")
        ? "partial"
        : "available",
      "merchant_declared"
    ),
    unavailable("social_intelligence"),
    unavailable("analytics"),
    sourceSummary(
      "dated_strategy_inputs",
      `${datedInputs.asOf}T00:00:00.000Z`,
      datedInputs.averageOrderValue === null ||
        datedInputs.currentConversionRate === null
        ? "partial"
        : "available",
      "merchant_declared"
    )
  ];
  const limits = [
    "هذه مسودة داخلية مبنية على قواعد وبيانات متاحة، وليست خطة معتمدة أو توليدًا من مزود ذكاء اصطناعي.",
    "بيانات مكتبة الأصول وصفية فقط؛ لا تثبت صلاحية الملفات أو حقوق الاستخدام أو الجاهزية.",
    "اتصال القنوات والتحليلات والإشارات الاجتماعية غير متحقق منها.",
    ...recommendations.limitations
  ];
  if (datedInputs.averageOrderValue === null)
    limits.push("متوسط قيمة الطلب غير معلوم.");
  if (datedInputs.currentConversionRate === null)
    limits.push("معدل التحويل غير معلوم.");
  const evidence: DraftEvidence = {
    datedInputs,
    recordedAt,
    source: "merchant_declared",
    missingRequiredInputs,
    profileSnapshot: {
      id: profile.id,
      revision: params.profileRevision,
      missingRequiredInputs: profileGaps,
      declaredMarketingChannels
    },
    productSummary: products,
    assetSummary: assets,
    recommendationEvidence: recommendations.evidence,
    inventoryRevisions
  };
  const response: DraftResponse = {
    projection: "review",
    applicability: "unverified",
    data: {
      planId: params.planId,
      workspaceId: profile.workspaceId,
      storeProfileId: profile.id,
      version: params.version,
      status: "draft",
      diagnosis: {
        readinessStage: profileGaps.length
          ? "مسودة غير مكتملة المصادر المطلوبة"
          : "مسودة مكتملة المصادر المطلوبة؛ تحتاج مراجعة بشرية",
        identityStrength:
          profileGaps.includes("storeName") ||
          profileGaps.includes("businessCategory") ||
          profileGaps.includes("storeType") ||
          profileGaps.includes("brandTone")
            ? "تحتاج بيانات الهوية إلى استكمال"
            : "حقول الهوية الأساسية معلنة",
        productClarity: `الكتالوج الفعلي: ${products.total} سجلًا، منها ${products.active} نشطًا؛ ${products.activeWithDescription} نشطًا له وصف.`,
        assetReadiness: `مكتبة الأصول الفعلية: ${assets.total} سجلًا، منها ${assets.active} نشطًا؛ الحقوق غير معتمدة.`,
        channelReadiness: null,
        riskLevel: null
      },
      audienceStrategy: [
        profileGaps.includes("targetAudience") ||
        profileGaps.includes("audienceLocation")
          ? "استكمل بيانات الجمهور وموقعه قبل تحديد التوصيات."
          : "راجع الجمهور المعلن مع أدلة أداء فعلية قبل التوسع."
      ],
      productPriorities: recommendations.productPriorities,
      channelStrategy: recommendations.channelStrategy,
      messagingStrategy: [
        "راجع الكلمات والادعاءات والسياسات المعلنة قبل التوصية بمحتوى."
      ],
      assetGaps: [
        assets.total === 0
          ? "لا توجد سجلات أصول في المكتبة."
          : "سجلات الأصول وصفية ولم تتحقق صلاحية ملفاتها.",
        ...(assets.total > 0 && assets.active === 0
          ? ["لا توجد أصول نشطة في الحصر الحالي."]
          : []),
        "حقوق الاستخدام غير مراجعة؛ لا تستخدم الأصول قبل التحقق."
      ],
      campaignSuggestions: recommendations.campaignSuggestions,
      thirtySixtyNinetyPlan: {
        days30: [
          profileGaps.length
            ? "استكمل البيانات المطلوبة للمراجعة."
            : "راجع الخطة الداخلية بشريًا.",
          "عالج فجوات الأصول وتحقق من الحقوق والقنوات قبل أي استخدام."
        ],
        days60: [],
        days90: []
      },
      risks: [
        "قد تقود المعلومات الناقصة إلى توصيات غير مناسبة إذا تم استخدامها قبل المراجعة."
      ],
      limitations: limits,
      nextAction: profileGaps.length
        ? "استكمل بيانات إعداد المتجر والسياسات المطلوبة."
        : "راجع الخطة الداخلية؛ يبقى استخدام الأصول محظورًا قبل التحقق من حقوقها.",
      confidenceScores: [{ section: "diagnosis", score: null, basis: null }],
      sourceInputsSummary,
      generatedAt: recordedAt,
      approvedAt: null
    },
    reviewEvidence: {
      datedInputs,
      recordedAt,
      source: "merchant_declared",
      missingRequiredInputs,
      createdBy: params.actorId,
      approvedBy: null,
      selfApproved: null
    }
  };
  return { response, evidence };
}
