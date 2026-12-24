import { Store } from "lucide-react";
import { CardHeader, InfoRow } from "./components.jsx";
import { formatPlanStatus } from "./helpers.js";

export default function OperationalReadinessCard({
  avgReadiness = 0,
  latestStrategicPlan = null,
  products = [],
  productCatalogStatus,
  campaignList = [],
  assets = [],
  unconfirmedAssets = 0,
  onOpenStoreSetup = () => {},
  onOpenDataSources = () => {},
}) {
  const readinessItems = [
    [
      "الخطة الاستراتيجية",
      formatPlanStatus(latestStrategicPlan),
      latestStrategicPlan ? "green" : "amber",
    ],
    [
      "كتالوج المنتجات",
      productCatalogStatus === "loading" ? "جاري التحميل" : productCatalogStatus === "failed" ? "غير متاح" : products.length ? `${products.length} عناصر` : "لا توجد منتجات محفوظة بعد",
      products.length ? "green" : "amber",
    ],
    [
      "الحملات",
      campaignList.length ? `${campaignList.length} حملات` : "لا توجد حملات محفوظة بعد.",
      campaignList.length ? "green" : "amber",
    ],
    [
      "الأصول",
      assets.length ? `${unconfirmedAssets} تحتاج مراجعة` : "لا توجد أصول محفوظة بعد",
      assets.length && !unconfirmedAssets ? "green" : "amber",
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
          <strong>{avgReadiness == null ? "غير محسوبة" : avgReadiness >= 70 ? "جيد، لكن غير مكتمل" : "يحتاج استكمال"}</strong>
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
