import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Database, Plus, RefreshCw, ShieldCheck, Trash2 } from "lucide-react";
import { makeDataSourceApi, newSourceKey, sourceCreateBody, sourceIntentTime, sourceIntentExpired } from "../utils/dataSourceApi.js";

const blank = { displayName: "", type: "", provider: "" };
const statusLabels = { not_connected: "غير متصل", connected: "متصل", error: "خطأ اتصال", expired: "انتهت صلاحية الاتصال" };
const fields = [["displayName", "اسم المصدر"], ["type", "نوع المصدر"], ["provider", "المزود"]];
const withRequestId = (message, error) => error?.requestId ? message + " (مرجع الطلب: " + error.requestId + ")" : message;
const errorText = error => withRequestId(error?.message || "تعذر التحقق من نتيجة الطلب.",error);
const uncertainResult = error => !error.status || error.status >= 500 || [408,429].includes(error.status);
const date = value => new Date(value).toLocaleString("ar-SA");

function SourceStatus({source}) {
  const tone = {connected:"green",error:"red"}[source.connectionStatus] ?? "slate";
  return <span className={"status " + tone}>{statusLabels[source.connectionStatus]}</span>;
}
function Info({label,value}) {
  return <div className="info-row"><span>{label}</span><strong>{value}</strong></div>;
}
function CreateForm({draft, setDraft, save, busy, uncertain, expired, expiryReviewed, abandon, close}) {
  return <form className="panel live-source-form" onSubmit={save} aria-label="إضافة مصدر">
    <h2>إضافة مصدر بيانات</h2>
    <p>سجل وصفي فقط. لا تدخل أسرارًا أو مفاتيح API.</p>
    <div className="editor-grid">
      {fields.map(([field,label]) => <label className="field" key={field}><span>{label}</span>
        <input required value={draft[field]} disabled={busy || uncertain} onChange={event => setDraft(prev => ({...prev,[field]:event.target.value}))} />
      </label>)}
    </div>
    {uncertain && !expired && <p role="alert">قد يكون المصدر قد حُفظ بالفعل. أعد الطلب نفسه للتحقق دون تكراره، ولا تغادر الصفحة قبل التحقق.</p>}
    {expired && <p role="alert">انتهت نافذة الاسترجاع. أعد تحميل القائمة وتحقق من السجل، أو اطلب التحقق من مسؤول مخول. لا تُعد إنشاء المصدر ما دامت نتيجته مجهولة.</p>}
    <div className="action-row">
      {!expired && <button className="primary-button" disabled={busy} type="submit">{uncertain ? "التحقق بإعادة طلب الحفظ" : "حفظ المصدر"}</button>}
      {expired && <button className="secondary-button" disabled={busy || !expiryReviewed} type="button" onClick={abandon}>إنهاء الاسترجاع دون إعادة إنشاء</button>}
      <button className="secondary-button" disabled={busy || uncertain} type="button" onClick={close}>إلغاء</button>
    </div>
  </form>;
}
function SourceDetails({detail, busy, name, setName, rename, remove, confirmDelete, setConfirmDelete}) {
  if (detail.status === "loading") return <output>جاري تحميل تفاصيل المصدر...</output>;
  if (detail.status === "failed") return <p role="alert">{detail.error}</p>;
  const source = detail.source;
  if (!source) return <p className="empty">اختر مصدرًا لعرض تفاصيله.</p>;
  return <>
    <div className="detail-title"><div><h2>{source.displayName}</h2><p>{source.type} · {source.provider}</p></div><SourceStatus source={source}/></div>
    <Info label="حالة المزامنة" value={source.lastSyncStatus ?? "لا توجد أدلة مزامنة مسجلة"}/>
    <Info label="تاريخ الإنشاء" value={date(source.createdAt)}/>
    <Info label="آخر تعديل" value={date(source.updatedAt)}/>
    <form onSubmit={rename}>
      <label className="field"><span>اسم المصدر المعدل</span><input required value={name} disabled={busy || confirmDelete} onChange={event=>setName(event.target.value)}/></label>
      <button className="primary-button" type="submit" disabled={busy || confirmDelete || !name.trim() || name.trim() === source.displayName}>حفظ التعديل</button>
    </form>
    <div className="action-row">
      {!confirmDelete ? <button className="danger-soft" type="button" disabled={busy} onClick={()=>setConfirmDelete(true)}><Trash2 size={16}/> حذف المصدر</button> :
        <fieldset className="warnings-box"><legend>تأكيد حذف المصدر</legend>
          <p>سيُحذف «{source.displayName}» نهائيًا إذا لم يكن مرتبطًا بقناة. لا يمكن التراجع.</p>
          <div className="action-row">
            <button className="danger-button" disabled={busy} type="button" onClick={remove}>تأكيد الحذف النهائي</button>
            <button className="secondary-button" disabled={busy} type="button" onClick={()=>setConfirmDelete(false)}>إلغاء الحذف</button>
          </div>
        </fieldset>}
    </div>
  </>;
}

