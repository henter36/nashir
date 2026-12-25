function catalogStatusMessage(status, products, error) {
  if (status === "loading") return "جاري تحميل المنتجات من الخادم…";
  if (status === "failed") return error || "تعذر تحميل كتالوج المنتجات.";
  if (products.length) return `كتالوج المنتجات الفعلي: ${products.length} منتج محفوظ في مساحة العمل.`;
  return "كتالوج المنتجات الفعلي فارغ.";
}

export default function ProductCatalogSourceNotice({ source, note }) {
  if (!source.configured) return null;
  const { status, products, error, refresh } = source;
  const message = catalogStatusMessage(status, products, error);
  return (
    <section dir="rtl" style={{ margin: "12px 0", padding: "12px 16px", border: "1px solid #dce2d9", borderRadius: 12, background: "#f7faf6", color: "#293a27", lineHeight: 1.7 }}>
      <output><strong>{message}</strong></output>
      {note && <p style={{ margin: "4px 0" }}>{note}</p>}
      {status === "failed" && <button type="button" onClick={refresh}>إعادة تحميل المنتجات</button>}
    </section>
  );
}
