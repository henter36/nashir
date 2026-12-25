"""Opt-in regression against an isolated, migrated local database and real local
API. Start the approved loopback local-product frontend (5173) and local E2E
backend (5050), with an empty dedicated test workspace-a. Requires externally
installed Playwright/Chromium; never run against a production database."""
import os
from playwright.sync_api import sync_playwright, expect

HEADERS = {
    "x-nashir-local-actor-id": "store-ui-e2e",
    "x-nashir-local-workspaces": "workspace-a",
    "x-nashir-granted-permissions": (
        "nashir.products.read,nashir.products.manage,"
        "nashir.store_profile.read,nashir.store_profile.update"
    ),
}
ORIGIN = "http://127.0.0.1:5173"
PROFILE = f"{ORIGIN}/workspaces/workspace-a/store-profile"
STORE_NAME_LABEL = "اسم المتجر"
TEST_STORE_NAME = "اختبار ملف حقيقي"
SALES_GROUP = "قنوات البيع"
PRIMARY_LABEL = "قناة البيع الأساسية"
SALLA_URL_LABEL = "رابط سلة"
GOOGLE_ADS_LABEL = "إعلانات Google"
CAMPAIGN_BUTTON = "الانتقال إلى معالج الحملات"

with sync_playwright() as p:
    browser = p.chromium.launch(
        executable_path=os.environ.get("NASHIR_CHROMIUM_EXECUTABLE"),
        headless=True, args=["--no-sandbox"],
    )
    page = browser.new_page()
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.route("**/workspaces/**", lambda route: route.continue_(
        headers={**route.request.headers, **HEADERS}
    ))
    page.goto(ORIGIN)
    def nav(name):
        page.locator(".sidebar-nav").get_by_role("button", name=name, exact=True).click()
    def field(label):
        return page.get_by_label(label, exact=True)
    def group(label):
        return page.get_by_role("group", name=label, exact=True)
    def save(status=200):
        with page.expect_response(lambda r: r.url == PROFILE and r.request.method == "PUT") as response:
            page.get_by_role("button", name="حفظ ملف المتجر").click()
        result = response.value
        assert result.status == status, (result.status, result.text())
        return result.request.post_data_json, result.json()
    nav("إعداد المتجر")
    expect(page.get_by_text("لا يوجد ملف محفوظ بعد. أدخل بيانات المتجر لإنشائه.", exact=True)).to_be_visible()
    expect(field(STORE_NAME_LABEL)).to_have_value("")
    expect(page.get_by_role("heading", name="كتالوج المنتجات", exact=True)).to_be_visible()
    for label, value in {
        STORE_NAME_LABEL: TEST_STORE_NAME, "رابط المتجر": "https://store.example",
        "اللغة الافتراضية": "ar", "موقع السوق الجغرافي": "الرياض",
        "ملخص العلامة التجارية": "هوية اختبار", "كلمات يجب استخدامها": "جودة",
        "كلمات يجب تجنبها": "مضمون", "ملخص الجمهور المستهدف": "جمهور الاختبار",
        "موقع الجمهور": "الرياض", "مدة التوصيل": "3 أيام",
        "سياسة الإرجاع": "سبعة أيام وفق الشروط",
    }.items():
        field(label).fill(value)
    for label, value in {
        "نوع المتجر":"خدمات", "نوع النشاط":"خدمة", "تصنيف النشاط الرئيسي":"تعليم",
        "السوق / النطاق الجغرافي":"السعودية", "الفئة العمرية":"25–34", "الجنس":"الجميع",
    }.items():
        field(label).select_option(value)
    group("نبرة العلامة").get_by_role("checkbox", name="ودية").check()
    group("دوافع الشراء").get_by_role("checkbox", name="جودة").check()
    group(SALES_GROUP).get_by_role("checkbox", name="سلة", exact=True).check()
    expect(field(PRIMARY_LABEL)).to_have_value("salla")
    expect(field(PRIMARY_LABEL)).to_be_disabled()
    group(SALES_GROUP).get_by_role("checkbox", name="واتساب", exact=True).check()
    field(PRIMARY_LABEL).select_option("whatsapp")
    field(SALLA_URL_LABEL).fill("https://store.example/salla")
    field("رابط واتساب").fill("https://store.example/chat")
    marketing = group("قنوات التسويق المفضلة")
    marketing.get_by_role("checkbox", name="إنستغرام", exact=True).check()
    marketing.get_by_role("checkbox", name=GOOGLE_ADS_LABEL, exact=True).check()
    for label in [
        "هل توجد عبارات ممنوعة؟","هل توجد ادعاءات لا يجوز استخدامها؟",
        "هل توجد منتجات مقيدة؟","هل توجد سياسة لاستخدام صور العملاء؟",
        "هل يسمح باستخدام وجوه أشخاص؟","هل توجد حساسية ثقافية أو تنظيمية؟",
    ]:
        field(label).select_option("yes")
    field("هل توجد ادعاءات لا يجوز استخدامها؟").select_option("needs_review")
    body, result = save()
    saved = result["data"]
    assert {k: saved[k] for k in body} == body, (saved, body)
    assert set(body) == {
        "storeName","storeUrl","brandSummary","targetMarketSummary","defaultLanguage",
        "storeType","activity","businessCategory","marketScope","marketLocation",
        "salesChannels","primarySalesChannel","preferredChannels","targetAudience","audienceLocation",
        "brandTone","useWords","avoidWords","policyAnswers","deliverySpeed","returnsPolicy",
    }
    assert saved["primarySalesChannel"] == "whatsapp"
    assert saved["preferredChannels"] == ["instagram","google_ads"]
    expect(page.get_by_text("تم حفظ ملف المتجر في قاعدة البيانات.",exact=True)).to_be_visible()
    print("PASS real create, all 21 fields, independent channel values", flush=True)
    page.reload()
    nav("إعداد المتجر")
    expect(field(STORE_NAME_LABEL)).to_have_value(TEST_STORE_NAME)
    expect(field(PRIMARY_LABEL)).to_have_value("whatsapp")
    expect(field("رابط واتساب")).to_have_value("https://store.example/chat")
    expect(marketing.get_by_role("checkbox",name=GOOGLE_ADS_LABEL,exact=True)).to_be_checked()
    expect(page.get_by_text("السياسات التي تحتاج مراجعة",exact=True)).to_be_visible()
    expect(page.get_by_role("button",name=CAMPAIGN_BUTTON)).to_be_enabled()
    marketing.get_by_role("checkbox",name="إنستغرام",exact=True).uncheck()
    expect(page.get_by_role("button",name=CAMPAIGN_BUTTON)).to_be_disabled()
    body,result = save()
    assert body == {"storeName":TEST_STORE_NAME,"preferredChannels":["google_ads"]},body
    assert result["data"]["id"] == saved["id"]
    assert result["data"]["salesChannels"] == saved["salesChannels"]
    assert result["data"]["targetAudience"] == saved["targetAudience"]
    print("PASS reload, readiness and dirty-only updates; sales and audience preserved", flush=True)
    group(SALES_GROUP).get_by_role("checkbox",name="واتساب",exact=True).uncheck()
    expect(field(PRIMARY_LABEL)).to_have_value("salla")
    body,result = save()
    assert result["data"]["primarySalesChannel"] == "salla"
    assert result["data"]["preferredChannels"] == ["google_ads"]
    marketing.get_by_role("checkbox",name=GOOGLE_ADS_LABEL,exact=True).uncheck()
    body,result = save()
    assert body["preferredChannels"] == [] and result["data"]["preferredChannels"] == []
    marketing.get_by_role("button",name="إعادة إلى غير محدد").click()
    body,result = save()
    assert body["preferredChannels"] is None and result["data"]["preferredChannels"] is None
    field(SALLA_URL_LABEL).fill("https://store.example/?access_token=synthetic-test")
    _,result = save(422)
    expect(page.get_by_text("تعذر قبول بيانات ملف المتجر.",exact=True)).to_be_visible()
    expect(field(SALLA_URL_LABEL)).to_have_value("https://store.example/?access_token=synthetic-test")
    field(SALLA_URL_LABEL).fill("https://store.example/fixed")
    _,result = save()
    assert result["data"]["salesChannels"] == [{"channel":"salla","url":"https://store.example/fixed"}]
    print("PASS primary update, empty versus unspecified, 422, retained draft and retry", flush=True)
    other = page.request.get(f"{ORIGIN}/workspaces/workspace-b/store-profile", headers=HEADERS)
    assert other.status in (403,404),other.status
    no_permission = page.request.get(PROFILE, headers={**HEADERS,"x-nashir-granted-permissions":""})
    assert no_permission.status == 403, no_permission.status
    page.get_by_role("button",name=CAMPAIGN_BUTTON).click()
    expect(page.locator("body")).to_contain_text("معالج الحملات")
    assert not errors,errors
    print("PASS workspace/RBAC denial, manual campaign navigation, no browser exceptions", flush=True)
    browser.close()
