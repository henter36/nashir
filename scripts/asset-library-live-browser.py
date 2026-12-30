"""Local-only end-to-end acceptance: real Vite proxy, Fastify and isolated PostgreSQL.
Requires explicitly authorized local test servers and Python Playwright/Chromium.
Never injects identity into production or substitutes fixture API responses.
"""
import json
import os
import re
from urllib.request import Request, urlopen
from playwright.sync_api import sync_playwright, expect

if os.environ.get("NASHIR_ASSET_BROWSER_TEST") != "1":
    raise SystemExit("Explicit local test authorization required; use isolated test DB only.")
ORIGIN = "http://127.0.0.1:5173"
A = "/workspaces/workspace-a"
B = "/workspaces/workspace-b"
ASSET_PATH = "/assets"
PRODUCT_PATH = "/products"
ASSET_CARD = ".asset-card"
RELOAD_ASSETS = "إعادة تحميل الأصول"
GRANTS = "nashir.products.read,nashir.products.manage,nashir.assets.read,nashir.assets.manage,nashir.store_profile.read"
AUTH = {"x-nashir-local-actor-id": "asset-browser-test", "x-nashir-local-workspaces": "workspace-a,workspace-b", "x-nashir-granted-permissions": GRANTS}
ASSET_NAME = "REAL-ASSET-RECOVERY"
MOCK = "MOCK-ASSET-DO-NOT-USE"
SOURCE_FAILURE = "لا تملك الصلاحية المطلوبة لمكتبة الأصول."
LINKED_SECTION = "سجلات الأصول المرتبطة بالمنتج"
EDIT_PRODUCT_LABEL = "المنتج المرتبط المعدل"
EDIT_SUCCESS = "تم حفظ التعديلات بنجاح."
EDIT_BUTTON = "تعديل بيانات الأصل"
EDIT_SAVE = "حفظ التعديلات"
EDIT_NAME = "اسم الأصل المعدل"
COMPETING_NAME = "OTHER-ACTOR-EDIT"
RECOVERED_NAME = "LOST-EDIT-RESPONSE"
DETAIL_CARD = ".asset-detail-card"

def post(path, body, key):
    req = Request(ORIGIN + path, data=json.dumps(body).encode(), headers={**AUTH, "Content-Type": "application/json", "Idempotency-Key": key}, method="POST")
    with urlopen(req, timeout=10) as response:
        assert response.status == 201
        return json.load(response)

def read(path):
    with urlopen(Request(ORIGIN + path, headers=AUTH), timeout=10) as response:
        return json.load(response)

assert read(A + ASSET_PATH)["meta"]["count"] == 0, "Requires an empty isolated workspace-a"
one = post(A + PRODUCT_PATH, {"name": "DUPLICATE-PRODUCT-NAME"}, "asset-product-a-001")["product"]
two = post(A + PRODUCT_PATH, {"name": "DUPLICATE-PRODUCT-NAME"}, "asset-product-a-002")["product"]
foreign = post(B + PRODUCT_PATH, {"name": "FOREIGN-PRODUCT"}, "asset-product-b-001")["product"]
post(B + ASSET_PATH, {"name": "FOREIGN-ASSET", "type": "image", "linkedProductId": foreign["productId"]}, "asset-foreign-001")

