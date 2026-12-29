/**
 * Service calendar arithmetic — pure functions, no I/O, no ambient clock.
 *
 * Every function here takes the calendar and every instant it needs as plain
 * arguments. None of them read `Date.now()`, load a `service_calendar` row, parse an
 * `.ics` file, or look up a country holiday preset — those are the impure edge
 * (`apps/api`), per `docs/03-features/service-calendars.md` and the P2 plan.
 *
 * **Timezone correctness (`CAL-6`/`CAL-7`) without a new dependency.** DST-correct
 * wall-clock ⇄ instant conversion needs a real IANA timezone database. Rather than add
 * one (`date-fns-tz` / `luxon` / `@js-temporal/polyfill` — all flagged as an open
 * question in the P2 plan, and AGENTS.md do-not 4 requires the product owner's yes for a new
 * dependency), this module uses `Intl.DateTimeFormat`, which is built into Node/V8 and
 * ships the full ICU timezone database (verified: `process.config.variables.icu_small`
 * is `false` on this toolchain's Node 24.20.0, and `Intl.supportedValuesOf("timeZone")`
 * lists both zones this spec names). That is not a new package dependency — it is the
 * JavaScript runtime itself — so do-not 4 does not apply and there is nothing to ask
 * the product owner about. See the pull request description for the two-instant experiment that
 * validated this against the actual 2026 transition instants in both named zones before
 * any test was written.
 */

import type {
  CalendarValidationResult,
  CalendarWindow,
  Holiday,
  LocalDate,
  LocalDateTime,
  RecurringHoliday,
  ServiceCalendar,
  Weekday,
} from "./types.js";
import { WEEKDAYS } from "./types.js";

// ---------------------------------------------------------------------------
// Instant ⇄ local wall-clock conversion, via Intl.DateTimeFormat.
// ---------------------------------------------------------------------------

const OFFSET_FORMATTER_CACHE = new Map<string, Intl.DateTimeFormat>();

/** Rejects numeric offsets, which Intl accepts even though CAL-6 requires an IANA zone. */
export function isIanaTimeZone(timeZone: string): boolean {
  try {
    const canonicalTimeZone = new Intl.DateTimeFormat("en-US", {
      timeZone,
    }).resolvedOptions().timeZone;
    return !/^[+-]/.test(canonicalTimeZone);
  } catch {
    return false;
  }
}

/** Creates a UTC timestamp without Date.UTC's special remapping of years 0–99. */
export function utcEpochMilliseconds(
  year: number,
  month: number,
  day: number,
  hour = 0,
  minute = 0,
  second = 0,
): number {
  // `Date.UTC` computes the same MakeDay/MakeTime result and is far cheaper; it only differs
  // for years 0-99, which it remaps to 1900-1999.
  if (year < 0 || year > 99) {
    return Date.UTC(year, month - 1, day, hour, minute, second);
  }
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, 0);
  return date.getTime();
}

function offsetFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = OFFSET_FORMATTER_CACHE.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      era: "short",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    OFFSET_FORMATTER_CACHE.set(timeZone, formatter);
  }
  return formatter;
}

function astronomicalYear(parts: Intl.DateTimeFormatPart[]): number {
  const rawYear = Number(parts.find((part) => part.type === "year")?.value);
  return parts.find((part) => part.type === "era")?.value === "BC"
    ? 1 - rawYear
    : rawYear;
}

/** The zone's UTC offset, in minutes east of UTC, at a given real instant. */
function offsetMinutesAt(timeZone: string, instant: Date): number {
  const parts = offsetFormatter(timeZone).formatToParts(instant);
  const value = (type: string) =>
    Number(parts.find((p) => p.type === type)?.value);
  const asUtc = utcEpochMilliseconds(
    astronomicalYear(parts),
    value("month"),
    value("day"),
    value("hour"),
    value("minute"),
    value("second"),
  );
  return (asUtc - instant.getTime()) / 60_000;
}

