/**
 * Migration 0266 adds the nullable `instance_setting.immediate_email_parity_cutoff_at`
 * rollout watermark and sets it once on existing databases that already carry pending
 * non-digest `notify.email` rows for any newly enabled immediate-email event kind, while
 * touching zero `notification_delivery` rows and leaving clean databases NULL.
 */
import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { schema } from "../../apps/api/src/database";
import { heldImmediateEmailBacklog } from "../../apps/api/src/notification/immediate-runtime.repository";

const currentDir = dirname(fileURLToPath(import.meta.url));
const realMigrationsFolder = resolve(currentDir, "../../apps/api/drizzle");
const CUTOFF_TAG = "0265_mcp_wave_2_project_tools";
const MIGRATION_TAG = "0266_immediate_email_parity_cutoff";

function requireDatabaseUrl(): string {
  const url = process.env.TASKDESK_DATABASE_URL;
  if (!url) {
    throw new Error(
      "TASKDESK_DATABASE_URL must be defined for this migration test",
    );
  }
  return url;
}

function withDatabaseName(connectionString: string, name: string): string {
  const url = new URL(connectionString);
  url.pathname = `/${name}`;
  return url.toString();
}

function quoteIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

function buildPreCutoffMigrationsFolder(): string {
  const journal = JSON.parse(
    readFileSync(join(realMigrationsFolder, "meta", "_journal.json"), "utf8"),
  ) as { entries: Array<{ tag: string }> };
  const cutoffIndex = journal.entries.findIndex(
    (entry) => entry.tag === CUTOFF_TAG,
  );
  if (cutoffIndex === -1) {
    throw new Error(`${CUTOFF_TAG} not found in the migration journal`);
  }
  const entries = journal.entries.slice(0, cutoffIndex + 1);
  const tempDir = mkdtempSync(join(tmpdir(), "taskdesk-pre-0266-migrations-"));
  mkdirSync(join(tempDir, "meta"), { recursive: true });
  writeFileSync(
    join(tempDir, "meta", "_journal.json"),
    JSON.stringify({ version: "7", dialect: "postgresql", entries }),
  );
  for (const entry of entries) {
    writeFileSync(
      join(tempDir, `${entry.tag}.sql`),
      readFileSync(join(realMigrationsFolder, `${entry.tag}.sql`)),
    );
  }
  return tempDir;
}

