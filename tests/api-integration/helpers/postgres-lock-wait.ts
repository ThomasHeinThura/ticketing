import { Client } from "pg";

export type SettledPromiseResult<T> =
  | { status: "fulfilled"; value: T }
  | { status: "rejected"; reason: unknown };

export function settlePromise<T>(
  promise: PromiseLike<T> | T,
): Promise<SettledPromiseResult<T>> {
  return Promise.resolve(promise).then(
    (value) => ({ status: "fulfilled" as const, value }),
    (reason: unknown) => ({ status: "rejected" as const, reason }),
  );
}

export async function openPostgresClient(): Promise<Client> {
  const client = new Client({
    connectionString: process.env.TASKDESK_DATABASE_URL,
  });
  await client.connect();
  return client;
}

export async function backendPid(client: Client): Promise<number> {
  const result = await client.query<{ pid: number }>(
    "SELECT pg_backend_pid() AS pid",
  );
  const pid = result.rows[0]?.pid;
  if (pid === undefined)
    throw new Error("Could not read PostgreSQL backend PID");
  return pid;
}

export async function waitForBackendLockWait(
  observer: Client,
  waitingPid: number,
  blockingPid: number,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await observer.query("SELECT pg_stat_clear_snapshot()");
    const result = await observer.query<{ waiting: boolean }>(
      `
        SELECT EXISTS (
          SELECT 1
          FROM pg_stat_activity
          WHERE pid = $1
            AND wait_event_type = 'Lock'
            AND $2 = ANY(pg_blocking_pids(pid))
        ) AS waiting
      `,
      [waitingPid, blockingPid],
    );
    if (result.rows[0]?.waiting === true) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("Timed out waiting for the expected PostgreSQL lock wait");
}

export async function waitForBackendBlockedBy(
  observer: Client,
  blockingPid: number,
  excludedPids: readonly number[] = [],
  timeoutMs = 5_000,
): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await observer.query("SELECT pg_stat_clear_snapshot()");
    const result = await observer.query<{ pid: number }>(
      `
        SELECT pid
        FROM pg_stat_activity
        WHERE datname = current_database()
          AND pid <> pg_backend_pid()
          AND wait_event_type = 'Lock'
          AND $1 = ANY(pg_blocking_pids(pid))
          AND NOT (pid = ANY($2::int[]))
        ORDER BY pid
        LIMIT 1
      `,
      [blockingPid, excludedPids],
    );
    const pid = result.rows[0]?.pid;
    if (pid !== undefined) return pid;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(
    "Timed out waiting for a PostgreSQL backend blocked by the expected lock holder",
  );
}
