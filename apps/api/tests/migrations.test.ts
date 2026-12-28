import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const { Pool } = pg;

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
const describeDb = testDatabaseUrl ? describe : describe.skip;
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function getTestDatabaseUrl(): string {
  if (!testDatabaseUrl) {
    throw new Error("TEST_DATABASE_URL is required for migration DB tests");
  }

  let databaseName = "";

  try {
    if (
      testDatabaseUrl.startsWith("postgres://") ||
      testDatabaseUrl.startsWith("postgresql://")
    ) {
      databaseName = new URL(testDatabaseUrl).pathname.replace(/^\//u, "");
    } else {
      const match = testDatabaseUrl.match(/(?:^|\s)dbname\s*=\s*([^\s]+)/u);
      if (match?.[1]) {
        databaseName = match[1].replace(/^['"]|['"]$/gu, "");
      }
    }
  } catch {
    databaseName = "";
  }

  if (!databaseName?.includes("test")) {
    throw new Error(
      `Refusing to reset non-test database "${databaseName || "unknown"}" in migration tests`
    );
  }

  return testDatabaseUrl;
}

async function resetDatabase() {
  const pool = new Pool({
    connectionString: getTestDatabaseUrl()
  });

  try {
    await pool.query(`
      DROP TABLE IF EXISTS
        assets,
        store_strategic_plans,
        store_profiles,
        audit_events,
        idempotency_records,
        products,
        schema_migrations
      CASCADE;
    `);
    await pool.query(
      "DROP FUNCTION IF EXISTS enforce_store_strategic_plan_version()"
    );
  } finally {
    await pool.end();
  }
}

async function removeAssetMigration(pool: pg.Pool) {
  await pool.query("DROP TABLE assets");
  await pool.query(
    "ALTER TABLE products DROP CONSTRAINT products_workspace_product_unique"
  );
  await pool.query("DELETE FROM schema_migrations WHERE filename = $1", [
    "20260612000004_asset_metadata.sql"
  ]);
}

async function removeStrategyMigration(pool: pg.Pool) {
  await removeAssetMigration(pool);
  await pool.query("DROP TABLE store_strategic_plans");
  await pool.query("DROP FUNCTION enforce_store_strategic_plan_version()");
  await pool.query(
    "ALTER TABLE store_profiles DROP CONSTRAINT store_profiles_workspace_store_unique"
  );
  await pool.query("DELETE FROM schema_migrations WHERE filename = $1", [
    "20260612000003_store_strategic_plan_drafts.sql"
  ]);
}

function runMigrationCommand(command: "status" | "up") {
  return execFileSync(process.execPath, ["scripts/migrate.mjs", command], {
    cwd: repositoryRoot,
    encoding: "utf8",
    env: {
      ...process.env,
      NODE_ENV: "test",
      TEST_DATABASE_URL: getTestDatabaseUrl()
    }
  });
}

async function listPublicTables() {
  const pool = new Pool({
    connectionString: getTestDatabaseUrl()
  });

  try {
    const result = await pool.query<{ table_name: string }>(`
      SELECT table_name
      FROM information_schema.tables
      WHERE table_schema = 'public'
        AND table_name IN (
          'assets',
          'schema_migrations',
          'store_profiles',
          'store_strategic_plans',
          'products',
          'idempotency_records',
          'audit_events'
        )
      ORDER BY table_name ASC;
    `);

    return result.rows.map((row) => row.table_name);
  } finally {
    await pool.end();
  }
}

describeDb("product persistence infrastructure migrations", () => {
  beforeEach(async () => {
    await resetDatabase();
  });

  afterEach(async () => {
    await resetDatabase();
  });

  it("reports pending migrations before applying them", () => {
    const output = runMigrationCommand("status");

    expect(output).toContain(
      "pending: 20260612000000_product_persistence_infrastructure.sql"
    );
  });

  it("applies the product persistence infrastructure migration", async () => {
    const output = runMigrationCommand("up");

    expect(output).toContain(
      "Applied: 20260612000000_product_persistence_infrastructure.sql"
    );
    expect(output).toContain("Applied: 20260612000001_store_profile.sql");
    expect(output).toContain(
      "Applied: 20260612000002_store_profile_setup_fields.sql"
    );
    expect(output).toContain(
      "Applied: 20260612000003_store_strategic_plan_drafts.sql"
    );
    expect(output).toContain("Applied: 20260612000004_asset_metadata.sql");
    await expect(listPublicTables()).resolves.toEqual([
      "assets",
      "audit_events",
      "idempotency_records",
      "products",
      "schema_migrations",
      "store_profiles",
      "store_strategic_plans"
    ]);
  });

  it("upgrades a Product-only database without changing its persisted rows", async () => {
    runMigrationCommand("up");
    const pool = new Pool({ connectionString: getTestDatabaseUrl() });
    try {
      // Recreate the previously merged migration state on this isolated test DB.
      await removeStrategyMigration(pool);
      await pool.query("DROP TABLE store_profiles");
      await pool.query(
        "DELETE FROM schema_migrations WHERE filename IN ($1, $2)",
        [
          "20260612000001_store_profile.sql",
          "20260612000002_store_profile_setup_fields.sql"
        ]
      );
      await pool.query(
        "INSERT INTO products (product_id, workspace_id, name) VALUES ('prior-product', 'workspace-a', 'Existing product')"
      );
      const before = await pool.query("SELECT * FROM products");
      expect(runMigrationCommand("up")).toContain(
        "Applied: 20260612000001_store_profile.sql"
      );
      const after = await pool.query("SELECT * FROM products");
      expect(after.rows).toEqual(before.rows);
      expect((await pool.query("SELECT * FROM store_profiles")).rowCount).toBe(
        0
      );
    } finally {
      await pool.end();
    }
  });

  it("upgrades an existing five-field StoreProfile without backfilling defaults", async () => {
    runMigrationCommand("up");
    const pool = new Pool({ connectionString: getTestDatabaseUrl() });
    try {
      await removeStrategyMigration(pool);
      await pool.query(`ALTER TABLE store_profiles
        DROP COLUMN store_type, DROP COLUMN activity, DROP COLUMN business_category,
        DROP COLUMN market_scope, DROP COLUMN market_location, DROP COLUMN sales_channels,
        DROP COLUMN primary_sales_channel, DROP COLUMN preferred_channels, DROP COLUMN target_audience,
        DROP COLUMN audience_location, DROP COLUMN brand_tone, DROP COLUMN use_words,
        DROP COLUMN avoid_words, DROP COLUMN policy_answers, DROP COLUMN delivery_speed,
        DROP COLUMN returns_policy`);
      await pool.query("DELETE FROM schema_migrations WHERE filename = $1", [
        "20260612000002_store_profile_setup_fields.sql"
      ]);
      await pool.query(`INSERT INTO store_profiles
        (id,workspace_id,store_name,store_url,brand_summary,target_market_summary,default_language)
        VALUES ('prior','workspace-a','prior store','https://example.invalid','brand','audience','ar')`);
      const before = (await pool.query("SELECT * FROM store_profiles")).rows[0];
      expect(runMigrationCommand("up")).toContain(
        "Applied: 20260612000002_store_profile_setup_fields.sql"
      );
      const after = (await pool.query("SELECT * FROM store_profiles")).rows[0];
      expect(after).toMatchObject(before);
      const added = Object.keys(after).filter(
        (key) => !Object.hasOwn(before, key)
      );
      expect(added).toHaveLength(16);
      for (const key of added) expect(after[key]).toBeNull();
      expect(runMigrationCommand("up")).toContain("No pending migrations.");
      await expect(
        pool.query(
          "UPDATE store_profiles SET primary_sales_channel='salla' WHERE id='prior'"
        )
      ).rejects.toThrow(/check constraint/);
    } finally {
      await pool.end();
    }
  });

  it("adds strategy storage without changing existing store and product rows", async () => {
    runMigrationCommand("up");
    const pool = new Pool({ connectionString: getTestDatabaseUrl() });
    try {
      await removeStrategyMigration(pool);
      await pool.query(
        "INSERT INTO store_profiles (id,workspace_id,store_name) VALUES ('prior','workspace-a','existing store')"
      );
      await pool.query(
        "INSERT INTO products (product_id,workspace_id,name) VALUES ('prior','workspace-a','existing product')"
      );
      const beforeStore = (await pool.query("SELECT * FROM store_profiles"))
        .rows;
      const beforeProducts = (await pool.query("SELECT * FROM products")).rows;
      expect(runMigrationCommand("up")).toContain(
        "Applied: 20260612000003_store_strategic_plan_drafts.sql"
      );
      expect((await pool.query("SELECT * FROM store_profiles")).rows).toEqual(
        beforeStore
      );
      expect((await pool.query("SELECT * FROM products")).rows).toEqual(
        beforeProducts
      );
      expect(
        (await pool.query("SELECT * FROM store_strategic_plans")).rowCount
      ).toBe(0);
    } finally {
      await pool.end();
    }
  });

  it("adds asset metadata without rewriting existing product, profile or strategy snapshot", async () => {
    runMigrationCommand("up");
    const pool = new Pool({ connectionString: getTestDatabaseUrl() });
    try {
      await removeAssetMigration(pool);
      await pool.query(
        "INSERT INTO products (product_id,workspace_id,name) VALUES ('product','workspace-a','existing')"
      );
      await pool.query(
        "INSERT INTO store_profiles (id,workspace_id,store_name) VALUES ('store','workspace-a','existing')"
      );
      await pool.query(`INSERT INTO store_strategic_plans
        (id,workspace_id,store_id,version,generated_at,created_by,audience_strategy,channel_strategy,
         messaging_strategy,product_priorities,asset_gaps,campaign_suggestions,plan_30_60_90,risks,confidence,limitations,source_summary,evidence_snapshot)
        VALUES ('plan','workspace-a','store',1,now(),'actor','[]','{}','[]','[]','[]','[]','{}','[]','[]','[]',
                '[{"source":"asset_library","status":"unavailable"}]','{"historical":true}')`);
      const tables = ["products", "store_profiles", "store_strategic_plans"];
      const before = await Promise.all(
        tables.map(
          async (table) => (await pool.query("SELECT * FROM " + table)).rows
        )
      );
      expect(runMigrationCommand("up")).toContain(
        "Applied: 20260612000004_asset_metadata.sql"
      );
      for (const [index, table] of tables.entries()) {
        expect((await pool.query("SELECT * FROM " + table)).rows).toEqual(
          before[index]
        );
      }
      expect((await pool.query("SELECT * FROM assets")).rowCount).toBe(0);
    } finally {
      await pool.end();
    }
  });

  it("is safe to run again after migrations are applied", () => {
    runMigrationCommand("up");

    const output = runMigrationCommand("up");

    expect(output).toContain("No pending migrations.");
  });
});
