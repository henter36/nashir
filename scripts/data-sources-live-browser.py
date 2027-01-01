"""Actual local source Hub acceptance, with isolated PostgreSQL, Vite and Fastify.
Run only after starting explicitly authorized loopback test services.
"""
import atexit
import json
import os
import subprocess
import re
from http.client import HTTPConnection
from pathlib import Path
from urllib.parse import urlparse
from playwright.sync_api import sync_playwright, expect

if os.environ.get("NASHIR_SOURCE_BROWSER_TEST") != "1":
    raise SystemExit("Explicit isolated local test authorization required.")
DB = os.environ.get("TEST_DATABASE_URL", "")
parsed = urlparse(DB)
assert parsed.hostname == "127.0.0.1" and re.fullmatch(r"/nashir_sources_ui_test_\d+", parsed.path), "Isolated source browser DB required"
ORIGIN = "http://127.0.0.1:5173"
A = "/workspaces/workspace-a/data-sources"
B = "/workspaces/workspace-b/data-sources"
AUTH = {"x-nashir-local-actor-id":"source-browser-test", "x-nashir-local-workspaces":"workspace-a,workspace-b", "x-nashir-granted-permissions":"nashir.data_sources.read,nashir.data_sources.manage"}
NAME = "SOURCE-RECOVERY"
MOCK = "MOCK-SOURCE-HIDDEN"
FOREIGN = "FOREIGN-SOURCE"
RELOAD = "إعادة تحميل المصادر"
ROW = ".live-source-row"
EDIT_NAME = "اسم المصدر المعدل"
DELETE_BUTTON = "حذف المصدر"

def request(path, method="GET", body=None, key=None, version=None):
    headers = dict(AUTH)
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        headers["Content-Type"] = "application/json"
    if key:
        headers["Idempotency-Key"] = key
    if version is not None:
        headers["X-Resource-Version"]=str(version)
    # Fixed loopback target and explicit API path/method allowlist; never
    # construct an arbitrary URL from server-returned content.
    if not re.fullmatch(r"/workspaces/workspace-[ab]/data-sources(?:/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})?", path):
        raise ValueError("Unexpected local test API path")
    if method not in ("GET", "POST", "PATCH"):
        raise ValueError("Unexpected local test API method")
    connection = HTTPConnection("127.0.0.1", 5173, timeout=10)
    try:
        connection.request(method, path, body=data, headers=headers)
        with connection.getresponse() as result:
            assert result.status in (200, 201), result.status
            return json.load(result)
    finally:
        connection.close()

def seed_source(path,name,key):
    return request(path,"POST",{"displayName":name,"provider":"Declared","type":"Store"},key)["data"]

def link_fixture():
    # A deliberate database fixture uses only the isolated test database and a
    # same-workspace metadata link. No ChannelConnection API or provider.
    subprocess.run(["node","--input-type=module","-e", r"""
import pg from 'pg';
const url = new URL(process.env.TEST_DATABASE_URL);
if (url.hostname !== '127.0.0.1' || !/^\/nashir_sources_ui_test_\d+$/.test(url.pathname)) throw Error('test DB required');
const client = new pg.Client({connectionString:url.toString()});
await client.connect();
try { const result=await client.query("INSERT INTO channel_connections (id,workspace_id,data_source_id,provider,channel_type,display_name,version) SELECT 'fixture-channel',workspace_id,id,'declared','social','Fixture channel',1 FROM data_sources WHERE workspace_id='workspace-a' AND display_name='RENAMED-SOURCE'"); if(result.rowCount!==1) throw Error("expected one fixture source"); }
finally { await client.end(); }
"""],cwd=Path(__file__).resolve().parents[1]/"apps/api",check=True)

