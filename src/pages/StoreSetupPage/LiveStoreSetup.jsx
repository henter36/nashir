import { useCallback, useEffect, useRef, useState } from "react";
import { Save, Store, RefreshCw } from "lucide-react";
import LiveStoreStrategy from "./LiveStoreStrategy.jsx";
import ProductCatalogPage from "../ProductCatalogPage.jsx";
import { createIdempotencyKey } from "../../utils/productCatalogApi.js";
import { getStoreProfile, upsertStoreProfile } from "../../utils/storeProfileApi.js";
import { buildStoreProfileRequest, createStoreProfileDraft, EXPANDED_STORE_PROFILE_FIELDS, hasExpandedStoreProfile, storeProfileStrategyGaps } from "../../utils/storeProfileFields.js";
import { StoreIdentityFields, StoreAudienceFields, StorePolicyFields } from "./LiveStoreSetupFields.jsx";

function ProfileReadiness({ profile, changed, state }) {
  const gaps = storeProfileStrategyGaps(profile);
  const unverified = ["loading", "failed"].includes(state);
  return <section className="live-store-card">
    <h2>جاهزية الملف للاستراتيجية</h2>
    {changed && <p>هناك تعديلات غير محفوظة؛ التحقق أدناه من آخر ملف محفوظ.</p>}
    {unverified && <p>لم يتم التحقق من الملف المحفوظ.</p>}
    {!unverified && gaps.length > 0 && <><p>بيانات تحتاج استكمالًا:</p><ul>{gaps.map((gap) => <li key={gap}>{gap}</li>)}</ul></>}
    {!unverified && gaps.length === 0 && <p>اكتملت حقول الملف التجاري المطلوبة مبدئيًا.</p>}
    <p className="live-store-scope">لا يشمل ذلك جاهزية المنتجات والأصول، أو مدخلات الخطة المتغيرة. تُقيّم الخطة الاستراتيجية هذه المصادر بصورة مستقلة؛ الربط الفعلي للقنوات غير متاح بعد. يمكن إنشاء حملة يدويًا.</p>
  </section>;
}

export default function LiveStoreSetup({ onCreateCampaign }) {
  const [draft, setDraft] = useState(() => createStoreProfileDraft(null));
  const [editedFields, setEditedFields] = useState([]);
  const [profile, setProfile] = useState(null);
  const [state, setState] = useState("loading");
  const [notice, setNotice] = useState("");
  const [catalogRevision, setCatalogRevision] = useState(0);
  const intent = useRef(null);
  const requestGeneration = useRef(0);
  const applyProfile = (value) => {
    setProfile(value);
    setDraft(createStoreProfileDraft(value));
    setEditedFields([]);
  };
  const load = useCallback(async () => {
    const generation = ++requestGeneration.current;
    setState("loading");
    setNotice("");
    intent.current = null;
    try {
      const value = await getStoreProfile();
      if (generation !== requestGeneration.current) return;
      applyProfile(value);
      setState("ready");
    } catch (error) {
      if (generation !== requestGeneration.current) return;
      if (error.status === 404 && error.errorCode === "store_profile.not_found") {
        applyProfile(null);
        setState("ready");
        setNotice("لا يوجد ملف محفوظ بعد. أدخل بيانات المتجر لإنشائه.");
      } else {
        setState("failed");
        setNotice(error.message);
      }
    }
  }, []);
  useEffect(() => {
    load(); // eslint-disable-line react-hooks/set-state-in-effect
    return () => { requestGeneration.current += 1; };
  }, [load]);

  const save = async (event) => {
    event.preventDefault();
    if (state !== "ready" || !draft.storeName.trim()) return;
    const body = buildStoreProfileRequest(draft, editedFields);
    const fingerprint = JSON.stringify(body);
    if (intent.current?.fingerprint !== fingerprint) intent.current = { fingerprint, key: createIdempotencyKey() };
    const generation = ++requestGeneration.current;
    setState("saving");
    setNotice("");
    try {
      const value = await upsertStoreProfile(body, intent.current.key);
      if (generation !== requestGeneration.current) return;
      if (!hasExpandedStoreProfile(value) && EXPANDED_STORE_PROFILE_FIELDS.some((field) => Object.hasOwn(body, field))) {
        throw new Error("لم يؤكد الخادم حفظ الحقول الموسعة. بقيت التعديلات للتحقق وإعادة المحاولة.");
      }
      applyProfile(value);
      intent.current = null;
      setNotice("تم حفظ ملف المتجر في قاعدة البيانات.");
    } catch (error) {
      if (generation !== requestGeneration.current) return;
      setNotice(error.message);
    } finally {
      if (generation === requestGeneration.current) setState("ready");
    }
  };

  const locked = state !== "ready";
  const expanded = !profile || hasExpandedStoreProfile(profile);
  const changed = editedFields.length > 0;
  const update = (fields) => {
    setDraft((current) => ({ ...current, ...fields }));
    setEditedFields((current) => Array.from(new Set([...current, ...Object.keys(fields)])));
  };
  return (
    <main className="live-store-page" dir="rtl">
      <style>{css}</style>
      <section className="live-store-card">
        <div className="live-store-heading"><Store size={24} /><div><h1>إعداد المتجر</h1><p>ملف المتجر الفعلي ضمن مساحة العمل الحالية</p></div></div>
        <p className="live-store-scope">تُحفظ البيانات المعلنة من التاجر في ملف المتجر. تتوفر الخطة الاستراتيجية المبنية على الأدلة المحفوظة؛ فحص المتجر الخارجي والاتصال بالقنوات غير متاحين بعد.</p>
        {!expanded && <p className="live-store-notice">الخادم يعرض الملف الأساسي فقط؛ الحقول الموسعة غير متاحة في هذه الاستجابة.</p>}
        {state === "loading" && <output>جاري تحميل ملف المتجر…</output>}
        {notice && <output className="live-store-notice">{notice}</output>}
        {profile && state === "ready" && <p className="live-store-meta">الحالة: {profile.status === "active" ? "نشط" : "غير نشط"}</p>}
        <form onSubmit={save}>
          <fieldset disabled={locked} className="live-store-editor">
            <h2>بيانات المتجر والهوية التشغيلية</h2>
            <StoreIdentityFields draft={draft} update={update} expanded={expanded}/>
            <h2>الجمهور والقنوات</h2>
            <StoreAudienceFields draft={draft} update={update} expanded={expanded}/>
            {expanded && <><h2>السياسات والقيود</h2><StorePolicyFields draft={draft} update={update}/></>}
          </fieldset>
          <div className="live-store-actions">
            <button type="submit" disabled={locked || !draft.storeName.trim()}><Save size={16} /> {state === "saving" ? "جاري الحفظ…" : "حفظ ملف المتجر"}</button>
            <button type="button" disabled={state === "saving" || state === "loading"} onClick={load}><RefreshCw size={16} /> {changed ? "تجاهل التعديلات وإعادة التحميل" : "إعادة تحميل بيانات المتجر"}</button>
          </div>
        </form>
      </section>
      <ProductCatalogPage embedded onProductSaved={() => setCatalogRevision(v => v + 1)} />
      <ProfileReadiness profile={profile} changed={changed} state={state}/>
      <LiveStoreStrategy profile={profile} profileState={state} profileChanged={changed} catalogRevision={catalogRevision}/>
      {profile && state === "ready" && onCreateCampaign && <div className="live-store-actions"><button type="button" disabled={changed} onClick={onCreateCampaign}>الانتقال إلى معالج الحملات</button>{changed && <span>احفظ تعديلات الملف قبل المتابعة.</span>}</div>}
    </main>
  );
}

