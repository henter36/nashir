import { canonicalProduct, channelName, currentApprovedPlan, suggestionCandidate } from "./approvedStrategyIntake.js";

const STATUS = {
  loading: "جاري التحقق من آخر خطة معتمدة…",
  absent: "لا توجد خطة معتمدة متاحة ضمن صلاحياتك.",
  denied: "لا تملك صلاحية قراءة الخطة المعتمدة.",
  failed: "تعذر التحقق من الخطة المعتمدة.",
  stale: "تغيرت مصادر الخطة؛ لا يمكن استخدام توصياتها.",
  unverified: "لم يتحقق الخادم من صلاحية الخطة؛ لا يمكن استخدام توصياتها.",
};

function List({ title, rows }) {
  return <div><strong>{title}</strong>{rows.length > 0 ? <ul>{[...new Set(rows)].map(r => <li key={r}>{r}</li>)}</ul> : <p>لا توجد توصيات.</p>}</div>;
}

function Suggestion({ plan, suggestion, catalog, adopt }) {
  const candidate = suggestionCandidate(plan, suggestion.suggestionId, catalog);
  const product = canonicalProduct(catalog.products, plan.workspaceId, suggestion.productId);
  return <div className="starter-list-card">
    <h4>{suggestion.objective}</h4>
    <p>{suggestion.recommendation}</p>
    <p>المنتج: {suggestion.productId === null ? "على مستوى المتجر — اختر المنتج يدويًا" : product?.name ?? "غير متاح في الكتالوج"}</p>
    <p>القنوات: {suggestion.channels.map(channelName).join("، ") || "غير محددة"}</p>
    {candidate.reason ? <p>{candidate.reason}</p> : <>
      {!candidate.patch.goal && <p>الهدف توصية نصية؛ اختر هدف الحملة يدويًا.</p>}
      <button type="button" className="button secondary" onClick={() => adopt(candidate.reference)}>استخدام التوصية في المدخلات</button>
    </>}
  </div>;
}

export default function ApprovedStrategyIntake({ strategy, catalog }) {
  const plan = currentApprovedPlan(strategy.value);
  const priorities = plan?.productPriorities.flatMap(priority => {
    const product = canonicalProduct(catalog.products, plan.workspaceId, priority.productId);
    return product ? [product.name + " — " + priority.reason] : [];
  }) ?? [];
  const channelRows = plan ? [...plan.channelStrategy.primary.map(code => "أساسية: " + channelName(code)),
    ...plan.channelStrategy.secondary.map(code => "ثانوية: " + channelName(code))] : [];
  // A duplicate id cannot be adopted or rendered as if it were unambiguous.
  const suggestions = plan?.campaignSuggestions.filter((s, i, all) => all.findIndex(x => x.suggestionId === s.suggestionId) === i) ?? [];
  return <section className="store-plan-suggestions" aria-label="الخطة الاستراتيجية المعتمدة">
    <div className="suggestion-head"><div><h3>الخطة الاستراتيجية المعتمدة</h3>
      <p>تعبئة اختيارية من التوصيات الفعلية فقط؛ لا تعني اعتماد محتوى أو ربط قنوات أو تفويض إنفاق.</p></div>
      <button type="button" className="button secondary compact" onClick={() => strategy.refresh()} disabled={strategy.status === "loading"}>تحديث الخطة المعتمدة</button>
    </div>
    {!plan ? <p role="status">{STATUS[strategy.status] ?? "لا تتوفر توصيات قابلة للاستخدام."} يمكنك المتابعة يدويًا.</p> : <>
      <p>الإصدار {plan.version} — سارية وقت التحقق: {new Date(strategy.checkedAt).toLocaleString("ar-SA", { calendar: "gregory" })}</p>
      <List title="إرشادات الجمهور (لا تُستنتج منها الأعمار أو الجنس)" rows={plan.audienceStrategy}/>
      <List title="أولويات المنتجات المطابقة للكتالوج" rows={priorities}/>
      {priorities.length < plan.productPriorities.length && <p>بعض المنتجات المقترحة لم تُطابق الكتالوج الحالي؛ لن تُستخدم.</p>}
      <List title="القنوات المقترحة" rows={channelRows}/>
      <List title="قنوات مؤجلة (لا تُعبّأ)" rows={plan.channelStrategy.deferred.map(channelName)}/>
      <List title="فجوات الأصول" rows={plan.assetGaps}/>
      <h4>اقتراحات الحملات</h4>
      {suggestions.length ? suggestions.map(suggestion => <Suggestion key={suggestion.suggestionId} plan={plan} suggestion={suggestion} catalog={catalog} adopt={reference => strategy.adopt(reference, catalog.refresh)}/>) :
        <p>لا توجد اقتراحات حملات صادرة في هذا الإصدار. أكمل المدخلات يدويًا.</p>}
    </>}
  </section>;
}

export function StrategyIntakeStatus({ strategy, intake }) {
  let message = strategy.notice;
  if (strategy.checkingSelection && strategy.status === "loading") message = "جاري التحقق من صلاحية التوصية؛ القيم اليدوية باقية.";
  if (strategy.selection && !intake) message = "تعذر مطابقة التوصية مع الكتالوج الحالي؛ القيم اليدوية باقية.";
  if (!intake && !message) return null;
  return <section className="store-plan-suggestions" aria-label="حالة تعبئة الخطة">
    {intake ? <><p role="status">تعبئة مؤقتة من الإصدار {intake.reference.version} — لا يتم حفظ حملة في هذه المرحلة.</p>
      <small>تعديل المنتج أو الهدف أو القنوات يفصل التوصية ويُبقي القيم اليدوية السابقة للحقول الأخرى.</small>
      <button type="button" className="button secondary compact" onClick={strategy.detach}>العودة للمدخلات اليدوية</button>
    </> : <p role="status">{message}</p>}
  </section>;
}
