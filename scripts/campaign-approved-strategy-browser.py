"""Opt-in browser regression. Use fixture mode with Vite on 5181, or --real
with local-product 5173 and a fresh isolated migrated PostgreSQL/API workspace.
No requests or credentials may target production."""
import os
import sys
from urllib.parse import urlparse
import re
from playwright.sync_api import sync_playwright, expect

# Cold Vite transforms and a migrated isolated backend can need longer than
# Playwright's default assertion timeout; no assertion is relaxed.
expect.set_options(timeout=20000)

REAL = "--real" in sys.argv
ORIGIN = "http://127.0.0.1:5173" if REAL else "http://127.0.0.1:5181"
ROOT = ORIGIN + "/workspaces/workspace-a"
STRATEGY = ROOT + "/store-strategic-plans"
PRODUCT_PATH = "/products"
LATEST = STRATEGY + "/latest?projection=approved"
PICKER = ".product-picker-row select"
NAV = "معالج الحملات"
USE = "استخدام التوصية في المدخلات"
REFRESH = "تحديث الخطة المعتمدة"
DETACH = "العودة للمدخلات اليدوية"
STAMP = "2026-12-25T12:00:00Z"
PRIVATE = "PRIVATE_REVIEW_SENTINEL"
STEP_TABS = ".step-tabs"
SALES = "زيادة المبيعات"
AWARENESS = "رفع الوعي"
SOURCE_CODES = ["store_profile", "product_catalog", "asset_library", "channel_readiness",
                "policies", "social_intelligence", "analytics", "dated_strategy_inputs"]
READ = "nashir.store_profile.read,nashir.products.read,nashir.store_strategy.read"
MANAGE = READ + ",nashir.store_profile.update,nashir.products.manage,nashir.store_strategy.manage,nashir.store_strategy.approve"

def headers(actor, permissions):
    return {"x-nashir-local-actor-id": actor, "x-nashir-local-workspaces": "workspace-a",
            "x-nashir-granted-permissions": permissions}

def product(pid):
    return {"productId": pid, "workspaceId": "workspace-a", "name": "REAL-" + pid,
            "category": "Retail", "price": 99, "status": "active", "version": "1",
            "createdAt": STAMP, "updatedAt": STAMP, "stockStatus": "available"}

def fixture_plan(version=1, applicability="current", empty=False):
    plan = {"planId": "plan-" + str(version), "workspaceId": "workspace-a", "storeProfileId": "profile-a",
            "version": version, "status": "approved", "generatedAt": STAMP, "approvedAt": STAMP,
            "diagnosis": dict.fromkeys(["readinessStage", "identityStrength", "productClarity",
                                        "assetReadiness", "channelReadiness", "riskLevel"]),
            "audienceStrategy": ["APPROVED-AUDIENCE"], "productPriorities": [],
            "channelStrategy": {"primary": ["instagram"], "secondary": ["whatsapp"], "deferred": ["email"]},
            "messagingStrategy": [], "assetGaps": ["Rights not verified"], "risks": [], "limitations": [],
            "campaignSuggestions": [] if empty else [{"suggestionId": "s1", "productId": "p1",
                "channels": ["instagram", "whatsapp"], "objective": AWARENESS, "recommendation": "APPROVED-SUGGESTION"}],
            "thirtySixtyNinetyPlan": {"days30": [], "days60": [], "days90": []},
            "nextAction": None, "confidenceScores": [],
            "sourceInputsSummary": [{"source": code, "status": "available", "asOf": STAMP, "provenance": "canonical_service"} for code in SOURCE_CODES]}
    return {"projection": "approved", "applicability": applicability, "data": plan}