def cleanup_fixture(cwd=Path(__file__).resolve().parents[1]/"apps/api"):
    # The preflight requires both fixture workspaces empty and the runner
    # provisions a dedicated test DB. Only fixed test workspaces/actor are removed.
    subprocess.run(["node","--input-type=module","-e", r"""
import pg from 'pg';
const url = new URL(process.env.TEST_DATABASE_URL);
if (url.hostname !== '127.0.0.1' || !/^\/nashir_sources_ui_test_\d+$/.test(url.pathname)) throw Error('test DB required');
const client = new pg.Client({connectionString:url.toString()});
await client.connect();
try {
  await client.query("BEGIN");
  const channel = await client.query("SELECT workspace_id,id,version FROM channel_connections WHERE workspace_id='workspace-a' AND id='fixture-channel' FOR UPDATE");
  for(const row of channel.rows) {
    await client.query("SELECT set_config('nashir.metadata_write_intent', jsonb_build_array('channel_connections'::text,'DELETE'::text,$1::text,$2::text,$3::integer)::text,true)",[row.workspace_id,row.id,row.version]);
    await client.query("DELETE FROM channel_connections WHERE workspace_id=$1 AND id=$2 AND version=$3",[row.workspace_id,row.id,row.version]);
  }
  const sources = await client.query("SELECT workspace_id,id,version FROM data_sources WHERE workspace_id IN ('workspace-a','workspace-b') FOR UPDATE");
  for(const row of sources.rows) {
    await client.query("SELECT set_config('nashir.metadata_write_intent', jsonb_build_array('data_sources'::text,'DELETE'::text,$1::text,$2::text,$3::integer)::text,true)",[row.workspace_id,row.id,row.version]);
    await client.query("DELETE FROM data_sources WHERE workspace_id=$1 AND id=$2 AND version=$3",[row.workspace_id,row.id,row.version]);
  }
  await client.query("DELETE FROM idempotency_records WHERE workspace_id IN ('workspace-a','workspace-b') AND actor_id='source-browser-test' AND operation_name='data_source.create'");
  await client.query("DELETE FROM audit_events WHERE workspace_id IN ('workspace-a','workspace-b') AND actor_id='source-browser-test' AND resource_type='data_source'");
  await client.query("COMMIT");
} finally { await client.end(); }
"""],cwd=cwd,check=True)

