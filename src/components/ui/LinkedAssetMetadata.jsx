import { linkedMetadata } from "../../utils/assetMetadataReadModel.js";

const rightsLabels = { needs_review: "تحتاج مراجعة", unknown: "غير معروفة", approved: "معتمدة (حالة مسجلة)", rejected: "مرفوضة" };
const typeLabels = { image: "صورة", video: "فيديو", document: "مستند", audio: "صوت", other: "أخرى" };

export default function LinkedAssetMetadata({ source, productId }) {
  if (source.status !== "ready") return null;
  if (!productId) return <p>اختر منتجًا لعرض سجلات أصوله المرتبطة.</p>;
  const linked = linkedMetadata(source.assets, productId);
  if (!linked.length) return <p>لا توجد سجلات أصول مرتبطة بهذا المنتج.</p>;
  return (
    <section aria-label="سجلات الأصول المرتبطة بالمنتج">
      <h3>سجلات الأصول المرتبطة بالمنتج ({linked.length})</h3>
      <ul>
        {linked.map((asset) => (
          <li key={asset.assetId}>{asset.name} · {typeLabels[asset.type]} · الحقوق: {rightsLabels[asset.rightsStatus]}</li>
        ))}
      </ul>
      <p>عرض وصفي فقط؛ لا يمكن اختيار هذه السجلات للاستخدام في الحملة من هنا.</p>
    </section>
  );
}