def seed_real(p):
    profile = {
        "storeName": "Intake test", "storeType": "online", "businessCategory": "Retail",
        "salesChannels": [{"channel": "online_store"}], "preferredChannels": ["instagram", "email"],
        "targetAudience": {"ageBand": "25-34", "gender": "all", "purchaseMotives": ["quality"]},
        "audienceLocation": "Riyadh", "brandTone": ["professional"], "deliverySpeed": "2 days",
        "returnsPolicy": "14 days",
        "policyAnswers": {"prohibitedPhrasesExist": "no", "prohibitedClaimsExist": "no",
                          "restrictedProductsExist": "no", "customerImagePolicy": "yes",
                          "recognizableFacesAllowed": "no", "culturalOrRegulatorySensitivity": "no"},
    }
    creator = p.request.new_context(extra_http_headers=headers("intake-creator", MANAGE))
    reviewer = p.request.new_context(extra_http_headers=headers("intake-reviewer", MANAGE))
    def write(context, method, url, data, key):
        response = context.fetch(url, method=method, data=data, headers={"Idempotency-Key": key})
        assert response.ok, (response.status, response.text())
        return response.json()
    write(creator, "PUT", ROOT + "/store-profile", profile, "intake-profile")
    saved = write(creator, "POST", ROOT + PRODUCT_PATH, {
        "name": "Actual intake product", "description": "Real catalog",
        "status": "active", "stockStatus": "available", "price": 97.31
    }, "intake-product")
    manual = write(creator, "POST", ROOT + PRODUCT_PATH, {
        "name": "Manual selection only"
    }, "intake-manual-product")
    def approve_version(goal, suffix):
        draft = write(creator, "POST", STRATEGY, {"asOf": "2026-06-01", "businessGoal": goal,
            "monthlyMarketingBudget": {"lower": 100, "upper": 200, "currency": "SAR"},
            "averageOrderValue": None, "currentConversionRate": None}, "intake-draft-" + suffix)
        plan = draft["data"]
        detail = STRATEGY + "/" + plan["planId"]
        write(creator, "POST", detail + "/review", {"version": plan["version"]}, "intake-review-" + suffix)
        approved = write(reviewer, "POST", detail + "/approve", {"version": plan["version"]}, "intake-approve-" + suffix)
        return approved["data"]
    assert approve_version(PRIVATE, "empty")["campaignSuggestions"] == []
    real_id = saved["product"]["productId"]
    manual_id = manual["product"]["productId"]
    def recommend():
        plan = approve_version(AWARENESS, "positive")
        assert len(plan["campaignSuggestions"]) == 1
        suggestion = plan["campaignSuggestions"][0]
        assert suggestion["productId"] == real_id
        assert suggestion["channels"] == ["instagram"]
        assert suggestion["objective"] == AWARENESS
        return plan
    def mutate():
        write(creator, "POST", ROOT + PRODUCT_PATH, {"name": "Changed current source"}, "intake-changed-product")
    return real_id, manual_id, recommend, mutate

def run_fixture(page, calls, mode):
    picker = page.locator(PICKER)
    panel = page.get_by_role("region", name="الخطة الاستراتيجية المعتمدة")
    button = panel.get_by_role("button", name=USE)
    refresh = panel.get_by_role("button", name=REFRESH)
    expect(panel.get_by_text("APPROVED-SUGGESTION", exact=True)).to_be_visible()
    picker.select_option("p2")
    page.get_by_label("اسم الحملة", exact=True).fill("Merchant manual title")
    before = calls.count(("GET", LATEST))
    button.click()
    expect(picker).to_have_value("p1")
    assert calls.count(("GET", LATEST)) > before
    expect(page.get_by_role("button", name=AWARENESS, exact=True)).to_have_class("selected")
    expect(page.get_by_label("اسم الحملة", exact=True)).to_have_value("Merchant manual title")
    page.locator(STEP_TABS).get_by_role("button", name=re.compile("المخرجات المطلوبة")).click()
    channel_choices = page.locator(".choice-section").filter(has=page.get_by_text("القنوات", exact=True))
    expect(channel_choices.get_by_role("button", name="WhatsApp Business", exact=True)).to_have_class("selected")
    expect(channel_choices.get_by_role("button", name="Email", exact=True)).not_to_have_class("selected")
    page.get_by_role("button", name=DETACH).click()
    expect(channel_choices.get_by_role("button", name="Email", exact=True)).to_have_class("selected")
    page.locator(STEP_TABS).get_by_role("button", name=re.compile("أساسيات الحملة")).click()
    expect(picker).to_have_value("p2")
    expect(page.get_by_role("button", name=SALES, exact=True)).to_have_class("selected")
    expect(button).to_be_enabled()
    # Freshness changes after rendering but before selection; the click must re-read.
    mode["response"] = fixture_plan(applicability="stale")
    button.click()
    expect(panel.get_by_text("تغيرت مصادر الخطة", exact=False)).to_be_visible()
    expect(picker).to_have_value("p2")
    expect(button).to_have_count(0)
    mode["response"] = fixture_plan()
    refresh.click()
    expect(button).to_be_enabled()
    button.click()
    expect(picker).to_have_value("p1")
    mode["response"] = fixture_plan(version=2)
    refresh.click()
    expect(panel.get_by_text("الإصدار 2", exact=False)).to_be_visible()
    expect(picker).to_have_value("p2")
    # The new version must be explicitly adopted; prior authorization cannot be reused.
    button.click()
    expect(picker).to_have_value("p1")
    page.get_by_role("button", name=SALES, exact=True).click()
    expect(picker).to_have_value("p2")
    for status, response, message in [
        (200, fixture_plan(applicability="unverified"), "لم يتحقق الخادم"),
        (403, {}, "لا تملك صلاحية"),
        (404, {}, "لا توجد خطة معتمدة"),
        (503, {}, "تعذر التحقق"),
        (200, {**fixture_plan(), "reviewEvidence": {"secret": PRIVATE}}, "تعذر التحقق"),
        (200, fixture_plan(empty=True), "لا توجد اقتراحات حملات صادرة"),
    ]:
        mode.update(status=status, response=response)
        refresh.click()
        expect(panel.get_by_text(message, exact=False)).to_be_visible()
        expect(button).to_have_count(0)
        expect(picker).to_have_value("p2")
    assert PRIVATE not in page.locator("body").inner_text()
    print("PASS fixture: exact positive adoption, explicit detach, stale-at-click, replacement version, manual override, denied/unverified/error/private/empty")

