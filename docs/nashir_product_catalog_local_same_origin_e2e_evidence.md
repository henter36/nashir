# Product Catalog — local same-origin corrective E2E evidence

Date: 2026-12-25 (Asia/Riyadh). Authority: unified `henter36/nashir`.
Starting main: `c33c1097eba02162d43b6310817239599f091537` (PR #255).
Tested implementation commit: `584df8c6710bf213121c2a72fa4478f499d2e92c`,
tree `6c8ae430a8c306edb95d6c7cf1cbd5afe85f0243`. Implementation tree
was clean before the runtime test; later changes to the setup guide and this
evidence do not modify that runtime. The published PR may have a different
commit SHA if the GitHub Git object API is used; the implementation content
is unchanged.

## Result and evidence review

**PASS for the approved local Product Catalog E2E scope**, tested with an actual
Chromium browser, Vite same-origin development proxy, Fastify HTTP listener,
and isolated PostgreSQL. Recommendation: GO to review/merge and explicit local
acceptance; NO-GO to production, pilot, deployment or any new mutation family
on this evidence alone. This supersedes the split-origin failure diagnosed in
PR #256; it is not a claim that the earlier PR has merged.

Corrected only the existing UI/adapter and local development transport:
fixed loopback entry, no identity injection, explicit local label, loading
and failure state, rejection of malformed success envelopes, and explicit
null for clearing existing nullable fields. No API, SQL, migration, generated
type, permission, backend runtime, package or lockfile change.

### Environment and commands

- Node 24.24.0; Vite 8.0.13; Chromium 143; PostgreSQL 17.12; Python Playwright.
- Frontend `npm ci`; API dependencies installed with pinned pnpm 10.12.1
  and frozen lockfile. No production credentials, tokens, or DB.
- New isolated cluster using `initdb -D <new-test-dir> -A trust -U nashir_test --no-locale -E UTF8`.
  PostgreSQL: `postgres -D <new-test-dir> -h 127.0.0.1 -p 55432 -c unix_socket_directories=''`.
  Dedicated database `nashir_backend_test` created with node-postgres.
- API: `DATABASE_URL=postgres://nashir_test@127.0.0.1:55432/nashir_backend_test`
  and matching `TEST_DATABASE_URL`; no ambient migration URL. `npm run test:db`
  (97 tests, 6 suites); `node scripts/migrate.mjs up` twice:
  applied `20260612000000_product_persistence_infrastructure.sql`, then
  "No pending migrations."
- Actual backend: `NODE_ENV=development HOST=127.0.0.1 PORT=5050 NASHIR_ENABLE_LOCAL_PRODUCT_RUNTIME=1 NASHIR_ENABLE_LOCAL_E2E_AUTH=1 node --import tsx src/index.ts` in apps/api.
- Actual frontend (repo root): `VITE_NASHIR_BACKEND_URL=http://127.0.0.1:5173 VITE_NASHIR_WORKSPACE_ID=workspace-a ./node_modules/.bin/vite --mode local-product`.
- Browser automation only attached the existing local actor id, local workspace
  and granted-permissions headers to the four canonical Product HTTP requests.
  A short 250 ms test-client delay made the pending UI state observable; real
  requests were continued to Vite/Fastify, not fulfilled with mock responses,
  except the explicitly labeled fault-injection cases. No product application
  code or proxy supplies these headers. HTTP supplementary probes used httpx
  with environment proxies disabled. Database checks used node-postgres SELECTs.
- Supplemental explicit fallback used ordinary Vite at 127.0.0.1:5174 with no
  Product configuration.
- Backend auth tests: `vitest run tests/auth-guard.test.ts tests/local-e2e-auth.test.ts tests/auth-config.test.ts`
  55/55 (incl. invalid/expired signed tokens in the auth guard under test keys,
  and production refusal of local E2E mode). These are not Auth0 tenant/browser
  tests; no real Auth0 tenant is available for this run.
- `npm run lint`, `npm run build` (frontend), API `npm run typecheck`,
  `npm run lint`, `NASHIR_AUTHORITY_REPO=../.. npm run validate:contracts`,
  `NASHIR_AUTHORITY_REPO=../.. npm run validate:runtime-conformance`:
  passed. Contract validator warns current unified HEAD differs from its
  historical reference SHA; explicitly confirmed current authority checkout,
  and no OpenAPI/generated/backend diff from starting main.
- `node --test scripts/local-product-proxy.test.mjs`: 3/3 passed.

### Functional and failure results (23 recorded scenario groups, all PASS)

| Group | Observed result |
|---|---|
| PostgreSQL suite | 97/97 real DB tests, 6/6 files |
| Backend absent on initial navigation | Vite HTTP failure; visible error, no mocks; create disabled |
| Health/list/loading | Health 200, canonical list 200, alias 404; pending state observed, true empty list, local badge; localStorage sentinel excluded |
| Create from browser | POST 201, product displayed, one PostgreSQL product row, one create audit, one idempotency row |
| Replay | Identical key and body returned 201 and same product ID; exact DB snapshot unchanged |
| Reload and read | Persisted product visible after browser reload; canonical GET 200 |
| Update/clear | Browser PUT 200; SKU and description sent as null, persisted null; name changed, version 1 -> 2, one update audit, reload confirms |
| Concurrency | Stale If-Match 409; DB snapshot unchanged |
| List queries | Two real products, required limit missing 400; limit=1 two distinct cursor pages, terminal cursor null; ascending/descending, draft/active and updatedAfter filters correct |
| Workspace boundary and malformed ID | Workspace B list empty, cross-workspace read/update 404; denied membership 404; unknown UUID 404; bad! ID 404 |
| No identity | Browser visible auth message, no fallback, disabled write; HTTP 401 flat ErrorModel |
| Malformed local actor | Browser visible auth message, no fallback, disabled write; HTTP 401 flat ErrorModel |
| Permission denied | Browser visible denial, no fallback, disabled write; HTTP 403 flat ErrorModel |
| Membership denied | Browser visible non-disclosing error, no fallback, disabled write; HTTP 404 flat ErrorModel |
| Backend stopped after load | Actual process stopped; attempted create failed visibly, draft retained; refresh labeled stale data, disabled writes |
| Backend recovered | Real restart, refresh restored mode; no failed-attempt row |
| PostgreSQL stopped | Actual DB process stopped with SIGINT; Fastify returned 500; visible failure, writes disabled |
| PostgreSQL recovered | Same isolated cluster restarted, real refresh restored backend mode |
| Malformed 200 payload | Explicit browser fault injection on list and write: empty envelope rejected; no false success; draft retained; retry restored |
| Aborted transport | Explicit browser fault injection, user-visible error and successful retry |
| Proxy boundary | Unrelated workspace route 404, foreign Origin 403, no identity headers 401 |
| Final persistence | 2 products, 3 audits, 2 completed idempotency records, all workspace A; no browser page exceptions |
| Explicit fallback | Unconfigured Vite, localStorage sentinel shown separately, create disabled and zero workspace HTTP requests |

### Persistence / HTTP audit trail (synthetic data only)

Workspace A product ID `8caf8458-3d0b-4467-afc0-4b79052ddfd8`.
Create idempotency key `b83257c3-cfa2-4b36-a98d-be1187b1c36c`.
POST 201 and replay 201 returned the same product envelope and ID, initial
version "1"; one row and one product.created audit remained after replay.
PUT 200 returned the same product and version "2"; DB name was updated, SKU
and description were NULL. Stale PUT returned 409 without changing the snapshot.
Second product `44533e1a-340f-4958-8bbc-37993f68dc23` intentionally created
via canonical POST 201 solely to verify cursor behavior, version "1".
Final audit sequence: created(A/product 1), updated(A/product 1),
created(A/product 2); final idempotency records both completed, status 201.
Two-workspace evidence supplemented by direct HTTP, not a second browser
workspace login. No production member, token, or data was used.

## Review disposition and next boundary

Compared evidence to the mandatory gate in
`docs/nashir_product_catalog_end_to_end_acceptance_gate.md`. The previously
blocked browser transport, persistence, mock fallback, clear operation, failure
recovery and workspace boundary scenarios are all exercised and pass in
authorized local mode. Real expired/invalid Auth0 token is not a local-mode
browser scenario (that mode deliberately does not consume JWT); the existing
guard suite independently tests expiry/invalid signatures using test keys.
Aborted request covers the permitted network-failure alternative; a full
30-second live timeout was not waited out. Direct HTTP covers the accepted
cursor/filter and cross-workspace alternatives. No claim for real Auth0,
production membership/RBAC deployment, load, observability or HA.

Next implementation target after acceptance: Store Setup persisted
StoreProfile and shared catalog consumption, followed by the approved remaining
V1 journey. Actual repository inspection shows both StoreSetupPage and
CampaignWizardPage still use `readProductCatalog` (localStorage); do not
rebuild Product handlers or treat those mock consumers as integrated.
The accepted OpenAPI already defines getStoreProfile/upsertStoreProfile.
New StoreProfile mutation, migration or auth scope must be explicitly
authorized under AGENTS.md before implementation; no such changes in this PR.
