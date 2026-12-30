import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, FileImage, FileText, FolderOpen, Plus, Search, Video } from "lucide-react";
import LiveAssetEditForm from "./LiveAssetEditForm.jsx";
import ProductCatalogSourceNotice from "../components/ui/ProductCatalogSourceNotice.jsx";
import { ASSET_TYPES, assetCreateBody, createAsset, fetchAssets, getAsset, newAssetKey } from "../utils/assetMetadataApi.js";

const types = {image:"صورة",video:"فيديو",document:"مستند",audio:"صوت",other:"أخرى"};
const rights = {needs_review:"تحتاج مراجعة",unknown:"غير معروفة",approved:"معتمدة",rejected:"مرفوضة"};
const usage = {unknown:"غير محددة",owned:"مملوكة",licensed:"مرخصة",user_generated:"من إنشاء المستخدم"};
const statuses = {draft:"مسودة",active:"نشط وصفيًا",archived:"مؤرشف"};
const blank = {name:"",type:"image",url:"",linkedProductId:"",usageRights:"unknown",quality:""};
const quality = {high:"عالية",medium:"متوسطة",low:"منخفضة"};
function AssetIcon({type,size}) {
  if (type === "image") return <FileImage size={size}/>;
  if (type === "video") return <Video size={size}/>;
  return <FileText size={size}/>;
}

