"""Actual loopback ChannelConnection UI/API/PG acceptance, test-only fixture role."""
import json
import os
import re
import subprocess
from http.client import HTTPConnection
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import expect, sync_playwright

if not __debug__ or os.environ.get("NASHIR_CHANNEL_BROWSER_TEST") != "1":
    raise SystemExit("Explicit isolated local browser test required.")
db = urlparse(os.environ.get("TEST_DATABASE_URL", ""))
if (
    db.scheme != "postgresql"
    or db.hostname != "127.0.0.1"
    or not re.fullmatch(r"/nashir_channels_ui_test_\d+", db.path)
):
    raise SystemExit("Isolated loopback channel browser DB required.")
ORIGIN = "http://127.0.0.1:5173"
JSON_MEDIA_TYPE = "application/json"
A = "/workspaces/workspace-a/channel-connections"
B = "/workspaces/workspace-b/channel-connections"
S = "/workspaces/workspace-a/data-sources"
SB = "/workspaces/workspace-b/data-sources"
PERMS = "nashir.channel_connections.read,nashir.channel_connections.manage,nashir.data_sources.read,nashir.data_sources.manage"
AUTH = {"x-nashir-local-actor-id":"channel-browser-owner","x-nashir-local-workspaces":"workspace-a,workspace-b","x-nashir-granted-permissions":PERMS}
FOREIGN_AUTH = {**AUTH,"x-nashir-local-actor-id":"channel-browser-foreign"}
ROW = ".live-channel-row"
CANCEL = "إلغاء"
ADD_CHANNEL = "إضافة قناة"
SIDEBAR = ".sidebar-nav"
EDIT = "اسم القناة المعدل"
SAVE_EDIT = "حفظ تعديل القناة"
CONFIRMATIONS = "/confirmations"
CHANNEL_NAME = "اسم القناة"
EMPTY_CHANNELS = "لا توجد قنوات مسجلة."
PREPARE_CREATE = "عرض معاينة الإنشاء"
CONFIRM_CREATE = "تأكيد إنشاء القناة"
RETRY_CREATE = "التحقق بإعادة طلب حفظ القناة"
RELOAD_CHANNELS = "إعادة تحميل القنوات"
MORE_CHANNELS = "تحميل المزيد من القنوات"
SOURCE_LABEL = "مصدر البيانات (اختياري)"
DASHBOARD = "لوحة التحكم"
UNKNOWN_RESULT = "قد تكون القناة قد حُفظت بالفعل."
UNAVAILABLE_CHANNELS = "تعذر التحقق من القنوات."
CONFIRM_REMOVE = "تأكيد حذف القناة نهائيًا"
PREPARE_REMOVE = "طلب حذف القناة"

def request(path, method="GET", body=None, key=None, confirm=None, version=None, auth=AUTH):
    if not re.fullmatch(
        r"/workspaces/workspace-[ab]/(?:channel-connections|data-sources)(?:/[A-Za-z0-9_-]+)?",
        path,
    ) or method not in ("GET", "POST", "PATCH", "DELETE"):
        raise ValueError("Only isolated workspace fixture requests are permitted.")
    headers = dict(auth)
    if body is not None:
        headers["Content-Type"] = JSON_MEDIA_TYPE
    if key:
        headers["Idempotency-Key"] = key
    if confirm:
        headers["X-Channel-Confirmation-Id"] = confirm
    if version is not None:
        headers["X-Resource-Version"] = str(version)
    client = HTTPConnection("127.0.0.1",5173,timeout=15)
    try:
        client.request(method,path,body=json.dumps(body).encode() if body is not None else None,headers=headers)
        with client.getresponse() as response:
            raw=response.read()
            return response.status,json.loads(raw) if raw else None
    finally:
        client.close()

def data(path,method="GET",body=None,status=200,**kwargs):
    code,payload=request(path,method,body,**kwargs)
    assert code==status,(code,payload)
    return payload["data"]

