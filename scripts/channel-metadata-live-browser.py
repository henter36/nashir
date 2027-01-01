"""Actual loopback ChannelConnection UI/API/PG acceptance, test-only fixture role."""
import json
import os
import re
import subprocess
from pathlib import Path
from http.client import HTTPConnection
from urllib.parse import urlparse
from playwright.sync_api import sync_playwright, expect

if os.environ.get("NASHIR_CHANNEL_BROWSER_TEST") != "1":
    raise SystemExit("Explicit isolated local browser test required.")
db = urlparse(os.environ.get("TEST_DATABASE_URL", ""))
assert db.scheme == "postgresql" and db.hostname == "127.0.0.1" and re.fullmatch(r"/nashir_channels_ui_test_\d+", db.path)
ORIGIN = "http://127.0.0.1:5173"
A = "/workspaces/workspace-a/channel-connections"
B = "/workspaces/workspace-b/channel-connections"
S = "/workspaces/workspace-a/data-sources"
SB = "/workspaces/workspace-b/data-sources"
PERMS = "nashir.channel_connections.read,nashir.channel_connections.manage,nashir.data_sources.read,nashir.data_sources.manage"
AUTH = {"x-nashir-local-actor-id":"channel-browser-owner","x-nashir-local-workspaces":"workspace-a,workspace-b","x-nashir-granted-permissions":PERMS}
FOREIGN_AUTH = {**AUTH,"x-nashir-local-actor-id":"channel-browser-foreign"}
ROW = ".live-channel-row"
EDIT = "اسم القناة المعدل"

