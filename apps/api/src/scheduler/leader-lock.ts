import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { Executor } from "../database/executor";
import {
  claimJobLease,
  lockJobLease,
  ownsJobLease,
  releaseJobLease,
  renewJobLease,
} from "./repository";

const INSTANCE_ID = randomUUID();

const DEFAULT_LEASE_MS = 15 * 60 * 1000;

export class JobExecutionReservationLostError extends Error {
  constructor() {
    super("The job execution reservation is no longer owned.");
    this.name = "JobExecutionReservationLostError";
  }
}

export type JobExecutionReservation = {
  jobName: string;
  runId: string;
  runnerId: string;
  leaseOwner?: string;
  leaseTtl?: string;
  onLeaseClaimed?: (leaseOwner: string) => void;
  onLeaseReleased?: () => Promise<void> | void;
  onLeaseHeldElsewhere?: () => void;
  assertRunOwned: () => Promise<boolean>;
};

const executionContext = new AsyncLocalStorage<JobExecutionReservation>();

/** Carries a run reservation through the existing job handler call chain. */
export function withJobExecutionReservation<T>(
  reservation: JobExecutionReservation,
  run: () => Promise<T>,
): Promise<T> {
  return executionContext.run(reservation, run);
}

/** Check at a handler's next safe work boundary; this cannot cancel an in-flight SQL call. */
export async function assertJobExecutionOwned(): Promise<void> {
  const reservation = executionContext.getStore();
  if (!reservation) return;
  if (!(await reservation.assertRunOwned()))
    throw new JobExecutionReservationLostError();
  if (
    reservation.leaseOwner &&
    !(await ownsJobLease(reservation.jobName, reservation.leaseOwner))
  ) {
    throw new JobExecutionReservationLostError();
  }
}

/**
 * Fences a write transaction against takeover: locks this worker's lease row until `tx` ends.
 * The renewal timer waits on that lock, so call the returned function before a long write commits
 * to push the expiry out. No-op outside a leased reservation.
 */
export async function holdJobExecutionLease(
  tx: Executor,
): Promise<() => Promise<void>> {
  const reservation = executionContext.getStore();
  if (!reservation?.leaseOwner) return async () => {};
  const { jobName, leaseOwner, leaseTtl } = reservation;
  if (!(await lockJobLease(jobName, leaseOwner, tx)))
    throw new JobExecutionReservationLostError();
  return async () => {
    if (leaseTtl) await renewJobLease(jobName, leaseOwner, leaseTtl, tx);
  };
}

/**
 * Acquires `name`'s lease, or reports that someone else holds it.
 *
 * ## The lease's clock, and why neither side of it is a bare `now()`
 *
 * `job_lease.expires_at` is `timestamp without time zone` (migration
 * `0044_needy_triathlon.sql`), and the convention every such column in this schema uses is
 * **UTC wall clock** — see `utils/db-time.ts`. This statement used to break that convention
 * twice, in two independent ways, which is why both halves are written the way they are:
 *
 * - **The write.** `VALUES (…, ${expiresAt})` handed node-postgres a `Date` inside a raw
 *   `sql` template, which drizzle passes through with its `noopEncoder`. `pg` then serializes
 *   a `Date` with `dateToString()` — in the *process's* local time zone, offset and all — and
 *   PostgreSQL drops the offset for a `timestamp` column. Measured: a `Date` for
 *   `2026-09-18T12:00:00Z` stores as `12:00:00` under `TZ=UTC`, but as `18:30:00` under
 *   `TZ=Asia/Yangon` and `08:00:00` under `TZ=America/New_York`. The expiry is now taken from
 *   the database's own clock instead, so the application's clock and time zone cannot enter
 *   into it — which is also what `background-jobs.md` § Leasing now documents
 *   (`dbNowUtc() + $3::interval`; the file previously showed a bare `now()` and a
 *   `timestamptz` column, both of which this change corrected).
 * - **The read.** `job_lease."expires_at" < now()` coerced the column through the session's
 *   `TimeZone`. On a server ahead of UTC a lease that is still live compares as expired, so a
 *   second replica takes it over while the first is running.
 *
 * Both halves now use `dbNowUtc()`, so the whole lease lives on one clock.
 */
export async function withJobLease<T>(
  name: string,
  run: () => Promise<T>,
  whenHeldElsewhere: () => T,
  leaseMs: number = DEFAULT_LEASE_MS,
  renewEveryMs?: number,
): Promise<T> {
  const ttl = `${leaseMs} milliseconds`;

  const current = executionContext.getStore();
  const isJobLease = current?.jobName === name;
  if (isJobLease && current.leaseOwner) {
    await assertJobExecutionOwned();
    return run();
  }

  const leaseOwner = renewEveryMs ? randomUUID() : INSTANCE_ID;
  const claimed = await claimJobLease(name, leaseOwner, ttl);

  if (!claimed) {
    if (isJobLease) current.onLeaseHeldElsewhere?.();
    return whenHeldElsewhere();
  }

  if (isJobLease) current.onLeaseClaimed?.(leaseOwner);
  let lost = false;
  let renewal: Promise<void> | undefined;
  const timer = renewEveryMs
    ? setInterval(() => {
        if (renewal || lost) return;
        renewal = renewJobLease(name, leaseOwner, ttl)
          .then((renewed) => {
            if (!renewed) lost = true;
          })
          // A failed renewal proves nothing about ownership: the next tick retries, and
          // `ownsJobLease` still fences a lease that really expired or was taken over.
          .catch(() => {})
          .finally(() => {
            renewal = undefined;
          });
      }, renewEveryMs)
    : undefined;
  timer?.unref();
  try {
    const reservation =
      current || renewEveryMs
        ? {
            ...(current ?? { runId: name, runnerId: INSTANCE_ID }),
            jobName: name,
            leaseOwner,
            leaseTtl: ttl,
            assertRunOwned: async () =>
              !lost && (!current || (await current.assertRunOwned())),
          }
        : undefined;
    if (!reservation) return await run();
    return await withJobExecutionReservation(reservation, async () => {
      await assertJobExecutionOwned();
      return run();
    });
  } finally {
    if (timer) clearInterval(timer);
    await renewal;
    try {
      if (isJobLease) await current.onLeaseReleased?.();
    } finally {
      await releaseJobLease(name, leaseOwner).catch((error) => {
        console.error(`Failed to release the ${name} lease`, error);
      });
    }
  }
}
