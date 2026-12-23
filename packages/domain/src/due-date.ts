import {
  instantToLocalDateTime,
  utcEpochMilliseconds,
} from "./calendar/calendar.js";
import type { LocalDate } from "./calendar/types.js";

const DAY_MS = 24 * 60 * 60 * 1000;

// Validation itself constructs an Intl formatter, so results are memoized: badge rendering
// validates on every row and must not pay that construction more than once per zone.
const VALID_TIMEZONE_CACHE = new Map<string, boolean>();

function validTimeZone(timeZone: string | undefined): string {
  if (!timeZone) return "UTC";
  if (timeZone === "UTC") return "UTC";
  let valid = VALID_TIMEZONE_CACHE.get(timeZone);
  if (valid === undefined) {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone });
      valid = true;
    } catch {
      valid = false;
    }
    VALID_TIMEZONE_CACHE.set(timeZone, valid);
  }
  return valid ? timeZone : "UTC";
}

function dateKey(date: LocalDate): number {
  return date.year * 10_000 + date.month * 100 + date.day;
}

function nextCalendarDate(date: LocalDate): LocalDate {
  const next = new Date(
    utcEpochMilliseconds(date.year, date.month, date.day + 1),
  );
  return {
    year: next.getUTCFullYear(),
    month: next.getUTCMonth() + 1,
    day: next.getUTCDate(),
  };
}

function localDateKeyAt(instantMs: number, timeZone: string): number {
  return dateKey(instantToLocalDateTime(timeZone, new Date(instantMs)));
}

/**
 * The calendar date a stored due instant means. API date-only values are parsed as
 * `YYYY-MM-DDT00:00:00.000Z`; that UTC midnight is the encoding of the date itself, not a
 * local midnight to be shifted into the previous day behind UTC. Any other instant keeps
 * its calendar date in the instance zone.
 */
export function dueCalendarDate(dueDate: Date, timeZone = "UTC"): LocalDate {
  if (
    dueDate.getUTCHours() === 0 &&
    dueDate.getUTCMinutes() === 0 &&
    dueDate.getUTCSeconds() === 0 &&
    dueDate.getUTCMilliseconds() === 0
  ) {
    return {
      year: dueDate.getUTCFullYear(),
      month: dueDate.getUTCMonth() + 1,
      day: dueDate.getUTCDate(),
    };
  }
  const zone = validTimeZone(timeZone);
  const local = instantToLocalDateTime(zone, dueDate);
  return { year: local.year, month: local.month, day: local.day };
}

const START_OF_DAY_CACHE = new Map<string, Date>();

function zonedOffsetMinutesAt(instantMs: number, timeZone: string): number {
  const local = instantToLocalDateTime(timeZone, new Date(instantMs));
  const localAsUtc = utcEpochMilliseconds(
    local.year,
    local.month,
    local.day,
    Math.floor(local.minuteOfDay / 60),
    local.minuteOfDay % 60,
  );
  return (localAsUtc - instantMs) / 60_000;
}

/** First real instant of `date` in `timeZone`, including date-line fallbacks. */
function startOfZonedDay(date: LocalDate, timeZone: string): Date {
  if (timeZone === "UTC")
    return new Date(utcEpochMilliseconds(date.year, date.month, date.day));
  const key = `${timeZone}|${dateKey(date)}`;
  const cached = START_OF_DAY_CACHE.get(key);
  if (cached) return new Date(cached);
  const target = dateKey(date);
  const naiveUtc = utcEpochMilliseconds(date.year, date.month, date.day);
  const probes = [-DAY_MS, -DAY_MS / 2, 0, DAY_MS / 2, DAY_MS].map(
    (delta) => naiveUtc + delta,
  );
  const offsets = probes.map((instant) =>
    zonedOffsetMinutesAt(instant, timeZone),
  );
  let answer: number | undefined;
  const commonOffset = offsets[0];
  if (
    commonOffset !== undefined &&
    offsets.every((offset) => offset === commonOffset)
  ) {
    const candidate = naiveUtc - commonOffset * 60_000;
    if (
      localDateKeyAt(candidate, timeZone) === target &&
      localDateKeyAt(candidate - 1, timeZone) < target
    )
      answer = candidate;
  }
  if (answer === undefined) {
    const step = 15 * 60_000;
    let previous = naiveUtc - 26 * 60 * 60_000;
    for (
      let instant = previous + step;
      instant <= naiveUtc + 26 * 60 * 60_000;
      instant += step
    ) {
      if (localDateKeyAt(instant, timeZone) >= target) {
        let lower = previous;
        let upper = instant;
        while (upper - lower > 1) {
          const middle = Math.floor((lower + upper) / 2);
          if (localDateKeyAt(middle, timeZone) >= target) upper = middle;
          else lower = middle;
        }
        answer = upper;
        break;
      }
      previous = instant;
    }
  }
  if (answer === undefined)
    throw new RangeError("Unable to resolve zoned calendar day");
  const result = new Date(answer);
  START_OF_DAY_CACHE.set(key, result);
  if (START_OF_DAY_CACHE.size > 512) {
    const oldestKey = START_OF_DAY_CACHE.keys().next().value;
    if (oldestKey !== undefined) START_OF_DAY_CACHE.delete(oldestKey);
  }
  return new Date(result);
}

/** First instant at which `dueDate` is overdue in `timeZone`: the next local midnight. */
export function overdueThresholdInstant(dueDate: Date, timeZone = "UTC"): Date {
  const zone = validTimeZone(timeZone);
  const calendarDate = dueCalendarDate(dueDate, zone);
  return startOfZonedDay(nextCalendarDate(calendarDate), zone);
}

/**
 * The one rule for "overdue": `now` has reached the first instant of the calendar day
 * after the due date in the instance timezone. The reminder scan (`work_item.overdue`)
 * and the due-date badge both use it, so a badge never lags the reminder.
 */
export function isPastDue(dueDate: Date, now: Date, timeZone = "UTC"): boolean {
  if (
    dueDate.getUTCHours() === 0 &&
    dueDate.getUTCMinutes() === 0 &&
    dueDate.getUTCSeconds() === 0 &&
    dueDate.getUTCMilliseconds() === 0
  ) {
    const dueMs = dueDate.getTime();
    if (now.getTime() < dueMs) return false;
    // Every supported timezone's next local midnight falls within 48 hours of this encoding.
    if (now.getTime() >= dueMs + 2 * DAY_MS) return true;
  }
  return now.getTime() >= overdueThresholdInstant(dueDate, timeZone).getTime();
}
