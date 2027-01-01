import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Layers, Plus, RefreshCw, ShieldCheck, Trash2 } from "lucide-react";
import { makeDataSourceApi } from "../utils/dataSourceApi.js";
import {
  makeChannelMetadataApi, channelCreateBody, channelRemovable, sameChannel,
  channelUnknown,channelErrorText,channelRecoveryExpired,newChannelKey
} from "../utils/channelMetadataApi.js";

const blank = { displayName:"", provider:"", channelType:"", dataSourceId:"" };
const emptyList = {status:"loading",rows:[],nextCursor:null,error:""};
const emptyDetail = {status:"idle",channel:null,error:""};
const statusLabels = {not_connected:"غير متصل",connected:"متصل",error:"خطأ اتصال",expired:"انتهت صلاحية الاتصال"};
const fields = [["displayName","اسم القناة"],["provider","مزود القناة"],["channelType","نوع القناة"]];
const time = value => new Date(value).toLocaleString("ar-SA");
const uncertainText = (error,message) => message+(error?.requestId ? " (مرجع الطلب: "+error.requestId+")":"");

function Status({channel}) {
  return <span className={"status "+({connected:"green",error:"red"}[channel.connectionStatus]??"slate")}>{statusLabels[channel.connectionStatus]}</span>;
}
function Info({label,value}) {
  return <div className="info-row"><span>{label}</span><strong style={{overflowWrap:"anywhere"}}>{value}</strong></div>;
}
function ExactMetadata({metadata,sources=[]}) {
  const source=sources.find(row=>row.id===metadata.dataSourceId);
  return <>
    <Info label="اسم القناة" value={metadata.displayName}/>
    <Info label="المزود" value={metadata.provider}/>
    <Info label="نوع القناة" value={metadata.channelType}/>
    <Info label="المصدر المرتبط" value={metadata.dataSourceId ? (source ? source.displayName+" — "+metadata.dataSourceId : metadata.dataSourceId) : "بلا مصدر"}/>
  </>;
}
function CreatePanel({draft,setDraft,sources,sourceMore,prepare,preview,unknown,recoveryExpired,reconciled,confirm,cancel,finish,busy}) {
  if (preview) return <section className="panel live-source-form" aria-label="معاينة إنشاء القناة">
    <h2>معاينة إنشاء القناة</h2>
    <ExactMetadata metadata={preview.metadata} sources={sources.rows}/>
    <Info label="انتهاء التأكيد" value={time(preview.expiresAt)}/>
    <p>سجل وصفي غير متصل. يتطلب الحفظ تأكيدًا منفصلًا من مالك أو مدير مخول. لا يُنشئ اتصالًا خارجيًا.</p>
    {unknown && <p role="alert">قد تكون القناة قد حُفظت بالفعل. أعد الطلب نفسه بالمفتاح والتأكيد نفسيهما للتحقق دون إنشاء مكرر. لا تغادر المركز ما دامت النتيجة مجهولة.</p>}
    {recoveryExpired && <p role="alert">انتهت نافذة الاسترجاع الآمن. راجع القائمة كاملة أو اطلب التحقق المستقل من مسؤول مخول قبل البدء بإنشاء جديد.</p>}
    <div className="action-row">
      {!recoveryExpired && <button type="button" className="primary-button" disabled={busy} onClick={confirm}>{unknown ? "التحقق بإعادة طلب حفظ القناة" : "تأكيد إنشاء القناة"}</button>}
      {recoveryExpired && <button type="button" className="secondary-button" disabled={busy || !reconciled} onClick={finish}>إنهاء الاسترجاع دون إنشاء</button>}
      <button type="button" className="secondary-button" disabled={busy || unknown} onClick={cancel}>إلغاء المعاينة</button>
    </div>
  </section>;
  return <form className="panel live-source-form" aria-label="إضافة قناة" onSubmit={prepare}>
    <h2>إضافة قناة</h2>
    <p>أدخل البيانات الوصفية فقط. لا تدخل كلمات مرور أو رموز وصول.</p>
    <div className="editor-grid">
      {fields.map(([field,label])=><label className="field" key={field}><span>{label}</span>
        <input value={draft[field]} required disabled={busy} onChange={event=>setDraft(old=>({...old,[field]:event.target.value}))}/>
      </label>)}
      <label className="field"><span>مصدر البيانات (اختياري)</span>
        <select disabled={busy} value={draft.dataSourceId} onChange={event=>setDraft(old=>({...old,dataSourceId:event.target.value}))}>
          <option value="">بلا مصدر</option>
          {sources.rows.map(row=><option key={row.id} value={row.id}>{row.displayName} — {row.provider}</option>)}
        </select>
      </label>
    </div>
    {sources.status==="failed" && <p role="alert">تعذر عرض المصادر. يمكنك إنشاء سجل بلا مصدر. {sources.error}</p>}
    {sources.nextCursor && <button type="button" className="secondary-button" disabled={busy} onClick={sourceMore}>تحميل المزيد من المصادر المتاحة</button>}
    <div className="action-row"><button type="submit" className="primary-button" disabled={busy}>عرض معاينة الإنشاء</button><button className="secondary-button" type="button" disabled={busy} onClick={cancel}>إلغاء</button></div>
  </form>;
}
function ChannelDetails({detail,name,setName,busy,rename,prepareRemove,removePreview,remove,cancel}) {
  if (detail.status==="loading") return <output>جاري تحميل تفاصيل القناة...</output>;
  if (detail.status==="failed") return <p role="alert">{detail.error}</p>;
  const channel=detail.channel;
  if (!channel) return <p className="empty">اختر قناة لعرض تفاصيلها.</p>;
  return <>
    <div className="detail-title"><div><h2>{channel.displayName}</h2><p>{channel.channelType} · {channel.provider}</p></div><Status channel={channel}/></div>
    <Info label="المصدر المرتبط" value={channel.dataSourceId??"بلا مصدر"}/>
    <Info label="دليل القدرات المسجل" value={channel.capabilitySummary??"لا يوجد دليل قدرات مسجل"}/>
    <Info label="آخر تعديل" value={time(channel.updatedAt)}/>
    <form onSubmit={rename}>
      <label className="field"><span>اسم القناة المعدل</span><input value={name} required disabled={busy||!!removePreview} onChange={event=>setName(event.target.value)}/></label>
      <button className="primary-button" disabled={busy||!!removePreview||!name.trim()||name.trim()===channel.displayName} type="submit">حفظ تعديل القناة</button>
    </form>
    {!channelRemovable(channel) && <p>الحذف الوصفي غير متاح لقناة لها حالة اتصال أو دليل قدرات.</p>}
    {channelRemovable(channel) && !removePreview && <div className="action-row"><button className="danger-soft" disabled={busy} onClick={prepareRemove} type="button"><Trash2 size={16}/> طلب حذف القناة</button></div>}
    {removePreview && <fieldset className="warnings-box"><legend>معاينة حذف القناة</legend>
      <ExactMetadata metadata={removePreview.channel}/>
      <Info label="الإصدار الذي سيُحذف" value={removePreview.channel.version}/>
      <Info label="انتهاء التأكيد" value={time(removePreview.expiresAt)}/>
      <p>سيُحذف هذا السجل غير المتصل نهائيًا إذا لم يتغير. لا يؤدي ذلك إلى قطع اتصال خارجي.</p>
      <div className="action-row"><button className="danger-button" disabled={busy} type="button" onClick={remove}>تأكيد حذف القناة نهائيًا</button><button className="secondary-button" disabled={busy} type="button" onClick={cancel}>إلغاء الحذف</button></div>
    </fieldset>}
  </>;
}

