import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool, PoolClient } from "pg";
import { describe, expect, it } from "vitest";
import type { DatabaseInstance } from "../../../apps/api/src/database/index";
import { MIGRATION_LOCK_TIMEOUT_MS } from "../../../apps/api/src/database/index";
import { migrateWithMembershipProvenanceCutover } from "../../../apps/api/src/database/migrate-membership-provenance";

type QueryRecord = {
  sql: string;
  values: unknown[] | undefined;
};

type RecordedClient = PoolClient & {
  queries: QueryRecord[];
  released: boolean;
};

/**
 * Minimal migration journal chain around the provenance cutover boundary: one
 * pre-cutover entry, the 0090-0093 cutover chain and one post-cutover entry.
 * The cutover transaction replays the "already applied" path because the mock
 * reports the newest migration at the cutover end boundary.
 */
function writeMigrationsFolder(): string {
  const folder = mkdtempSync(join(tmpdir(), "taskdesk-migrations-"));
  mkdirSync(join(folder, "meta"), { recursive: true });
  const entries = [
    { idx: 0, when: 1_000, tag: "0000_alpha", breakpoints: true },
    { idx: 1, when: 2_000, tag: "0090_unique_the_stranger", breakpoints: true },
    { idx: 2, when: 3_000, tag: "0091_beta", breakpoints: true },
    { idx: 3, when: 4_000, tag: "0092_gamma", breakpoints: true },
    { idx: 4, when: 5_000, tag: "0093_mature_exodus", breakpoints: true },
    { idx: 5, when: 6_000, tag: "0094_delta", breakpoints: true },
  ];
  writeFileSync(
    join(folder, "meta/_journal.json"),
    JSON.stringify({ version: "7", dialect: "postgresql", entries }),
  );
  for (const entry of entries) {
    writeFileSync(join(folder, `${entry.tag}.sql`), "");
  }
  return folder;
}

function createMockPool() {
  const clients: RecordedClient[] = [];
  const pool = {
    connect: async () => {
      const queries: QueryRecord[] = [];
      const client = {
        queries,
        released: false,
        query: async (text: unknown, values?: unknown[]) => {
          const sqlText = typeof text === "string" ? text : "";
          queries.push({ sql: sqlText, values });
          if (sqlText.includes("current_setting('lock_timeout')")) {
            return { rows: [{ value: "0" }], rowCount: 1 };
          }
          if (/order by created_at desc limit 1/.test(sqlText)) {
            // Newest applied migration sits at the cutover end boundary, so the
            // cutover transaction takes the already-applied repair path, which is
            // a no-op for an empty unprojected-membership set.
            return { rows: [{ created_at: 5_000 }], rowCount: 1 };
          }
          return { rows: [], rowCount: 0 };
        },
        release: () => {
          client.released = true;
        },
      } as unknown as RecordedClient;
      clients.push(client);
      return client;
    },
  } as unknown as Pool;
  return { pool, clients };
}

function createDatabaseStub(): DatabaseInstance {
  return {
    dialect: {
      migrate: async () => {},
    },
  } as unknown as DatabaseInstance;
}

function sqlList(client: RecordedClient) {
  return client.queries.map((query) => query.sql);
}

function indexOfSql(client: RecordedClient, needle: string) {
  return client.queries.findIndex((query) => query.sql.includes(needle));
}

describe("migrateWithMembershipProvenanceCutover lock timeout wiring", () => {
  it("enforces the fixed contract lock timeout on every migration session and restores session settings", async () => {
    const migrationsFolder = writeMigrationsFolder();
    const { pool, clients } = createMockPool();
    await migrateWithMembershipProvenanceCutover({
      database: createDatabaseStub(),
      pool,
      migrationsFolder,
      args: [],
    });

    expect(MIGRATION_LOCK_TIMEOUT_MS).toBe(15_000);
    expect(clients.length).toBe(4);
    const [lockClient, firstBatch, cutover, secondBatch] = clients as [
      RecordedClient,
      RecordedClient,
      RecordedClient,
      RecordedClient,
    ];
    const expectedSetting = `SET lock_timeout = '15000ms'`;

    const lockSql = sqlList(lockClient);
    const lockSetIndex = lockSql.indexOf(expectedSetting);
    const advisoryIndex = lockSql.findIndex((query) =>
      query.includes("pg_advisory_lock"),
    );
    const unlockIndex = lockSql.findIndex((query) =>
      query.includes("pg_advisory_unlock"),
    );
    const lockRestoreIndex = indexOfSql(
      lockClient,
      "set_config('lock_timeout'",
    );
    expect(lockSetIndex).toBeGreaterThanOrEqual(0);
    expect(advisoryIndex).toBeGreaterThan(lockSetIndex);
    expect(unlockIndex).toBeGreaterThan(advisoryIndex);
    expect(lockRestoreIndex).toBeGreaterThan(unlockIndex);
    expect(lockClient.queries[lockRestoreIndex]?.values).toEqual(["0"]);

    for (const batch of [firstBatch, secondBatch]) {
      const batchSql = sqlList(batch);
      const setIndex = batchSql.indexOf(expectedSetting);
      const restoreIndex = indexOfSql(batch, "set_config('lock_timeout'");
      expect(setIndex).toBeGreaterThanOrEqual(0);
      expect(restoreIndex).toBeGreaterThan(setIndex);
      expect(batch.queries[restoreIndex]?.values).toEqual(["0"]);
    }

    const cutoverSql = sqlList(cutover);
    const beginIndex = cutoverSql.indexOf("BEGIN");
    const localTimeoutIndex = cutoverSql.indexOf(
      `SET LOCAL lock_timeout = '15000ms'`,
    );
    const tableLockIndex = cutoverSql.findIndex((query) =>
      query.includes("LOCK TABLE public.organisation"),
    );
    expect(beginIndex).toBeGreaterThanOrEqual(0);
    expect(localTimeoutIndex).toBeGreaterThan(beginIndex);
    expect(tableLockIndex).toBeGreaterThan(localTimeoutIndex);
    for (const client of clients) expect(client.released).toBe(true);
  });
});
