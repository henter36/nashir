export default function ProductCatalogSourceNotice({ source, note }) {
  if (!source.configured) return null;
  const { status, products, error, refresh } = source;
  const message = status === "loading"
    ? "جاري تحميل المنتجات من الخادم…"
    : status === "failed"
      ? error || "تعذر تحميل كتالوج المنتجات."
      : products.length
        ? `كتالوج المنتجات الفعلي: ${products.length} منتج محفوظ في مساحة العمل.`
        : "كتالوج المنتجات الفعلي فارغ.";
  return (
    <section dir="rtl" role="status" style={{ margin: "12px 0", padding: "12px 16px", border: "1px solid #dce2d9", borderRadius: 12, background: "#f7faf6", color: "#293a27", lineHeight: 1.7 }}>
      <strong>{message}</strong>
      {note && <p style={{ margin: "4px 0" }}>{note}</p>}
      {status === "failed" && <button type="button" onClick={refresh}>إعادة تحميل المنتجات</button>}
    </section>
  );
}
