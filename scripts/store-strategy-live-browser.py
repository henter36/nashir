"""Opt-in acceptance against the isolated, migrated local API/database and
loopback Vite local-product mode. Never point this at a production database.
Run with a fresh workspace-a, Playwright and Chromium."""
import os
from playwright.sync_api import sync_playwright, expect

ORIGIN = "http://127.0.0.1:5173"
ROOT = ORIGIN + "/workspaces/workspace-a"
STRATEGY = ROOT + "/store-strategic-plans"
BASE_PERMISSIONS = (
    "nashir.store_profile.read,nashir.store_profile.update,"
    "nashir.products.read,nashir.products.manage,nashir.store_strategy.read"
)
MANAGE = BASE_PERMISSIONS + ",nashir.store_strategy.manage,nashir.store_strategy.approve"
PRIVATE_GOAL = "PRIVATE_BROWSER_GOAL"
CREATE_BUTTON = "إنشاء مسودة استراتيجية جديدة"
APPROVE_BUTTON = "اعتماد الإصدار"
PROFILE = {
    "storeName": "متجر اختبار", "storeType": "online", "businessCategory": "Retail",
    "salesChannels": [{"channel": "online_store"}], "preferredChannels": ["instagram"],
    "targetAudience": {"ageBand": "25-34", "gender": "all", "purchaseMotives": ["quality"]},
    "audienceLocation": "Riyadh", "brandTone": ["professional"], "deliverySpeed": "2 days",
    "returnsPolicy": "14 days",
    "policyAnswers": {"prohibitedPhrasesExist": "no", "prohibitedClaimsExist": "no",
                      "restrictedProductsExist": "no", "customerImagePolicy": "yes",
                      "recognizableFacesAllowed": "no", "culturalOrRegulatorySensitivity": "no"},
}

def headers(actor, permissions):
    return {"x-nashir-local-actor-id": actor, "x-nashir-local-workspaces": "workspace-a",
            "x-nashir-granted-permissions": permissions}

with sync_playwright() as p:
    browser = p.chromium.launch(executable_path=os.environ.get("NASHIR_CHROMIUM_EXECUTABLE"),
                                headless=True, args=["--no-sandbox"])
    seed = p.request.new_context(extra_http_headers=headers("browser-creator", MANAGE))
    def write(url, method, body, key):
        result = seed.fetch(url, method=method, data=body, headers={"Idempotency-Key": key})
        assert result.ok, (result.status, result.text())
        return result.json()
    write(ROOT + "/store-profile", "PUT", PROFILE, "browser-setup-profile")
    write(ROOT + "/products", "POST", {"name": "Test product", "description": "Real catalog"}, "browser-setup-product")
    actor = "browser-creator"
    permissions = MANAGE
    page = browser.new_page()
    page.set_default_timeout(15000)
    errors, creates = [], []
    failed_once = False
    page.on("pageerror", lambda error: errors.append(str(error)))
    def route_request(route):
        global failed_once
        h = {**route.request.headers, **headers(actor, permissions)}
        if route.request.url == STRATEGY and route.request.method == "POST":
            creates.append((h.get("idempotency-key"), route.request.post_data_json))
            if not failed_once:
                failed_once = True
                response = route.fetch(headers=h)
                assert response.status == 201, response.text()
                route.abort()
                return
        route.continue_(headers=h)
    page.route("**/workspaces/**", route_request)
    def nav():
        page.goto(ORIGIN)
        page.locator(".sidebar-nav").get_by_role("button", name="إعداد المتجر", exact=True).click()
    def field(label):
        return page.get_by_label(label, exact=True)
    def button(label):
        return page.get_by_role("button", name=label, exact=True)
    def review():
        return page.get_by_role("region", name="مراجعة الخطة", exact=True)
    def approved():
        return page.get_by_role("region", name="آخر خطة معتمدة", exact=True)
    nav()
    expect(button(CREATE_BUTTON)).to_be_enabled()
    field("تاريخ المدخلات").fill("2026-06-01")
    field("الهدف التجاري").fill(PRIVATE_GOAL)
    field("الميزانية التسويقية الشهرية المقدرة — الحد الأدنى").fill("100")
    field("الميزانية التسويقية الشهرية المقدرة — الحد الأعلى").fill("200")
    field("متوسط قيمة الطلب غير معلوم").check()
    field("معدل التحويل الحالي غير معلوم").check()
    button(CREATE_BUTTON).click()
    expect(button("إعادة محاولة الطلب نفسه")).to_be_enabled()
    expect(button(CREATE_BUTTON)).to_be_disabled()
    button("إعادة محاولة الطلب نفسه").click()
    expect(review().get_by_text("الإصدار 1 — مسودة", exact=True)).to_be_visible()
    assert len(creates) == 2 and creates[0] == creates[1] and creates[0][0]
    assert creates[0][1]["averageOrderValue"] is None and creates[0][1]["currentConversionRate"] is None
    expect(button("إرسال الإصدار للمراجعة")).to_be_enabled()
    button("إرسال الإصدار للمراجعة").click()
    expect(review().get_by_text("الإصدار 1 — بانتظار الاعتماد", exact=True)).to_be_visible()
    expect(button(APPROVE_BUTTON)).to_be_disabled()
    field("أؤكد مراجعة هذا الإصدار واعتماد خطة داخلية فقط.").check()
    with page.expect_response(lambda r: r.url.endswith("/approve") and r.request.method == "POST") as response:
        button(APPROVE_BUTTON).click()
    assert response.value.status == 409
    expect(page.get_by_text("رفض الخادم الانتقال.", exact=False)).to_be_visible()
    # No role is simulated: another authenticated actor approves.
    actor = "browser-reviewer"
    nav()
    expect(review().get_by_text("الإصدار 1 — بانتظار الاعتماد", exact=True)).to_be_visible()
    field("أؤكد مراجعة هذا الإصدار واعتماد خطة داخلية فقط.").check()
    with page.expect_response(lambda r: r.url.endswith("/approve") and r.request.method == "POST") as response:
        button(APPROVE_BUTTON).click()
    assert response.value.status == 200
    assert response.value.json()["reviewEvidence"]["selfApproved"] is False
    expect(approved().get_by_text("الإصدار 1 — معتمدة", exact=True)).to_be_visible()
    expect(review().get_by_text("اعتماد من طرف آخر", exact=True)).to_be_visible()
    review().get_by_text("المدخلات المعلنة وأدلة المراجعة لهذا الإصدار", exact=True).click()
    expect(review().get_by_text(PRIVATE_GOAL, exact=True)).to_be_visible()
    # Read only: no private data or create/review/approve UI.
    actor, permissions = "browser-reader", BASE_PERMISSIONS
    nav()
    expect(approved().get_by_text("الإصدار 1 — معتمدة", exact=True)).to_be_visible()
    expect(review().get_by_text("لا تملك الصلاحية المطلوبة لهذه العملية.", exact=True)).to_be_visible()
    assert PRIVATE_GOAL not in page.locator("body").inner_text()
    expect(button(CREATE_BUTTON)).to_have_count(0)
    expect(button(APPROVE_BUTTON)).to_have_count(0)
    # Embedded catalog changes refresh applicability automatically, not from a historical mutation response.
    field("اسم المنتج").fill("Second real product")
    button("إضافة المنتج").click()
    expect(approved().get_by_text("الأدلة تغيرت — غير سارية", exact=True)).to_be_visible()
    assert not errors, errors
    print("PASS real Chromium / Vite proxy / PostgreSQL: ambiguous create replay, review, denied self approval, other actor approval, approved-only reader, stale applicability, no JS errors")
    browser.close()