async function createScratchDatabase(baseUrl: string, prefix: string) {
  const name = `${prefix}_${randomUUID().replaceAll("-", "_")}`;
  const admin = new Client({
    connectionString: withDatabaseName(baseUrl, "postgres"),
  });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE ${quoteIdentifier(name)}`);
  } finally {
    await admin.end();
  }
  return { name, url: withDatabaseName(baseUrl, name) };
}

async function dropScratchDatabase(baseUrl: string, name: string) {
  const admin = new Client({
    connectionString: withDatabaseName(baseUrl, "postgres"),
  });
  await admin.connect();
  try {
    await admin.query(
      "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()",
      [name],
    );
    await admin.query(`DROP DATABASE IF EXISTS ${quoteIdentifier(name)}`);
  } finally {
    await admin.end();
  }
}

async function seedDeliveryFixture(
  pool: Pool,
  ids: {
    eventId: string;
    deliveryId: string;
    kind: string;
    createdAtOffset: string;
  },
) {
  await pool.query(
    `INSERT INTO "user" (id, name, email, role) VALUES ('u-0266', 'User 0266', 'u0266@example.test', 'user') ON CONFLICT (id) DO NOTHING`,
  );
  await pool.query(
    `INSERT INTO "organisation" (id, name, key, is_internal) VALUES ('org-0266', 'Customer 0266', 'customer-0266', false) ON CONFLICT (id) DO NOTHING`,
  );
  await pool.query(
    `INSERT INTO "person" (id, user_id, organisation_id, side, display_name, active) VALUES ('p-0266', 'u-0266', 'org-0266', 'staff', 'User 0266', true) ON CONFLICT (id) DO NOTHING`,
  );
  await pool.query(
    `INSERT INTO "workspace" (id, organisation_id, name, slug, created_at) VALUES ('ws-0266', 'org-0266', 'WS 0266', 'ws-0266', clock_timestamp() AT TIME ZONE 'UTC') ON CONFLICT (id) DO NOTHING`,
  );
  await pool.query(
    `INSERT INTO "outbox" (event_id, kind, workspace_id, payload) VALUES ($1, $2, 'ws-0266', '{}'::jsonb)`,
    [ids.eventId, ids.kind],
  );
  await pool.query(
    `INSERT INTO "notification_delivery" (id, event_id, recipient_person_id, channel, workspace_id, dedupe_key, state, created_at, updated_at)
     VALUES ($1, $2, 'p-0266', 'notify.email', 'ws-0266', $3, 'pending', (clock_timestamp() AT TIME ZONE 'UTC') + $4::interval, (clock_timestamp() AT TIME ZONE 'UTC') + $4::interval)`,
    [
      ids.deliveryId,
      ids.eventId,
      `dedupe-${ids.deliveryId}`,
      ids.createdAtOffset,
    ],
  );
}

async function isHeld(
  tx: { execute(query: ReturnType<typeof sql>): Promise<{ rows: unknown[] }> },
  deliveryId: string,
) {
  const result = await tx.execute(sql`
    SELECT ${heldImmediateEmailBacklog()} AS held
      FROM notification_delivery d JOIN outbox o ON o.event_id = d.event_id
     WHERE d.id = ${deliveryId}
  `);
  return (result.rows[0] as { held: boolean } | undefined)?.held;
}

describe("migration 0266_immediate_email_parity_cutoff.sql", () => {
  const baseUrl = requireDatabaseUrl();
  const createdDatabases: string[] = [];
  let tempMigrationsFolder: string;
  const migrationStatements = readFileSync(
    join(realMigrationsFolder, `${MIGRATION_TAG}.sql`),
    "utf8",
  ).split("--> statement-breakpoint");

  beforeAll(() => {
    const parentName = new URL(baseUrl).pathname.replace(/^\//, "");
    if (!parentName.endsWith("_test")) {
      throw new Error(
        `Refusing to run against non-test database "${parentName}".`,
      );
    }
    tempMigrationsFolder = buildPreCutoffMigrationsFolder();
  });

  afterAll(async () => {
    if (tempMigrationsFolder) {
      rmSync(tempMigrationsFolder, { recursive: true, force: true });
    }
    for (const name of createdDatabases) {
      await dropScratchDatabase(baseUrl, name);
    }
  });

  it("sets the watermark once for existing pending newly enabled emails without mutating deliveries, and keeps it idempotent", async () => {
    const dbInfo = await createScratchDatabase(baseUrl, "email_cutoff_legacy");
    createdDatabases.push(dbInfo.name);
    const pool = new Pool({ connectionString: dbInfo.url });
    const testDb = drizzle(pool, { schema });
    try {
      await migrate(testDb, { migrationsFolder: tempMigrationsFolder });
      await pool.query(
        `INSERT INTO "instance_setting" (id) VALUES ('singleton')`,
      );
      await seedDeliveryFixture(pool, {
        eventId: "ev-legacy",
        deliveryId: "del-legacy",
        kind: "work_item.assigned",
        createdAtOffset: "-1 hour",
      });

      // Apply 0266 through the real migrator, then replay it to verify the ledger is a no-op.
      await migrate(testDb, { migrationsFolder: realMigrationsFolder });

      const first = (
        await pool.query<{
          cutoff: Date | null;
        }>(
          `SELECT immediate_email_parity_cutoff_at AS cutoff FROM "instance_setting" WHERE id = 'singleton'`,
        )
      ).rows[0]?.cutoff;
      expect(first).toBeInstanceOf(Date);

      const deliveryState = (
        await pool.query<{ state: string }>(
          `SELECT state FROM "notification_delivery" WHERE id = 'del-legacy'`,
        )
      ).rows[0]?.state;
      expect(deliveryState).toBe("pending");

      await seedDeliveryFixture(pool, {
        eventId: "ev-fresh",
        deliveryId: "del-fresh",
        kind: "work_item.assigned",
        createdAtOffset: "10 seconds",
      });

      await expect(
        testDb.transaction((tx) => isHeld(tx, "del-legacy")),
      ).resolves.toBe(true);
      await expect(
        testDb.transaction((tx) => isHeld(tx, "del-fresh")),
      ).resolves.toBe(false);

      // Re-running the real migrator must be a no-op and preserve the saved watermark.
      await migrate(testDb, { migrationsFolder: realMigrationsFolder });
      const afterReplay = (
        await pool.query<{
          cutoff: Date | null;
        }>(
          `SELECT immediate_email_parity_cutoff_at AS cutoff FROM "instance_setting" WHERE id = 'singleton'`,
        )
      ).rows[0]?.cutoff;
      expect(afterReplay?.toISOString()).toBe(first?.toISOString());

      // Verify exact boundary and strict `<` comparison under a non-UTC session timezone.
      await pool.query(
        `INSERT INTO "outbox" (event_id, kind, workspace_id, payload) VALUES ('ev-eq', 'work_item.assigned', 'ws-0266', '{}'::jsonb), ('ev-minus-1ms', 'work_item.assigned', 'ws-0266', '{}'::jsonb)`,
      );
      await pool.query(
        `INSERT INTO "notification_delivery" (id, event_id, recipient_person_id, channel, workspace_id, dedupe_key, state, created_at, updated_at)
         SELECT 'del-eq', 'ev-eq', 'p-0266', 'notify.email', 'ws-0266', 'dedupe-del-eq', 'pending',
                s.immediate_email_parity_cutoff_at AT TIME ZONE 'UTC',
                s.immediate_email_parity_cutoff_at AT TIME ZONE 'UTC'
           FROM "instance_setting" s WHERE s.id = 'singleton'`,
      );
      await pool.query(
        `INSERT INTO "notification_delivery" (id, event_id, recipient_person_id, channel, workspace_id, dedupe_key, state, created_at, updated_at)
         SELECT 'del-minus-1ms', 'ev-minus-1ms', 'p-0266', 'notify.email', 'ws-0266', 'dedupe-del-minus-1ms', 'pending',
                (s.immediate_email_parity_cutoff_at AT TIME ZONE 'UTC') - interval '1 millisecond',
                (s.immediate_email_parity_cutoff_at AT TIME ZONE 'UTC') - interval '1 millisecond'
           FROM "instance_setting" s WHERE s.id = 'singleton'`,
      );
      await testDb.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL TIME ZONE 'Asia/Yangon'`);
        await expect(isHeld(tx, "del-eq")).resolves.toBe(false);
        await expect(isHeld(tx, "del-minus-1ms")).resolves.toBe(true);
      });

      // Re-running the watermark statement directly also preserves the original timestamp.
      const watermarkStatement = migrationStatements[1];
      if (!watermarkStatement) throw new Error("watermark statement missing");
      await testDb.execute(watermarkStatement.trim());
      const second = (
        await pool.query<{
          cutoff: Date | null;
        }>(
          `SELECT immediate_email_parity_cutoff_at AS cutoff FROM "instance_setting" WHERE id = 'singleton'`,
        )
      ).rows[0]?.cutoff;
      expect(second?.toISOString()).toBe(first?.toISOString());
    } finally {
      await pool.end();
    }
  }, 60_000);

  it("leaves the watermark NULL on a clean database with no pending newly enabled emails", async () => {
    const dbInfo = await createScratchDatabase(baseUrl, "email_cutoff_clean");
    createdDatabases.push(dbInfo.name);
    const pool = new Pool({ connectionString: dbInfo.url });
    const testDb = drizzle(pool, { schema });
    try {
      await migrate(testDb, { migrationsFolder: tempMigrationsFolder });
      await pool.query(
        `INSERT INTO "instance_setting" (id) VALUES ('singleton')`,
      );
      await migrate(testDb, { migrationsFolder: realMigrationsFolder });
      await migrate(testDb, { migrationsFolder: realMigrationsFolder });

      const cutoff = (
        await pool.query<{
          cutoff: Date | null;
        }>(
          `SELECT immediate_email_parity_cutoff_at AS cutoff FROM "instance_setting" WHERE id = 'singleton'`,
        )
      ).rows[0]?.cutoff;
      expect(cutoff).toBeNull();

      await seedDeliveryFixture(pool, {
        eventId: "ev-clean-new",
        deliveryId: "del-clean-new",
        kind: "work_item.assigned",
        createdAtOffset: "-1 hour",
      });
      await expect(
        testDb.transaction((tx) => isHeld(tx, "del-clean-new")),
      ).resolves.toBe(false);
    } finally {
      await pool.end();
    }
  }, 60_000);
});
