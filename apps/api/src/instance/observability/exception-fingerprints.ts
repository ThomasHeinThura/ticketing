import { createHash } from "node:crypto";

export const EXCEPTION_FINGERPRINT_GROUP_CAP = 100;
export const EXCEPTION_FINGERPRINT_WINDOW_MS = 5 * 60_000;
const BUCKET_MS = 60_000;
const BUCKETS_RETAINED = 6;

type FingerprintGroup = {
  buckets: Map<number, number>;
};

const groups = new Map<string, FingerprintGroup>();
const overflowBuckets = new Map<number, number>();

function minuteStart(at: number): number {
  return Math.floor(at / BUCKET_MS) * BUCKET_MS;
}

function prune(buckets: Map<number, number>, now: number): void {
  const cutoff = minuteStart(now) - (BUCKETS_RETAINED - 1) * BUCKET_MS;
  for (const key of buckets.keys()) {
    if (key < cutoff) buckets.delete(key);
  }
}

function increment(buckets: Map<number, number>, at: number): void {
  prune(buckets, at);
  const key = minuteStart(at);
  buckets.set(key, (buckets.get(key) ?? 0) + 1);
}

function count(buckets: Map<number, number>, now: number): number {
  prune(buckets, now);
  const cutoff = minuteStart(now) - EXCEPTION_FINGERPRINT_WINDOW_MS;
  let total = 0;
  for (const [minute, value] of buckets) {
    if (minute > cutoff) total += value;
  }
  return total;
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function firstApplicationFrame(stack: string | undefined): string {
  if (!stack) return "no-frame";
  for (const line of stack.split("\n")) {
    const match =
      /\(([^()]*(?:apps|packages)\/[^():]+\.[cm]?[jt]sx?):(\d+):(\d+)\)/u.exec(
        line,
      ) ??
      /at [^()]*?([^()\s]*(?:apps|packages)\/[^():]+\.[cm]?[jt]sx?):(\d+):(\d+)/u.exec(
        line,
      );
    const frame = match?.[1];
    if (frame) {
      const withoutScheme = frame.replace(/^file:\/\//u, "");
      const applicationIndex = withoutScheme.search(/\/(?:apps|packages)\//u);
      const normalized =
        applicationIndex >= 0
          ? withoutScheme.slice(applicationIndex + 1)
          : withoutScheme;
      return `${normalized}:normalized`;
    }
  }
  return "no-application-frame";
}

/**
 * Records one sanitized server-error fingerprint. The key is only a digest of the
 * closed error class, trusted route template and normalized first application frame;
 * the original stack, message and path are never retained.
 */
export function recordExceptionFingerprint(input: {
  at: number;
  errorClass: string;
  route: string;
  stack?: string;
}): void {
  if (!Number.isFinite(input.at))
    throw new TypeError("Invalid exception fingerprint");
  const key = digest(
    `${input.errorClass}\n${input.route}\n${firstApplicationFrame(input.stack)}`,
  );
  let group = groups.get(key);
  if (!group) {
    if (groups.size >= EXCEPTION_FINGERPRINT_GROUP_CAP) {
      increment(overflowBuckets, input.at);
      return;
    }
    group = { buckets: new Map() };
    groups.set(key, group);
  }
  increment(group.buckets, input.at);
  if (count(group.buckets, input.at) === 0) groups.delete(key);
}

export function readExceptionFingerprintSignals(now: number): {
  maxGroupCount: number;
  activeGroups: number;
  overflowCount: number;
} {
  let maxGroupCount = 0;
  for (const [key, group] of groups) {
    const groupCount = count(group.buckets, now);
    if (groupCount === 0) {
      groups.delete(key);
    } else {
      maxGroupCount = Math.max(maxGroupCount, groupCount);
    }
  }
  return {
    maxGroupCount,
    activeGroups: groups.size,
    overflowCount: count(overflowBuckets, now),
  };
}

export function resetExceptionFingerprints(): void {
  groups.clear();
  overflowBuckets.clear();
}
