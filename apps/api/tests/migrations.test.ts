import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { authorizeMetadataVersionWrite } from "../src/connection-metadata-version.js";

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
      channel_metadata_confirmations,
      channel_connections,
      data_sources,
        assets,
        store_strategic_plans,
        store_profiles,
        audit_events,
        idempotency_records,
        products,
        schema_migrations
      CASCADE;
    `);
    await pool.query("DROP DOMAIN IF EXISTS connection_metadata_status");
    await pool.query(
      "DROP FUNCTION IF EXISTS enforce_store_strategic_plan_version()"
    );
  } finally {
    await pool.end();
  }
}

async function guardedStatement(
  pool: pg.Pool,
  table: "data_sources" | "channel_connections",
  action: "UPDATE" | "DELETE",
  id: string,
  version: number,
  sql: string
) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await authorizeMetadataVersionWrite(
      client,
      table,
      action,
      "workspace-a",
      id,
      version
    );
    await client.query(sql);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function removeConnectionMigration(pool: pg.Pool) {
  await pool.query(
    "DROP TABLE channel_metadata_confirmations, channel_connections, data_sources"
  );
  await pool.query("DROP DOMAIN connection_metadata_status");
  await pool.query(
    "DELETE FROM schema_migrations WHERE filename IN ($1,$2,$3)",
    [
      "20260612000005_connection_metadata.sql",
      "20260612000006_connection_metadata_versions.sql",
      "20260612000007_channel_metadata_confirmations.sql"
    ]
  );
}

async function removeAssetMigration(pool: pg.Pool) {
  await removeConnectionMigration(pool);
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
          'channel_connections',
          'channel_metadata_confirmations',
          'data_sources',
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
    expect(output).toContain("Applied: 20260612000005_connection_metadata.sql");
    await expect(listPublicTables()).resolves.toEqual([
      "assets",
      "audit_events",
      "channel_connections",
      "channel_metadata_confirmations",
      "data_sources",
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

  it("adds connection metadata without changing existing product and asset records", async () => {
    runMigrationCommand("up");
    const pool = new Pool({ connectionString: getTestDatabaseUrl() });
    try {
      await removeConnectionMigration(pool);
      await pool.query(
        "INSERT INTO products (product_id,workspace_id,name) VALUES ('product','workspace-a','existing')"
      );
      await pool.query(
        "INSERT INTO assets (id,workspace_id,name,type,usage_rights) VALUES ('asset','workspace-a','existing','image','unknown')"
      );
      const productsBefore = (await pool.query("SELECT * FROM products")).rows;
      const assetsBefore = (await pool.query("SELECT * FROM assets")).rows;
      expect(runMigrationCommand("up")).toContain(
        "Applied: 20260612000005_connection_metadata.sql"
      );
      expect((await pool.query("SELECT * FROM products")).rows).toEqual(
        productsBefore
      );
      expect((await pool.query("SELECT * FROM assets")).rows).toEqual(
        assetsBefore
      );
      expect((await pool.query("SELECT * FROM data_sources")).rowCount).toBe(0);
      expect(
        (await pool.query("SELECT * FROM channel_connections")).rowCount
      ).toBe(0);
    } finally {
      await pool.end();
    }
  });

  it("enforces metadata-only initial state and same-workspace references", async () => {
    runMigrationCommand("up");
    const pool = new Pool({ connectionString: getTestDatabaseUrl() });
    try {
      const source = await pool.query(
        "INSERT INTO data_sources (id,workspace_id,type,provider,display_name,version) VALUES ('source','workspace-a','website','manual','Store',1) RETURNING connection_status,last_sync_status"
      );
      expect(source.rows[0]).toEqual({
        connection_status: "not_connected",
        last_sync_status: null
      });
      const channel = await pool.query(
        "INSERT INTO channel_connections (id,workspace_id,data_source_id,provider,channel_type,display_name,version) VALUES ('channel','workspace-a','source','manual','instagram','Social',1) RETURNING connection_status,capability_summary"
      );
      expect(channel.rows[0]).toEqual({
        connection_status: "not_connected",
        capability_summary: null
      });
      await pool.query(
        "INSERT INTO channel_connections (id,workspace_id,provider,channel_type,display_name,version) VALUES ('unlinked','workspace-b','manual','instagram','Unlinked',1)"
      );
      await expect(
        pool.query(
          "INSERT INTO channel_connections (id,workspace_id,data_source_id,provider,channel_type,display_name,version) VALUES ('foreign','workspace-b','source','manual','instagram','Foreign',1)"
        )
      ).rejects.toThrow(/foreign key constraint/);
      await expect(
        guardedStatement(
          pool,
          "data_sources",
          "DELETE",
          "source",
          1,
          "DELETE FROM data_sources WHERE workspace_id='workspace-a' AND id='source'"
        )
      ).rejects.toThrow(/foreign key constraint/);
      for (const [table, id, statement] of [
        [
          "data_sources",
          "source",
          "UPDATE data_sources SET version=2,connection_status='connected' WHERE id='source'"
        ],
        [
          "data_sources",
          "source",
          "UPDATE data_sources SET version=2,last_sync_status='success' WHERE id='source'"
        ],
        [
          "channel_connections",
          "channel",
          "UPDATE channel_connections SET version=2,connection_status='connected' WHERE id='channel'"
        ],
        [
          "channel_connections",
          "channel",
          "UPDATE channel_connections SET version=2,capability_summary='publish' WHERE id='channel'"
        ],
        [
          "channel_connections",
          "channel",
          "UPDATE channel_connections SET version=2,display_name=' ' WHERE id='channel'"
        ]
      ] as const) {
        await expect(
          guardedStatement(pool, table, "UPDATE", id, 1, statement)
        ).rejects.toThrow(/check constraint/);
      }
      await guardedStatement(
        pool,
        "channel_connections",
        "UPDATE",
        "channel",
        1,
        "UPDATE channel_connections SET display_name='Renamed',version=2 WHERE id='channel'"
      );
      expect(
        (
          await pool.query(
            "SELECT display_name,connection_status,capability_summary FROM channel_connections WHERE id='channel'"
          )
        ).rows[0]
      ).toEqual({
        display_name: "Renamed",
        connection_status: "not_connected",
        capability_summary: null
      });
    } finally {
      await pool.end();
    }
  });

  it("backfills both metadata versions conservatively and preserves legacy replay identity", async () => {
    runMigrationCommand("up");
    const pool = new Pool({ connectionString: getTestDatabaseUrl() });
    try {
      await pool.query(
        "DROP TRIGGER guard_channel_connections_version ON channel_connections"
      );
      await pool.query(
        "DROP TRIGGER guard_data_sources_version ON data_sources"
      );
      await pool.query("ALTER TABLE channel_connections DROP COLUMN version");
      await pool.query("ALTER TABLE data_sources DROP COLUMN version");
      await pool.query(
        "DELETE FROM schema_migrations WHERE filename='20260612000006_connection_metadata_versions.sql'"
      );
      await pool.query(
        "INSERT INTO data_sources (id,workspace_id,type,provider,display_name) VALUES ('legacy-source','workspace-a','store','declared','Current name')"
      );
      await pool.query(
        "INSERT INTO channel_connections (id,workspace_id,data_source_id,provider,channel_type,display_name) VALUES ('legacy-channel','workspace-a','legacy-source','declared','social','Channel')"
      );
      const receipt = {
        data: {
          id: "legacy-source",
          workspaceId: "workspace-a",
          displayName: "Original name"
        }
      };
      await pool.query(
        `INSERT INTO idempotency_records
        (workspace_id,actor_id,operation_name,idempotency_key,request_fingerprint,status,response_status_code,response_body,resource_id,expires_at)
        VALUES ('workspace-a','actor','data_source.create','legacy-idempotency','fingerprint','completed',201,$1,'legacy-source',now()+interval '1 hour')`,
        [receipt]
      );
      const before = (
        await pool.query("SELECT id,display_name,updated_at FROM data_sources")
      ).rows;
      const expiry = (
        await pool.query("SELECT expires_at FROM idempotency_records")
      ).rows[0].expires_at;
      expect(runMigrationCommand("up")).toContain(
        "Applied: 20260612000006_connection_metadata_versions.sql"
      );
      expect(
        (
          await pool.query(
            "SELECT id,display_name,updated_at FROM data_sources"
          )
        ).rows
      ).toEqual(before);
      expect(
        (await pool.query("SELECT version FROM data_sources")).rows[0].version
      ).toBe(2);
      expect(
        (await pool.query("SELECT version FROM channel_connections")).rows[0]
          .version
      ).toBe(2);
      expect(
        (
          await pool.query(
            "SELECT response_body,expires_at FROM idempotency_records"
          )
        ).rows[0]
      ).toEqual({
        response_body: { data: { ...receipt.data, version: 1 } },
        expires_at: expiry
      });
      expect(
        (
          await pool.query(
            "INSERT INTO data_sources (id,workspace_id,type,provider,display_name,version) VALUES ('new-source','workspace-a','store','declared','New',1) RETURNING version"
          )
        ).rows[0].version
      ).toBe(1);
      await expect(
        pool.query("UPDATE data_sources SET version=0 WHERE id='new-source'")
      ).rejects.toMatchObject({ code: "23514" });
    } finally {
      await pool.end();
    }
  });

  it("rejects pre-version writers and mismatched write intents for both metadata tables", async () => {
    runMigrationCommand("up");
    const pool = new Pool({ connectionString: getTestDatabaseUrl() });
    try {
      await expect(
        pool.query(
          "INSERT INTO data_sources (id,workspace_id,type,provider,display_name) VALUES ('old','workspace-a','store','manual','Old')"
        )
      ).rejects.toMatchObject({ code: "23514" });
      await expect(
        pool.query(
          "INSERT INTO channel_connections (id,workspace_id,provider,channel_type,display_name) VALUES ('old','workspace-a','manual','social','Old')"
        )
      ).rejects.toMatchObject({ code: "23514" });
      await pool.query(
        "INSERT INTO data_sources (id,workspace_id,type,provider,display_name,version) VALUES ('source','workspace-a','store','manual','New',1)"
      );
      await pool.query(
        "INSERT INTO channel_connections (id,workspace_id,provider,channel_type,display_name,version) VALUES ('channel','workspace-a','manual','social','New',1)"
      );
      // Static statements exercise the exact legacy protocol on each table.
      for (const fixture of [
        {
          table: "data_sources",
          id: "source",
          update:
            "UPDATE data_sources SET display_name='Changed',version=2 WHERE id='source'",
          oldUpdate:
            "UPDATE data_sources SET display_name='Stale' WHERE id='source'",
          remove: "DELETE FROM data_sources WHERE id='source'"
        },
        {
          table: "channel_connections",
          id: "channel",
          update:
            "UPDATE channel_connections SET display_name='Changed',version=2 WHERE id='channel'",
          oldUpdate:
            "UPDATE channel_connections SET display_name='Stale' WHERE id='channel'",
          remove: "DELETE FROM channel_connections WHERE id='channel'"
        }
      ] as const) {
        for (const sql of [fixture.update, fixture.oldUpdate, fixture.remove])
          await expect(pool.query(sql)).rejects.toMatchObject({
            code: "23514"
          });
        await expect(
          guardedStatement(
            pool,
            fixture.table,
            "UPDATE",
            fixture.id,
            2,
            fixture.update
          )
        ).rejects.toMatchObject({ code: "23514" });
        await expect(
          guardedStatement(
            pool,
            fixture.table,
            "DELETE",
            fixture.id,
            1,
            fixture.update
          )
        ).rejects.toMatchObject({ code: "23514" });
        await expect(
          guardedStatement(
            pool,
            fixture.table,
            "UPDATE",
            fixture.id,
            1,
            fixture.oldUpdate
          )
        ).rejects.toMatchObject({ code: "23514" });
        await guardedStatement(
          pool,
          fixture.table,
          "UPDATE",
          fixture.id,
          1,
          fixture.update
        );
        await expect(
          guardedStatement(
            pool,
            fixture.table,
            "DELETE",
            fixture.id,
            1,
            fixture.remove
          )
        ).rejects.toMatchObject({ code: "23514" });
        await expect(pool.query(fixture.remove)).rejects.toMatchObject({
          code: "23514"
        });
        await guardedStatement(
          pool,
          fixture.table,
          "DELETE",
          fixture.id,
          2,
          fixture.remove
        );
      }
      expect(
        (await pool.query("SELECT count(*)::int AS count FROM data_sources"))
          .rows[0]?.count
      ).toBe(0);
      expect(
        (
          await pool.query(
            "SELECT count(*)::int AS count FROM channel_connections"
          )
        ).rows[0]?.count
      ).toBe(0);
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