const css = `
.live-store-page{background:#f7f8f4;padding:24px;color:#1f241d;min-height:calc(100vh - 80px);font-family:Inter,"Segoe UI",Tahoma,Arial,sans-serif}
.live-store-card{border:1px solid #e4e7df;border-radius:24px;padding:24px;background:white;margin-bottom:16px}
.live-store-heading{display:flex;align-items:center;gap:12px;color:#176b2c}.live-store-heading h1{margin:0;color:#1f241d;font-size:30px}.live-store-heading p{margin:5px 0;color:#626c5d}.live-store-scope,.live-store-meta{color:#626c5d;font-size:14px;line-height:1.8}.live-store-notice{padding:12px;border-radius:12px;background:#f0f5ed;color:#263d25}.live-store-fields{border:0;margin:16px 0;padding:0;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px}.live-store-fields label{display:grid;gap:7px;font-size:14px;font-weight:700}.live-store-fields input,.live-store-fields textarea,.live-store-fields select,.live-store-group input,.live-store-group select{box-sizing:border-box;width:100%;padding:12px;font:inherit;border:1px solid #dce2d9;border-radius:12px;background:#fff;color:#252c22}.live-store-fields textarea{min-height:90px;resize:vertical}.live-store-actions{display:flex;gap:10px;flex-wrap:wrap}.live-store-actions button{border:0;background:#176b2c;color:white;display:inline-flex;align-items:center;gap:8px;padding:12px 17px;border-radius:12px;font:inherit;font-weight:700;cursor:pointer}.live-store-actions button+button{background:#eef2eb;color:#253e27}.live-store-actions button:disabled{opacity:.5;cursor:not-allowed}
.live-store-editor{border:0;padding:0;margin:0;min-width:0}.live-store-editor h2{font-size:20px;margin:24px 0 12px}.live-store-choices{border:1px solid #e4e7df;border-radius:12px;padding:12px;margin:12px 0;min-width:0}.live-store-choices legend{font-weight:700}.live-store-checks{display:flex;flex-wrap:wrap;gap:8px}.live-store-checks label{display:inline-flex;align-items:center;gap:8px;border:1px solid #e4e7df;border-radius:8px;padding:8px 12px;font-size:14px}.live-store-checks input{accent-color:#176b2c}.live-store-clear{background:none;border:0;color:#365e38;padding:8px 0;font:inherit}.live-store-clear:disabled{color:#858d82}.live-store-group{display:grid;gap:8px}.live-store-group label{display:grid;gap:7px;font-size:14px;font-weight:700}.live-store-group .live-store-checks label{display:inline-flex}.live-store-notice{display:block}.live-store-page>.product-catalog-page{padding:0;min-height:0;background:transparent}
@media(max-width:640px){.live-store-page{padding:12px}.live-store-card{padding:16px}.live-store-fields{grid-template-columns:1fr}}
`;