assert request(A)["meta"]["count"] == 0 and request(B)["meta"]["count"] == 0
atexit.register(cleanup_fixture)
seed_source(B,FOREIGN,"source-foreign-001")
calls=[]
errors=[]
flags={"lose":2,"deny":False,"deny_write":False,"manage_only":False}
with sync_playwright() as p:
    browser=p.chromium.launch(executable_path=os.environ.get("NASHIR_CHROMIUM_EXECUTABLE"),headless=True,args=["--no-sandbox"])
    page=browser.new_page(viewport={"width":1440,"height":960})
    page.set_default_timeout(12000)
    page.on("pageerror",lambda error: errors.append(str(error)))
    page.add_init_script("localStorage.setItem('nashir_mock_data_sources',JSON.stringify({sources:[{id:'demo',name:'"+MOCK+"',status:'connected',confidence:99}]}))")
    def route_api(route):
        req=route.request
        headers={**req.headers,**AUTH}
        if flags["deny"] and "/data-sources" in req.url:
            headers["x-nashir-granted-permissions"]="nashir.products.read"
        if flags["manage_only"]:
            headers["x-nashir-granted-permissions"]="nashir.data_sources.manage"
        if flags["deny_write"] and req.method in ("POST","PATCH","DELETE"):
            headers["x-nashir-granted-permissions"]="nashir.data_sources.read"
        calls.append((req.method,req.url,headers.get("idempotency-key"),req.post_data,headers.get("x-resource-version")))
        if flags["lose"] and req.method=="POST" and req.url.endswith(A):
            flags["lose"]-=1
            result=route.fetch(headers=headers)
            assert result.status==201
            if flags["lose"]:
                route.abort("failed")
            else:
                route.fulfill(status=408,content_type="application/json",body=json.dumps({"requestId":"timeout-replay"}))
        else:
            route.continue_(headers=headers)
    page.route(ORIGIN+"/workspaces/**",route_api)
    def nav():
        page.locator(".sidebar-nav").get_by_role("button",name="مركز المصادر البياناتية",exact=True).click()
    page.goto(ORIGIN)
    nav()
    expect(page.get_by_text("لا توجد مصادر مسجلة.",exact=True)).to_be_visible()
    expect(page.locator("body")).not_to_contain_text(MOCK)
    expect(page.locator("body")).not_to_contain_text(FOREIGN)
    expect(page.get_by_role("button",name="فحص المصدر المحدد")).to_have_count(0)
    print("PASS actual empty, demo and foreign records isolated, no mock scan")
    page.get_by_role("button",name="إضافة مصدر",exact=True).click()
    page.get_by_label("اسم المصدر",exact=True).fill(NAME)
    page.get_by_label("نوع المصدر",exact=True).fill("Store")
    page.get_by_label("المزود",exact=True).fill("Declared")
    page.get_by_role("button",name="حفظ المصدر",exact=True).click()
    expect(page.get_by_text("قد يكون المصدر قد حُفظ بالفعل.",exact=False)).to_be_visible()
    expect(page.get_by_label("اسم المصدر",exact=True)).to_be_disabled()
    persisted=request(A)["data"]
    assert len(persisted)==1 and persisted[0]["displayName"]==NAME
    original=persisted[0]
    request(A+"/"+original["id"],"PATCH",{"displayName":"CHANGED-SINCE-RECEIPT"},version=original["version"])
    page.get_by_role("button",name="التحقق بإعادة طلب الحفظ").click()
    expect(page.get_by_text("مرجع الطلب: timeout-replay",exact=False)).to_be_visible()
    expect(page.get_by_label("اسم المصدر",exact=True)).to_be_disabled()
    page.get_by_role("button",name="التحقق بإعادة طلب الحفظ").click()
    expect(page.get_by_text("تم حفظ سجل المصدر دون تفعيل الاتصال.",exact=True)).to_be_visible()
    expect(page.locator(ROW)).to_have_count(1)
    posts=[c for c in calls if c[0]=="POST" and c[1].endswith(A)]
    assert len(posts)==3 and posts[0][2] and len({post[2] for post in posts})==1 and len({post[3] for post in posts})==1
    assert original["connectionStatus"]=="not_connected" and original["lastSyncStatus"] is None
    assert set(json.loads(posts[0][3]))=={"displayName","type","provider"}
    expect(page.locator(".detail-panel").get_by_text("CHANGED-SINCE-RECEIPT",exact=True)).to_be_visible()
    expect(page.locator(".detail-panel").get_by_text("غير متصل",exact=True)).to_be_visible()
    expect(page.locator(".detail-panel").get_by_text("لا توجد أدلة مزامنة مسجلة",exact=True)).to_be_visible()
    print("PASS real lost-response recovery, same key/payload, one metadata record and verified status")
    page.reload()
    nav()
    page.locator(ROW).filter(has_text="CHANGED-SINCE-RECEIPT").click()
    expect(page.get_by_label(EDIT_NAME)).to_have_value("CHANGED-SINCE-RECEIPT")
    assert any(c[0]=="GET" and c[1].endswith(A+"/"+original["id"]) for c in calls)
    request(A+"/"+original["id"],"PATCH",{"displayName":"CONCURRENT-EDIT"},version=2)
    page.get_by_label(EDIT_NAME).fill("STALE-EDIT")
    page.get_by_role("button",name="حفظ التعديل").click()
    expect(page.get_by_text("تغير المصدر منذ فتحه.",exact=False)).to_be_visible()
    expect(page.get_by_label(EDIT_NAME)).to_have_value("CONCURRENT-EDIT")
    assert [c[4] for c in calls if c[0]=="PATCH"]==["2"]
    page.get_by_label(EDIT_NAME).fill("RENAMED-SOURCE")
    page.get_by_role("button",name="حفظ التعديل").click()
    expect(page.get_by_text("تم حفظ اسم المصدر.",exact=True)).to_be_visible()
    expect(page.locator(ROW).filter(has_text="RENAMED-SOURCE")).to_be_visible()
    assert request(A+"/"+original["id"])["data"]["displayName"]=="RENAMED-SOURCE"
    assert all(set(json.loads(c[3]))=={"displayName"} for c in calls if c[0]=="PATCH")
    assert [c[4] for c in calls if c[0]=="PATCH"]==["2","3"]
    print("PASS persisted across reload, real detail and PATCH only displayName")
    link_fixture()
    page.get_by_role("button",name=DELETE_BUTTON,exact=True).click()
    expect(page.get_by_text("لا يمكن التراجع.",exact=False)).to_be_visible()
    page.get_by_role("button",name="إلغاء الحذف").click()
    assert not any(c[0]=="DELETE" for c in calls)
    page.get_by_role("button",name=DELETE_BUTTON,exact=True).click()
    page.get_by_role("button",name="تأكيد الحذف النهائي").click()
    expect(page.get_by_text("تعارضت العملية أو أن المصدر مرتبط بقناة.",exact=False)).to_be_visible()
    expect(page.locator(ROW).filter(has_text="RENAMED-SOURCE")).to_be_visible()
    assert request(A+"/"+original["id"])["data"]["id"]==original["id"]
    unlinked=seed_source(A,"UNLINKED-SOURCE","source-unlinked-001")
    page.get_by_role("button",name=RELOAD).click()
    page.locator(ROW).filter(has_text="UNLINKED-SOURCE").click()
    expect(page.get_by_label(EDIT_NAME)).to_have_value("UNLINKED-SOURCE")
    request(A+"/"+unlinked["id"],"PATCH",{"displayName":"UNLINKED-CHANGED"},version=unlinked["version"])
    page.get_by_role("button",name=DELETE_BUTTON,exact=True).click()
    page.get_by_role("button",name="تأكيد الحذف النهائي").click()
    expect(page.get_by_text("تغير المصدر منذ فتحه.",exact=False)).to_be_visible()
    expect(page.get_by_label(EDIT_NAME)).to_have_value("UNLINKED-CHANGED")
    page.get_by_role("button",name=DELETE_BUTTON,exact=True).click()
    page.get_by_role("button",name="تأكيد الحذف النهائي").click()
    expect(page.get_by_text("تم حذف المصدر.",exact=True)).to_be_visible()
    expect(page.locator(ROW).filter(has_text="UNLINKED-CHANGED")).to_have_count(0)
    assert unlinked["id"] not in [source["id"] for source in request(A)["data"]]
    print("PASS explicit delete confirmation, real FK conflict, unlinked 204")
    for index in range(51):
        seed_source(A,"PAGE-"+str(index),"source-page-"+str(index).zfill(3))
    page.get_by_role("button",name=RELOAD).click()
    expect(page.locator(ROW)).to_have_count(52)
    assert any("cursor=" in c[1] for c in calls)
    page.get_by_label("البحث في المصادر").fill("RENAMED-SOURCE")
    expect(page.locator(ROW)).to_have_count(1)
    page.get_by_label("البحث في المصادر").fill("")
    flags["deny"]=True
    page.get_by_role("button",name=RELOAD).click()
    expect(page.get_by_text("لم يتم التحقق من المصادر.",exact=False)).to_be_visible()
    expect(page.locator(ROW)).to_have_count(0)
    expect(page.get_by_text("العدد غير متاح",exact=True)).to_be_visible()
    expect(page.locator("body")).not_to_contain_text(MOCK)
    flags["deny"]=False
    page.get_by_role("button",name=RELOAD).click()
    expect(page.locator(ROW)).to_have_count(52)
    page.locator(ROW).filter(has_text="RENAMED-SOURCE").click()
    flags["deny_write"]=True
    page.get_by_label(EDIT_NAME).fill("FORGED")
    page.get_by_role("button",name="حفظ التعديل").click()
    expect(page.get_by_text("لا تملك الصلاحية المطلوبة للمصادر.",exact=False)).to_be_visible()
    assert request(A+"/"+original["id"])["data"]["displayName"]=="RENAMED-SOURCE"
    flags["deny_write"]=False
    print("PASS pagination (52), search, read/manage denial and recovery without fallback")
    flags["manage_only"]=True
    page.get_by_role("button",name=RELOAD).click()
    expect(page.get_by_text("لم يتم التحقق من المصادر.",exact=False)).to_be_visible()
    page.get_by_role("button",name="إضافة مصدر",exact=True).click()
    page.get_by_label("اسم المصدر",exact=True).fill("MANAGE-ONLY")
    page.get_by_label("نوع المصدر",exact=True).fill("Store")
    page.get_by_label("المزود",exact=True).fill("Declared")
    page.get_by_role("button",name="حفظ المصدر",exact=True).click()
    expect(page.get_by_text("تم حفظ سجل المصدر دون تفعيل الاتصال.",exact=True)).to_be_visible()
    expect(page.locator(".detail-panel").get_by_text("لا تملك الصلاحية المطلوبة للمصادر.",exact=False)).to_be_visible()
    flags["manage_only"]=False
    page.get_by_role("button",name=RELOAD).click()
    expect(page.locator(ROW).filter(has_text="MANAGE-ONLY")).to_be_visible()
    flags["lose"]=2
    page.get_by_role("button",name="إضافة مصدر",exact=True).click()
    page.get_by_label("اسم المصدر",exact=True).fill("EXPIRED-RECOVERY")
    page.get_by_label("نوع المصدر",exact=True).fill("Store")
    page.get_by_label("المزود",exact=True).fill("Declared")
    page.get_by_role("button",name="حفظ المصدر",exact=True).click()
    expect(page.get_by_text("قد يكون المصدر قد حُفظ بالفعل.",exact=False)).to_be_visible()
    page.evaluate("window.originalDateNow=Date.now; Date.now=()=>window.originalDateNow()+24*60*60*1000")
    before = len([c for c in calls if c[0]=="POST"])
    page.get_by_role("button",name="التحقق بإعادة طلب الحفظ").click()
    expect(page.get_by_text("انتهت نافذة الاسترجاع.",exact=False)).to_be_visible()
    expect(page.get_by_role("button",name="إنهاء الاسترجاع دون إعادة إنشاء")).to_be_disabled()
    page.get_by_role("button",name=RELOAD).click()
    expect(page.locator(ROW).filter(has_text="EXPIRED-RECOVERY")).to_be_visible()
    page.get_by_role("button",name="إنهاء الاسترجاع دون إعادة إنشاء").click()
    assert len([c for c in calls if c[0]=="POST"])==before
    page.evaluate("Date.now=window.originalDateNow")
    print("PASS manage-only creation, expired intent fails closed, explicit reconciliation without POST")
    assert not errors,errors
    assert all("/channel-connections" not in call[1] for call in calls)
    page.set_viewport_size({"width":390,"height":844})
    expect(page.get_by_role("heading",name="مصادر البيانات والتكاملات")).to_be_visible()
    expect(page.locator(ROW).first).to_be_visible()
    browser.close()
    print("PASS browser mobile rendering, no JS errors or ChannelConnection calls")

cleanup_fixture()
atexit.unregister(cleanup_fixture)
