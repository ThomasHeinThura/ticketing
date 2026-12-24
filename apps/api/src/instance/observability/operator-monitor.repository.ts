import { sql } from "drizzle-orm";
import db from "../../database";
import { heldImmediateEmailBacklog } from "../../notification/immediate-runtime.repository";
import type { PersistedOutboxDrainRunSignal } from "./signal-windows";

const IMMEDIATE_DELIVERY_AGE_MS = 15 * 60_000;
const STALE_IMPORT_AGE_MS = 24 * 60 * 60_000;
const READ_STATEMENT_TIMEOUT_MS = 750;

export type ImmediateDeliverySignals = {
  pendingCount: number;
  oldestAgeSeconds: number | null;
  destinationUnresolvedCount: number;
};

export type StaleImportSignals = {
  count: number;
  oldestAgeSeconds: number | null;
  previewCount: number;
  committedCount: number;
  engineCount: number;
};

export type CleanupSignals = {
  latestState: string | null;
  lastSuccessAtMs: number | null;
};

export type { PersistedOutboxDrainRunSignal } from "./signal-windows";

export type OperatorAnomalyStore = {
  readImmediateDeliverySignals(now: Date): Promise<ImmediateDeliverySignals>;
  readStaleImportSignals(now: Date): Promise<StaleImportSignals>;
  readCleanupSignals(): Promise<CleanupSignals>;
  readOutboxDrainRunSignals(): Promise<PersistedOutboxDrainRunSignal[]>;
};

function numberRow(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function timestampMs(value: unknown): number | null {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "string" || typeof value === "number") {
    const parsed = new Date(value).getTime();
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function secondsBetween(
  nowMs: number,
  thenMs: number | null,
): number | null {
  if (thenMs === null) return null;
  return Math.max(0, Math.floor((nowMs - thenMs) / 1000));
}

async function readWithTimeout<T>(
  read: (tx: { execute: typeof db.execute }) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(
      sql.raw(`SET LOCAL statement_timeout = ${READ_STATEMENT_TIMEOUT_MS}`),
    );
    return read(tx as { execute: typeof db.execute });
  });
}

export function createOperatorAnomalyStore(): OperatorAnomalyStore {
  return {
    async readImmediateDeliverySignals(now) {
      return readWithTimeout(async (tx) => {
        const result = await tx.execute(sql`
          SELECT count(*)::int AS "pendingCount",
                 (min(d.created_at) AT TIME ZONE 'UTC') AS "oldestCreatedAt",
                 count(*) FILTER (WHERE d.last_error = 'destination_unresolved')::int
                   AS "destinationUnresolvedCount"
            FROM notification_delivery d
            JOIN outbox o ON o.event_id = d.event_id
           WHERE d.state = 'pending'
             AND d.digest_id IS NULL
             AND NOT ${heldImmediateEmailBacklog()}
             AND d.created_at <= ${new Date(now.getTime() - IMMEDIATE_DELIVERY_AGE_MS).toISOString()}::timestamp
             AND (
               d.last_error IS NULL
               OR d.last_error <> 'quiet_hours'
               OR d.next_attempt_at <= ${now.toISOString()}::timestamp
             )
        `);
        const row = result.rows[0] as Record<string, unknown> | undefined;
        return {
          pendingCount: numberRow(row?.pendingCount),
          oldestAgeSeconds: secondsBetween(
            now.getTime(),
            timestampMs(row?.oldestCreatedAt),
          ),
          destinationUnresolvedCount: numberRow(
            row?.destinationUnresolvedCount,
          ),
        };
      });
    },

    async readStaleImportSignals(now) {
      return readWithTimeout(async (tx) => {
        const result = await tx.execute(sql`
          SELECT count(*)::int AS "count",
                 min(updated_at) AS "oldestUpdatedAt",
                 count(*) FILTER (
                   WHERE engine_phase IS NOT NULL OR source_connection_id IS NOT NULL
                 )::int AS "engineCount",
                 count(*) FILTER (
                   WHERE engine_phase IS NULL AND source_connection_id IS NULL
                     AND dry_run_digest IS NULL
                 )::int AS "committedCount",
                 count(*) FILTER (
                   WHERE engine_phase IS NULL AND source_connection_id IS NULL
                     AND dry_run_digest IS NOT NULL
                 )::int AS "previewCount"
            FROM import_run
           WHERE state = 'running'
             AND updated_at <= ${new Date(now.getTime() - STALE_IMPORT_AGE_MS)}
        `);
        const row = result.rows[0] as Record<string, unknown> | undefined;
        return {
          count: numberRow(row?.count),
          oldestAgeSeconds: secondsBetween(
            now.getTime(),
            timestampMs(row?.oldestUpdatedAt),
          ),
          previewCount: numberRow(row?.previewCount),
          committedCount: numberRow(row?.committedCount),
          engineCount: numberRow(row?.engineCount),
        };
      });
    },

    async readOutboxDrainRunSignals() {
      return readWithTimeout(async (tx) => {
        const result = await tx.execute(sql`
          SELECT state, finished_at AS "finishedAt",
                 requested_at AS "requestedAt"
            FROM instance_job_run
           WHERE name = 'outbox-drain'
             AND state IN ('succeeded', 'failed', 'lease_lost')
           ORDER BY finished_at DESC NULLS LAST, requested_at DESC, id DESC
           LIMIT 12
        `);
        return result.rows.flatMap((row) => {
          const record = row as Record<string, unknown>;
          const requestedAtMs = timestampMs(record.requestedAt);
          if (
            requestedAtMs === null ||
            (record.state !== "succeeded" &&
              record.state !== "failed" &&
              record.state !== "lease_lost")
          ) {
            return [];
          }
          return [
            {
              state: record.state,
              finishedAtMs: timestampMs(record.finishedAt),
              requestedAtMs,
            },
          ];
        });
      });
    },

    async readCleanupSignals() {
      return readWithTimeout(async (tx) => {
        const result = await tx.execute(sql`
          SELECT
            (SELECT state FROM instance_job_run
              WHERE name = 'attachment-gc' AND state <> 'queued'
              ORDER BY started_at DESC NULLS LAST, requested_at DESC, id DESC
              LIMIT 1) AS "latestState",
            (SELECT max(finished_at) FROM instance_job_run
              WHERE name = 'attachment-gc' AND state = 'succeeded') AS "lastSuccessAt"
        `);
        const row = result.rows[0] as Record<string, unknown> | undefined;
        return {
          latestState:
            typeof row?.latestState === "string" ? row.latestState : null,
          lastSuccessAtMs: timestampMs(row?.lastSuccessAt),
        };
      });
    },
  };
}