def seed_source(path,name,key,auth):
    return data(path,"POST",{"displayName":name,"type":"store","provider":"declared"},201,key=key,auth=auth)

def fixture_sql(action):
    # Only fixed actions on the dedicated initially-empty test database.
    subprocess.run(["node","--input-type=module","-e",r"""
import pg from 'pg';
const url = new URL(process.env.TEST_DATABASE_URL);
if (url.protocol !== 'postgresql:' || url.hostname !== '127.0.0.1' || !/^\/nashir_channels_ui_test_\d+$/.test(url.pathname)) throw new Error('isolated DB required');
const action=process.env.NASHIR_TEST_ACTION;
const client=new pg.Client({connectionString:url.toString()});
await client.connect();
try {
  if(action==='cleanup') await client.query("TRUNCATE channel_metadata_confirmations,channel_connections,data_sources,audit_events,idempotency_records");
  else if(action==='empty') {
    const result=await client.query("SELECT (SELECT count(*)::int FROM channel_connections)+(SELECT count(*)::int FROM data_sources)+(SELECT count(*)::int FROM channel_metadata_confirmations)+(SELECT count(*)::int FROM audit_events)+(SELECT count(*)::int FROM idempotency_records) AS count");
    if(result.rows[0].count!==0) throw new Error("dedicated test DB must be initially empty");
  } else if(action==='pages') await client.query("INSERT INTO channel_connections(id,workspace_id,provider,channel_type,display_name,version) SELECT 'channel-page-'||i,'workspace-a','declared','social','PAGE-'||i,1 FROM generate_series(1,52) i");
  else if(action==='source_pages') await client.query("INSERT INTO data_sources(id,workspace_id,type,provider,display_name,version) SELECT 'source-page-'||i,'workspace-a','store','declared','SOURCE-PAGE-'||i,1 FROM generate_series(1,52) i");
  else if(action==='expire') await client.query("UPDATE channel_metadata_confirmations SET issued_at=now()-interval '20 minutes',expires_at=now()-interval '10 minutes' WHERE consumed_at IS NULL");
  else throw new Error("unknown test action");
} finally { await client.end(); }
"""],cwd=Path(__file__).resolve().parents[1]/"apps/api",env={**os.environ,"NASHIR_TEST_ACTION":action},check=True)

def intercept_request(route,calls,flags):
    req=route.request
    headers={**req.headers,**AUTH}
    if flags["roleless"]:
        headers["x-nashir-local-actor-id"]="roleless-channel-browser"
        headers["x-nashir-role"]="owner"
    if flags["deny_read"]:
        headers["x-nashir-granted-permissions"]="nashir.channel_connections.manage,nashir.data_sources.read"
    calls.append((req.method,req.url,headers.get("idempotency-key"),headers.get("x-channel-confirmation-id"),headers.get("x-resource-version"),req.post_data))
    if flags.get("invalid_patch_ack") and req.method == "PATCH" and A + "/" in req.url:
        flags["invalid_patch_ack"] = False
        result = route.fetch(headers=headers)
        assert result.status == 200, result.status
        payload = result.json()
        # The server committed a valid revision, but transport returned a stale acknowledgement.
        payload["data"]["version"] = int(headers["x-resource-version"])
        route.fulfill(status=200, content_type=JSON_MEDIA_TYPE, body=json.dumps(payload))
        return
    if flags["lose"] and req.method=="POST" and req.url.endswith(A):
        result=route.fetch(headers=headers)
        assert result.status==201,result.status
        record=result.json()["data"]
        flags["lose"]-=1
        if flags["lose"]:
            data(A+"/"+record["id"],"PATCH",{"displayName":"RENAMED-AFTER-RECEIPT"},version=1)
            route.abort("failed")
        else:
            route.fulfill(status=408, content_type=JSON_MEDIA_TYPE, body=json.dumps({"requestId":"channel-timeout"}))
    else:
        route.continue_(headers=headers)

