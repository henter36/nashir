"""Optional browser regression, synthetic HTTP responses only. Requires locally installed Python Playwright/Chromium; no project dependency. Start Vite on 127.0.0.1:5181 with VITE_NASHIR_BACKEND_URL=http://127.0.0.1:5181 and VITE_NASHIR_WORKSPACE_ID=workspace-a. Never targets production. Set NASHIR_CHROMIUM_EXECUTABLE if needed."""
from playwright.sync_api import sync_playwright, expect
from urllib.parse import urlparse, parse_qs
import os

FIXTURE_TIMESTAMP = "2026-12-25T00:00:00Z"
PRODUCT_PICKER = ".product-picker-row select"

products = [{"productId":"live-a","workspaceId":"workspace-a","name":"REAL-CATALOG-ONE","category":"اختبار","price":99,"status":"active","version":"1","createdAt":FIXTURE_TIMESTAMP,"updatedAt":FIXTURE_TIMESTAMP,"stockStatus":"available"},
            {"productId":"live-b","workspaceId":"workspace-a","name":"REAL-CATALOG-TWO","category":"اختبار","price":0,"status":"active","version":"1","createdAt":FIXTURE_TIMESTAMP,"updatedAt":FIXTURE_TIMESTAMP,"stockStatus":"available"}]
profile = {"id":"profile-a","workspaceId":"workspace-a","storeName":"REAL STORE","storeUrl":None,"brandSummary":None,"targetMarketSummary":None,"defaultLanguage":"ar","status":"active","createdAt":FIXTURE_TIMESTAMP,"updatedAt":FIXTURE_TIMESTAMP}
mode = {"fail":False,"empty":False}
calls=[]
errors=[]
def handler(route):
    request=route.request
    parsed=urlparse(request.url)
    calls.append((request.method,parsed.path,parsed.query))
    if parsed.path.endswith("/store-profile"):
        return route.fulfill(status=200,json={"data":profile})
    if not parsed.path.endswith("/products"):
        return route.fulfill(status=404,json={"errorCode":"resource.not_found"})
    if mode["fail"]:
        return route.fulfill(status=503,json={"errorCode":"service.unavailable"})
    if request.method=="POST":
        data=request.post_data_json
        base_product = next(iter(products), None)
        if base_product is None:
            raise AssertionError("Expected pre-seeded test product")
        new={**base_product, "productId":"created-from-wizard","name":data["name"],"version":"1"}
        products.insert(0,new)
        return route.fulfill(status=201,json={"product":new})
    if request.method!="GET": raise AssertionError(request.method)
    rows=[] if mode["empty"] else products
    cursor=next(iter(parse_qs(parsed.query).get("cursor", [])), None)
    if cursor=="tail":
        return route.fulfill(status=200,json={"products":rows[1:],"count":len(rows[1:]),"hasMore":False,"nextCursor":None})
    return route.fulfill(status=200,json={"products":rows[:1],"count":min(len(rows),1),"hasMore":len(rows)>1,"nextCursor":"tail" if len(rows)>1 else None})
