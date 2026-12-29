import { FolderOpen } from "lucide-react";
import { CardHeader } from "./components.jsx";

export default function AssetReadinessCard({ assetMetrics = [], metadataOnly = false, onOpenAssets = () => {} }) {
  return (
    <article className="card small-card">
      <CardHeader
        title={metadataOnly ? "سجلات الأصول" : "جاهزية الأصول"}
        description={metadataOnly ? "بيانات وصفية لا تثبت صلاحية الاستخدام." : "ما يؤثر على قرار استخدام الأصول."}
        icon={FolderOpen}
      />

      <div className="box-grid">
        {assetMetrics.map(([label, value, tone]) => (
          <div key={label} className={`metric-box ${tone}`}>
            <span>{label}</span>
            <strong>{value}</strong>
          </div>
        ))}
      </div>

      <button type="button" className="secondary-button wide" onClick={onOpenAssets}>
        إدارة مكتبة الأصول
      </button>
    </article>
  );
}