def navigate(page):
    page.locator(SIDEBAR).get_by_role("button",name="مركز المصادر البياناتية",exact=True).click()
def channel_tab(page):
    page.get_by_role("button",name="القنوات",exact=True).click()
def start_create(page):
    page.get_by_role("button",name=ADD_CHANNEL,exact=True).click()
    expect(page.get_by_label(CHANNEL_NAME,exact=True)).to_be_visible()
    page.get_by_label(CHANNEL_NAME,exact=True).fill("CHANNEL-ONE")
    page.get_by_label("مزود القناة",exact=True).fill("Declared")
    page.get_by_label("نوع القناة",exact=True).fill("social")
def open_row(page,name):
    page.locator(ROW).filter(has_text=name).click()
    expect(page.get_by_label(EDIT)).to_have_value(name)

def seed_fixtures():
    source=seed_source(S,"ACTUAL-SOURCE","channel-source-001",AUTH)
    foreign=seed_source(SB,"FOREIGN-SOURCE","channel-foreign-src",FOREIGN_AUTH)
    foreign_meta={"displayName":"FOREIGN-CHANNEL","provider":"declared","channelType":"social","dataSourceId":foreign["id"]}
    foreign_preview=data(B+CONFIRMATIONS,"POST",{"action":"create","metadata":foreign_meta},201,auth=FOREIGN_AUTH)
    data(B,"POST",foreign_meta,201,confirm=foreign_preview["confirmationId"],key="channel-foreign-01",auth=FOREIGN_AUTH)
    return source


def verify_create_and_replay(page, calls, dialogs, source):
    page.goto(ORIGIN)
    navigate(page)
    expect(page.get_by_text("قائمة المصادر",exact=True)).to_be_visible()
    assert not any("/channel-connections" in entry[1] for entry in calls)
    channel_tab(page)
    expect(page.get_by_text(EMPTY_CHANNELS,exact=True)).to_be_visible()
    expect(page.locator("body")).not_to_contain_text("FOREIGN-CHANNEL")
    start_create(page)
    page.get_by_label(SOURCE_LABEL).select_option(source["id"])
    expect(page.get_by_label(SOURCE_LABEL).locator("option")).to_have_count(2)
    page.get_by_role("button",name=PREPARE_CREATE).click()
    expect(page.get_by_role("region",name="معاينة إنشاء القناة")).to_be_visible()
    assert not any(method=="POST" and url.endswith(A) for method,url,*rest in calls)
    assert data(A)==[]
    page.get_by_role("button",name="مصادر البيانات",exact=True).click()
    channel_tab(page)
    expect(page.get_by_role("button",name=CONFIRM_CREATE)).to_be_visible()
    print("PASS actual source selection, workspace isolation, exact separate preview, tab state preservation")
    page.evaluate("window.delayChannelPost=true")
    page.get_by_role("button",name=CONFIRM_CREATE).click()
    expect(page.get_by_role("button",name=CONFIRM_CREATE)).to_be_disabled()
    assert page.evaluate("!window.dispatchEvent(new Event('beforeunload',{cancelable:true}))")
    page.locator(SIDEBAR).get_by_role("button",name=DASHBOARD,exact=True).click()
    assert len(dialogs)==1
    page.evaluate("window.delayChannelPost=false;window.releaseChannelPost()")
    expect(page.get_by_text(UNKNOWN_RESULT,exact=False)).to_be_visible()
    expect(page.get_by_role("button",name="إلغاء المعاينة")).to_be_disabled()
    page.locator(SIDEBAR).get_by_role("button",name=DASHBOARD,exact=True).click()
    assert len(dialogs)==2
    page.get_by_role("button",name=RETRY_CREATE).click()
    expect(page.get_by_text("مرجع الطلب: channel-timeout",exact=False)).to_be_visible()
    page.get_by_role("button",name=RETRY_CREATE).click()
    expect(page.get_by_text("تم حفظ سجل القناة دون تفعيل اتصال.",exact=True)).to_be_visible()
    expect(page.get_by_label(EDIT)).to_have_value("RENAMED-AFTER-RECEIPT")
    posts=[entry for entry in calls if entry[0]=="POST" and entry[1].endswith(A)]
    assert len(posts)==3 and posts[0][2] and posts[0][3]
    assert len({(x[2],x[3],x[5]) for x in posts})==1
    records = data(A)
    assert len(records) == 1
    record=records[0]
    assert record["dataSourceId"]==source["id"] and record["version"]==2 and record["connectionStatus"]=="not_connected"
    assert record["capabilitySummary"] is None
    print("PASS lost response and 408 replay exact key/confirmation/body, one row, fresh receipt detail")
    return record


