import pg from "pg";

import { AssetMetadataRepository } from "./assets/asset-metadata-repository.js";
import { ChannelMetadataRepository } from "./channel-connections/channel-metadata-repository.js";
import { DataSourceRepository } from "./data-sources/data-source-repository.js";
import { AuditRepository } from "./audit/audit-repository.js";
import type { BuildAppOptions } from "./app.js";
import { IdempotencyRepository } from "./idempotency/idempotency-repository.js";
import { ProductRepository } from "./products/product-repository.js";
import { StoreStrategicPlanRepository } from "./store-strategy/store-strategy-repository.js";
import { StoreProfileRepository } from "./store-profile/store-profile-repository.js";
import type { WorkspaceMembershipResolver } from "./workspace-context-guard.js";

const { Pool } = pg;

export const LOCAL_PRODUCT_RUNTIME_REQUEST_ENV =
  "NASHIR_ENABLE_LOCAL_PRODUCT_RUNTIME";

type LocalProductRuntimeEnv = Record<string, string | undefined>;

type LocalProductRuntimeBuildAppOptions = Required<
  Pick<
    BuildAppOptions,
    | "productRepository"
    | "idempotencyRepository"
    | "auditRepository"
    | "workspaceMembershipResolver"
  >
>;

export interface LocalProductRuntimeDependencies {
  buildAppOptions: LocalProductRuntimeBuildAppOptions &
    Pick<
      BuildAppOptions,
      | "storeProfileRepository"
      | "storeStrategyRepository"
      | "assetMetadataRepository"
      | "dataSourceRepository"
      | "channelMetadataRepository"
    >;
  close: () => Promise<void>;
}

interface CreateLocalProductRuntimeDependenciesOptions {
  env?: LocalProductRuntimeEnv;
  // Overrides the unconditional-member shim below. The only intended caller
  // is the local E2E auth bootstrap path (see local-e2e-auth.ts and
  // index.ts), which must not rely on an unconditional "member" outcome.
  // Defaults to the unconditional shim, so default behavior is unchanged.
  workspaceMembershipResolver?: WorkspaceMembershipResolver;
}

export function isLocalProductRuntimeRequested(
  env: LocalProductRuntimeEnv
): boolean {
  const rawValue = (env[LOCAL_PRODUCT_RUNTIME_REQUEST_ENV] ?? "")
    .trim()
    .toLowerCase();

  return rawValue === "1" || rawValue === "true";
}

// Local/dev-only membership shim for Product API validation. This is not a
// production authorization model and must only be wired by the local bootstrap.
export const localDevOnlyWorkspaceMembershipResolver: WorkspaceMembershipResolver =
  () => ({ outcome: "member" });

export function createLocalProductRuntimeDependencies(
  options: CreateLocalProductRuntimeDependenciesOptions = {}
): LocalProductRuntimeDependencies | undefined {
  const env = options.env ?? process.env;
  const requested = isLocalProductRuntimeRequested(env);

  if (!requested) {
    return undefined;
  }

  const nodeEnv = (env.NODE_ENV ?? "").trim().toLowerCase();
  const databaseUrl = env.DATABASE_URL?.trim();

  if (nodeEnv === "production") {
    throw new Error(
      `${LOCAL_PRODUCT_RUNTIME_REQUEST_ENV} cannot be enabled when NODE_ENV=production.`
    );
  }

  if (!databaseUrl) {
    throw new Error(
      `DATABASE_URL is required when ${LOCAL_PRODUCT_RUNTIME_REQUEST_ENV} is enabled.`
    );
  }

  // Local runtime only: bound queue/connection acquisition and both server
  // execution and client response waits. The server deadline fires first.
  const pool = new Pool({
    connectionString: databaseUrl,
    connectionTimeoutMillis: 2000,
    statement_timeout: 5000,
    query_timeout: 7000,
    idle_in_transaction_session_timeout: 10000
  });
  pool.on("error", () => {
    console.error(
      "Unexpected error on idle local Product runtime database client"
    );
  });

  return {
    buildAppOptions: {
      productRepository: new ProductRepository(pool),
      // StoreProfile is exposed only when the explicit local E2E membership resolver is provided.
      ...(options.workspaceMembershipResolver
        ? {
            storeProfileRepository: new StoreProfileRepository(pool),
            storeStrategyRepository: new StoreStrategicPlanRepository(pool),
            assetMetadataRepository: new AssetMetadataRepository(pool),
            dataSourceRepository: new DataSourceRepository(pool),
            channelMetadataRepository: new ChannelMetadataRepository(pool)
          }
        : {}),
      idempotencyRepository: new IdempotencyRepository(pool),
      auditRepository: new AuditRepository(pool),
      workspaceMembershipResolver:
        options.workspaceMembershipResolver ??
        localDevOnlyWorkspaceMembershipResolver
    },
    close: () => pool.end()
  };
}