/** Converts a real instant into the calendar date and minute-of-day it falls on, in `timeZone`. */
export function instantToLocalDateTime(
  timeZone: string,
  instant: Date,
): LocalDateTime {
  // UTC needs no zone database at all: plain UTC getters are exact and avoid the
  // formatter construction the work list's first paint cannot afford (G11).
  if (timeZone === "UTC") {
    return {
      year: instant.getUTCFullYear(),
      month: instant.getUTCMonth() + 1,
      day: instant.getUTCDate(),
      minuteOfDay:
        instant.getUTCHours() * 60 +
        instant.getUTCMinutes() +
        instant.getUTCSeconds() / 60,
    };
  }
  const parts = offsetFormatter(timeZone).formatToParts(instant);
  const value = (type: string) =>
    Number(parts.find((p) => p.type === type)?.value);
  return {
    year: astronomicalYear(parts),
    month: value("month"),
    day: value("day"),
    minuteOfDay: value("hour") * 60 + value("minute") + value("second") / 60,
  };
}

/**
 * Converts a local wall-clock point (a calendar date plus a minute-of-day, which may be
 * `1440` to mean "midnight at the end of `date`") into a real instant in `timeZone`.
 *
 * Uses the standard two-pass offset resolution: guess the instant as if the wall-clock
 * reading were UTC, read the zone's actual offset at that guess, correct, and check once
 * more. This is what every non-toy tz conversion does under the hood; two passes is
 * always enough because no real IANA zone's offset changes twice within one candidate
 * window. Ambiguous times (autumn fall-back's repeated hour) resolve to their first
 * (earlier, still-DST) occurrence, and nonexistent times (spring-forward's skipped hour)
 * are never asked for directly — every call site clips against a real instant first.
 */
export function zonedDateTimeToInstant(
  timeZone: string,
  date: LocalDate,
  minuteOfDay: number,
): Date {
  const dayOverflow = Math.floor(minuteOfDay / 1440);
  const remainder = minuteOfDay - dayOverflow * 1440;
  const hour = Math.floor(remainder / 60);
  const minute = remainder % 60;
  const naiveUtc = utcEpochMilliseconds(
    date.year,
    date.month,
    date.day + dayOverflow,
    hour,
    minute,
    0,
  );
  const firstOffset = offsetMinutesAt(timeZone, new Date(naiveUtc));
  let instantMs = naiveUtc - firstOffset * 60_000;
  const secondOffset = offsetMinutesAt(timeZone, new Date(instantMs));
  if (secondOffset !== firstOffset) {
    instantMs = naiveUtc - secondOffset * 60_000;
  }
  return new Date(instantMs);
}

type OffsetSegment = {
  startMs: number;
  endMs: number;
  offsetMs: number;
};

type TimeInterval = {
  startMs: number;
  endMs: number;
};

/**
 * Offset segments depend only on the zone and the local date, yet every SLA computation asks
 * for the same days again and again: `dueAtFor`'s binary search re-walks its whole stretch on
 * each of ~30 probes, and a list page repeats that per row. Each fresh computation costs about
 * fifty `Intl` calls, which made a 100-row page spend seconds here. Memoized; bounded by a
 * clear-on-overflow cap (20,000 zone-days is decades of history for a handful of zones).
 */
const DAY_SEGMENT_CACHE = new Map<string, readonly OffsetSegment[]>();
const DAY_SEGMENT_CACHE_LIMIT = 20_000;

/** The constant-offset UTC segments within one calendar-local day, memoized. */
function offsetSegmentsForLocalDay(
  timeZone: string,
  date: LocalDate,
): readonly OffsetSegment[] {
  const key = `${timeZone}|${date.year}-${date.month}-${date.day}`;
  const cached = DAY_SEGMENT_CACHE.get(key);
  if (cached) return cached;
  const segments = Object.freeze(
    computeOffsetSegmentsForLocalDay(timeZone, date).map((segment) =>
      Object.freeze(segment),
    ),
  );
  if (DAY_SEGMENT_CACHE.size >= DAY_SEGMENT_CACHE_LIMIT) {
    DAY_SEGMENT_CACHE.clear();
  }
  DAY_SEGMENT_CACHE.set(key, segments);
  return segments;
}