def verify_stale_write_and_remove(page, calls, source, record, flags):
    page.reload()
    navigate(page)
    channel_tab(page)
    open_row(page, "RENAMED-AFTER-RECEIPT")
    data(A+"/"+record["id"],"PATCH",{"displayName":"CONCURRENT-CHANGE"},version=2)
    page.get_by_label(EDIT).fill("STALE-EDIT")
    page.get_by_role("button",name=SAVE_EDIT).click()
    expect(page.get_by_text("تغيرت القناة منذ فتحها.",exact=False)).to_be_visible()
    expect(page.get_by_label(EDIT)).to_have_value("CONCURRENT-CHANGE")
    page.get_by_label(EDIT).fill("CHANNEL-RENAMED")
    page.get_by_role("button",name=SAVE_EDIT).click()
    expect(page.get_by_text("تم حفظ اسم القناة.",exact=True)).to_be_visible()
    assert data(A+"/"+record["id"])["version"]==4
    assert [x[4] for x in calls if x[0]=="PATCH" and A in x[1]]==["2","3"]
    flags["invalid_patch_ack"] = True
    page.get_by_label(EDIT).fill("ACK-NEEDS-RELOAD")
    page.get_by_role("button",name=SAVE_EDIT).click()
    expect(page.get_by_text("تعذر التحقق من تعديل القناة.",exact=False)).to_be_visible()
    expect(page.get_by_label(EDIT)).to_have_value("ACK-NEEDS-RELOAD")
    assert data(A+"/"+record["id"])["version"] == 5
    assert request(S+"/"+source["id"],"DELETE",version=1)[0]==409
    page.get_by_role("button",name=PREPARE_REMOVE).click()
    expect(page.get_by_text("معاينة حذف القناة",exact=True)).to_be_visible()
    assert not any(x[0]=="DELETE" and A in x[1] for x in calls)
    data(A+"/"+record["id"],"PATCH",{"displayName":"CHANGED-BEFORE-DELETE"},version=5)
    page.get_by_role("button",name=CONFIRM_REMOVE).click()
    expect(page.get_by_text("تغيرت القناة منذ فتحها.",exact=False)).to_be_visible()
    expect(page.get_by_label(EDIT)).to_have_value("CHANGED-BEFORE-DELETE")
    page.get_by_role("button",name=PREPARE_REMOVE).click()
    page.get_by_role("button",name=CONFIRM_REMOVE).click()
    expect(page.get_by_text("تم حذف سجل القناة.",exact=True)).to_be_visible()
    expect(page.get_by_text(EMPTY_CHANNELS,exact=True)).to_be_visible()
    deletes=[x for x in calls if x[0]=="DELETE" and A in x[1]]
    assert [x[4] for x in deletes]==["5","6"] and deletes[0][3]!=deletes[1][3]
    assert request(S+"/"+source["id"],"DELETE",version=1)[0]==204
    print("PASS persisted reload, atomic stale rename/delete, malformed acknowledgement recovery, linked source FK")


