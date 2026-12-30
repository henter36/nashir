import pg from "pg";
import { buildApp } from "../../src/app.js";
import type { WorkspaceMembershipResolver } from "../../src/workspace-context-guard.js";
import {
  createLocalE2eAuthGuardHook,
  createLocalE2eWorkspaceMembershipResolver
} from "../../src/local-e2e-auth.js";
import {
  createLocalProductRuntimeDependencies,
  LOCAL_PRODUCT_RUNTIME_REQUEST_ENV
} from "../../src/local-product-runtime.js";
import {
  getRequiredTestDatabaseUrl,
  resetDatabase,
  runMigrationsForTestDatabase
} from "./test-db.js";

// An isolated PostgreSQL and the actual opt-in local bootstrap, shared by
// asset and strategy HTTP suites. No changes to their per-route assertions.
export async function createLocalE2eTestApp(
  testName: string,
  workspaceMembershipResolver: WorkspaceMembershipResolver = createLocalE2eWorkspaceMembershipResolver()
) {
  const url = getRequiredTestDatabaseUrl(testName);
  const pool = new pg.Pool({ connectionString: url });
  await resetDatabase(pool);
  runMigrationsForTestDatabase(url);
  const runtime = createLocalProductRuntimeDependencies({
    env: {
      NODE_ENV: "test",
      DATABASE_URL: url,
      [LOCAL_PRODUCT_RUNTIME_REQUEST_ENV]: "true"
    },
    workspaceMembershipResolver
  });
  if (!runtime) throw new Error("Expected explicitly enabled local runtime");
  const app = buildApp({
    logger: false,
    localE2eAuthGuardHook: createLocalE2eAuthGuardHook(),
    ...runtime.buildAppOptions
  });
  await app.ready();
  return {
    pool,
    app,
    close: async () => {
      await app.close();
      await runtime.close();
      await resetDatabase(pool);
      await pool.end();
    }
  };
}
