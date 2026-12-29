import { Store } from "lucide-react";
import { CardHeader, InfoRow } from "./components.jsx";
import { assetCountLabel } from "../../utils/assetMetadataReadModel.js";
import { formatPlanStatus } from "./helpers.js";

function formatCatalogStatus(status, count) {
  if (status === "loading") return "جاري التحميل";
  if (status === "failed") return "غير متاح";
  return count ? `${count} عناصر` : "لا توجد منتجات محفوظة بعد";
}

function formatReadinessSummary(avgReadiness) {
  if (avgReadiness == null) return "غير محسوبة";
  return avgReadiness >= 70 ? "جيد، لكن غير مكتمل" : "يحتاج استكمال";
}

export default function OperationalReadinessCard({
  avgReadiness = 0,
  latestStrategicPlan = null,
  products = [],
  productCatalogStatus,
  campaignList = [],
  assets = [],
  assetSourceStatus,
  unconfirmedAssets = 0,
  onOpenStoreSetup = () => {},
  onOpenDataSources = () => {},
}) {
  let assetStatus = assets.length ? `${unconfirmedAssets} تحتاج مراجعة` : "لا توجد أصول محفوظة بعد";
  if (assetSourceStatus) {
    assetStatus = assetCountLabel(assetSourceStatus, assets.length);
    if (assetSourceStatus === "ready") assetStatus += " سجل وصفي";
  }
  const readinessItems = [
    [
      "الخطة الاستراتيجية",
      formatPlanStatus(latestStrategicPlan),
      latestStrategicPlan ? "green" : "amber",
    ],
    [
      "كتالوج المنتجات",
      formatCatalogStatus(productCatalogStatus, products.length),
      products.length ? "green" : "amber",
    ],
    [
      "الحملات",
      campaignList.length ? `${campaignList.length} حملات` : "لا توجد حملات محفوظة بعد.",
      campaignList.length ? "green" : "amber",
    ],
    [
      "الأصول",
      assetStatus,
      !assetSourceStatus && assets.length && !unconfirmedAssets ? "green" : "amber",
    ],
  ];

  return (
    <article className="card readiness-card">
      <CardHeader
        title="جاهزية التشغيل"
        description="العناصر التي تغذي الحملات قبل التوليد أو النشر."
        icon={Store}
      />

      <div className="readiness-summary">
        <div className="ring">{avgReadiness == null ? "—" : `${avgReadiness}%`}</div>
        <div>
          <strong>{formatReadinessSummary(avgReadiness)}</strong>
          <span>{avgReadiness == null ? "لا تتوفر بيانات تشغيلية مكتملة من الخادم." : "المنتجات والمصادر جاهزة مبدئيًا، والأصول تحتاج مراجعة حقوق."}</span>
        </div>
      </div>

      <div className="compact-list">
        {readinessItems.map(([label, value, tone]) => (
          <InfoRow key={label} label={label} value={value} tone={tone} />
        ))}
      </div>

      <div className="split-buttons">
        <button type="button" className="secondary-button" onClick={onOpenStoreSetup}>إعداد المتجر</button>
        <button type="button" className="secondary-button" onClick={onOpenDataSources}>مصادر البيانات</button>
      </div>
    </article>
  );
}