def verify_source_paging(page):
    fixture_sql("source_pages")
    start_create(page)
    expect(page.get_by_label(SOURCE_LABEL).locator("option")).to_have_count(51)
    page.get_by_role("button",name="تحميل المزيد من المصادر المتاحة").click()
    expect(page.get_by_label(SOURCE_LABEL).locator("option")).to_have_count(53)
    page.get_by_role("button",name=CANCEL,exact=True).click()
    print("PASS source picker uses one page and explicit continuation")


def verify_role_expiry_and_manage_only(page, calls, flags):
    flags["roleless"]=True
    start_create(page)
    page.get_by_role("button",name=PREPARE_CREATE).click()
    expect(page.get_by_text("لم يتحقق الخادم من دور المالك أو المدير",exact=False)).to_be_visible()
    assert data(A)==[]
    page.get_by_role("button",name=CANCEL,exact=True).click()
    flags["roleless"]=False
    start_create(page)
    page.get_by_role("button",name=PREPARE_CREATE).click()
    expect(page.get_by_role("button",name=CONFIRM_CREATE)).to_be_visible()
    fixture_sql("expire")
    before=len([entry for entry in calls if entry[0]=="POST" and entry[1].endswith(A)])
    page.get_by_role("button",name=CONFIRM_CREATE).click()
    expect(page.get_by_text("يلزم تأكيد جديد ومطابق",exact=False)).to_be_visible()
    assert len([entry for entry in calls if entry[0]=="POST" and entry[1].endswith(A)])==before+1
    assert data(A)==[]
    page.get_by_role("button",name=CANCEL,exact=True).click()
    flags["deny_read"]=True
    page.get_by_role("button",name=RELOAD_CHANNELS).click()
    expect(page.get_by_text(UNAVAILABLE_CHANNELS,exact=False)).to_be_visible()
    start_create(page)
    page.get_by_label(CHANNEL_NAME,exact=True).fill("MANAGE-ONLY")
    page.get_by_role("button",name=PREPARE_CREATE).click()
    page.evaluate("window.originalDateNow=Date.now; Date.now=()=>window.originalDateNow()+11*60*1000")
    page.get_by_role("button",name=CONFIRM_CREATE).click()
    expect(page.get_by_text("تم حفظ سجل القناة دون تفعيل اتصال.",exact=True)).to_be_visible()
    page.evaluate("Date.now=window.originalDateNow")
    flags["deny_read"]=False
    manage=data(A)[0]
    assert manage["displayName"]=="MANAGE-ONLY"
    direct=data(A+CONFIRMATIONS,"POST",{"action":"remove","channelConnectionId":manage["id"]},201)
    assert request(A+"/"+manage["id"],"DELETE",confirm=direct["confirmationId"],version=manage["version"])[0]==204
    page.get_by_role("button",name=RELOAD_CHANNELS).click()
    expect(page.get_by_text(EMPTY_CHANNELS,exact=True)).to_be_visible()


def verify_channel_paging_and_read_denial(page, flags):
    fixture_sql("pages")
    page.get_by_role("button",name=RELOAD_CHANNELS).click()
    expect(page.locator(ROW)).to_have_count(50)
    page.get_by_role("button",name=MORE_CHANNELS).click()
    expect(page.locator(ROW)).to_have_count(52)
    page.get_by_label("البحث في القنوات المحملة").fill("PAGE-52")
    expect(page.locator(ROW)).to_have_count(1)
    page.get_by_label("البحث في القنوات المحملة").fill("")
    flags["deny_read"]=True
    page.get_by_role("button",name=RELOAD_CHANNELS).click()
    expect(page.get_by_text(UNAVAILABLE_CHANNELS,exact=False)).to_be_visible()
    expect(page.locator(ROW)).to_have_count(0)
    expect(page.get_by_role("button",name=ADD_CHANNEL,exact=True)).to_be_enabled()
    flags["deny_read"]=False
    page.get_by_role("button",name=RELOAD_CHANNELS).click()
    expect(page.locator(ROW)).to_have_count(50)
    print("PASS roleless denial despite forged header, real paging, searching, denied read and recovery")