function localDateOfUtcMs(ms: number): LocalDate {
  const date = new Date(ms);
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
  };
}

/**
 * The calendar date `instant` falls on in `timeZone`; the same answer as
 * `instantToLocalDateTime`, read from the memoized day segments instead of `Intl`. A zone's
 * offset is within ±14 hours, so the local date is the UTC date or a neighbour; the segment
 * holding the instant carries the zone's offset there (the assumption every covered interval
 * already rests on). An instant no segment holds falls back to `Intl`.
 */
function localDateOf(timeZone: string, instant: Date): LocalDate {
  const instantMs = instant.getTime();
  const utcDate = localDateOfUtcMs(instantMs);
  for (const shift of [0, -1, 1]) {
    for (const segment of offsetSegmentsForLocalDay(
      timeZone,
      shift === 0 ? utcDate : addDays(utcDate, shift),
    )) {
      if (segment.startMs <= instantMs && instantMs < segment.endMs) {
        return localDateOfUtcMs(instantMs + segment.offsetMs);
      }
    }
  }
  const local = instantToLocalDateTime(timeZone, instant);
  return { year: local.year, month: local.month, day: local.day };
}

/** Finds the constant-offset UTC segments within one calendar-local day. */
function computeOffsetSegmentsForLocalDay(
  timeZone: string,
  date: LocalDate,
): OffsetSegment[] {
  const dayStart = zonedDateTimeToInstant(timeZone, date, 0).getTime();
  const dayEnd = zonedDateTimeToInstant(timeZone, date, 1440).getTime();
  const probeMs = 60 * 60_000;
  const segments: OffsetSegment[] = [];
  let cursor = dayStart;
  // The offset at `cursor`, carried over from the probe that already measured that instant.
  let cursorOffsetMs: number | null = null;

  while (cursor < dayEnd) {
    const offsetMs: number =
      cursorOffsetMs ?? offsetMinutesAt(timeZone, new Date(cursor)) * 60_000;
    const probeEnd = Math.min(cursor + probeMs, dayEnd);
    const probeOffsetMs =
      offsetMinutesAt(timeZone, new Date(probeEnd)) * 60_000;

    if (probeOffsetMs === offsetMs) {
      const previous = segments.at(-1);
      if (previous?.offsetMs === offsetMs) previous.endMs = probeEnd;
      else segments.push({ startMs: cursor, endMs: probeEnd, offsetMs });
      cursor = probeEnd;
      cursorOffsetMs = probeOffsetMs;
      continue;
    }

    // Offset changes are second-aligned in the IANA database. Find the first
    // second using the new offset so the mapped wall-clock ranges meet exactly.
    let low = cursor;
    let high = probeEnd;
    while (high - low > 1000) {
      const middle = Math.floor((low + high) / 2000) * 1000;
      const middleOffsetMs =
        offsetMinutesAt(timeZone, new Date(middle)) * 60_000;
      if (middleOffsetMs === offsetMs) low = middle;
      else high = middle;
    }

    segments.push({ startMs: cursor, endMs: high, offsetMs });
    cursor = high;
    cursorOffsetMs = null;
  }

  return segments;
}

/** Returns the part of a wall-clock interval not already covered by earlier occurrences. */
function subtractCoveredWallIntervals(
  startMs: number,
  endMs: number,
  covered: readonly TimeInterval[],
): TimeInterval[] {
  let cursor = startMs;
  const uncovered: TimeInterval[] = [];
  for (const interval of covered) {
    if (interval.endMs <= cursor) continue;
    if (interval.startMs >= endMs) break;
    if (interval.startMs > cursor) {
      uncovered.push({
        startMs: cursor,
        endMs: Math.min(interval.startMs, endMs),
      });
    }
    cursor = Math.max(cursor, interval.endMs);
    if (cursor >= endMs) break;
  }
  if (cursor < endMs) uncovered.push({ startMs: cursor, endMs });
  return uncovered;
}