with sync_playwright() as p:
    browser=p.chromium.launch(executable_path=os.environ.get("NASHIR_CHROMIUM_EXECUTABLE"),headless=True,args=["--no-sandbox"])
    page=browser.new_page(viewport={"width":1440,"height":960})
    page.set_default_timeout(6000)
    page.on("pageerror",lambda error: errors.append(str(error)))
    page.add_init_script("""localStorage.setItem('nashir_mock_product_catalog', JSON.stringify({products:[{id:'demo-secret',name:'MOCK-DO-NOT-USE'}]}))""")
    page.route("**/workspaces/**",handler)
    page.goto("http://127.0.0.1:5181/")
    def nav(name):
        page.locator(".sidebar-nav").get_by_role("button",name=name,exact=True).click()
    expect(page.get_by_text("كتالوج المنتجات الفعلي: 2 منتج محفوظ في مساحة العمل.",exact=True)).to_be_visible()
    expect(page.locator("body")).not_to_contain_text("MOCK-DO-NOT-USE")
    print("PASS dashboard real count and no mock")
    nav("معالج الحملات")
    expect(page.locator(".product-picker-row select option")).to_have_count(3)
    expect(page.locator(PRODUCT_PICKER)).to_have_value("")
    expect(page.locator(PRODUCT_PICKER)).to_contain_text("REAL-CATALOG-TWO")
    expect(page.locator("body")).not_to_contain_text("MOCK-DO-NOT-USE")
    print("PASS wizard paginated actual selection")
    page.get_by_role("button",name="إضافة منتج سريع").click()
    expect(page.get_by_role("heading",name="كتالوج المنتجات",exact=True)).to_be_visible()
    # Reuse the existing catalog component; create using the name field and ordinary save.
    # Field is a wrapping label, inspected by text.
    page.locator(".product-catalog-page").get_by_text("اسم المنتج",exact=True).locator("..").locator("input").fill("CREATED-FROM-WIZARD")
    page.locator(".product-catalog-page").get_by_role("button",name="إضافة المنتج",exact=True).click()
    expect(page.locator(PRODUCT_PICKER)).to_have_value("created-from-wizard")
    print("PASS embedded catalog actual API create and selected exact id")
    nav("استوديو تحليل المنتج")
    expect(page.locator(".catalog-selector-card select")).to_contain_text("CREATED-FROM-WIZARD")
    page.locator(".catalog-selector-card select").select_option("live-b")
    expect(page.get_by_role("button",name="تحليل المنتج",exact=True)).to_be_disabled()
    page.get_by_role("button",name="استخدام المنتج في معالج الحملات").click()
    expect(page.locator(PRODUCT_PICKER)).to_have_value("live-b")
    print("PASS intelligence real selection transfer and simulated analysis blocked")
    nav("مكتبة الأصول")
    expect(page.get_by_text("كتالوج المنتجات الفعلي: 3 منتج محفوظ في مساحة العمل.",exact=True)).to_be_visible()
    expect(page.get_by_text("لم يتم التحقق من مكتبة الأصول.",exact=False)).to_be_visible()
    page.get_by_role("button",name="إضافة أصل").click()
    expect(page.get_by_role("button",name="حفظ الأصل")).to_be_enabled()
    expect(page.get_by_label("ربط بمنتج")).to_contain_text("CREATED-FROM-WIZARD")
    expect(page.locator("body")).not_to_contain_text("MOCK-DO-NOT-USE")
    print("PASS asset library actual product list, failed asset source and no mock write")
    nav("إعداد المتجر")
    expect(page.get_by_text("الحالة: نشط",exact=True)).to_be_visible()
    page.get_by_role("button",name="الانتقال إلى معالج الحملات").click()
    expect(page.locator(PRODUCT_PICKER)).to_contain_text("CREATED-FROM-WIZARD")
    print("PASS store setup to campaign navigation")
    mode["fail"]=True
    nav("لوحة التحكم")
    expect(page.get_by_role("button",name="إعادة تحميل المنتجات")).to_be_visible()
    expect(page.locator("body")).not_to_contain_text("MOCK-DO-NOT-USE")
    mode["fail"]=False;mode["empty"]=True
    page.get_by_role("button",name="إعادة تحميل المنتجات").click()
    expect(page.get_by_text("كتالوج المنتجات الفعلي فارغ.",exact=True)).to_be_visible()
    expect(page.locator("body")).not_to_contain_text("MOCK-DO-NOT-USE")
    print("PASS failure, retry, empty, no mock fallback")
    assert not errors,errors
    assert len([c for c in calls if c[0]=="POST"])==1,calls
    print("PASS no browser exceptions, one create, only expected fixture API calls", len(calls))
    browser.close()