export default function LiveAssetLibrary({catalog, styles, Stat, Info}) {
  const [snapshot,setSnapshot] = useState({status:"loading",rows:[],error:""});
  const [detail,setDetail] = useState({id:"",status:"idle",asset:null,error:""});
  const [query,setQuery] = useState("");
  const [filter,setFilter] = useState("all");
  const [formOpen,setFormOpen] = useState(false);
  const [draft,setDraft] = useState(blank);
  const [saving,setSaving] = useState(false);
  const [uncertain,setUncertain] = useState(false);
  const [notice,setNotice] = useState("");
  const [editAsset,setEditAsset] = useState(null);
  const [editNotice,setEditNotice] = useState("");
  const loadSequence = useRef(0);
  const detailSequence = useRef(0);
  const savePending = useRef(false);
  const pendingIntent = useRef(null);

  const refresh = useCallback(async () => {
    const sequence = ++loadSequence.current;
    setSnapshot({status:"loading",rows:[],error:""});
    try {
      const rows = await fetchAssets();
      if (sequence === loadSequence.current) setSnapshot({status:"ready",rows,error:""});
    } catch (error) {
      if (sequence === loadSequence.current) setSnapshot({status:"failed",rows:[],error:error.message});
    }
  }, []);
  useEffect(() => {
    let active = true;
    void Promise.resolve().then(() => { if (active) return refresh(); });
    return () => { active = false; loadSequence.current += 1; detailSequence.current += 1; };
  }, [refresh]);

  async function select(id) {
    const sequence = ++detailSequence.current;
    setEditNotice("");
    setDetail({id,status:"loading",asset:null,error:""});
    try {
      const asset = await getAsset(id);
      if (sequence === detailSequence.current) setDetail({id,status:"ready",asset,error:""});
    } catch (error) {
      if (sequence === detailSequence.current) setDetail({id,status:"failed",asset:null,error:error.message});
    }
  }
  function change(field,value) { setDraft((previous) => ({...previous,[field]:value})); }

  async function save(event) {
    event.preventDefault();
    if (savePending.current) return;
    const body = uncertain && pendingIntent.current ? pendingIntent.current.body : assetCreateBody(draft);
    if (!body.name) { setNotice("أدخل اسم الأصل قبل الحفظ."); return; }
    if (!uncertain && body.linkedProductId && (catalog.status !== "ready" || !catalog.products.some((product) => product.productId === body.linkedProductId))) {
      setNotice("لم يتم التحقق من المنتج المحدد. أعد تحميل الكتالوج."); return;
    }
    const intent = pendingIntent.current && JSON.stringify(pendingIntent.current.body) === JSON.stringify(body)
      ? pendingIntent.current : {body,key:newAssetKey()};
    pendingIntent.current = intent;
    savePending.current = true;
    setSaving(true);
    setNotice("");
    try {
      const asset = await createAsset(intent.body,intent.key);
      pendingIntent.current = null;
      setUncertain(false);
      setDraft(blank);
      setNotice("حُفظ سجل الأصل في مكتبة الأصول. لا تُعد الحقوق معتمدة.");
      detailSequence.current += 1;
      setDetail({id:asset.assetId,status:"ready",asset,error:""});
      await refresh();
    } catch (error) {
      const unknown = !error.status || error.status >= 500 || error.status === 429;
      setUncertain(unknown);
      setNotice(unknown ? "قد يكون الأصل حُفظ بالفعل. أعد محاولة الحفظ بالبيانات نفسها للتحقق دون تكرار." : error.message);
      if (!unknown && error.status !== 409) pendingIntent.current = null;
    } finally {
      savePending.current = false;
      setSaving(false);
    }
  }

  function finishEdit(asset, message) {
    detailSequence.current += 1;
    setEditAsset(null);
    setEditNotice(message);
    setDetail({id:asset.assetId,status:"ready",asset,error:""});
    void refresh();
  }

  let saveLabel = "حفظ الأصل";
  if (saving) saveLabel = "جاري الحفظ…";
  else if (uncertain) saveLabel = "إعادة محاولة الحفظ";

  const loaded = snapshot.status === "ready";
  const rows = snapshot.rows;
  const filtered = rows.filter((asset) => (filter === "all" || asset.type === filter) &&
    (asset.name + " " + (asset.linkedName || "")).toLowerCase().includes(query.trim().toLowerCase()));
  const count = (predicate) => loaded ? rows.filter(predicate).length : "—";
  const selected = loaded && detail.status === "ready" && rows.some((asset) => asset.assetId === detail.id) ? detail.asset : null;
  return (
    <main className="asset-library-page" dir="rtl">
      <style>{styles}</style>
      <ProductCatalogSourceNotice source={catalog} />
      <section className="page-title">
        <div><div className="eyebrow"><FolderOpen size={15}/> Asset Library</div><h1>مكتبة الأصول</h1>
          <p>إدارة سجل الأصول الفعلي وربطه بكتالوج المنتجات. تُحفظ البيانات الوصفية والروابط فقط دون رفع الملفات أو اعتماد الحقوق.</p></div>
        <button type="button" className="primary-action" disabled={saving || uncertain || Boolean(editAsset)} onClick={() => setFormOpen((value) => !value)}><Plus size={17}/>إضافة أصل</button>
      </section>
      {formOpen && <section className="upload-panel">
        <div className="upload-box"><FileText size={28}/><strong>سجل أصل وصفي</strong><span>رابط مرجعي اختياري؛ لا تُسترجع الملفات.</span></div>
        <form className="asset-draft-form" onSubmit={save}>
          <label><span>اسم الأصل</span><input required value={draft.name} disabled={saving || uncertain} onChange={(e)=>change("name",e.target.value)} /></label>
          <label><span>نوع الأصل</span><select value={draft.type} disabled={saving || uncertain} onChange={(e)=>change("type",e.target.value)}>{ASSET_TYPES.map((type)=><option key={type} value={type}>{types[type]}</option>)}</select></label>
          <label><span>رابط الأصل (اختياري)</span><input type="url" value={draft.url} disabled={saving || uncertain} onChange={(e)=>change("url",e.target.value)} /></label>
          <label><span>ربط بمنتج</span><select value={draft.linkedProductId} disabled={saving || uncertain || catalog.status!=="ready"} onChange={(e)=>change("linkedProductId",e.target.value)}><option value="">أصل عام</option>{catalog.products.map((product)=><option key={product.productId} value={product.productId}>{product.name} · {product.productId}</option>)}</select></label>
          <label><span>فئة الاستخدام المعلنة</span><select value={draft.usageRights} disabled={saving || uncertain} onChange={(e)=>change("usageRights",e.target.value)}>{Object.entries(usage).map(([id,label])=><option key={id} value={id}>{label}</option>)}</select></label>
          <label><span>الجودة المعلنة</span><select value={draft.quality} disabled={saving || uncertain} onChange={(e)=>change("quality",e.target.value)}><option value="">غير مقاسة</option>{Object.entries(quality).map(([id,label])=><option key={id} value={id}>{label}</option>)}</select></label>
          <button className="primary-action" type="submit" disabled={saving}>{saveLabel}</button>
        </form>
        <div className="upload-guidance"><AlertTriangle size={18}/><p>تبقى حقوق الاستخدام بحاجة إلى مراجعة، حتى لو أعلنت أنك تملك الأصل. لا رفع أو تنزيل أو استخدام في حملة من هذه الخدمة.</p></div>
        {notice && <output className="asset-notice">{notice}</output>}
      </section>}
      <section className="stats-grid">
        <Stat title="إجمالي السجلات" value={loaded?rows.length:"—"} icon={FolderOpen}/>
        <Stat title="الصور" value={count((asset)=>asset.type==="image")} icon={FileImage}/>
        <Stat title="الفيديو" value={count((asset)=>asset.type==="video")} icon={Video}/>
        <Stat title="حقوق بحاجة إلى مراجعة" value={count((asset)=>["needs_review","unknown"].includes(asset.rightsStatus))} icon={AlertTriangle}/>
      </section>
      <section className="toolbar-card">
        <label className="search-box"><Search size={17}/><input aria-label="البحث في الأصول" value={query} onChange={(e)=>setQuery(e.target.value)} placeholder="ابحث باسم الأصل أو المنتج..." /></label>
        <div className="filter-row">{["all",...ASSET_TYPES].map((type)=><button key={type} type="button" className={filter===type?"active":""} onClick={()=>setFilter(type)}>{type==="all"?"الكل":types[type]}</button>)}</div>
        <button type="button" className="secondary-action" disabled={snapshot.status==="loading" || Boolean(editAsset)} onClick={()=>{setEditNotice("");setDetail({id:"",status:"idle",asset:null,error:""}); detailSequence.current+=1; void refresh();}}>إعادة تحميل الأصول</button>
      </section>
      <section className="assets-layout">
        <article className="assets-grid-card">
          <div className="card-header"><div><h2>الأصول</h2><p>اختر سجلًا لعرض بياناته من الخادم.</p></div>{loaded&&<span>{filtered.length} أصل</span>}</div>
          {snapshot.status==="loading" && <output>جاري تحميل الأصول من الخادم…</output>}
          {snapshot.status==="failed" && <p role="alert">{snapshot.error} لم يتم التحقق من مكتبة الأصول.</p>}
          {loaded && !filtered.length && <output>{rows.length?"لا توجد نتائج مطابقة.":"مكتبة الأصول الفعلية فارغة."}</output>}
          <div className="asset-grid">{filtered.map((asset)=>{
            return <button type="button" className={"asset-card "+(detail.id===asset.assetId?"selected":"")} key={asset.assetId} disabled={Boolean(editAsset)} onClick={()=>void select(asset.assetId)}>
              <div className={"asset-preview "+asset.type}><AssetIcon type={asset.type} size={28}/></div><div className="asset-body"><strong>{asset.name}</strong><span>{asset.linkedName || "أصل عام"}</span></div>
              <div className="asset-meta"><span className="status-pill amber">{rights[asset.rightsStatus]}</span><small>{statuses[asset.status]}</small></div>
            </button>;
          })}</div>
        </article>
        <aside className="asset-detail-card">
          <h2>تفاصيل الأصل</h2>
          {editNotice && <output className="asset-notice">{editNotice}</output>}
          {!selected && detail.status==="loading" && <output>جاري تحميل التفاصيل…</output>}
          {!selected && detail.status==="failed" && <div role="alert"><p>{detail.error}</p><button className="secondary-action" onClick={()=>void select(detail.id)}>إعادة تحميل التفاصيل</button></div>}
          {!selected && detail.status!=="loading" && detail.status!=="failed" && <p>اختر أصلًا محفوظًا لعرض بياناته.</p>}
          {selected && <><div className="detail-preview"><AssetIcon type={selected.type} size={42}/></div><h2>{selected.name}</h2>
            <Info label="نوع الأصل" value={types[selected.type]}/><Info label="رابط مرجعي" value={selected.url || "غير محدد"}/><Info label="المنتج المرتبط" value={selected.linkedName || "عام"}/>
            <Info label="الحالة" value={statuses[selected.status]}/><Info label="حالة الحقوق" value={rights[selected.rightsStatus]}/><Info label="فئة الاستخدام المعلنة" value={usage[selected.usageRights] || "غير محددة"}/>
            <Info label="الجودة المعلنة" value={quality[selected.quality] || selected.quality || "غير مقاسة"}/><Info label="آخر تحديث" value={new Date(selected.updatedAt).toLocaleString("ar-SA")}/><Info label="الإصدار" value={selected.version}/>
            {editAsset
              ? <LiveAssetEditForm key={editAsset.assetId + ":" + editAsset.version} asset={editAsset} catalog={catalog} onFinished={finishEdit} onCancel={()=>setEditAsset(null)}/>
              : <button type="button" className="secondary-action" disabled={saving || uncertain} onClick={()=>{setFormOpen(false);setEditNotice("");setEditAsset(selected);}}>تعديل بيانات الأصل</button>}
            <div className="detail-section"><h3>الإجراءات المتبقية</h3><p>مراجعة الحقوق واستخدام الأصل في حملة ليست مفعّلة في هذا المسار.</p></div>
          </>}
        </aside>
      </section>
    </main>
  );
}