/**
 * Converts a local day’s windows to real intervals, keeping the first occurrence
 * of any repeated wall-clock time and omitting nonexistent spring-forward time.
 */
function coveredIntervalsForLocalDay(
  timeZone: string,
  date: LocalDate,
  windows: readonly CalendarWindow[],
): TimeInterval[] {
  const localMidnightMs = utcEpochMilliseconds(date.year, date.month, date.day);
  const segments = offsetSegmentsForLocalDay(timeZone, date);
  const intervals: TimeInterval[] = [];

  for (const window of windows) {
    const wallStartMs = localMidnightMs + window.from * 60_000;
    const wallEndMs = localMidnightMs + window.to * 60_000;
    const coveredWall: TimeInterval[] = [];

    for (const segment of segments) {
      const localStartMs = segment.startMs + segment.offsetMs;
      const localEndMs = segment.endMs + segment.offsetMs;
      const overlapStartMs = Math.max(wallStartMs, localStartMs);
      const overlapEndMs = Math.min(wallEndMs, localEndMs);
      if (overlapEndMs <= overlapStartMs) continue;

      const uncoveredWall = subtractCoveredWallIntervals(
        overlapStartMs,
        overlapEndMs,
        coveredWall,
      );
      for (const interval of uncoveredWall) {
        intervals.push({
          startMs: interval.startMs - segment.offsetMs,
          endMs: interval.endMs - segment.offsetMs,
        });
      }
      coveredWall.push({
        startMs: overlapStartMs,
        endMs: overlapEndMs,
      });
      coveredWall.sort((a, b) => a.startMs - b.startMs);
    }
  }

  return intervals;
}

// ---------------------------------------------------------------------------
// Local date helpers.
// ---------------------------------------------------------------------------

/** The day-of-week a `LocalDate` falls on. A pure calendar fact, independent of any zone. */
export function weekdayOf(date: LocalDate): Weekday {
  const index = new Date(
    utcEpochMilliseconds(date.year, date.month, date.day),
  ).getUTCDay();
  // biome-ignore lint/style/noNonNullAssertion: index is 0..6, WEEKDAYS has exactly 7 entries
  return WEEKDAYS[index]!;
}

function addDays(date: LocalDate, days: number): LocalDate {
  const shifted = new Date(
    utcEpochMilliseconds(date.year, date.month, date.day + days),
  );
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
  };
}

function sameLocalDate(a: LocalDate, b: LocalDate): boolean {
  return a.year === b.year && a.month === b.month && a.day === b.day;
}

