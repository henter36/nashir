export default function AssetMetadataSourceNotice({ source }) {
  if (!source.configured) return null;
  const { status, assets, error, refresh } = source;
  let message = "جاري تحميل سجلات الأصول من الخادم…";
  if (status === "failed") message = error || "تعذر تحميل مكتبة الأصول.";
  else if (status === "ready") message = assets.length
    ? `مكتبة الأصول الفعلية: ${assets.length} سجل وصفي.`
    : "مكتبة الأصول الفعلية فارغة.";
  return (
    <section dir="rtl" style={{ margin: "12px 0", padding: "12px 16px", border: "1px solid #dce2d9", borderRadius: 12, background: "#f7faf6", color: "#293a27", lineHeight: 1.7 }}>
      <output><strong>{message}</strong></output>
      <p style={{ margin: "4px 0" }}>هذه سجلات وصفية فقط؛ لا تثبت توفر الملفات أو صلاحية استخدامها في الحملات.</p>
      {status === "failed" && <button type="button" onClick={refresh}>إعادة تحميل الأصول</button>}
    </section>
  );
}
