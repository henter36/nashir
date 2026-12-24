# Nashir Product Catalog UI — Local Backend Wiring Setup

## Purpose

Run the existing Product Catalog and StoreProfile using the approved local same-origin entry
point. This is a **development-only** validation topology, not production
authentication or deployment configuration.

The four accepted Product routes remain unchanged:

- `GET /workspaces/{workspaceId}/products`
- `POST /workspaces/{workspaceId}/products`
- `GET /workspaces/{workspaceId}/products/{productId}`
- `PUT /workspaces/{workspaceId}/products/{productId}`

The approved StoreProfile slice adds only `GET` and `PUT /workspaces/{workspaceId}/store-profile`. StoreProfile uses the existing explicit local E2E membership resolver and `nashir.store_profile.read` / `nashir.store_profile.update` permissions.

## Start the backend

Use an isolated, non-production PostgreSQL database and the pinned pnpm version.
From the repository:

```bash
cd apps/api
pnpm install --frozen-lockfile
# Use a newly created isolated local database, not an application/production DB.
# Set DATABASE_URL and, for the runner, TEST_DATABASE_URL to that database.
pnpm run db:migrate
NODE_ENV=development HOST=127.0.0.1 PORT=5050 \
  NASHIR_ENABLE_LOCAL_PRODUCT_RUNTIME=1 NASHIR_ENABLE_LOCAL_E2E_AUTH=1 \
  pnpm run dev
```

Verify `http://127.0.0.1:5050/health` returns 200.

The local E2E auth mode is the existing explicitly authorized test-only mode.
The proxy does not grant a session, identity, membership or permission. Supply
explicit synthetic local validation headers through the authorized test client
(e.g. an isolated browser automation context) on the accepted Product and StoreProfile requests only.
Do not put credentials in Vite environment variables, commit a token or expose
these local processes outside loopback. A normal browser without an authorized
test session will receive an authentication error, not automatically sign in.

## Start the frontend

From the repository root:

```bash
npm ci
VITE_NASHIR_BACKEND_URL=http://127.0.0.1:5173 \
  VITE_NASHIR_WORKSPACE_ID=workspace-a \
  npm run dev -- --mode local-product
```

Open `http://127.0.0.1:5173` and choose Product Catalog or Store Setup. The fixed local Vite
entry forwards only the existing Product and StoreProfile route families to
`http://127.0.0.1:5050`; other workspace routes are not enabled. Do not override
the frontend host or port. No permissive CORS, preview proxy, or production
build proxy is enabled. A missing workspace or identity is not synthesized.

In this mode the page explicitly identifies the local environment. Backend
failure is shown as a failure rather than an automatic switch to mock data.
If either frontend config value is absent, the ordinary UI stays in separated
read-only fallback/mock mode and never sends a Product backend request.

## Unchanged boundaries

Delete, archive, store-pull and status mutation remain unwired. Store Setup
uses the same Product Catalog and persists only the five approved StoreProfile
fields. The unconfigured mock experience remains separate. No Campaign Wizard,
DataSources, connector or other backend route family is enabled through this proxy.
No production/pilot readiness is implied.