/** Date-only ordering: -1 if `a` is before `b`, 0 if equal, 1 if after. */
export function compareLocalDate(a: LocalDate, b: LocalDate): number {
  if (a.year !== b.year) return a.year < b.year ? -1 : 1;
  if (a.month !== b.month) return a.month < b.month ? -1 : 1;
  if (a.day !== b.day) return a.day < b.day ? -1 : 1;
  return 0;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** `YYYY-MM-DD`, matching `DatedHoliday.date`'s own format. */
export function formatLocalDate(date: LocalDate): string {
  return `${String(date.year).padStart(4, "0")}-${pad2(date.month)}-${pad2(date.day)}`;
}

// ---------------------------------------------------------------------------
// Holidays.
// ---------------------------------------------------------------------------

/** Expands a recurring holiday rule (`CAL-12`) to the concrete date it falls on in `year`. */
export function expandRecurringHoliday(
  rule: RecurringHoliday,
  year: number,
): LocalDate {
  return { year, month: rule.month, day: rule.day };
}

/**
 * Whether `date` has no cover regardless of windows (`CAL-4`). Dated, ranged and
 * recurring holidays are all checked; overlapping ranges are a union by construction —
 * a date matching any entry is a holiday, so overlap "merging" (the spec's edge case)
 * needs no separate step.
 */
export function isHoliday(calendar: ServiceCalendar, date: LocalDate): boolean {
  return calendar.holidays.some((holiday) => holidayCoversDate(holiday, date));
}

function holidayCoversDate(holiday: Holiday, date: LocalDate): boolean {
  if ("recurs" in holiday) {
    return holiday.month === date.month && holiday.day === date.day;
  }
  if ("from" in holiday) {
    return (
      formatLocalDate(date) >= holiday.from &&
      formatLocalDate(date) <= holiday.to
    );
  }
  return formatLocalDate(date) === holiday.date;
}

// ---------------------------------------------------------------------------
// Validation (CAL-2, CAL-3, and the "window of zero length" / "overlapping holiday
// ranges" edge cases) — a calendar is validated once, at save; coveredMinutesBetween
// never re-defends against malformed input on every call.
// ---------------------------------------------------------------------------

/** Validates a calendar's shape before it is saved. Computation assumes a valid calendar. */
export function validateCalendar(
  calendar: ServiceCalendar,
): CalendarValidationResult {
  const errors: string[] = [];

  if (!isIanaTimeZone(calendar.timezone)) {
    errors.push(`timezone ${calendar.timezone} is not an IANA timezone`);
  }

  for (const weekday of WEEKDAYS) {
    const windows = calendar.windows[weekday] ?? [];
    const sorted = [...windows].sort((a, b) => a.from - b.from);
    for (let i = 0; i < sorted.length; i++) {
      const window = sorted[i] as CalendarWindow;
      if (window.from < 0 || window.to > 1440) {
        errors.push(
          `${weekday}: window ${window.from}-${window.to} is outside 0..1440`,
        );
      }
      if (window.to <= window.from) {
        errors.push(
          `${weekday}: window ${window.from}-${window.to} has zero or negative length`,
        );
      }
      const next = sorted[i + 1];
      if (next && next.from < window.to) {
        errors.push(
          `${weekday}: window ${window.from}-${window.to} overlaps ${next.from}-${next.to}`,
        );
      }
    }
  }

  for (const holiday of calendar.holidays) {
    if ("from" in holiday && holiday.from > holiday.to) {
      errors.push(
        `holiday range ${holiday.from}..${holiday.to} ends before it starts`,
      );
    }
  }

  return { valid: errors.length === 0, errors };
}

// ---------------------------------------------------------------------------
// Cover.
// ---------------------------------------------------------------------------

/** Whether the calendar provides any cover at all, on any weekday (`CAL-5`'s zero-cover case). */
export function calendarHasCover(calendar: ServiceCalendar): boolean {
  return WEEKDAYS.some((weekday) =>
    (calendar.windows[weekday] ?? []).some((w) => w.to > w.from),
  );
}

/**
 * The covered minutes between two instants — time inside the calendar's windows,
 * excluding holidays (`CAL-4`). `from`/`to` are real instants; `to <= from` (including a
 * zero-length interval) covers zero minutes.
 *
 * DST correctness (`CAL-6`/`CAL-7`) is handled per real interval: repeated local
 * times map only to their first occurrence, and skipped times have no interval.
 */
export function coveredMinutesBetween(
  calendar: ServiceCalendar,
  from: Date,
  to: Date,
): number {
  return coveredMillisecondsBetween(calendar, from, to) / 60_000;
}

/** The same cover in whole milliseconds, for callers that add up several stretches. */
export function coveredMillisecondsBetween(
  calendar: ServiceCalendar,
  from: Date,
  to: Date,
): number {
  if (to.getTime() <= from.getTime()) {
    return 0;
  }

  const fromMs = from.getTime();
  const toMs = to.getTime();

  let total = 0;
  let cursor: LocalDate = localDateOf(calendar.timezone, from);
  const lastDate: LocalDate = localDateOf(calendar.timezone, to);

  // Bound the loop defensively — a calendar and a range are both finite in every real
  // case; this only ever protects against a caller passing a malformed multi-year range.
  for (let guard = 0; guard < 100_000; guard++) {
    const isLastDay = sameLocalDate(cursor, lastDate);

    if (!isHoliday(calendar, cursor)) {
      const windows = calendar.windows[weekdayOf(cursor)] ?? [];
      for (const interval of coveredIntervalsForLocalDay(
        calendar.timezone,
        cursor,
        windows,
      )) {
        total += Math.max(
          0,
          Math.min(toMs, interval.endMs) - Math.max(fromMs, interval.startMs),
        );
      }
    }

    if (isLastDay) {
      break;
    }
    cursor = addDays(cursor, 1);
  }

  return total;
}

/**
 * The next instant at or after `instant` that the calendar covers. If `instant` is
 * already inside a window, it is returned unchanged — this is what lets a caller thread
 * "when does the clock start" through a single function regardless of whether the start
 * fact already falls in cover. A zero-cover calendar (`CAL-5`) never opens: `null`.
 */
export function nextWindowOpening(
  calendar: ServiceCalendar,
  instant: Date,
): Date | null {
  if (!calendarHasCover(calendar)) {
    return null;
  }

  let cursorDate: LocalDate = localDateOf(calendar.timezone, instant);
  const instantMs = instant.getTime();

  // A year plus slack is far beyond any real holiday run; this only guards against an
  // unreachable calendar (e.g. every weekday holidayed out forever), which is not a
  // producible configuration but must not hang the caller if it somehow occurred.
  for (let daysChecked = 0; daysChecked < 400; daysChecked++) {
    if (!isHoliday(calendar, cursorDate)) {
      const windows = [...(calendar.windows[weekdayOf(cursorDate)] ?? [])].sort(
        (a, b) => a.from - b.from,
      );
      for (const interval of coveredIntervalsForLocalDay(
        calendar.timezone,
        cursorDate,
        windows,
      )) {
        if (interval.endMs <= instantMs) {
          continue;
        }
        if (interval.startMs <= instantMs) {
          // Already inside real covered time. This also rejects the second occurrence
          // of an ambiguous wall-clock minute, which is intentionally uncovered (CAL-7).
          return instant;
        }
        return new Date(interval.startMs);
      }
    }
    cursorDate = addDays(cursorDate, 1);
  }

  return null;
}

// ---------------------------------------------------------------------------
// Coverage preview (`service-calendars.md` — the calendar editor's live
// "40 hours of cover per week, 1,992 hours in 2026 after holidays" figures;
// `GET /api/service-calendars/{id}/preview?year=` wraps these).
// ---------------------------------------------------------------------------

/**
 * The calendar's NOMINAL weekly cover, in minutes: the sum of every window's
 * wall-clock span across the seven weekdays. This is the editor's "hours per
 * week" figure — a wall-clock quantity by definition (the week grid the admin
 * drew), deliberately NOT DST-adjusted: a Mon–Fri 09:00–17:00 calendar is
 * "40 hours per week" even in the two weeks a year when real elapsed time
 * differs. Real elapsed time is `coveredMinutesBetween`'s concern.
 */
export function weeklyCoverMinutes(calendar: ServiceCalendar): number {
  let total = 0;
  for (const weekday of WEEKDAYS) {
    for (const window of calendar.windows[weekday] ?? []) {
      total += window.to - window.from;
    }
  }
  return total;
}

/**
 * The calendar's REAL covered minutes across `year`, in the calendar's own
 * timezone — the editor's "hours in 2026 after holidays" figure. Computed with
 * the same `coveredMinutesBetween` core every SLA computation uses (holidays
 * and DST handled identically; no parallel engine), bounded by the year's own
 * local midnight-to-midnight: a window hour shifted across a DST boundary is
 * counted at its real elapsed length, capped at nominal per window instance.
 */
export function annualCoverMinutes(
  calendar: ServiceCalendar,
  year: number,
): number {
  const from = zonedDateTimeToInstant(
    calendar.timezone,
    { year, month: 1, day: 1 },
    0,
  );
  const to = zonedDateTimeToInstant(
    calendar.timezone,
    { year: year + 1, month: 1, day: 1 },
    0,
  );
  return coveredMinutesBetween(calendar, from, to);
}
