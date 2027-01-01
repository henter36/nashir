import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Database, Plus, RefreshCw, ShieldCheck, Trash2 } from "lucide-react";
import { makeDataSourceApi, newSourceKey, sourceCreateBody } from "../utils/dataSourceApi.js";

const blank = { displayName: "", type: "", provider: "" };
const statusLabels = { not_connected: "غير متصل", connected: "متصل", error: "خطأ اتصال", expired: "انتهت صلاحية الاتصال" };
const fields = [["displayName", "اسم المصدر"], ["type", "نوع المصدر"], ["provider", "المزود"]];
const errorText = error => error?.message || "تعذر التحقق من نتيجة الطلب.";
const uncertainResult = error => !error.status || error.status >= 500 || error.status === 429;
const date = value => new Date(value).toLocaleString("ar-SA");

function SourceStatus({source}) {
  const tone = source.connectionStatus === "connected" ? "green" : source.connectionStatus === "error" ? "red" : "slate";
  return <span className={"status " + tone}>{statusLabels[source.connectionStatus]}</span>;
}
function Info({label,value}) {
  return <div className="info-row"><span>{label}</span><strong>{value}</strong></div>;
}
function CreateForm({draft, setDraft, save, busy, uncertain, close}) {
  return <form className="panel live-source-form" onSubmit={save} aria-label="إضافة مصدر">
    <h2>إضافة مصدر بيانات</h2>
    <p>سجل وصفي فقط. لا تدخل أسرارًا أو مفاتيح API.</p>
    <div className="editor-grid">
      {fields.map(([field,label]) => <label className="field" key={field}><span>{label}</span>
        <input required value={draft[field]} disabled={busy || uncertain} onChange={event => setDraft(prev => ({...prev,[field]:event.target.value}))} />
      </label>)}
    </div>
    {uncertain && <p role="alert">قد يكون المصدر قد حُفظ بالفعل. أعد الطلب نفسه للتحقق دون تكراره، ولا تغادر الصفحة قبل التحقق.</p>}
    <div className="action-row">
      <button className="primary-button" disabled={busy} type="submit">{uncertain ? "التحقق بإعادة طلب الحفظ" : "حفظ المصدر"}</button>
      <button className="secondary-button" disabled={busy || uncertain} type="button" onClick={close}>إلغاء</button>
    </div>
  </form>;
}
function SourceDetails({detail, busy, name, setName, rename, remove, confirmDelete, setConfirmDelete}) {
  if (detail.status === "loading") return <p role="status">جاري تحميل تفاصيل المصدر...</p>;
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
        <div className="warnings-box" role="group" aria-label="تأكيد حذف المصدر">
          <p>سيُحذف «{source.displayName}» نهائيًا إذا لم يكن مرتبطًا بقناة. لا يمكن التراجع.</p>
          <div className="action-row">
            <button className="danger-button" disabled={busy} type="button" onClick={remove}>تأكيد الحذف النهائي</button>
            <button className="secondary-button" disabled={busy} type="button" onClick={()=>setConfirmDelete(false)}>إلغاء الحذف</button>
          </div>
        </div>}
    </div>
  </>;
}

