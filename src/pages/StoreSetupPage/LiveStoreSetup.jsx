import { useCallback, useEffect, useRef, useState } from "react";
import { Save, Store, RefreshCw } from "lucide-react";
import ProductCatalogPage from "../ProductCatalogPage.jsx";
import { createIdempotencyKey } from "../../utils/productCatalogApi.js";
import { getStoreProfile, upsertStoreProfile, STORE_PROFILE_FIELDS } from "../../utils/storeProfileApi.js";

const emptyProfile = Object.fromEntries(STORE_PROFILE_FIELDS.map((field) => [field, ""]));
const labels = {
  storeName: "اسم المتجر",
  storeUrl: "رابط المتجر",
  brandSummary: "ملخص العلامة التجارية",
  targetMarketSummary: "ملخص الجمهور المستهدف",
  defaultLanguage: "اللغة الافتراضية",
};

export default function LiveStoreSetup({ onCreateCampaign }) {
  const [draft, setDraft] = useState(emptyProfile);
  const [profile, setProfile] = useState(null);
  const [state, setState] = useState("loading");
  const [notice, setNotice] = useState("");
  const intent = useRef(null);
  const requestGeneration = useRef(0);
  const applyProfile = (value) => {
    setProfile(value);
    setDraft(Object.fromEntries(STORE_PROFILE_FIELDS.map((field) => [field, value?.[field] ?? ""])));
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
    const fingerprint = JSON.stringify(draft);
    if (intent.current?.fingerprint !== fingerprint) intent.current = { fingerprint, key: createIdempotencyKey() };
    const generation = ++requestGeneration.current;
    setState("saving");
    setNotice("");
    try {
      const value = await upsertStoreProfile(draft, intent.current.key);
      if (generation !== requestGeneration.current) return;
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
  return (
    <main className="live-store-page" dir="rtl">
      <style>{css}</style>
      <section className="live-store-card">
        <div className="live-store-heading"><Store size={24} /><div><h1>إعداد المتجر</h1><p>ملف المتجر الفعلي ضمن مساحة العمل الحالية</p></div></div>
        <p className="live-store-scope">تُحفظ الحقول التالية في ملف المتجر. القنوات وفحص المتجر والخطة الاستراتيجية لم تُربط بالخادم بعد.</p>
        {state === "loading" && <p role="status">جاري تحميل ملف المتجر…</p>}
        {notice && <p role="status" className="live-store-notice">{notice}</p>}
        {profile && state === "ready" && <p className="live-store-meta">الحالة: {profile.status === "active" ? "نشط" : "غير نشط"}</p>}
        <form onSubmit={save}>
          <fieldset disabled={locked} className="live-store-fields">
            {STORE_PROFILE_FIELDS.map((field) => (
              <label key={field}>{labels[field]}
                {["brandSummary", "targetMarketSummary"].includes(field)
                  ? <textarea value={draft[field]} onChange={(event) => setDraft((prev) => ({ ...prev, [field]: event.target.value }))} />
                  : <input required={field === "storeName"} value={draft[field]} onChange={(event) => setDraft((prev) => ({ ...prev, [field]: event.target.value }))} />}
              </label>
            ))}
          </fieldset>
          <div className="live-store-actions">
            <button type="submit" disabled={locked || !draft.storeName.trim()}><Save size={16} /> {state === "saving" ? "جاري الحفظ…" : "حفظ ملف المتجر"}</button>
            <button type="button" disabled={state === "saving" || state === "loading"} onClick={load}><RefreshCw size={16} /> إعادة تحميل بيانات المتجر</button>
          </div>
        </form>
      </section>
      <ProductCatalogPage embedded />
      {profile && state === "ready" && onCreateCampaign && <div className="live-store-actions"><button type="button" onClick={onCreateCampaign}>الانتقال إلى معالج الحملات</button></div>}
    </main>
  );
}

const css = `
.live-store-page{background:#f7f8f4;padding:24px;color:#1f241d;min-height:calc(100vh - 80px);font-family:Inter,"Segoe UI",Tahoma,Arial,sans-serif}
.live-store-card{border:1px solid #e4e7df;border-radius:24px;padding:24px;background:white;margin-bottom:16px}
.live-store-heading{display:flex;align-items:center;gap:12px;color:#176b2c}.live-store-heading h1{margin:0;color:#1f241d;font-size:30px}.live-store-heading p{margin:5px 0;color:#626c5d}.live-store-scope,.live-store-meta{color:#626c5d;font-size:14px;line-height:1.8}.live-store-notice{padding:12px;border-radius:12px;background:#f0f5ed;color:#263d25}.live-store-fields{border:0;margin:16px 0;padding:0;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px}.live-store-fields label{display:grid;gap:7px;font-size:14px;font-weight:700}.live-store-fields input,.live-store-fields textarea{box-sizing:border-box;width:100%;padding:12px;font:inherit;border:1px solid #dce2d9;border-radius:12px;background:#fff;color:#252c22}.live-store-fields textarea{min-height:90px;resize:vertical}.live-store-actions{display:flex;gap:10px;flex-wrap:wrap}.live-store-actions button{border:0;background:#176b2c;color:white;display:inline-flex;align-items:center;gap:8px;padding:12px 17px;border-radius:12px;font:inherit;font-weight:700;cursor:pointer}.live-store-actions button+button{background:#eef2eb;color:#253e27}.live-store-actions button:disabled{opacity:.5;cursor:not-allowed}
.live-store-page>.product-catalog-page{padding:0;min-height:0;background:transparent}
@media(max-width:640px){.live-store-page{padding:12px}.live-store-card{padding:16px}.live-store-fields{grid-template-columns:1fr}}
`;
