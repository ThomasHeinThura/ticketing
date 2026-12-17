import { sql } from "drizzle-orm";
import db from "../../../apps/api/src/database";

type Executor = Pick<typeof db, "execute">;

/** The backend pid of the transaction the caller is currently inside. */
export async function captureBackendPid(tx: unknown): Promise<number> {
  const result = await (tx as Executor).execute<{ pid: number }>(
    sql`SELECT pg_backend_pid()::int AS pid`,
  );
  const pid = result.rows[0]?.pid;
  if (typeof pid !== "number") {
    throw new Error("pg_backend_pid() returned no row");
  }
  return pid;
}

/**
 * Prove a contender is really queued in PostgreSQL behind `blockingPid` before a
 * test releases that holder. A spy signal alone only proves the holder's code ran;
 * this poll observes the lock manager itself (`pg_blocking_pids`/`wait_event_type`).
 */
export async function waitForLockBlockedBy(
  blockingPid: number,
  options?: { timeoutMs?: number; pollMs?: number },
): Promise<number> {
  const timeoutMs = options?.timeoutMs ?? 5_000;
  const pollMs = options?.pollMs ?? 25;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = await db.execute<{ pid: number }>(sql`
      SELECT pid::int
      FROM pg_stat_activity
      WHERE wait_event_type = 'Lock'
        AND ${blockingPid} = ANY (pg_blocking_pids(pid))
      ORDER BY pid
      LIMIT 1
    `);
    const pid = result.rows[0]?.pid;
    if (typeof pid === "number") return pid;
    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out waiting for a PostgreSQL backend blocked by pid ${blockingPid}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

/** One manual barrier a repository spy can use to park a lock-holding transaction. */
export function createLockBarrier() {
  let markParked!: () => void;
  let releaseLock!: () => void;
  let backendPid: number | undefined;
  const parked = new Promise<void>((resolve) => {
    markParked = resolve;
  });
  const releaseGate = new Promise<void>((resolve) => {
    releaseLock = resolve;
  });
  return {
    parked,
    park: () => markParked(),
    releaseGate,
    release: () => releaseLock(),
    setBackendPid: (pid: number) => {
      backendPid = pid;
    },
    getBackendPid: () => {
      if (backendPid === undefined) {
        throw new Error(
          "The parked transaction did not capture its backend pid",
        );
      }
      return backendPid;
    },
  };
}