def request(path, method="GET", body=None, key=None, confirm=None, version=None, auth=AUTH):
    assert re.fullmatch(r"/workspaces/workspace-[ab]/(?:channel-connections|data-sources)(?:/[A-Za-z0-9_-]+)?", path), path
    assert method in ("GET","POST","PATCH","DELETE")
    headers = dict(auth)
    if body is not None:
        headers["Content-Type"] = "application/json"
    if key: headers["Idempotency-Key"] = key
    if confirm: headers["X-Channel-Confirmation-Id"] = confirm
    if version is not None: headers["X-Resource-Version"] = str(version)
    client = HTTPConnection("127.0.0.1",5173,timeout=15)
    try:
        client.request(method,path,body=json.dumps(body).encode() if body is not None else None,headers=headers)
        with client.getresponse() as response:
            raw=response.read()
            return response.status,json.loads(raw) if raw else None
    finally: client.close()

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
if (url.hostname !== '127.0.0.1' || !/^\/nashir_channels_ui_test_\d+$/.test(url.pathname)) throw Error('isolated DB required');
const action=process.env.NASHIR_TEST_ACTION;
const client=new pg.Client({connectionString:url.toString()});
await client.connect();
try {
  if(action==='cleanup') await client.query("TRUNCATE channel_metadata_confirmations,channel_connections,data_sources,audit_events,idempotency_records");
  else if(action==='empty') {
    const result=await client.query("SELECT (SELECT count(*)::int FROM channel_connections)+(SELECT count(*)::int FROM data_sources)+(SELECT count(*)::int FROM channel_metadata_confirmations)+(SELECT count(*)::int FROM audit_events)+(SELECT count(*)::int FROM idempotency_records) AS count");
    if(result.rows[0].count!==0) throw Error("dedicated test DB must be initially empty");
  } else if(action==='pages') await client.query("INSERT INTO channel_connections(id,workspace_id,provider,channel_type,display_name,version) SELECT 'channel-page-'||i,'workspace-a','declared','social','PAGE-'||i,1 FROM generate_series(1,52) i");
  else throw Error("unknown test action");
} finally { await client.end(); }
"""],cwd=Path(__file__).resolve().parents[1]/"apps/api",env={**os.environ,"NASHIR_TEST_ACTION":action},check=True)

def run():
    source=seed_source(S,"ACTUAL-SOURCE","channel-source-001",AUTH)
    foreign=seed_source(SB,"FOREIGN-SOURCE","channel-foreign-src",FOREIGN_AUTH)
    foreign_meta={"displayName":"FOREIGN-CHANNEL","provider":"declared","channelType":"social","dataSourceId":foreign["id"]}
    foreign_preview=data(B+"/confirmations","POST",{"action":"create","metadata":foreign_meta},201,auth=FOREIGN_AUTH)
    data(B,"POST",foreign_meta,201,confirm=foreign_preview["confirmationId"],key="channel-foreign-01",auth=FOREIGN_AUTH)
    calls=[]
    errors=[]
    flags={"lose":2,"roleless":False,"deny_read":False}

    with sync_playwright() as playwright:
        browser=playwright.chromium.launch(executable_path=os.environ.get("NASHIR_CHROMIUM_EXECUTABLE"),headless=True,args=["--no-sandbox"])
        page=browser.new_page(viewport={"width":1440,"height":960})
        page.set_default_timeout(15000)
        page.on("pageerror",lambda error: errors.append(str(error)))
        def intercept(route):
            req=route.request
            headers={**req.headers,**AUTH}
            if flags["roleless"]:
                headers["x-nashir-local-actor-id"]="roleless-channel-browser"
                headers["x-nashir-role"]="owner"
            if flags["deny_read"]:
                headers["x-nashir-granted-permissions"]="nashir.channel_connections.manage,nashir.data_sources.read"
            calls.append((req.method,req.url,headers.get("idempotency-key"),headers.get("x-channel-confirmation-id"),headers.get("x-resource-version"),req.post_data))
            if flags["lose"] and req.method=="POST" and req.url.endswith(A):
                result=route.fetch(headers=headers)
                assert result.status==201,result.status
                record=result.json()["data"]
                flags["lose"]-=1
                if flags["lose"]:
                    data(A+"/"+record["id"],"PATCH",{"displayName":"RENAMED-AFTER-RECEIPT"},version=1)
                    route.abort("failed")
                else: route.fulfill(status=408,content_type="application/json",body=json.dumps({"requestId":"channel-timeout"}))
            else: route.continue_(headers=headers)
        page.route(ORIGIN+"/workspaces/**",intercept)
        def navigate():
            page.locator(".sidebar-nav").get_by_role("button",name="مركز المصادر البياناتية",exact=True).click()
        def channel_tab():
            page.get_by_role("button",name="القنوات",exact=True).click()
        def start_create():
            page.get_by_role("button",name="إضافة قناة",exact=True).click()
            expect(page.get_by_label("اسم القناة",exact=True)).to_be_visible()
            page.get_by_label("اسم القناة",exact=True).fill("CHANNEL-ONE")
            page.get_by_label("مزود القناة",exact=True).fill("Declared")
            page.get_by_label("نوع القناة",exact=True).fill("social")
        def open_row(name):
            page.locator(ROW).filter(has_text=name).click()
            expect(page.get_by_label(EDIT)).to_have_value(name)

        page.goto(ORIGIN);navigate()
        expect(page.get_by_text("قائمة المصادر",exact=True)).to_be_visible()
        assert not any("/channel-connections" in entry[1] for entry in calls)
        channel_tab()
        expect(page.get_by_text("لا توجد قنوات مسجلة.",exact=True)).to_be_visible()
        expect(page.locator("body")).not_to_contain_text("FOREIGN-CHANNEL")
        start_create()
        page.get_by_label("مصدر البيانات (اختياري)").select_option(source["id"])
        expect(page.get_by_label("مصدر البيانات (اختياري)").locator("option")).to_have_count(2)
        page.get_by_role("button",name="عرض معاينة الإنشاء").click()
        expect(page.get_by_role("region",name="معاينة إنشاء القناة")).to_be_visible()
        assert not any(method=="POST" and url.endswith(A) for method,url,*rest in calls)
        assert data(A)==[]
        page.get_by_role("button",name="مصادر البيانات",exact=True).click()
        channel_tab()
        expect(page.get_by_role("button",name="تأكيد إنشاء القناة")).to_be_visible()
        print("PASS actual source selection, workspace isolation, exact separate preview, tab state preservation")
        page.get_by_role("button",name="تأكيد إنشاء القناة").click()
        expect(page.get_by_text("قد تكون القناة قد حُفظت بالفعل.",exact=False)).to_be_visible()
        expect(page.get_by_role("button",name="إلغاء المعاينة")).to_be_disabled()
        page.get_by_role("button",name="التحقق بإعادة طلب حفظ القناة").click()
        expect(page.get_by_text("مرجع الطلب: channel-timeout",exact=False)).to_be_visible()
        page.get_by_role("button",name="التحقق بإعادة طلب حفظ القناة").click()
        expect(page.get_by_text("تم حفظ سجل القناة دون تفعيل اتصال.",exact=True)).to_be_visible()
        expect(page.get_by_label(EDIT)).to_have_value("RENAMED-AFTER-RECEIPT")
        posts=[entry for entry in calls if entry[0]=="POST" and entry[1].endswith(A)]
        assert len(posts)==3 and posts[0][2] and posts[0][3]
        assert len({(x[2],x[3],x[5]) for x in posts})==1
        records=data(A);assert len(records)==1
        record=records[0]
        assert record["dataSourceId"]==source["id"] and record["version"]==2 and record["connectionStatus"]=="not_connected"
        assert record["capabilitySummary"] is None
        print("PASS lost response and 408 replay exact key/confirmation/body, one row, fresh receipt detail")
        page.reload();navigate();channel_tab();open_row("RENAMED-AFTER-RECEIPT")
        data(A+"/"+record["id"],"PATCH",{"displayName":"CONCURRENT-CHANGE"},version=2)
        page.get_by_label(EDIT).fill("STALE-EDIT")
        page.get_by_role("button",name="حفظ تعديل القناة").click()
        expect(page.get_by_text("تغيرت القناة منذ فتحها.",exact=False)).to_be_visible()
        expect(page.get_by_label(EDIT)).to_have_value("CONCURRENT-CHANGE")
        page.get_by_label(EDIT).fill("CHANNEL-RENAMED")
        page.get_by_role("button",name="حفظ تعديل القناة").click()
        expect(page.get_by_text("تم حفظ اسم القناة.",exact=True)).to_be_visible()
        assert data(A+"/"+record["id"])["version"]==4
        assert [x[4] for x in calls if x[0]=="PATCH" and A in x[1]]==["2","3"]
        assert request(S+"/"+source["id"],"DELETE",version=1)[0]==409
        page.get_by_role("button",name="طلب حذف القناة").click()
        expect(page.get_by_text("معاينة حذف القناة",exact=True)).to_be_visible()
        assert not any(x[0]=="DELETE" and A in x[1] for x in calls)
        data(A+"/"+record["id"],"PATCH",{"displayName":"CHANGED-BEFORE-DELETE"},version=4)
        page.get_by_role("button",name="تأكيد حذف القناة نهائيًا").click()
        expect(page.get_by_text("تغيرت القناة منذ فتحها.",exact=False)).to_be_visible()
        expect(page.get_by_label(EDIT)).to_have_value("CHANGED-BEFORE-DELETE")
        page.get_by_role("button",name="طلب حذف القناة").click()
        page.get_by_role("button",name="تأكيد حذف القناة نهائيًا").click()
        expect(page.get_by_text("تم حذف سجل القناة.",exact=True)).to_be_visible()
        expect(page.get_by_text("لا توجد قنوات مسجلة.",exact=True)).to_be_visible()
        deletes=[x for x in calls if x[0]=="DELETE" and A in x[1]]
        assert [x[4] for x in deletes]==["4","5"] and deletes[0][3]!=deletes[1][3]
        assert request(S+"/"+source["id"],"DELETE",version=1)[0]==204
        print("PASS persisted reload, atomic stale rename/delete, fresh confirmation, actual linked source FK")
        flags["roleless"]=True
        start_create();page.get_by_role("button",name="عرض معاينة الإنشاء").click()
        expect(page.get_by_text("لم يتحقق الخادم من دور المالك أو المدير",exact=False)).to_be_visible()
        assert data(A)==[]
        page.get_by_role("button",name="إلغاء",exact=True).click()
        flags["roleless"]=False
        start_create()
        page.get_by_role("button",name="عرض معاينة الإنشاء").click()
        expect(page.get_by_role("button",name="تأكيد إنشاء القناة")).to_be_visible()
        page.evaluate("window.originalDateNow=Date.now; Date.now=()=>window.originalDateNow()+11*60*1000")
        before=len([entry for entry in calls if entry[0]=="POST" and entry[1].endswith(A)])
        page.get_by_role("button",name="تأكيد إنشاء القناة").click()
        expect(page.get_by_text("انتهت المعاينة. اطلب معاينة جديدة.",exact=True)).to_be_visible()
        assert len([entry for entry in calls if entry[0]=="POST" and entry[1].endswith(A)])==before
        page.evaluate("Date.now=window.originalDateNow")
        page.get_by_role("button",name="إلغاء",exact=True).click()
        flags["deny_read"]=True
        page.get_by_role("button",name="إعادة تحميل القنوات").click()
        expect(page.get_by_text("تعذر التحقق من القنوات.",exact=False)).to_be_visible()
        start_create()
        page.get_by_label("اسم القناة",exact=True).fill("MANAGE-ONLY")
        page.get_by_role("button",name="عرض معاينة الإنشاء").click()
        page.get_by_role("button",name="تأكيد إنشاء القناة").click()
        expect(page.get_by_text("تم حفظ سجل القناة دون تفعيل اتصال.",exact=True)).to_be_visible()
        flags["deny_read"]=False
        manage=data(A)[0]
        assert manage["displayName"]=="MANAGE-ONLY"
        direct=data(A+"/confirmations","POST",{"action":"remove","channelConnectionId":manage["id"]},201)
        assert request(A+"/"+manage["id"],"DELETE",confirm=direct["confirmationId"],version=manage["version"])[0]==204
        page.get_by_role("button",name="إعادة تحميل القنوات").click()
        expect(page.get_by_text("لا توجد قنوات مسجلة.",exact=True)).to_be_visible()
        fixture_sql("pages")
        page.get_by_role("button",name="إعادة تحميل القنوات").click()
        expect(page.locator(ROW)).to_have_count(50)
        flags["lose"]=1
        start_create()
        page.get_by_label("اسم القناة",exact=True).fill("EXPIRED-RECOVERY")
        page.get_by_role("button",name="عرض معاينة الإنشاء").click()
        page.get_by_role("button",name="تأكيد إنشاء القناة").click()
        expect(page.get_by_text("قد تكون القناة قد حُفظت بالفعل.",exact=False)).to_be_visible()
        page.evaluate("Date.now=()=>window.originalDateNow()+24*60*60*1000")
        before=len([entry for entry in calls if entry[0]=="POST" and entry[1].endswith(A)])
        page.get_by_role("button",name="التحقق بإعادة طلب حفظ القناة").click()
        expect(page.get_by_text("انتهت نافذة الاسترجاع الآمن.",exact=False)).to_be_visible()
        expect(page.get_by_role("button",name="إنهاء الاسترجاع دون إنشاء")).to_be_disabled()
        # Traversing the pre-expiry snapshot is not a fresh reconciliation.
        page.get_by_role("button",name="تحميل المزيد من القنوات").click()
        expect(page.get_by_role("button",name="إنهاء الاسترجاع دون إنشاء")).to_be_disabled()
        page.get_by_role("button",name="إعادة تحميل القنوات").click()
        expect(page.locator(ROW).filter(has_text="EXPIRED-RECOVERY")).to_be_visible()
        expect(page.get_by_role("button",name="إنهاء الاسترجاع دون إنشاء")).to_be_disabled()
        page.get_by_role("button",name="تحميل المزيد من القنوات").click()
        page.get_by_role("button",name="إنهاء الاسترجاع دون إنشاء").click()
        expect(page.get_by_text("أُغلق الاسترجاع دون إنشاء جديد.",exact=False)).to_be_visible()
        assert len([entry for entry in calls if entry[0]=="POST" and entry[1].endswith(A)])==before
        page.evaluate("Date.now=window.originalDateNow")
        recovered=data(A)[0]
        direct=data(A+"/confirmations","POST",{"action":"remove","channelConnectionId":recovered["id"]},201)
        assert request(A+"/"+recovered["id"],"DELETE",confirm=direct["confirmationId"],version=recovered["version"])[0]==204
        print("PASS expired preview no POST, manage-only create, expired recovery no duplicate POST")
        page.get_by_role("button",name="إعادة تحميل القنوات").click()
        expect(page.locator(ROW)).to_have_count(50)
        page.get_by_role("button",name="تحميل المزيد من القنوات").click()
        expect(page.locator(ROW)).to_have_count(52)
        page.get_by_label("البحث في القنوات المحملة").fill("PAGE-52")
        expect(page.locator(ROW)).to_have_count(1)
        page.get_by_label("البحث في القنوات المحملة").fill("")
        flags["deny_read"]=True
        page.get_by_role("button",name="إعادة تحميل القنوات").click()
        expect(page.get_by_text("تعذر التحقق من القنوات.",exact=False)).to_be_visible()
        expect(page.locator(ROW)).to_have_count(0)
        expect(page.get_by_role("button",name="إضافة قناة",exact=True)).to_be_enabled()
        flags["deny_read"]=False
        page.get_by_role("button",name="إعادة تحميل القنوات").click()
        expect(page.locator(ROW)).to_have_count(50)
        print("PASS roleless denial despite forged header, real paging, searching, denied read and recovery")
        page.screenshot(path="/tmp/nashir-channel-ui-desktop.png",full_page=False)
        page.set_viewport_size({"width":390,"height":844})
        page.get_by_role("heading",name="إدارة القنوات").scroll_into_view_if_needed()
        page.screenshot(path="/tmp/nashir-channel-ui-mobile.png",full_page=False)
        expect(page.get_by_role("heading",name="إدارة القنوات")).to_be_visible()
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
