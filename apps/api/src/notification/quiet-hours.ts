/**
 * `NO-3` quiet hours. A person's window is `quiet_hours_start`..`quiet_hours_end`, two
 * `HH:MM` 24-hour local times in `quiet_hours_timezone` (an IANA zone; the instance zone is
 * the fallback). A window whose end is earlier than its start crosses midnight. Evaluated at
 * every external-delivery drain, so a changed setting applies to already-queued children.
 *
 * SLA breach and approval expiry ignore quiet hours. This is NOT the digest-bypass set
 * (`URGENT_EVENT_KINDS` in `fanout.ts`), which also contains direct mentions.
 */
export const QUIET_HOURS_EXEMPT_EVENT_KINDS: ReadonlySet<string> = new Set([
  "sla.breached",
  "approval.expiring",
  "approval.expired",
]);

export type QuietHoursSetting = {
  start: string | null;
  end: string | null;
  timezone: string | null;
};

export type QuietHoursDecision =
  | { kind: "none" }
  | { kind: "allowed" }
  | { kind: "quiet"; until: Date }
  | { kind: "unresolved" };

const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function parseClockMinutes(value: string | null): number | null {
  if (value === null) return null;
  const match = TIME.exec(value);
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let existing = formatters.get(timeZone);
  if (!existing) {
    // Throws RangeError for an unknown zone; callers treat that as unresolved.
    existing = new Intl.DateTimeFormat("en-GB", {
      timeZone,
      hourCycle: "h23",
      hour: "2-digit",
      minute: "2-digit",
    });
    formatters.set(timeZone, existing);
  }
  return existing;
}

/** Local minutes since midnight of `at` in `timeZone`. */
export function localMinutes(at: Date, timeZone: string): number {
  let hour = 0;
  let minute = 0;
  for (const part of formatter(timeZone).formatToParts(at)) {
    if (part.type === "hour") hour = Number(part.value);
    if (part.type === "minute") minute = Number(part.value);
  }
  return (hour % 24) * 60 + minute;
}

function insideQuietWindow(minutes: number, start: number, end: number) {
  return start < end
    ? minutes >= start && minutes < end
    : minutes >= start || minutes < end;
}

function offsetMinutesAt(instantMs: number, timeZone: string): number {
  const local = localMinutes(new Date(instantMs), timeZone);
  const date = new Date(instantMs);
  const utc = date.getUTCHours() * 60 + date.getUTCMinutes();
  return signedMinuteDelta(utc, local);
}

/**
 * First minute boundary at which the wall-clock quiet predicate is false. Normal non-DST calls
 * resolve in O(1) by comparing the UTC offset at the start instant against the direct end
 * candidate; when an offset transition lies inside that interval (spring-forward gap or autumn
 * fall-back fold, e.g. 01:59 EDT -> 01:00 EST leaving 01:30-02:30 before 02:30 occurs), scan
 * minute by minute so the exact first non-quiet instant is returned.
 */
export function quietHoursExitAt(
  now: Date,
  timeZone: string,
  start: number,
  end: number,
): Date {
  const minuteMs = 60_000;
  let instant = Math.ceil(now.getTime() / minuteMs) * minuteMs;
  const current = localMinutes(new Date(instant), timeZone);
  if (!insideQuietWindow(current, start, end)) return new Date(instant);
  const delta = (((end - current) % 1440) + 1440) % 1440 || 1440;
  const candidate = instant + delta * minuteMs;
  if (
    offsetMinutesAt(instant, timeZone) ===
      offsetMinutesAt(candidate, timeZone) &&
    localMinutes(new Date(candidate), timeZone) === end
  ) {
    return new Date(candidate);
  }
  const limit = instant + 50 * 60 * minuteMs;
  while (instant <= limit) {
    if (
      !insideQuietWindow(localMinutes(new Date(instant), timeZone), start, end)
    )
      return new Date(instant);
    instant += minuteMs;
  }
  // Unreachable for a valid window shorter than twenty-four hours; fail closed by using the
  // next end occurrence rather than allowing external delivery inside configured quiet hours.
  return nextLocalOccurrence(now, timeZone, end);
}

function signedMinuteDelta(from: number, to: number): number {
  let delta = (((to - from) % 1440) + 1440) % 1440;
  if (delta > 720) delta -= 1440;
  return delta;
}

/**
 * The first instant after `now` whose local time of day is `targetMinutes`. Starts from the
 * naive offset and corrects against the zone's real offset, so a daylight-saving change inside
 * the interval moves the answer by the shift rather than landing an hour early or late.
 */
export function nextLocalOccurrence(
  now: Date,
  timeZone: string,
  targetMinutes: number,
): Date {
  const minuteMs = 60_000;
  const floored = Math.floor(now.getTime() / minuteMs) * minuteMs;
  const current = localMinutes(new Date(floored), timeZone);
  let candidate =
    floored + ((((targetMinutes - current) % 1440) + 1440) % 1440) * minuteMs;
  for (let i = 0; i < 4; i += 1) {
    const delta = signedMinuteDelta(
      localMinutes(new Date(candidate), timeZone),
      targetMinutes,
    );
    if (delta === 0) break;
    candidate += delta * minuteMs;
  }
  if (localMinutes(new Date(candidate), timeZone) === targetMinutes) {
    while (candidate <= now.getTime()) candidate += 24 * 60 * minuteMs;
    return new Date(candidate);
  }

  // A spring-forward gap has no instant whose wall clock is the target (for example
  // 02:30 in America/New_York). Walk forward only on this rare non-convergent path and
  // stop at the first real minute after the jump that crosses the target wall time.
  let previous = localMinutes(new Date(floored), timeZone);
  for (
    let instant = floored + minuteMs;
    instant <= floored + 36 * 60 * minuteMs;
    instant += minuteMs
  ) {
    const current = localMinutes(new Date(instant), timeZone);
    if (current === targetMinutes) return new Date(instant);
    const jumped = (current - previous + 1440) % 1440;
    const targetAfterPrevious = (targetMinutes - previous + 1440) % 1440;
    if (jumped > 1 && targetAfterPrevious > 0 && targetAfterPrevious < jumped)
      return new Date(instant);
    previous = current;
  }
  while (candidate <= now.getTime()) candidate += 24 * 60 * minuteMs;
  return new Date(candidate);
}

export function evaluateQuietHours(
  setting: QuietHoursSetting,
  fallbackTimezone: string,
  now: Date,
): QuietHoursDecision {
  if (setting.start === null && setting.end === null) {
    // A timezone alone configures nothing.
    return { kind: "none" };
  }
  const start = parseClockMinutes(setting.start);
  const end = parseClockMinutes(setting.end);
  if (start === null || end === null || start === end)
    return { kind: "unresolved" };
  const timeZone = setting.timezone ?? fallbackTimezone;
  let minutes: number;
  try {
    minutes = localMinutes(now, timeZone);
  } catch {
    return { kind: "unresolved" };
  }
  if (!insideQuietWindow(minutes, start, end)) return { kind: "allowed" };
  return { kind: "quiet", until: quietHoursExitAt(now, timeZone, start, end) };
}