calls = []
errors = []
external_requests = []
flags = {"lose": True, "deny": False, "lose_edit": False, "deny_write": False}
with sync_playwright() as p:
    browser = p.chromium.launch(executable_path=os.environ.get("NASHIR_CHROMIUM_EXECUTABLE"), headless=True, args=["--no-sandbox"])
    page = browser.new_page(viewport={"width":1440,"height":960})
    page.set_default_timeout(12000)
    def observe(target):
        target.on("pageerror",lambda error: errors.append(str(error)))
        target.on("request",lambda req: external_requests.append(req.url) if "asset-test.invalid" in req.url else None)
    observe(page)
    page.add_init_script("localStorage.setItem('nashir_mock_asset_library', JSON.stringify({assets:[{id:'demo',name:'"+MOCK+"'}]}))")

    def proxy(route):
        request = route.request
        assert request.url.startswith(ORIGIN + "/workspaces/")
        headers = {**request.headers, **AUTH}
        if flags["deny"] and ASSET_PATH in request.url:
            headers["x-nashir-granted-permissions"] = "nashir.products.read"
        if flags["deny_write"] and request.method=="PUT":
            headers["x-nashir-granted-permissions"] = "nashir.assets.read"
        calls.append((request.method, request.url, headers.get("idempotency-key")))
        if flags["lose_edit"] and request.method=="PUT":
            flags["lose_edit"] = False
            result = route.fetch(headers=headers)
            assert result.status == 200
            route.abort("failed")
            return
        if flags["lose"] and request.method=="POST" and request.url.endswith(ASSET_PATH):
            flags["lose"] = False
            # Execute the real network request then discard the actual response.
            result = route.fetch(headers=headers)
            assert result.status == 201
            route.abort("failed")
        else:
            route.continue_(headers=headers)
    page.route(ORIGIN+"/workspaces/**",proxy)

    def nav(name):
        page.locator(".sidebar-nav").get_by_role("button",name=name,exact=True).click()

    def navigate_assets():
        nav("مكتبة الأصول")

    def expect_source(count):
        expect(page.get_by_text(f"مكتبة الأصول الفعلية: {count} سجل وصفي.",exact=True)).to_be_visible()

    def asset_rights_kpi():
        return page.locator(".kpi-card").filter(has_text="حقوق أصول غير معتمدة").locator("strong")

    def refresh_on_focus():
        page.evaluate("window.dispatchEvent(new Event('focus'))")

    def require_scope():
        expect(page.locator("body")).not_to_contain_text(MOCK)
        expect(page.locator("body")).not_to_contain_text("FOREIGN-ASSET")
    page.goto(ORIGIN)
    expect(page.get_by_text("مكتبة الأصول الفعلية فارغة.",exact=True)).to_be_visible()
    expect(asset_rights_kpi()).to_have_text("0")
    require_scope()
    print("PASS dashboard verified empty, not unavailable")
    navigate_assets()
    expect(page.get_by_text("مكتبة الأصول الفعلية فارغة.",exact=True)).to_be_visible()
    expect(page.locator("body")).not_to_contain_text(MOCK)
    expect(page.locator("body")).not_to_contain_text("FOREIGN-ASSET")
    print("PASS actual empty and no seeded/foreign assets")

    page.get_by_role("button",name="إضافة أصل",exact=True).click()
    expect(page.get_by_label("ربط بمنتج").locator("option")).to_have_count(3)
    page.get_by_label("اسم الأصل").fill(ASSET_NAME)
    page.get_by_label("ربط بمنتج").select_option(two["productId"])
    page.get_by_label("فئة الاستخدام المعلنة").select_option("owned")
    page.get_by_label("رابط الأصل (اختياري)").fill("https://asset-test.invalid/metadata-only.jpg")
    page.get_by_role("button",name="حفظ الأصل",exact=True).click()
    expect(page.get_by_role("button",name="إعادة محاولة الحفظ",exact=True)).to_be_visible()
    expect(page.get_by_label("اسم الأصل")).to_be_disabled()
    page.get_by_role("button",name="إعادة محاولة الحفظ",exact=True).click()
    expect(page.get_by_text("حُفظ سجل الأصل في مكتبة الأصول.",exact=False)).to_be_visible()
    expect(page.locator(ASSET_CARD)).to_have_count(1)
    created = read(A+ASSET_PATH)["data"]
    assert len(created)==1 and created[0]["linkedProductId"]==two["productId"] and created[0]["linkedName"]==two["name"]
    assert created[0]["rightsStatus"]=="needs_review" and created[0]["usageRights"]=="owned"
    assert created[0]["linkedProductId"]!=one["productId"]
    asset_posts=[c for c in calls if c[0]=="POST" and c[1].endswith(ASSET_PATH)]
    assert len(asset_posts)==2 and asset_posts[0][2]==asset_posts[1][2]
    print("PASS canonical duplicate-name product link, lost response/retry, one persisted asset, no approval")

    page.locator(ASSET_CARD).filter(has_text=ASSET_NAME).click()
    expect(page.locator(DETAIL_CARD).get_by_text("تحتاج مراجعة",exact=True)).to_be_visible()
    assert any(c[0]=="GET" and c[1].endswith("/assets/"+created[0]["assetId"]) for c in calls)
    page.reload()
    navigate_assets()
    expect(page.get_by_role("button",name=re.compile(ASSET_NAME))).to_be_visible()
    print("PASS real detail endpoint and persistence across reload")

    for i in range(51):
        post(A+ASSET_PATH,{"name":"PAGINATION-"+str(i),"type":"video"},"asset-page-"+str(i))
    page.get_by_role("button",name=RELOAD_ASSETS).click()
    expect(page.locator(ASSET_CARD)).to_have_count(52)
    assert any("cursor=" in c[1] for c in calls)
    expect(page.locator("body")).not_to_contain_text("FOREIGN-ASSET")
    print("PASS real cursor pagination (52 scoped records)")

    flags["deny"]=True
    page.get_by_role("button",name=RELOAD_ASSETS).click()
    expect(page.get_by_text("لم يتم التحقق من مكتبة الأصول.",exact=False)).to_be_visible()
    expect(page.locator(ASSET_CARD)).to_have_count(0)
    expect(page.locator("body")).not_to_contain_text(MOCK)
    flags["deny"]=False
    page.get_by_role("button",name=RELOAD_ASSETS).click()
    expect(page.locator(ASSET_CARD)).to_have_count(52)
    page.get_by_label("البحث في الأصول").fill(ASSET_NAME)
    expect(page.locator(ASSET_CARD)).to_have_count(1)
    print("PASS denied load, no fallback, successful retry and scoped search")
    nav("لوحة التحكم")
    expect_source(52)
    for label,count in (("سجلات صور","1"),("سجلات فيديو","51"),("إجمالي سجلات الأصول","52"),("حقوق غير معتمدة","52")):
        expect(page.locator(".metric-box").filter(has_text=label).locator("strong")).to_have_text(count)
    expect(asset_rights_kpi()).to_have_text("52")
    require_scope()
    flags["deny"]=True
    refresh_on_focus()
    expect(page.get_by_text(SOURCE_FAILURE,exact=True)).to_be_visible()
    expect(asset_rights_kpi()).to_have_text("غير متاح")
    flags["deny"]=False
    page.get_by_role("button",name=RELOAD_ASSETS).click()
    expect_source(52)
    print("PASS dashboard real paginated counts, denied not zero, retry")
    nav("استوديو تحليل المنتج")
    expect_source(52)
    picker=page.locator(".catalog-selector-card select")
    picker.select_option(one["productId"])
    expect(page.get_by_text("لا توجد سجلات أصول مرتبطة بهذا المنتج.",exact=True)).to_be_visible()
    expect(page.locator("body")).not_to_contain_text(ASSET_NAME)
    picker.select_option(two["productId"])
    expect(page.get_by_role("region",name=LINKED_SECTION)).to_contain_text(ASSET_NAME)
    expect(page.get_by_role("region",name=LINKED_SECTION)).to_contain_text("تحتاج مراجعة")
    expect(page.get_by_role("button",name="تحليل المنتج",exact=True)).to_be_disabled()
    flags["deny"]=True
    refresh_on_focus()
    expect(page.get_by_text(SOURCE_FAILURE,exact=True)).to_be_visible()
    expect(page.locator("body")).not_to_contain_text(ASSET_NAME)
    flags["deny"]=False
    page.get_by_role("button",name=RELOAD_ASSETS).click()
    expect(page.get_by_role("region",name=LINKED_SECTION)).to_contain_text(ASSET_NAME)
    require_scope()
    print("PASS product intelligence exact same-name product ID, denied/retry, no inference or analysis")
    page.get_by_role("button",name="استخدام المنتج في معالج الحملات").click()
    expect(page.locator(".product-picker-row select")).to_have_value(two["productId"])
    page.locator(".step-tabs button").filter(has_text="الأصول المتاحة").click()
    expect_source(52)
    expect(page.get_by_role("region",name=LINKED_SECTION)).to_contain_text(ASSET_NAME)
    expect(page.get_by_text("اختيار الأصول للحملة غير متاح",exact=False)).to_be_visible()
    expect(page.get_by_role("button",name="إضافة وربط بالمنتج",exact=False)).to_have_count(0)
    expect(page.locator("input[type=file]")).to_have_count(0)
    flags["deny"]=True
    refresh_on_focus()
    expect(page.get_by_text(SOURCE_FAILURE,exact=True)).to_be_visible()
    expect(page.locator("body")).not_to_contain_text(ASSET_NAME)
    flags["deny"]=False
    page.get_by_role("button",name=RELOAD_ASSETS).click()
    expect(page.get_by_role("region",name=LINKED_SECTION)).to_contain_text(ASSET_NAME)
    require_scope()
    assert len([c for c in calls if c[0]=="POST" and c[1].endswith(ASSET_PATH)])==2,calls
    assert not external_requests,external_requests
    print("PASS campaign metadata only, denied/retry, no selection, external fetch or additional write")
    navigate_assets()
    def current_asset():
        # The edited asset is the latest row; read only the fixed scoped collection.
        rows = read(A+ASSET_PATH)["data"]
        matches = [row for row in rows if row["assetId"]==created[0]["assetId"]]
        assert len(matches)==1
        return matches[0]
    edit_button = page.get_by_role("button",name=EDIT_BUTTON,exact=True)
    save_button = page.get_by_role("button",name=EDIT_SAVE,exact=True)
    recover_button = page.get_by_role("button",name="تحميل النسخة الحالية وإلغاء مسودة التعديل",exact=True)
    edit_name = page.get_by_label(EDIT_NAME)
    detail = page.locator(DETAIL_CARD)
    renamed = "EDITED-CANONICAL-ASSET"
    page.locator(ASSET_CARD).filter(has_text=ASSET_NAME).click()
    edit_button.click()
    expect(page.get_by_role("form",name=EDIT_BUTTON)).to_be_visible()
    assert page.get_by_label(EDIT_PRODUCT_LABEL).locator("option[value='']").evaluate("(option) => option.disabled")
    expect(page.get_by_label(EDIT_PRODUCT_LABEL)).to_have_value(two["productId"])
    edit_name.fill(renamed)
    page.get_by_label(EDIT_PRODUCT_LABEL).select_option(one["productId"])
    save_button.click()
    expect(detail.get_by_text(EDIT_SUCCESS,exact=False)).to_be_visible()
    expect(page.locator(ASSET_CARD).filter(has_text=renamed)).to_be_visible()
    current = current_asset()
    assert current["version"]=="2" and current["linkedProductId"]==one["productId"]
    assert current["rightsStatus"]=="needs_review" and current["usageRights"]=="owned"
    edit_button.click()
    expect(edit_name).to_have_value(renamed)
    edit_name.fill("STALE-DO-NOT-WRITE")
    # A separate browser session with a different actor performs the real update.
    other = browser.new_page(viewport={"width":1440,"height":960})
    observe(other)
    def competitor_proxy(route):
        request = route.request
        assert request.url.startswith(ORIGIN + "/workspaces/")
        headers = {**request.headers, **AUTH, "x-nashir-local-actor-id":"asset-browser-competitor"}
        calls.append((request.method, request.url, headers.get("idempotency-key")))
        route.continue_(headers=headers)
    other.route(ORIGIN+"/workspaces/**",competitor_proxy)
    other.goto(ORIGIN)
    other.locator(".sidebar-nav").get_by_role("button",name="مكتبة الأصول",exact=True).click()
    other.locator(ASSET_CARD).filter(has_text=renamed).click()
    other.get_by_role("button",name=EDIT_BUTTON,exact=True).click()
    other.get_by_label(EDIT_NAME).fill(COMPETING_NAME)
    other.get_by_role("button",name=EDIT_SAVE,exact=True).click()
    expect(other.locator(DETAIL_CARD).get_by_text(EDIT_SUCCESS,exact=False)).to_be_visible()
    other.close()
    competing = current_asset()
    assert competing["version"]=="3"
    save_button.click()
    expect(recover_button).to_be_visible()
    expect(save_button).to_be_disabled()
    assert current_asset()==competing
    recover_button.click()
    expect(detail.get_by_text(COMPETING_NAME,exact=True)).to_be_visible()
    edit_button.click()
    expect(edit_name).to_have_value(COMPETING_NAME)
    print("PASS actual edit and same-name reassignment; competing edit protected by version and explicit recovery")
    edit_name.fill(RECOVERED_NAME)
    flags["lose_edit"]=True
    save_button.click()
    expect(recover_button).to_be_visible()
    expect(save_button).to_be_disabled()
    recovered = current_asset()
    assert recovered["name"]==RECOVERED_NAME and recovered["version"]=="4"
    count_puts = len([c for c in calls if c[0]=="PUT"])
    recover_button.click()
    expect(detail.get_by_text(RECOVERED_NAME,exact=True)).to_be_visible()
    assert len([c for c in calls if c[0]=="PUT"])==count_puts
    edit_button.click()
    edit_name.fill("UNAUTHORIZED-EDIT")
    flags["deny_write"]=True
    save_button.click()
    expect(detail.get_by_text(SOURCE_FAILURE,exact=True)).to_be_visible()
    assert current_asset()==recovered
    flags["deny_write"]=False
    page.get_by_role("button",name="إلغاء التعديل",exact=True).click()
    require_scope()
    assert not external_requests,external_requests
    print("PASS lost actual edit response recovered by GET only, denied write unchanged; no external retrieval")
    nav("استوديو تحليل المنتج")
    expect_source(52)
    picker=page.locator(".catalog-selector-card select")
    picker.select_option(one["productId"])
    expect(page.get_by_role("region",name=LINKED_SECTION)).to_contain_text(RECOVERED_NAME)
    picker.select_option(two["productId"])
    expect(page.get_by_text("لا توجد سجلات أصول مرتبطة بهذا المنتج.",exact=True)).to_be_visible()
    print("PASS reassignment visible in downstream consumer without stale names")
    assert not errors, errors
    print("PASS no browser exceptions; real backend requests:",len(calls))
    browser.close()