export default function LiveDataSourcesHub({styles}) {
  const api = useMemo(()=>makeDataSourceApi(), []);
  const [list,setList] = useState({status:"loading",rows:[],error:""});
  const [detail,setDetail] = useState({status:"idle",source:null,error:""});
  const [query,setQuery] = useState("");
  const [formOpen,setFormOpen] = useState(false);
  const [draft,setDraft] = useState(blank);
  const [name,setName] = useState("");
  const [confirmDelete,setConfirmDelete] = useState(false);
  const [notice,setNotice] = useState("");
  const [busy,setBusy] = useState(false);
  const [uncertain,setUncertain] = useState(false);
  const loadSequence = useRef(0), detailSequence = useRef(0), pending = useRef(false), intent = useRef(null);

  const refresh = useCallback(async () => {
    const sequence = ++loadSequence.current;
    setList({status:"loading",rows:[],error:""});
    try {
      const rows = await api.list();
      if (sequence === loadSequence.current) setList({status:"ready",rows,error:""});
    } catch (error) {
      if (sequence === loadSequence.current) setList({status:"failed",rows:[],error:errorText(error)});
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
  }
  async function select(id) {
    if (pending.current) return;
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
      if (!intent.current) intent.current={body:sourceCreateBody(draft),key:newSourceKey(),time:Date.now()};
      if (Date.now()-intent.current.time >= 23*60*60*1000) {
        setNotice("تعذر ضمان إعادة الطلب بالمفتاح نفسه بعد انتهاء نافذة الحفظ. تحقق من السجل قبل أي إنشاء جديد.");
        return;
      }
      const source=await api.create(intent.current.body,intent.current.key);
      intent.current=null;
      setUncertain(false);
      setDraft(blank);
      setFormOpen(false);
      detailSequence.current++;
      setDetail({status:"ready",source,error:""});
      setName(source.displayName);
      setNotice("تم حفظ سجل المصدر دون تفعيل الاتصال.");
      await refresh();
    } catch (error) {
      const unknown=uncertain || uncertainResult(error);
      setUncertain(unknown);
      setNotice(unknown ? "تعذر التحقق من الحفظ." : errorText(error));
      if (!unknown) intent.current=null;
    } finally { end(); }
  }
  async function rename(event) {
    event.preventDefault();
    if (!detail.source || !begin()) return;
    try {
      const source=await api.update(detail.source.id,name);
      setDetail({status:"ready",source,error:""});
      setName(source.displayName);
      setNotice("تم حفظ اسم المصدر.");
    } catch (error) {
      setNotice(uncertainResult(error) ? "تعذر التحقق من التعديل. أعد اختيار المصدر بعد تحديث القائمة." : errorText(error));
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
      setNotice(uncertainResult(error) ? "تعذر التحقق من الحذف. تحقق من القائمة قبل إعادة المحاولة." : errorText(error));
      resetDetail();
    } finally { await refresh(); end(); }
  }
  const needle=query.trim().toLowerCase();
  const rows=list.rows.filter(row=>[row.displayName,row.type,row.provider].some(value=>value.toLowerCase().includes(needle)));
  const blocked=busy || uncertain;
  return <main className="data-sources-page" dir="rtl">
    <style>{styles}</style>
    <section className="page-hero">
      <div><h1>مصادر البيانات والتكاملات</h1><p>إدارة سجلات مصادر المتجر والقنوات. الربط والمزامنة الفعليان غير مفعّلين.</p></div>
      <div className="hero-actions">
        <button className="secondary-button" disabled={blocked || list.status!=="ready" || formOpen} type="button" onClick={()=>{setFormOpen(true);setConfirmDelete(false);}}><Plus size={16}/> إضافة مصدر</button>
        <button className="secondary-button" disabled={busy} type="button" onClick={reload}><RefreshCw size={16}/> إعادة تحميل المصادر</button>
      </div>
    </section>
    <section className="governance-strip"><ShieldCheck size={20}/><div><strong>سجلات فعلية — دون تفعيل تكامل</strong><span>حالة الاتصال والمزامنة من الخادم فقط. لا يتم فحص المتاجر أو إنشاء نتائج تحليل هنا.</span></div></section>
    {notice && <section className="panel" role="status">{notice}</section>}
    {formOpen && <CreateForm draft={draft} setDraft={setDraft} busy={busy} uncertain={uncertain} save={save} close={()=>{setFormOpen(false);setDraft(blank);intent.current=null;}}/>}
    <section className="tools-row">
      <label className="search-box"><span>البحث في المصادر</span><input value={query} onChange={event=>setQuery(event.target.value)} placeholder="الاسم أو النوع أو المزود" /></label>
      <strong>{list.status==="ready" ? list.rows.length+" سجل مصدري" : "العدد غير متاح"}</strong>
    </section>
    <div className="main-layout">
      <section className="panel">
        <h2><Database size={20}/> قائمة المصادر</h2>
        {list.status==="loading" && <p role="status">جاري تحميل المصادر...</p>}
        {list.status==="failed" && <p role="alert">لم يتم التحقق من المصادر. {list.error}</p>}
        {list.status==="ready" && !rows.length && <p className="empty">{list.rows.length ? "لا توجد نتائج مطابقة." : "لا توجد مصادر مسجلة."}</p>}
        <div className="source-list">{rows.map(row=><button type="button" className={"live-source-row "+(detail.source?.id===row.id?"selected":"")} key={row.id} disabled={blocked} onClick={()=>select(row.id)}><div className="source-main"><strong>{row.displayName}</strong><span>{row.type} · {row.provider}</span></div><SourceStatus source={row}/></button>)}</div>
      </section>
      <section className="panel detail-panel"><SourceDetails detail={detail} busy={blocked || list.status!=="ready"} name={name} setName={setName} rename={rename} remove={remove} confirmDelete={confirmDelete} setConfirmDelete={setConfirmDelete}/></section>
    </div>
  </main>;
}
