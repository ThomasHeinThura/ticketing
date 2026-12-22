import type { HttpAttributionClass } from "../../observability/metrics.js";

export const SIGNAL_WINDOW_MS = 5 * 60_000;
const BUCKET_MS = 60_000;
const BUCKETS_RETAINED = 6;

type MinuteBucket = {
  total: number;
  successful: number;
  serverErrors: number;
  unknownApiSuccesses: number;
  registeredUnattributedSuccesses: number;
  attributionClasses: Partial<Record<HttpAttributionClass, number>>;
  successfulAttributionClasses: Partial<Record<HttpAttributionClass, number>>;
};

type WsMinuteBucket = {
  attempts: number;
  failures: number;
};

function emptyHttpBucket(): MinuteBucket {
  return {
    total: 0,
    successful: 0,
    serverErrors: 0,
    unknownApiSuccesses: 0,
    registeredUnattributedSuccesses: 0,
    attributionClasses: {},
    successfulAttributionClasses: {},
  };
}

function emptyWsBucket(): WsMinuteBucket {
  return { attempts: 0, failures: 0 };
}

const httpBuckets = new Map<number, MinuteBucket>();
const wsBuckets = new Map<number, WsMinuteBucket>();
const outboxDegradedBuckets = new Map<number, number>();
const OUTBOX_DRAIN_EXPECTED_GAP_MS = 45_000;
let outboxDegradedStreak = 0;
let lastOutboxDegradedAt: number | null = null;

function minuteStart(at: number): number {
  return Math.floor(at / BUCKET_MS) * BUCKET_MS;
}

function prune<T>(buckets: Map<number, T>, now: number): void {
  const cutoff = minuteStart(now) - (BUCKETS_RETAINED - 1) * BUCKET_MS;
  for (const key of buckets.keys()) {
    if (key < cutoff) buckets.delete(key);
  }
}

function bucket<T>(buckets: Map<number, T>, at: number, create: () => T): T {
  prune(buckets, at);
  const key = minuteStart(at);
  let value = buckets.get(key);
  if (!value) {
    value = create();
    buckets.set(key, value);
  }
  return value;
}

function sum<T>(
  buckets: Map<number, T>,
  now: number,
  read: (bucket: T, minute: number) => number,
): number {
  prune(buckets, now);
  let total = 0;
  for (const [minute, value] of buckets) {
    if (minute > minuteStart(now) - SIGNAL_WINDOW_MS)
      total += read(value, minute);
  }
  return total;
}

export function recordHttpSignal(input: {
  at: number;
  status: number;
  attributionClass: HttpAttributionClass;
}): void {
  if (!Number.isFinite(input.at) || !Number.isInteger(input.status)) {
    throw new TypeError("Invalid HTTP signal");
  }
  const current = bucket(httpBuckets, input.at, emptyHttpBucket);
  current.total += 1;
  current.attributionClasses[input.attributionClass] =
    (current.attributionClasses[input.attributionClass] ?? 0) + 1;
  if (input.status >= 200 && input.status < 400) {
    current.successful += 1;
    current.successfulAttributionClasses[input.attributionClass] =
      (current.successfulAttributionClasses[input.attributionClass] ?? 0) + 1;
    if (input.attributionClass === "unknown_api")
      current.unknownApiSuccesses += 1;
    if (input.attributionClass === "registered_unattributed") {
      current.registeredUnattributedSuccesses += 1;
    }
  }
  if (input.status >= 500) current.serverErrors += 1;
}

export function recordWebSocketUpgradeSignal(input: {
  at: number;
  failed: boolean;
  attempted?: boolean;
}): void {
  if (!Number.isFinite(input.at))
    throw new TypeError("Invalid WebSocket signal");
  const current = bucket(wsBuckets, input.at, emptyWsBucket);
  if (input.attempted !== false) current.attempts += 1;
  if (input.failed) current.failures += 1;
}

export function recordOutboxDrainJobSignal(input: {
  at: number;
  result: "ok" | "failed" | "denied" | "degraded";
}): void {
  if (!Number.isFinite(input.at))
    throw new TypeError("Invalid outbox drain signal");
  if (input.result === "ok") {
    outboxDegradedStreak = 0;
    lastOutboxDegradedAt = null;
    return;
  }
  const key = minuteStart(input.at);
  prune(outboxDegradedBuckets, input.at);
  outboxDegradedBuckets.set(key, (outboxDegradedBuckets.get(key) ?? 0) + 1);
  outboxDegradedStreak =
    lastOutboxDegradedAt !== null &&
    input.at - lastOutboxDegradedAt <= OUTBOX_DRAIN_EXPECTED_GAP_MS
      ? outboxDegradedStreak + 1
      : 1;
  lastOutboxDegradedAt = input.at;
}