export default function LiveDataSourcesHub({styles}) {
  const api = useMemo(()=>makeDataSourceApi(), []);
  const [list,setList] = useState({status:"loading",rows:[],nextCursor:null,error:""});
  const [detail,setDetail] = useState({status:"idle",source:null,error:""});
  const [query,setQuery] = useState("");
  const [formOpen,setFormOpen] = useState(false);
  const [draft,setDraft] = useState(blank);
  const [name,setName] = useState("");
  const [confirmDelete,setConfirmDelete] = useState(false);
  const [notice,setNotice] = useState("");
  const [busy,setBusy] = useState(false);
  const [uncertain,setUncertain] = useState(false);
  const [expired,setExpired] = useState(false);
  const [expiryReviewed,setExpiryReviewed] = useState(false);
  const loadSequence = useRef(0), detailSequence = useRef(0), pending = useRef(false), intent = useRef(null);

  const refresh = useCallback(async () => {
    const sequence = ++loadSequence.current;
    setList({status:"loading",rows:[],nextCursor:null,error:""});
    try {
      const result = await api.list();
      if (sequence !== loadSequence.current) return false;
      setList({status:"ready",...result,error:""});
      return true;
    } catch (error) {
      if (sequence === loadSequence.current) setList({status:"failed",rows:[],nextCursor:null,error:errorText(error)});
      return false;
    }
  }, [api]);
  const invalidateLoads = useCallback(()=>{ loadSequence.current++; detailSequence.current++; },[]);
  useEffect(()=>{
    let active = true;
    void Promise.resolve().then(()=>{ if (active) return refresh(); });
    return ()=>{ active=false; invalidateLoads(); };
  },[refresh,invalidateLoads]);

  function resetDetail() {
    detailSequence.current++;
    setDetail({status:"idle",source:null,error:""});
    setConfirmDelete(false);
    setName("");
  }
  async function reload() {
    if (pending.current) return;
    resetDetail();
    await refresh();
    if (expired) setExpiryReviewed(true);
  }
  async function select(id) {
    if (pending.current) return;
    await loadDetail(id);
  }
  async function loadDetail(id) {
    const sequence=++detailSequence.current;
    setConfirmDelete(false);
    setDetail({status:"loading",source:null,error:""});
    try {
      const source=await api.get(id);
      if (sequence===detailSequence.current) {
        setDetail({status:"ready",source,error:""});
        setName(source.displayName);
      }
    } catch (error) {
      if (sequence===detailSequence.current) setDetail({status:"failed",source:null,error:errorText(error)});
    }
  }
  function begin() {
    if (pending.current) return false;
    pending.current=true;
    setBusy(true);
    setNotice("");
    return true;
  }
  function end() {
    pending.current=false;
    setBusy(false);
  }
  async function save(event) {
    event.preventDefault();
    if (!begin()) return;
    try {
      if (!intent.current) intent.current={body:sourceCreateBody(draft),key:newSourceKey(),time:sourceIntentTime()};
      if (sourceIntentExpired(intent.current.time)) {
        setExpired(true);
        setExpiryReviewed(false);
        setNotice("تعذر ضمان إعادة الطلب بالمفتاح نفسه بعد انتهاء نافذة الحفظ. تحقق من السجل قبل أي إنشاء جديد.");
        return;
      }
      const source=await api.create(intent.current.body,intent.current.key);
      intent.current=null;
      setUncertain(false);
      setDraft(blank);
      setFormOpen(false);
      setNotice("تم حفظ سجل المصدر دون تفعيل الاتصال.");
      await Promise.all([refresh(),loadDetail(source.id)]);
    } catch (error) {
      const unknown=uncertain || uncertainResult(error);
      setUncertain(unknown);
      setNotice(unknown ? withRequestId("تعذر التحقق من الحفظ.",error) : errorText(error));
      if (!unknown) intent.current=null;
    } finally { end(); }
  }
  async function rename(event) {
    event.preventDefault();
    if (!detail.source || !begin()) return;
    try {
      // Advisory stale-edit check; atomic compare-and-swap requires a new API contract.
      const current = await api.get(detail.source.id);
      if (current.updatedAt !== detail.source.updatedAt || current.displayName !== detail.source.displayName) {
        setDetail({status:"ready",source:current,error:""});
        setName(current.displayName);
        setNotice("تغير المصدر منذ فتحه. راجع الاسم الحالي قبل إعادة التعديل.");
        return;
      }
      const source=await api.update(detail.source.id,name);
      setDetail({status:"ready",source,error:""});
      setName(source.displayName);
      setNotice("تم حفظ اسم المصدر.");
    } catch (error) {
      setNotice(uncertainResult(error) ? withRequestId("تعذر التحقق من التعديل. أعد اختيار المصدر بعد تحديث القائمة.",error) : errorText(error));
      resetDetail();
    } finally { await refresh(); end(); }
  }
  async function remove() {
    if (!detail.source || !confirmDelete || !begin()) return;
    try {
      await api.remove(detail.source.id);
      setNotice("تم حذف المصدر.");
      resetDetail();
    } catch (error) {
      setNotice(uncertainResult(error) ? withRequestId("تعذر التحقق من الحذف. تحقق من القائمة قبل إعادة المحاولة.",error) : errorText(error));
      resetDetail();
    } finally { await refresh(); end(); }
  }
  async function loadMore() {
    if (!list.nextCursor || !begin()) return;
    try {
      const result=await api.list(list.nextCursor,list.rows.map(row=>row.id));
      setList(previous=>({...previous,rows:[...previous.rows,...result.rows],nextCursor:result.nextCursor}));
    } catch(error) { setNotice(errorText(error)); }
    finally { end(); }
  }
  function abandon() {
    if (!expired || !expiryReviewed || list.nextCursor || pending.current) return;
    intent.current=null;
    setUncertain(false);
    setExpired(false);
    setExpiryReviewed(false);
    setFormOpen(false);
    setDraft(blank);
    setNotice("أُغلق طلب الاسترجاع دون إنشاء سجل جديد. لا تُنشئ مصدرًا بديلًا قبل التحقق من نتيجة الطلب السابق.");
  }
  const needle=query.trim().toLowerCase();
  const rows=list.rows.filter(row=>[row.displayName,row.type,row.provider].some(value=>value.toLowerCase().includes(needle)));
  const blocked=busy || uncertain;
  return <main className="data-sources-page" dir="rtl">
    <style>{styles}</style>
    <section className="page-hero">
      <div><h1>مصادر البيانات والتكاملات</h1><p>إدارة سجلات مصادر المتجر والقنوات. الربط والمزامنة الفعليان غير مفعّلين.</p></div>
      <div className="hero-actions">
        <button className="secondary-button" disabled={blocked || formOpen} type="button" onClick={()=>{setFormOpen(true);setConfirmDelete(false);}}><Plus size={16}/> إضافة مصدر</button>
        <button className="secondary-button" disabled={busy} type="button" onClick={reload}><RefreshCw size={16}/> إعادة تحميل المصادر</button>
      </div>
    </section>
    <section className="governance-strip"><ShieldCheck size={20}/><div><strong>سجلات فعلية — دون تفعيل تكامل</strong><span>حالة الاتصال والمزامنة من الخادم فقط. لا يتم فحص المتاجر أو إنشاء نتائج تحليل هنا.</span></div></section>
    {notice && <output className="panel live-source-notice">{notice}</output>}
    {formOpen && <CreateForm draft={draft} setDraft={setDraft} busy={busy} uncertain={uncertain} expired={expired} expiryReviewed={expiryReviewed && !list.nextCursor} abandon={abandon} save={save} close={()=>{setFormOpen(false);setDraft(blank);intent.current=null;}}/>}
    <section className="tools-row">
      <label className="search-box"><span>البحث في المصادر</span><input value={query} onChange={event=>setQuery(event.target.value)} placeholder="الاسم أو النوع أو المزود" /></label>
      <strong>{list.status==="ready" ? list.rows.length+(list.nextCursor?" سجل محمّل (القائمة غير مكتملة)":" سجل مصدري") : "العدد غير متاح"}</strong>
    </section>
    <div className="main-layout">
      <section className="panel">
        <h2><Database size={20}/> قائمة المصادر</h2>
        {list.status==="loading" && <output>جاري تحميل المصادر...</output>}
        {list.status==="failed" && <p role="alert">لم يتم التحقق من المصادر. {list.error}</p>}
        {list.status==="ready" && !rows.length && <p className="empty">{list.rows.length ? (list.nextCursor ? "لا توجد نتائج مطابقة في السجلات المحمّلة." : "لا توجد نتائج مطابقة.") : "لا توجد مصادر مسجلة."}</p>}
        <div className="source-list">{rows.map(row=><button type="button" className={"live-source-row "+(detail.source?.id===row.id?"selected":"")} key={row.id} disabled={blocked} onClick={()=>select(row.id)}><div className="source-main"><strong>{row.displayName}</strong><span>{row.type} · {row.provider}</span></div><SourceStatus source={row}/></button>)}</div>
        {list.nextCursor && <button className="secondary-button" disabled={busy} type="button" onClick={loadMore}>تحميل المزيد من المصادر</button>}
      </section>
      <section className="panel detail-panel"><SourceDetails detail={detail} busy={blocked || list.status!=="ready"} name={name} setName={setName} rename={rename} remove={remove} confirmDelete={confirmDelete} setConfirmDelete={setConfirmDelete}/></section>
    </div>
  </main>;
}
