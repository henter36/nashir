import { useCallback, useEffect, useRef, useState } from "react";
import { createIdempotencyKey } from "../../utils/productCatalogApi.js";
import { getStoreStrategyApi, MISSING_LABELS, SOURCE_LABELS, validDatedInputs } from "../../utils/storeStrategyApi.js";

const STATUS = { draft: "مسودة", ready_for_review: "بانتظار الاعتماد", approved: "معتمدة", archived: "مؤرشفة" };
const APPLICABILITY = { current: "سارية وفق الأدلة الحالية", stale: "الأدلة تغيرت — غير سارية", unverified: "الصلاحية غير متحققة" };
const SOURCE_STATUS = { available: "متاح", partial: "جزئي", stale: "قديم", unavailable: "غير متاح" };
const PROVENANCE = { merchant_declared: "إفادة التاجر", canonical_service: "خدمة النظام", derived: "مشتق", assumption: "افتراض", unavailable: "غير متاح" };
const DIAGNOSIS = { readinessStage: "مرحلة الجاهزية", identityStrength: "الهوية", productClarity: "وضوح المنتجات", assetReadiness: "الأصول", channelReadiness: "القنوات", riskLevel: "المخاطر" };
const CHANNEL = { instagram: "إنستغرام", tiktok: "تيك توك", snapchat: "سناب شات", facebook: "فيسبوك", x: "إكس", google_ads: "Google Ads", youtube: "يوتيوب", email: "البريد الإلكتروني", whatsapp: "واتساب" };
const channelList = values => values.map(v => CHANNEL[v] ?? v).join("، ") || "غير محدد";
const date = value => value ? new Date(value).toLocaleString("ar-SA", { calendar: "gregory" }) : "—";
const rangeText = value => value == null ? "غير معلوم" : `${value.lower} – ${value.upper} ${value.currency ?? "%"}`;
const empty = { state: "loading", value: null };
const initial = () => ({ asOf: "", businessGoal: "", budgetLower: "", budgetUpper: "", budgetCurrency: "SAR",
  aovLower: "", aovUpper: "", aovCurrency: "SAR", aovUnknown: false, conversionLower: "", conversionUpper: "", conversionUnknown: false,
  marginMode: "unspecified", marginLower: "", marginUpper: "" });
