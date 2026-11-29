/**
 * Issue #1324 -- migration 0237 changes only the `instance_setting.csp_mode` column DEFAULT
 * (report_only -> enforce). A row that already exists keeps its stored value; a row created
 * afterwards (a fresh install) gets `enforce`. This migrates a dedicated database to 0236,
 * seeds a row the way an existing install has it, applies 0237's exact SQL, then asserts both.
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
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const currentDir = dirname(fileURLToPath(import.meta.url));
const realMigrationsFolder = resolve(currentDir, "../../apps/api/drizzle");
const CUTOFF_TAG = "0236_organisation_created_by_workspace";
const DEFAULT_MIGRATION_TAG = "0237_csp_enforce_default";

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

/** Journal and `.sql` copies up to and including `CUTOFF_TAG`. */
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
  const tempDir = mkdtempSync(join(tmpdir(), "taskdesk-pre-0237-migrations-"));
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

describe("migration 0237_csp_enforce_default.sql (issue #1324)", () => {
  const baseUrl = requireDatabaseUrl();
  const testDatabaseName = `csp_enforce_default_${randomUUID().replaceAll("-", "_")}`;
  const testDatabaseUrl = withDatabaseName(baseUrl, testDatabaseName);
  let tempMigrationsFolder: string;

  beforeAll(async () => {
    const parentName = new URL(baseUrl).pathname.replace(/^\//, "");
    if (!parentName.endsWith("_test")) {
      throw new Error(
        `Refusing to run against non-test database "${parentName}".`,
      );
    }
    const admin = new Client({
      connectionString: withDatabaseName(baseUrl, "postgres"),
    });
    await admin.connect();
    try {
      await admin.query(`CREATE DATABASE ${quoteIdentifier(testDatabaseName)}`);
    } finally {
      await admin.end();
    }
    tempMigrationsFolder = buildPreCutoffMigrationsFolder();
  });

  afterAll(async () => {
    if (tempMigrationsFolder) {
      rmSync(tempMigrationsFolder, { recursive: true, force: true });
    }
    const admin = new Client({
      connectionString: withDatabaseName(baseUrl, "postgres"),
    });
    await admin.connect();
    try {
      await admin.query(
        "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()",
        [testDatabaseName],
      );
      await admin.query(
        `DROP DATABASE IF EXISTS ${quoteIdentifier(testDatabaseName)}`,
      );
    } finally {
      await admin.end();
    }
  });

  it("leaves an existing report_only row alone and defaults a new row to enforce", async () => {
    const pool = new Pool({ connectionString: testDatabaseUrl });
    const testDb = drizzle(pool);
    const readMode = async () =>
      (
        (await testDb.execute(`SELECT csp_mode FROM "instance_setting"`))
          .rows as Array<{ csp_mode: string }>
      )[0]?.csp_mode;

    try {
      await migrate(testDb, { migrationsFolder: tempMigrationsFolder });
      await testDb.execute(
        `INSERT INTO "instance_setting" (id) VALUES ('singleton')`,
      );
      expect(await readMode(), "pre-0237 default").toBe("report_only");

      const migrationSql = readFileSync(
        join(realMigrationsFolder, `${DEFAULT_MIGRATION_TAG}.sql`),
        "utf8",
      );
      for (const statement of migrationSql.split("--> statement-breakpoint")) {
        const trimmed = statement.trim();
        if (trimmed.length > 0) await testDb.execute(trimmed);
      }

      expect(await readMode(), "existing row unchanged").toBe("report_only");

      await testDb.execute(`DELETE FROM "instance_setting"`);
      await testDb.execute(
        `INSERT INTO "instance_setting" (id) VALUES ('singleton')`,
      );
      expect(await readMode(), "new row defaults to enforce").toBe("enforce");
    } finally {
      await pool.end();
    }
  }, 60_000);
});