export type PersistedOutboxDrainRunSignal = {
  state: "succeeded" | "failed" | "lease_lost";
  finishedAtMs: number | null;
  requestedAtMs: number;
};

/** Replays the same bounded terminal-outcome sequence on web replicas that never run jobs. */
export function signalsFromPersistedOutboxDrainRuns(
  runs: readonly PersistedOutboxDrainRunSignal[],
  now: number,
): {
  consecutiveDegraded: number;
  degradedInWindow: number;
  lastDegradedAt: number | null;
} {
  const terminal = runs
    .map((run) => ({
      state: run.state,
      at: run.finishedAtMs ?? run.requestedAtMs,
    }))
    .filter((run) => Number.isFinite(run.at))
    .sort((left, right) => right.at - left.at);
  let consecutiveDegraded = 0;
  let lastDegradedAt: number | null = null;
  let previousAt: number | null = null;
  let degradedInWindow = 0;
  for (const run of terminal) {
    if (now - run.at < SIGNAL_WINDOW_MS && run.state !== "succeeded") {
      degradedInWindow += 1;
    }
    if (run.state === "succeeded") break;
    if (
      previousAt !== null &&
      previousAt - run.at > OUTBOX_DRAIN_EXPECTED_GAP_MS
    )
      break;
    if (lastDegradedAt === null) lastDegradedAt = run.at;
    consecutiveDegraded += 1;
    previousAt = run.at;
  }
  const active =
    lastDegradedAt !== null &&
    now - lastDegradedAt <= OUTBOX_DRAIN_EXPECTED_GAP_MS;
  return {
    consecutiveDegraded: active ? consecutiveDegraded : 0,
    degradedInWindow,
    lastDegradedAt: active ? lastDegradedAt : null,
  };
}

export function readHttpSignals(now: number): {
  total: number;
  successful: number;
  serverErrors: number;
  unknownApiSuccesses: number;
  registeredUnattributedSuccesses: number;
  attributionClasses: Partial<Record<HttpAttributionClass, number>>;
  successfulAttributionClasses: Partial<Record<HttpAttributionClass, number>>;
} {
  const result = {
    total: sum(httpBuckets, now, (value) => value.total),
    successful: sum(httpBuckets, now, (value) => value.successful),
    serverErrors: sum(httpBuckets, now, (value) => value.serverErrors),
    unknownApiSuccesses: sum(
      httpBuckets,
      now,
      (value) => value.unknownApiSuccesses,
    ),
    registeredUnattributedSuccesses: sum(
      httpBuckets,
      now,
      (value) => value.registeredUnattributedSuccesses,
    ),
    attributionClasses: {} as Partial<Record<HttpAttributionClass, number>>,
    successfulAttributionClasses: {} as Partial<
      Record<HttpAttributionClass, number>
    >,
  };
  for (const value of httpBuckets.values()) {
    for (const [key, count] of Object.entries(value.attributionClasses)) {
      const attributionClass = key as HttpAttributionClass;
      result.attributionClasses[attributionClass] =
        (result.attributionClasses[attributionClass] ?? 0) + count;
    }
    for (const [key, count] of Object.entries(
      value.successfulAttributionClasses,
    )) {
      const attributionClass = key as HttpAttributionClass;
      result.successfulAttributionClasses[attributionClass] =
        (result.successfulAttributionClasses[attributionClass] ?? 0) + count;
    }
  }
  return result;
}

export function readWebSocketUpgradeSignals(now: number): {
  attempts: number;
  failures: number;
} {
  return {
    attempts: sum(wsBuckets, now, (value) => value.attempts),
    failures: sum(wsBuckets, now, (value) => value.failures),
  };
}

export function readOutboxDrainSignals(now: number): {
  consecutiveDegraded: number;
  degradedInWindow: number;
  lastDegradedAt: number | null;
} {
  const active =
    lastOutboxDegradedAt !== null &&
    now - lastOutboxDegradedAt <= OUTBOX_DRAIN_EXPECTED_GAP_MS;
  return {
    consecutiveDegraded: active ? outboxDegradedStreak : 0,
    degradedInWindow: sum(outboxDegradedBuckets, now, (count) => count),
    lastDegradedAt: active ? lastOutboxDegradedAt : null,
  };
}

export function resetObservabilitySignalWindows(): void {
  httpBuckets.clear();
  wsBuckets.clear();
  outboxDegradedBuckets.clear();
  outboxDegradedStreak = 0;
  lastOutboxDegradedAt = null;
}