function range(form, prefix, money) {
  const read = v => v.trim() === "" ? Number.NaN : Number(v);
  return { lower: read(form[prefix + "Lower"]), upper: read(form[prefix + "Upper"]), ...(money ? { currency: form[prefix + "Currency"].trim().toUpperCase() } : {}) };
}
function bodyFrom(form) {
  return {
    asOf: form.asOf, businessGoal: form.businessGoal.trim(), monthlyMarketingBudget: range(form, "budget", true),
    averageOrderValue: form.aovUnknown ? null : range(form, "aov", true),
    currentConversionRate: form.conversionUnknown ? null : range(form, "conversion", false),
    ...(form.marginMode === "unspecified" ? {} : { grossMargin: form.marginMode === "unknown" ? null : range(form, "margin", false) }),
  };
}
function RangeFields({ form, update, prefix, label, money, negative, disabled }) {
  return <fieldset className="live-store-choices" disabled={disabled}><legend>{label}</legend><div className="live-store-fields">
    {["Lower", "Upper"].map((end, i) => <label key={end}>{label} — {i ? "الحد الأعلى" : "الحد الأدنى"}<input type="number" step="any" min={negative ? undefined : 0} max={money ? undefined : 100} required value={form[prefix + end]} onChange={e => update(prefix + end, e.target.value)}/></label>)}
    {money && <label>{label} — العملة<input required maxLength={3} value={form[prefix + "Currency"]} onChange={e => update(prefix + "Currency", e.target.value)}/></label>}
  </div></fieldset>;
}
function DatedInputsForm({ form, setForm, disabled, submit }) {
  const update = (k, v) => setForm(current => ({ ...current, [k]: v }));
  const fields = (prefix, label, money, negative = false) => <RangeFields form={form} update={update} prefix={prefix} label={label} money={money} negative={negative}/>;
  return <form onSubmit={submit}>
    <fieldset className="live-store-editor" disabled={disabled}>
      <div className="live-store-fields">
        <label>تاريخ المدخلات<input type="date" required max={new Date().toISOString().slice(0, 10)} value={form.asOf} onChange={e => update("asOf", e.target.value)}/></label>
        <label>الهدف التجاري<textarea required maxLength={1000} value={form.businessGoal} onChange={e => update("businessGoal", e.target.value)}/></label>
      </div>
      {fields("budget", "الميزانية التسويقية الشهرية المقدرة", true)}
      <label className="strategy-choice"><input type="checkbox" checked={form.aovUnknown} onChange={e => update("aovUnknown", e.target.checked)}/> متوسط قيمة الطلب غير معلوم</label>
      {!form.aovUnknown && fields("aov", "متوسط قيمة الطلب المقدر", true)}
      <label className="strategy-choice"><input type="checkbox" checked={form.conversionUnknown} onChange={e => update("conversionUnknown", e.target.checked)}/> معدل التحويل الحالي غير معلوم</label>
      {!form.conversionUnknown && fields("conversion", "معدل التحويل (%)", false)}
      <div className="live-store-fields"><label>هامش الربح الإجمالي (اختياري)<select value={form.marginMode} onChange={e => update("marginMode", e.target.value)}><option value="unspecified">غير مقدم</option><option value="unknown">غير معلوم</option><option value="range">نطاق تقديري</option></select></label></div>
      {form.marginMode === "range" && fields("margin", "هامش الربح الإجمالي (%)", false, true)}
      <p className="live-store-scope">هذه تقديرات معلنة وليست نتائج مالية مثبتة أو تفويضًا بالإنفاق. إنشاء إصدار جديد لا يغير الإصدار المعتمد السابق.</p>
      <div className="live-store-actions"><button type="submit">إنشاء مسودة استراتيجية جديدة</button></div>
    </fieldset>
  </form>;
}
function TextList({ title, values }) {
  return <div><h4>{title}</h4>{values.length ? <ul>{[...new Set(values)].map(v => <li key={v}>{v}</li>)}</ul> : <p className="live-store-meta">لا توجد توصيات مثبتة.</p>}</div>;
}
function SafePlan({ value }) {
  const { data: p, applicability } = value;
  return <>
    <p className="strategy-status"><strong>الإصدار {p.version} — {STATUS[p.status]}</strong><span>{APPLICABILITY[applicability]}</span></p>
    <p className="live-store-meta">إنشاء الإصدار: {date(p.generatedAt)}{p.approvedAt && ` | الاعتماد: ${date(p.approvedAt)}`}</p>
    {p.nextAction && <p><strong>الإجراء الموصى به وقت إنشاء الإصدار:</strong> {p.nextAction}</p>}
    <details><summary>التشخيص والتوصيات وقت إنشاء الإصدار</summary>
      <dl className="strategy-definitions">{Object.entries(DIAGNOSIS).map(([key, label]) => <div key={key}><dt>{label}</dt><dd>{p.diagnosis[key] ?? "غير قابل للتقييم"}</dd></div>)}</dl>
      <TextList title="استراتيجية الجمهور" values={p.audienceStrategy}/>
      <TextList title="أولويات المنتجات" values={p.productPriorities.map(x => `${x.productId}: ${x.reason}`)}/>
      <h4>القنوات التسويقية المقترحة (ليست قنوات متصلة)</h4>
      <dl className="strategy-definitions">{Object.entries({primary:"أساسية",secondary:"ثانوية",deferred:"مؤجلة"}).map(([k,v]) => <div key={k}><dt>{v}</dt><dd>{channelList(p.channelStrategy[k])}</dd></div>)}</dl>
      <TextList title="الرسائل التسويقية" values={p.messagingStrategy}/>
      <TextList title="فجوات الأصول" values={p.assetGaps}/>
      <TextList title="مقترحات الحملات — ليست حملات منشأة" values={p.campaignSuggestions.map(x => `${x.objective}: ${x.recommendation} (${channelList(x.channels)})`)}/>
      {Object.entries({days30:"30 يومًا",days60:"60 يومًا",days90:"90 يومًا"}).map(([k,v]) => <TextList key={k} title={v} values={p.thirtySixtyNinetyPlan[k]}/>)}
      <TextList title="المخاطر" values={p.risks}/><TextList title="حدود التقييم" values={p.limitations}/>
      <p className="live-store-meta">درجات الثقة: {p.confidenceScores.some(x => x.score !== null) ? "توجد درجات بتبرير موثق" : "غير مقاسة"}</p>
      {p.confidenceScores.filter(x => x.score !== null).map(x => <p key={x.section}>{x.section}: {x.score}% — {x.basis}</p>)}
    </details>
    <details><summary>مصادر الأدلة الثمانية وقت إنشاء الإصدار</summary>
      <ul className="strategy-sources">{p.sourceInputsSummary.map(s => <li key={s.source}><strong>{SOURCE_LABELS[s.source]}</strong><span>{SOURCE_STATUS[s.status]} · {PROVENANCE[s.provenance]}{s.asOf && ` · ${date(s.asOf)}`}</span></li>)}</ul>
    </details>
  </>;
}
function ReviewEvidence({ evidence }) {
  const v = evidence.datedInputs;
  return <>
    <details><summary>المدخلات المعلنة وأدلة المراجعة لهذا الإصدار</summary>
      <dl className="strategy-definitions">
        <div><dt>تاريخ الإفادة</dt><dd>{v.asOf}</dd></div><div><dt>الهدف</dt><dd>{v.businessGoal}</dd></div>
        <div><dt>الميزانية</dt><dd>{rangeText(v.monthlyMarketingBudget)}</dd></div>
        <div><dt>متوسط الطلب</dt><dd>{rangeText(v.averageOrderValue)}</dd></div>
        <div><dt>التحويل</dt><dd>{rangeText(v.currentConversionRate)}</dd></div>
        <div><dt>الهامش</dt><dd>{v.grossMargin === undefined ? "غير مقدم" : rangeText(v.grossMargin)}</dd></div>
        <div><dt>وقت التسجيل</dt><dd>{date(evidence.recordedAt)}</dd></div>
        <div><dt>المنشئ</dt><dd>{evidence.createdBy}</dd></div>
        {evidence.approvedBy && <div><dt>المعتمد</dt><dd>{evidence.approvedBy}</dd></div>}
      </dl>
    </details>
    {evidence.missingRequiredInputs.length > 0 && <div className="live-store-notice"><strong>فجوات إلزامية في الأدلة الملتقطة لهذا الإصدار</strong><ul>{evidence.missingRequiredInputs.map(k => <li key={k}>{MISSING_LABELS[k]}</li>)}</ul><p>استكمل المصادر ثم أنشئ إصدارًا جديدًا؛ لا تتغير أدلة هذا الإصدار.</p></div>}
    {evidence.selfApproved !== null && <p className="live-store-meta">{evidence.selfApproved ? "اعتماد ذاتي مسجل صراحةً" : "اعتماد من طرف آخر"}</p>}
  </>;
}
async function readProjection(api, projection, id) {
  try { return { state: "ready", value: await api.read(projection, id) }; }
  catch (e) {
    let state = "failed";
    if (e.status === 404) state = "absent";
    if (e.status === 403) state = "denied";
    return { state, value: null, message: e.message };
  }
}
export default function LiveStoreStrategy({ profile, profileState, profileChanged, catalogRevision }) {
  const [form, setForm] = useState(initial);
  const [approved, setApproved] = useState(empty);
  const [review, setReview] = useState(empty);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState(false);
  const [confirmed, setConfirmed] = useState("");
  const [verifiedAt, setVerifiedAt] = useState(null);
  const [approvedVerifiedAt, setApprovedVerifiedAt] = useState(null);
  const [targeted, setTargeted] = useState(false);
  const generation = useRef(0);
  const invalidate = useCallback(() => { generation.current += 1; }, []);
  const inFlight = useRef(false);
  const intent = useRef(null);
  const refresh = useCallback(async (id) => {
    const n = ++generation.current;
    setApproved(empty); setReview(empty); setConfirmed(""); setVerifiedAt(null); setApprovedVerifiedAt(null); setTargeted(Boolean(id));
    const api = getStoreStrategyApi();
    await Promise.all([
      readProjection(api, "approved").then(r => { if (n === generation.current) { setApproved(r); setApprovedVerifiedAt(new Date().toISOString()); } }),
      readProjection(api, "review", id).then(r => { if (n === generation.current) { setReview(r); setVerifiedAt(new Date().toISOString()); } }),
    ]);
  }, []);
  const profileId = profile?.id;
  const profileUpdated = profile?.updatedAt;
  useEffect(() => {
    if (profileState === "ready" && !inFlight.current) refresh();
    return invalidate;
  }, [refresh, invalidate, profileState, profileId, profileUpdated, catalogRevision]);
  const profileReady = profileState === "ready" && Boolean(profileId) && !profileChanged;
  const r = review.value;
  const sameProfile = r?.data.storeProfileId === profileId;
  const reviewAccessible = review.state === "ready" || review.state === "absent";
  const blocked = busy || pending || !profileReady || !reviewAccessible;
  const eligible = !blocked && sameProfile && r?.reviewEvidence.missingRequiredInputs.length === 0;
  const toReview = eligible && r.data.status === "draft";
  const toApprove = eligible && r.data.status === "ready_for_review" && r.applicability === "current";
  const approvalKey = r ? `${r.data.planId}:${r.data.version}` : "";
  async function perform(next) {
    if (inFlight.current || !next) return;
    if (intent.current && intent.current !== next) return;
    if (!intent.current) intent.current = next;
    inFlight.current = true;
    setBusy(true); setNotice(""); setConfirmed("");
    try {
      const api = getStoreStrategyApi();
      const result = next.action === "create" ? await api.create(next.body, next.key) :
        await api.transition(next.action, next.planId, next.version, next.key);
      intent.current = null; setPending(false);
      if (next.action === "create") setForm(initial());
      setNotice("تم تأكيد الطلب من الخادم. يُعرض أدناه الإصدار بعد إعادة التحقق، لا نتيجة الطلب المخزنة.");
      await refresh(result.data.planId);
    } catch (e) {
      const ambiguous = e.ambiguous !== false;
      if (!ambiguous) { intent.current = null; setPending(false); await refresh(next.planId); }
      else setPending(true);
      setNotice(ambiguous ? "لم يتأكد مصير الطلب. أعد محاولة الطلب نفسه دون تغيير المدخلات أو مغادرة الصفحة لتجنب إنشاء إصدار مكرر." : e.message);
    } finally { inFlight.current = false; setBusy(false); }
  }
  function create(event) {
    event.preventDefault();
    if (blocked || inFlight.current) return;
    const body = bodyFrom(form);
    if (!validDatedInputs(body)) { setNotice("راجع التاريخ والهدف والنطاقات والعملات؛ الحد الأدنى لا يتجاوز الأعلى."); return; }
    void perform({ action: "create", body, key: createIdempotencyKey() });
  }
  function transition(action) {
    if (action === "review" ? !toReview : !toApprove || confirmed !== approvalKey) return;
    void perform({ action, planId: r.data.planId, version: r.data.version, key: createIdempotencyKey() });
  }
  return <section className="live-store-card strategy-card" aria-label="الخطة الاستراتيجية">
    <style>{`.strategy-card details{border-top:1px solid #e4e7df;padding:12px 0}.strategy-card summary{cursor:pointer;font-weight:700}.strategy-status{display:flex;gap:12px;flex-wrap:wrap;align-items:center}.strategy-status span{background:#eef2eb;padding:5px 10px;border-radius:8px}.strategy-definitions{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:12px}.strategy-definitions div{padding:8px;border-radius:8px;background:#f7f8f4;overflow-wrap:anywhere}.strategy-definitions dt{font-weight:700}.strategy-definitions dd{margin:6px 0}.strategy-sources{list-style:none;padding:0}.strategy-sources li{display:grid;gap:4px;padding:8px;border-bottom:1px solid #e4e7df}.strategy-sources span{font-size:13px;color:#626c5d}.strategy-choice{display:flex;gap:8px;align-items:center;margin:12px 0}.strategy-section{border:1px solid #e4e7df;border-radius:16px;padding:16px;margin-top:12px}.strategy-card fieldset:disabled{opacity:.65}`}</style>
    <h2>الخطة الاستراتيجية للمتجر</h2>
    <p className="live-store-scope">تقييم مبني على البيانات المحفوظة، دون توليد مدفوع أو ربط قنوات أو نشر أو اعتماد حملات.</p>
    <div className="live-store-actions"><button type="button" disabled={busy || pending || profileState !== "ready"} onClick={() => refresh()}>تحديث الخطة والأدلة</button></div>
    {notice && <output className="live-store-notice">{notice}</output>}
    {pending && <div className="live-store-actions"><button type="button" disabled={busy} onClick={() => perform(intent.current)}>إعادة محاولة الطلب نفسه</button></div>}
    <section className="strategy-section" aria-label="آخر خطة معتمدة"><h3>آخر خطة معتمدة</h3>
      {approved.value ? <><SafePlan value={approved.value}/><p className="live-store-meta">آخر تحقق: {date(approvedVerifiedAt)}</p></> : <p>{approved.state === "loading" ? "جاري التحقق…" : approved.message}</p>}
    </section>
    <section className="strategy-section" aria-label="مراجعة الخطة"><h3>{targeted ? "مراجعة الإصدار المحدد" : "مراجعة أحدث إصدار"}</h3>
      {r ? <><SafePlan value={r}/><ReviewEvidence evidence={r.reviewEvidence}/>
        <p className="live-store-meta">آخر تحقق: {date(verifiedAt)}</p>
        {!sameProfile && <p>الإصدار لا يطابق ملف المتجر المحفوظ حاليًا.</p>}
        {r.data.status === "ready_for_review" && <><label className="strategy-choice"><input type="checkbox" disabled={!toApprove} checked={confirmed === approvalKey} onChange={e => setConfirmed(e.target.checked ? approvalKey : "")}/> أؤكد مراجعة هذا الإصدار واعتماد خطة داخلية فقط.</label><p className="live-store-meta">يتحقق الخادم من صلاحية المعتمد ودور العضوية؛ الاعتماد الذاتي للمالك أو المدير الموثق فقط، ولا يمتد إلى المحتوى أو النشر.</p></>}
        <div className="live-store-actions">
          {r.data.status === "draft" && <button type="button" disabled={!toReview} onClick={() => transition("review")}>إرسال الإصدار للمراجعة</button>}
          {r.data.status === "ready_for_review" && <button type="button" disabled={!toApprove || confirmed !== approvalKey} onClick={() => transition("approve")}>اعتماد الإصدار</button>}
        </div>
      </> : <p>{review.state === "loading" ? "جاري التحقق…" : review.message}</p>}
    </section>
    {reviewAccessible && <section className="strategy-section"><h3>إنشاء إصدار</h3>
      {!profileReady && <p className="live-store-notice">احفظ ملف المتجر وتحقق منه أولًا.</p>}
      <DatedInputsForm form={form} setForm={setForm} disabled={blocked} submit={create}/>
    </section>}
  </section>;
}
