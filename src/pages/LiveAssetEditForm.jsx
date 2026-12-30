import { useRef, useState } from "react";
import { ASSET_TYPES, ASSET_STATUSES, ASSET_USAGE, assetEditDraft, assetUpdateBody, getAsset, updateAsset } from "../utils/assetMetadataApi.js";

const types = {image:"صورة",video:"فيديو",document:"مستند",audio:"صوت",other:"أخرى"};
const statuses = {draft:"مسودة",active:"نشط وصفيًا",archived:"مؤرشف"};
const usage = {unknown:"غير محددة",owned:"مملوكة",licensed:"مرخصة",user_generated:"من إنشاء المستخدم"};
const quality = {high:"عالية",medium:"متوسطة",low:"منخفضة"};

function productLabel(product) {
  return `${product.name} · ${product.productId}`;
}

export default function LiveAssetEditForm({ asset, catalog, onFinished, onCancel }) {
  const [draft, setDraft] = useState(() => assetEditDraft(asset));
  const [status, setStatus] = useState("editing");
  const [notice, setNotice] = useState("");
  const pending = useRef(false);
  const blocked = status === "blocked";
  const busy = status === "saving" || status === "checking";
  const locked = blocked || busy;
  const change = (field, value) => setDraft((old) => ({...old, [field]:value}));

  async function save(event) {
    event.preventDefault();
    if (pending.current || blocked) return;
    let body;
    try { body = assetUpdateBody(asset, draft); }
    catch (error) { setNotice(error.message); return; }
    if (!Object.keys(body).length) { setNotice("لا توجد تغييرات للحفظ."); return; }
    if (body.linkedProductId && (catalog.status !== "ready" || !catalog.products.some((product) => product.productId === body.linkedProductId))) {
      setNotice("لم يتم التحقق من المنتج المحدد. أعد تحميل الكتالوج."); return;
    }
    pending.current = true;
    setStatus("saving");
    setNotice("");
    try {
      const updated = await updateAsset(asset.assetId, asset.version, body);
      onFinished(updated, "تم حفظ التعديلات بنجاح. لا تُعد الحقوق معتمدة.");
    } catch (error) {
      const requiresCheck = !error.status || error.status >= 500 || error.status === 429 || error.status === 409;
      setStatus(requiresCheck ? "blocked" : "editing");
      setNotice(requiresCheck
        ? "لم يتم تأكيد الحفظ أو تعارض الإصدار. لا تعِد إرسال التعديل؛ حمّل النسخة الحالية من الخادم وقارنها قبل أي تعديل جديد."
        : error.message);
    } finally {
      pending.current = false;
    }
  }

  async function recover() {
    if (pending.current) return;
    pending.current = true;
    setStatus("checking");
    try {
      const current = await getAsset(asset.assetId);
      onFinished(current, "تم تحميل النسخة الحالية من الخادم وإلغاء مسودة التعديل. راجع البيانات قبل أي حفظ جديد.");
    } catch (error) {
      setStatus("blocked");
      setNotice(error.message + " لم يتم التحقق من النسخة الحالية.");
    } finally {
      pending.current = false;
    }
  }

  const missingProduct = draft.linkedProductId && !catalog.products.some((product) => product.productId === draft.linkedProductId);
  return (
    <form className="asset-draft-form" style={{gridTemplateColumns:"minmax(0, 1fr)"}} onSubmit={save} aria-label="تعديل بيانات الأصل">
      <h3>تعديل بيانات الأصل · الإصدار {asset.version}</h3>
      <p>تُحفظ البيانات الوصفية فقط. لا يمكن فك ارتباط قائم أو حذف رابط محفوظ في هذا المسار.</p>
      <label><span>اسم الأصل المعدل</span><input required value={draft.name} disabled={locked} onChange={(e)=>change("name",e.target.value)}/></label>
      <label><span>نوع الأصل المعدل</span><select value={draft.type} disabled={locked} onChange={(e)=>change("type",e.target.value)}>{ASSET_TYPES.map((type)=><option key={type} value={type}>{types[type]}</option>)}</select></label>
      <label><span>الرابط المرجعي المعدل</span><input type="url" value={draft.url} disabled={locked} onChange={(e)=>change("url",e.target.value)}/></label>
      <label><span>المنتج المرتبط المعدل</span><select value={draft.linkedProductId} disabled={locked || catalog.status!=="ready"} onChange={(e)=>change("linkedProductId",e.target.value)}>
        <option value="" disabled={Boolean(asset.linkedProductId)}>أصل عام</option>
        {missingProduct && <option value={draft.linkedProductId} disabled>{asset.linkedName || draft.linkedProductId} (غير متحقق منه)</option>}
        {catalog.products.map((product)=><option key={product.productId} value={product.productId}>{productLabel(product)}</option>)}
      </select></label>
      <label><span>فئة الاستخدام المعلنة المعدلة</span><select value={draft.usageRights} disabled={locked} onChange={(e)=>change("usageRights",e.target.value)}>{ASSET_USAGE.map((id)=><option key={id} value={id}>{usage[id]}</option>)}</select></label>
      <label><span>الجودة المعلنة المعدلة</span><select value={draft.quality} disabled={locked} onChange={(e)=>change("quality",e.target.value)}>
        <option value="">غير مقاسة</option>
        {draft.quality && !Object.hasOwn(quality,draft.quality) && <option value={draft.quality}>{draft.quality}</option>}
        {Object.entries(quality).map(([id,label])=><option key={id} value={id}>{label}</option>)}
      </select></label>
      <label><span>الحالة الوصفية المعدلة</span><select value={draft.status} disabled={locked} onChange={(e)=>change("status",e.target.value)}>{ASSET_STATUSES.map((id)=><option key={id} value={id}>{statuses[id]}</option>)}</select></label>
      <button className="primary-action" type="submit" disabled={locked}>{status==="saving"?"جاري حفظ التعديل…":"حفظ التعديلات"}</button>
      {notice && <output className="asset-notice" style={{background:"#fffbeb", color:"#92400e", borderColor:"#fcd34d"}}>{notice}</output>}
      {(blocked || status==="checking") && <button type="button" className="secondary-action" disabled={busy} onClick={recover}>تحميل النسخة الحالية وإلغاء مسودة التعديل</button>}
      {!blocked && <button type="button" className="secondary-action" disabled={busy} onClick={onCancel}>إلغاء التعديل</button>}
    </form>
  );
}
