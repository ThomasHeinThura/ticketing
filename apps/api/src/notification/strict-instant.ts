const STRICT_ISO_INSTANT =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|([+-])(\d{2}):(\d{2}))$/u;

function leapYear(year: number) {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function daysInMonth(year: number, month: number) {
  return (
    [31, leapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][
      month - 1
    ] ?? 0
  );
}

function utcDate(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  millisecond: number,
) {
  // Date.UTC treats years 0..99 as 19xx; setUTCFullYear preserves the ISO year exactly.
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, millisecond);
  return date.getTime();
}

/**
 * Parse an ISO-8601 instant with an explicit zone without JavaScript's calendar
 * normalization. Every component must exist in the stated calendar and, after applying
 * the stated offset, the instant must reproduce those exact components. Sub-millisecond
 * precision is representable only when its trailing digits are zero.
 */
export function parseStrictIso8601Instant(value: string): Date | null {
  const match = STRICT_ISO_INSTANT.exec(value);
  if (!match) return null;
  const [
    ,
    yearText,
    monthText,
    dayText,
    hourText,
    minuteText,
    secondText,
    fractionText,
    zone,
    offsetSignText,
    offsetHourText,
    offsetMinuteText,
  ] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = secondText === undefined ? 0 : Number(secondText);
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth(year, month) ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  )
    return null;
  const fraction = fractionText ?? "";
  if (/[1-9]/u.test(fraction.slice(3))) return null;
  const millisecond = Number(fraction.padEnd(3, "0").slice(0, 3));
  const offsetHour = offsetHourText === undefined ? 0 : Number(offsetHourText);
  const offsetMinute =
    offsetMinuteText === undefined ? 0 : Number(offsetMinuteText);
  if (offsetHour > 23 || offsetMinute > 59) return null;
  const signedOffsetMinutes =
    (offsetSignText === "-" ? -1 : 1) * (offsetHour * 60 + offsetMinute);
  const localUtc = utcDate(year, month, day, hour, minute, second, millisecond);
  const instant = localUtc - signedOffsetMinutes * 60_000;
  if (!Number.isFinite(instant)) return null;

  // Exact round-trip in the stated offset: this rejects normalization rather than merely
  // trusting the range checks above to have caught every calendar edge.
  const shifted = new Date(instant + signedOffsetMinutes * 60_000);
  if (
    shifted.getUTCFullYear() !== year ||
    shifted.getUTCMonth() !== month - 1 ||
    shifted.getUTCDate() !== day ||
    shifted.getUTCHours() !== hour ||
    shifted.getUTCMinutes() !== minute ||
    shifted.getUTCSeconds() !== second ||
    shifted.getUTCMilliseconds() !== millisecond ||
    (zone === "Z") !== (offsetHourText === undefined)
  )
    return null;
  return new Date(instant);
}