export default function LiveChannelConnectionsPanel({styles}) {
  const api=useMemo(()=>makeChannelMetadataApi(),[]);
  const sourceApi=useMemo(()=>makeDataSourceApi(),[]);
  const [list,setList]=useState(emptyList), [detail,setDetail]=useState(emptyDetail);
  const [sources,setSources]=useState(emptyList), [query,setQuery]=useState("");
  const [busy,setBusy]=useState(false), [notice,setNotice]=useState("");
  const [formOpen,setFormOpen]=useState(false), [draft,setDraft]=useState(blank);
  const [name,setName]=useState(""), [preview,setPreview]=useState(null), [removePreview,setRemovePreview]=useState(null);
  const [unknown,setUnknown]=useState(false), [recoveryExpired,setRecoveryExpired]=useState(false), [reconciled,setReconciled]=useState(false);
  const pending=useRef(false), sequence=useRef(0), selectedSequence=useRef(0), intent=useRef(null), recoveryScan=useRef(false);

  const refresh=useCallback(async()=>{
    const current=++sequence.current;
    setList(emptyList);
    try {
      const result=await api.list();
      if (current!==sequence.current) return null;
      setList({status:"ready",...result,error:""});
      return result;
    } catch(error) {
      if (current===sequence.current) setList({status:"failed",rows:[],nextCursor:null,error:channelErrorText(error)});
      return null;
    }
  },[api]);
  const invalidate=useCallback(()=>{sequence.current++;selectedSequence.current++;},[]);
  useEffect(()=>{
    let active=true;
    void Promise.resolve().then(()=>{if(active)return refresh();});
    return ()=>{active=false;invalidate();};
  },[refresh,invalidate]);
  useEffect(()=>{
    if (!unknown) return;
    const warn=event=>{event.preventDefault();event.returnValue="";};
    window.addEventListener("beforeunload",warn);
    return ()=>window.removeEventListener("beforeunload",warn);
  },[unknown]);

  function begin() {
    if(pending.current) return false;
    pending.current=true;setBusy(true);setNotice("");return true;
  }
  function end(){pending.current=false;setBusy(false);}
  function clearDetail(){selectedSequence.current++;setDetail(emptyDetail);setName("");setRemovePreview(null);}
  async function loadDetail(id) {
    const current=++selectedSequence.current;
    setRemovePreview(null);setDetail({status:"loading",channel:null,error:""});
    try {
      const channel=await api.get(id);
      if(current===selectedSequence.current){setDetail({status:"ready",channel,error:""});setName(channel.displayName);}
    } catch(error) {
      if(current===selectedSequence.current)setDetail({status:"failed",channel:null,error:channelErrorText(error)});
    }
  }
  async function reload(){
    if(!begin())return;
    clearDetail();
    try {const result=await refresh();if(recoveryExpired){recoveryScan.current=!!result;setReconciled(!!result&&!result.nextCursor);}}
    finally{end();}
  }
  async function more(){
    if(!list.nextCursor||!begin())return;
    try {
      const result=await api.list(list.nextCursor,list.rows.map(row=>row.id));
      setList(old=>({...old,rows:[...old.rows,...result.rows],nextCursor:result.nextCursor}));
      if(recoveryExpired&&recoveryScan.current&&!result.nextCursor)setReconciled(true);
    }catch(error){setNotice(channelErrorText(error));}finally{end();}
  }
  async function openNew(){
    if(formOpen||!begin())return;
    setFormOpen(true);setDraft(blank);setRemovePreview(null);setSources(emptyList);
    try{const result=await sourceApi.list();setSources({status:"ready",...result,error:""});}
    catch(error){setSources({status:"failed",rows:[],nextCursor:null,error:channelErrorText(error)});}
    finally{end();}
  }
  async function sourceMore(){
    if(!sources.nextCursor||!begin())return;
    try{const result=await sourceApi.list(sources.nextCursor,sources.rows.map(row=>row.id));setSources(old=>({...old,rows:[...old.rows,...result.rows],nextCursor:result.nextCursor}));}
    catch(error){setNotice(channelErrorText(error));}finally{end();}
  }
  function cancelNew(){
    if(unknown||pending.current)return;
    intent.current=null;setPreview(null);setFormOpen(false);setDraft(blank);
  }
  async function prepareNew(event){
    event.preventDefault();if(!begin())return;
    try{
      const result=await api.prepareCreate(channelCreateBody(draft));
      // The server preview, not a mutable form, owns the exact intent/key.
      intent.current={preview:result,key:newChannelKey(),startedAt:Date.now()};
      setPreview(result);
    }catch(error){setNotice(channelErrorText(error));}
    finally{end();}
  }
  async function confirmNew(){
    if(!intent.current||!begin())return;
    const request=intent.current;
    try{
      if(unknown&&channelRecoveryExpired(request.startedAt)){recoveryScan.current=false;setRecoveryExpired(true);setReconciled(false);setNotice("انتهت نافذة الاسترجاع. تحقق من السجل أولًا.");return;}
      if(!unknown&&Date.now()>=Date.parse(request.preview.expiresAt)){intent.current=null;setPreview(null);setNotice("انتهت المعاينة. اطلب معاينة جديدة.");return;}
      const channel=await api.create(request.preview,request.key);
      intent.current=null;setPreview(null);setUnknown(false);setRecoveryExpired(false);setReconciled(false);setFormOpen(false);setDraft(blank);
      setNotice("تم حفظ سجل القناة دون تفعيل اتصال.");
      await Promise.all([refresh(),loadDetail(channel.id)]);
    }catch(error){
      const ambiguous=unknown||channelUnknown(error);
      setUnknown(ambiguous);
      setNotice(ambiguous?uncertainText(error,"تعذر التحقق من حفظ القناة."):channelErrorText(error));
      if(!ambiguous){intent.current=null;setPreview(null);}
    }finally{end();}
  }
  function finishRecovery(){
    if(!recoveryExpired||!reconciled||!recoveryScan.current||list.nextCursor||list.status!=="ready"||pending.current)return;
    intent.current=null;setPreview(null);setUnknown(false);setRecoveryExpired(false);setReconciled(false);setFormOpen(false);setDraft(blank);
    setNotice("أُغلق الاسترجاع دون إنشاء جديد. لا تُعد إنشاء القناة قبل التحقق المستقل من نتيجة الطلب السابق.");
  }
  async function rename(event){
    event.preventDefault();
    const channel=detail.channel;
    if(!channel||formOpen||removePreview||!begin())return;
    try{
      const updated=await api.update(channel.id,name,channel.version);
      setDetail({status:"ready",channel:updated,error:""});setName(updated.displayName);setNotice("تم حفظ اسم القناة.");
    }catch(error){
      setNotice(channelUnknown(error)?uncertainText(error,"تعذر التحقق من تعديل القناة. تحقق من سجلها."):channelErrorText(error));
      await loadDetail(channel.id);
    }finally{await refresh();end();}
  }
  async function prepareRemoval(){
    const channel=detail.channel;
    if(!channelRemovable(channel)||formOpen||!begin())return;
    try{
      const result=await api.prepareRemove(channel.id);
      if(!sameChannel(result.channel,channel)){
        setNotice("تغير سجل القناة. راجع النسخة الحالية واطلب معاينة جديدة.");await loadDetail(channel.id);return;
      }
      setRemovePreview(result);
    }catch(error){setNotice(channelErrorText(error));await loadDetail(channel.id);}
    finally{end();}
  }
  async function remove(){
    const current=removePreview;
    if(!current||!begin())return;
    try{
      if(Date.now()>=Date.parse(current.expiresAt)){setNotice("انتهت معاينة الحذف. اطلب معاينة جديدة.");setRemovePreview(null);return;}
      await api.remove(current);clearDetail();setNotice("تم حذف سجل القناة.");
    }catch(error){
      setNotice(channelUnknown(error)?uncertainText(error,"تعذر التحقق من الحذف. راجع القائمة قبل إعادة المحاولة."):channelErrorText(error));
      clearDetail();
      if(error.errorCode==="conflict.version_mismatch"||error.errorCode==="review.required")await loadDetail(current.channel.id);
    }finally{await refresh();end();}
  }

  const needle=query.trim().toLowerCase();
  const rows=list.rows.filter(row=>[row.displayName,row.provider,row.channelType].some(value=>value.toLowerCase().includes(needle)));
  return <main dir="rtl" className="data-sources-page">
    <style>{styles}</style>
    <section className="page-hero"><div><h1>إدارة القنوات</h1><p>تسجيل القنوات وربطها بمصادر بيانات المتجر دون تفعيل اتصال خارجي.</p></div>
      <div className="hero-actions"><button className="secondary-button" disabled={busy||formOpen} type="button" onClick={openNew}><Plus size={16}/> إضافة قناة</button><button className="secondary-button" type="button" disabled={busy} onClick={reload}><RefreshCw size={16}/> إعادة تحميل القنوات</button></div>
    </section>
    <section className="governance-strip"><ShieldCheck size={20}/><div><strong>إدارة السجلات الوصفية</strong><span>الحالة والقدرات من الخادم فقط. لا تُفعّل القناة بمجرد تسجيلها.</span></div></section>
    {notice&&<output className="panel live-source-notice">{notice}</output>}
    {formOpen&&<CreatePanel draft={draft} setDraft={setDraft} sources={sources} sourceMore={sourceMore} prepare={prepareNew} preview={preview} unknown={unknown} recoveryExpired={recoveryExpired} reconciled={reconciled&&!list.nextCursor} confirm={confirmNew} cancel={cancelNew} finish={finishRecovery} busy={busy}/>}
    <section className="tools-row"><label className="search-box"><span>البحث في القنوات المحملة</span><input value={query} onChange={event=>setQuery(event.target.value)} placeholder="الاسم أو المزود أو النوع"/></label><strong>{list.status==="ready"?list.rows.length+(list.nextCursor?" سجل محمّل (القائمة غير مكتملة)":" قناة"): "العدد غير متاح"}</strong></section>
    <div className="main-layout">
      <section className="panel"><h2><Layers size={20}/> قائمة القنوات</h2>
        {list.status==="loading"&&<output>جاري تحميل القنوات...</output>}
        {list.status==="failed"&&<p role="alert">تعذر التحقق من القنوات. {list.error}</p>}
        {list.status==="ready"&&!rows.length&&<p className="empty">{list.rows.length?"لا توجد نتائج مطابقة في السجلات المحملة.":"لا توجد قنوات مسجلة."}</p>}
        <div className="source-list">{rows.map(channel=><button key={channel.id} type="button" className={"live-source-row live-channel-row "+(detail.channel?.id===channel.id?"selected":"")} disabled={busy||formOpen} onClick={()=>{if(!pending.current)void loadDetail(channel.id);}}><div className="source-main"><strong>{channel.displayName}</strong><span>{channel.channelType} · {channel.provider}</span></div><Status channel={channel}/></button>)}</div>
        {list.nextCursor&&<button className="secondary-button" disabled={busy} type="button" onClick={more}>تحميل المزيد من القنوات</button>}
      </section>
      <section className="panel detail-panel"><ChannelDetails detail={detail} name={name} setName={setName} busy={busy||formOpen||list.status!=="ready"} rename={rename} prepareRemove={prepareRemoval} removePreview={removePreview} remove={remove} cancel={()=>setRemovePreview(null)}/></section>
    </div>
  </main>;
}
