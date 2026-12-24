# Product Catalog E2E re-validation — 2026-12-25 (Riyadh)

**Decision: NO-GO for final Product Catalog acceptance.** The browser-to-database core flow passed in an isolated same-origin diagnostic topology; the documented split-origin setup failed in Chromium. This is new execution evidence, not a production/pilot decision or authority for another feature slice.

## Inputs / execution

- Sole authority: `henter36/nashir`, main `c33c1097eba02162d43b6310817239599f091537` (PR #255). Clean working tree before and after; no source, contracts, migrations, package files or CI changes.
- Existing acceptance gate: [Product Catalog E2E](nashir_product_catalog_end_to_end_acceptance_gate.md); prior blocked report: [validation review](nashir_product_catalog_end_to_end_validation_review.md); existing [local E2E auth setup](nashir_local_e2e_auth_setup.md).
- Fresh isolated Linux scratch environment, Node 24.24.0, pinned pnpm 10.12.1, real PostgreSQL 17.12, headless Chromium 143.0.7499.0, Vite 8.0.13. No production credentials/database, no paid API calls.
- Frontend `npm ci`, `npm run build`, `npm run lint`, `npm run validate:ui-screens` (23/23). Backend `pnpm install --frozen-lockfile --ignore-scripts` using pinned version; `tsc --noEmit`, `eslint .`, `vitest run --fileParallelism=false tests/migrations.test.ts tests/products/product-repository.test.ts tests/idempotency/idempotency-repository.test.ts tests/audit/audit-repository.test.ts tests/products/product-route-handler.test.ts tests/products/product-local-e2e-auth-route.test.ts` with TEST_DATABASE_URL set to a dedicated test DB. **97/97 tests, six files, none skipped.** Migration applied, second run: "No pending migrations."
- Backend started via `NODE_ENV=development HOST=127.0.0.1 PORT=5050 DATABASE_URL=<isolated-local-test-db> NASHIR_ENABLE_LOCAL_PRODUCT_RUNTIME=1 NASHIR_ENABLE_LOCAL_E2E_AUTH=1 node --import tsx src/index.ts` within apps/api. PostgreSQL bound only to local loopback.
- Direct topology: Vite on :5173 with VITE_NASHIR_BACKEND_URL=http://127.0.0.1:5050 and VITE_NASHIR_WORKSPACE_ID=workspace-a. Browser test attached only the already-approved synthetic local identity/workspace/permission headers to Product requests. HTTP health passed; Chromium received a CORS failure on list; actual backend GET completed 200. Explicit OPTIONS preflight returned 404 without Access-Control-Allow-Origin. No security setting was disabled to evade CORS.
- Diagnostic topology: Vite build with VITE_NASHIR_BACKEND_URL=http://127.0.0.1:4175 and VITE_NASHIR_WORKSPACE_ID=workspace-a; scratch-only loopback server served built assets and forwarded /workspaces/* to the running Fastify backend without mocked responses or changed status/body. Chromium sent explicit approved local validation headers. This is a diagnostic setup, **not** yet an approved repository setup or a production Auth0 integration.

## Evidence

| Scenario | Result | Evidence |
|---|---|---|
| Frontend build/lint/inventory; backend typecheck/lint | PASS | 23 approved screens, no code changes |
| PostgreSQL migration, repeatability, DB test suite | PASS | 97/97; six files |
| Health / canonical route | PASS | HTTP 200 /health and canonical GET |
| Documented direct split-origin Chromium flow | **FAIL** | browser CORS error; OPTIONS 404; actual GET 200 but opaque to page |
| Empty list + no mock records (diagnostic) | PASS | browser rendered empty state; no mock product and no notice |
| Browser create (diagnostic) | PASS | HTTP 201; UI success; product c6b080bd-09a4-4bd0-94b0-6e91fba92773 version 1 |
| Replay exact browser POST/idempotency key over HTTP | PASS | HTTP 201 same product ID; one persisted record and one create audit |
| Browser reload after create | PASS | product retrieved and displayed |
| Browser update + reload (diagnostic) | PASS | HTTP 200, version 2, updated name persisted and visible |
| Canonical read | PASS | HTTP 200, updated product |
| Workspace B list/read/update A's product | PASS | list empty 200; read/update 404 resource.not_found |
| Membership denied | PASS | same actor excludes workspace B: 404 workspace.not_found |
| Missing local identity / denied permission | PASS | 401 / 403 permission.denied |
| Request-level network failure (injected transport abort) | PASS | UI visible failure notice; no fallback to mock; this is not a stopped DB or stopped API process |
| Browser script runtime errors (diagnostic) | PASS | none reported |
| Real Auth0/JWKS token/expiry | NOT EXERCISED | local-only validation mode, no production credential |
| Real backend/database stop/restart in browser, retry/loading, unexpected/malformed responses | NOT FULLY EXERCISED | transport abort alone insufficient |
| Nullable clear field via current UI, filters/sort/cursor beyond first page, malformed identifier, alias rejection at current HTTP runtime | NOT FULLY EXERCISED | relevant DB handler tests pass; dedicated complete browser/HTTP gate evidence remains |
| Production / pilot / deployment | NO-GO | out of scope |

Independent DB query after the browser run:
- products: **1** row, workspace-a, same product ID, version 2, name "منتج اختبار ناشر – محدث".
- idempotency_records: **1** completed row, corresponding resource ID, stored status 201.
- audit_events: **2**, same workspace/resource: product.created and product.updated, once each.
All product data and identity inputs were synthetic, local and non-production.

Local browser screenshots were captured during the run (not committed): direct connectivity failure, successful create, successful update, injected network failure. Source tree stayed clean.

## Findings / decision to transition

1. **Blocking — browser transport:** approved split-origin startup instructions are insufficient because the backend has no CORS response/preflight for that path. The passing diagnostic same-origin flow isolates the transport defect and establishes that the existing persistence and UI must be preserved. Do not mark Product Catalog E2E accepted through a diagnostic harness.
2. **Important — local vs production auth:** PR #255 local headers were used strictly in the existing opt-in non-production mode, not injected into product code, not presented as real Auth0. Production authentication/RBAC remains separately gated.
3. **Residual verification:** complete mandatory gate scenarios and explicit review on one commit after the transport setup is approved. Never silently use live fallback or broaden the API.
4. **Recommended corrective decision (proposal, pending owner approval):** adopt one loopback same-origin development entrypoint forwarding canonical Product API paths to the existing backend, preserve default runtime, no auth/model/schema/OpenAPI/production changes. Keep the correction and runnable evidence tightly scoped in a single corrective PR; do not establish permissive CORS or put test identity headers into production UI. An explicit, restricted CORS policy is an alternative if a separately authorized cross-origin topology is required.
5. **Next:** owner decision, corrective implementation PR + browser regression including all remaining gate cases, then evidence review. Only after explicit end-to-end acceptance proceed to Store Setup / catalog integrated path. No repeated planning gates, no new feature work before acceptance. No work in marketing-os or nashir-backend.

This report records evidence only; not an implementation authorization.