def verify_expired_recovery(page, calls, flags):
    page.set_viewport_size({"width":390,"height":844})
    page.get_by_role("heading",name="إدارة القنوات").scroll_into_view_if_needed()
    expect(page.get_by_role("heading",name="إدارة القنوات")).to_be_visible()
    flags["lose"]=1
    start_create(page)
    page.get_by_label(CHANNEL_NAME,exact=True).fill("EXPIRED-RECOVERY")
    page.get_by_role("button",name=PREPARE_CREATE).click()
    page.get_by_role("button",name=CONFIRM_CREATE).click()
    expect(page.get_by_text(UNKNOWN_RESULT,exact=False)).to_be_visible()
    page.evaluate("Date.now=()=>window.originalDateNow()+24*60*60*1000")
    before=len([entry for entry in calls if entry[0]=="POST" and entry[1].endswith(A)])
    page.get_by_role("button",name=RETRY_CREATE).click()
    expect(page.get_by_text("انتهت نافذة الاسترجاع الآمن.",exact=False)).to_be_visible()
    page.get_by_role("button",name=RELOAD_CHANNELS).click()
    expect(page.locator(ROW).filter(has_text="EXPIRED-RECOVERY")).to_be_visible()
    page.get_by_role("button",name=MORE_CHANNELS).click()
    expect(page.locator(ROW)).to_have_count(53)
    expect(page.get_by_role("button",name=ADD_CHANNEL,exact=True)).to_be_disabled()
    expect(page.get_by_role("button",name=RETRY_CREATE)).to_have_count(0)
    assert len([entry for entry in calls if entry[0]=="POST" and entry[1].endswith(A)])==before
    assert page.evaluate("!window.dispatchEvent(new Event('beforeunload',{cancelable:true}))")
    page.evaluate("Date.now=window.originalDateNow")
    print("PASS server expiry, skewed browser clock, in-flight navigation guard, expired recovery fails closed")


def run():
    source = seed_fixtures()
    calls=[]
    errors=[]
    dialogs=[]
    flags={"lose":2,"roleless":False,"deny_read":False}

    with sync_playwright() as playwright:
        browser=playwright.chromium.launch(executable_path=os.environ.get("NASHIR_CHROMIUM_EXECUTABLE"),headless=True,args=["--no-sandbox"])
        page=browser.new_page(viewport={"width":1440,"height":960})
        page.set_default_timeout(15000)
        page.on("pageerror",lambda error: errors.append(str(error)))
        page.on("dialog",lambda dialog: (dialogs.append(dialog.message),dialog.accept()))
        page.route(ORIGIN+"/workspaces/**",lambda route: intercept_request(route,calls,flags))

        page.add_init_script("""(() => {
          const original=window.fetch;
          window.fetch=(url,options)=>window.delayChannelPost && options?.method==="POST" && String(url).endsWith("/channel-connections")
            ? new Promise((resolve,reject)=>{window.releaseChannelPost=()=>original(url,options).then(resolve,reject)})
            : original(url,options);
        })()""")
        record = verify_create_and_replay(page, calls, dialogs, source)
        verify_stale_write_and_remove(page, calls, source, record, flags)
        verify_source_paging(page)
        verify_role_expiry_and_manage_only(page, calls, flags)
        verify_channel_paging_and_read_denial(page, flags)
        verify_expired_recovery(page, calls, flags)
        assert not errors,errors
        assert not any(re.search(r"/(connect|credentials|sync|publish)$",entry[1]) for entry in calls)
        print("PASS mobile rendering, no JavaScript errors or provider calls")
        browser.close()

if __name__ == "__main__":
    fixture_sql("empty")
    try:
        run()
    finally:
        fixture_sql("cleanup")