def run_real(page, real_id, manual_id, recommend, mutate):
    panel = page.get_by_role("region", name="الخطة الاستراتيجية المعتمدة")
    picker = page.locator(PICKER)
    button = panel.get_by_role("button", name=USE)
    refresh = panel.get_by_role("button", name=REFRESH)
    expect(panel.get_by_text("لا توجد اقتراحات حملات صادرة", exact=False)).to_be_visible()
    expect(panel.get_by_text("راجع الجمهور المعلن", exact=False)).to_be_visible()
    expect(button).to_have_count(0)
    picker.select_option(manual_id)
    expect(picker).to_have_value(manual_id)
    assert PRIVATE not in page.locator("body").inner_text()
    plan = recommend()
    refresh.click()
    expect(panel.get_by_text("الإصدار " + str(plan["version"]), exact=False)).to_be_visible()
    expect(button).to_be_enabled()
    button.click()
    expect(picker).to_have_value(real_id)
    expect(page.get_by_role("button", name=AWARENESS, exact=True)).to_have_class("selected")
    page.locator(STEP_TABS).get_by_role("button", name=re.compile("المخرجات المطلوبة")).click()
    channel_choices = page.locator(".choice-section").filter(has=page.get_by_text("القنوات", exact=True))
    expect(channel_choices.get_by_role("button", name="Instagram", exact=True)).to_have_class("selected")
    expect(channel_choices.get_by_role("button", name="Email", exact=True)).not_to_have_class("selected")
    page.locator(STEP_TABS).get_by_role("button", name=re.compile("أساسيات الحملة")).click()
    mutate()
    refresh.click()
    expect(panel.get_by_text("تغيرت مصادر الخطة", exact=False)).to_be_visible()
    expect(button).to_have_count(0)
    expect(picker).to_have_value(manual_id)
    expect(page.get_by_role("button", name=SALES, exact=True)).to_have_class("selected")
    print("PASS real PostgreSQL/API: empty goal, approved generated recommendation adoption, exact product/goal/channel, actual source change restores manual inputs")

with sync_playwright() as p:
    browser = p.chromium.launch(executable_path=os.environ.get("NASHIR_CHROMIUM_EXECUTABLE"), headless=True, args=["--no-sandbox"])
    page = browser.new_page()
    page.set_default_timeout(15000)
    errors, calls = [], []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.add_init_script("""localStorage.setItem('nashir_mock_product_catalog', JSON.stringify({products:[{id:'demo',name:'MOCK-DO-NOT-USE'}]}));
      localStorage.setItem('nashir_mock_store_strategic_plans', JSON.stringify([{id:'demo-plan',status:'approved',version:999,planJson:{priorityProducts:[{name:'MOCK-STRATEGY-DO-NOT-USE'}]}}]));""")
    mode = {"status": 200, "response": fixture_plan()}
    if REAL:
        real_id, manual_id, recommend, mutate = seed_real(p)
    def handler(route):
        request = route.request
        calls.append((request.method, request.url))
        if REAL:
            return route.continue_(headers={**request.headers, **headers("intake-reader", READ)})
        path = urlparse(request.url).path
        if request.url == LATEST:
            return route.fulfill(status=mode["status"], json=mode["response"])
        if path.endswith(PRODUCT_PATH):
            return route.fulfill(status=200, json={"products": [product("p1"), product("p2")], "count": 2, "hasMore": False, "nextCursor": None})
        return route.fulfill(status=404, json={})
    page.route("**/workspaces/**", handler)
    page.goto(ORIGIN)
    page.locator(".sidebar-nav").get_by_role("button", name=NAV, exact=True).click()
    if REAL:
        run_real(page, real_id, manual_id, recommend, mutate)
    else:
        run_fixture(page, calls, mode)
    assert all(method == "GET" for method, _ in calls), calls
    assert all(url == LATEST for _, url in calls if "/store-strategic-plans" in url), calls
    assert "MOCK-DO-NOT-USE" not in page.locator("body").inner_text()
    assert "MOCK-STRATEGY-DO-NOT-USE" not in page.locator("body").inner_text()
    assert not errors, errors
    print("PASS wizard only reads approved latest; no strategy/campaign mutations and no mock data or browser exceptions")
    browser.close()
