import { dueCalendarDate } from "@taskdesk/domain/due-date";
import { i18n } from "./i18n";

type DateInput = Date | string | number;

const DATE_FORMATTER_CACHE_LIMIT = 32;
const dateFormatters = new Map<string, Intl.DateTimeFormat>();

function toDate(input: DateInput) {
  return input instanceof Date ? input : new Date(input);
}

function getLocale(locale?: string) {
  return locale || i18n.resolvedLanguage || i18n.language || "en-US";
}

export function formatDate(
  value: DateInput,
  options?: Intl.DateTimeFormatOptions,
  locale?: string,
) {
  const resolvedLocale = getLocale(locale);
  const normalizedOptions = options ?? {};
  const cacheKey = `${resolvedLocale}:${JSON.stringify(normalizedOptions)}`;
  let formatter = dateFormatters.get(cacheKey);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(resolvedLocale, normalizedOptions);
    dateFormatters.set(cacheKey, formatter);
    if (dateFormatters.size > DATE_FORMATTER_CACHE_LIMIT) {
      const oldestKey = dateFormatters.keys().next().value;
      if (oldestKey !== undefined) dateFormatters.delete(oldestKey);
    }
  } else {
    // Keep frequently used formatters warm without allowing arbitrary locale and
    // option combinations to grow this module cache without bound.
    dateFormatters.delete(cacheKey);
    dateFormatters.set(cacheKey, formatter);
  }
  return formatter.format(toDate(value));
}

export function formatDateShort(value: DateInput, locale?: string) {
  return formatDate(
    value,
    {
      month: "short",
      day: "numeric",
    },
    locale,
  );
}

/**
 * Work-item due and start dates are calendar days stored at UTC time, so they
 * are formatted in UTC; local formatting shows the previous day west of UTC.
 */
export function formatCalendarDateShort(value: DateInput, locale?: string) {
  return formatDate(
    value,
    { month: "short", day: "numeric", timeZone: "UTC" },
    locale,
  );
}

export function formatDateMedium(value: DateInput, locale?: string) {
  return formatDate(
    value,
    {
      month: "short",
      day: "numeric",
      year: "numeric",
    },
    locale,
  );
}

function formatDueDate(
  value: DateInput,
  timeZone: string | undefined,
  locale: string | undefined,
  withYear: boolean,
) {
  const date = dueCalendarDate(toDate(value), timeZone);
  const calendarDate = new Date(0);
  calendarDate.setUTCFullYear(date.year, date.month - 1, date.day);
  calendarDate.setUTCHours(0, 0, 0, 0);
  return formatDate(
    calendarDate,
    {
      month: "short",
      day: "numeric",
      ...(withYear ? { year: "numeric" as const } : {}),
      timeZone: "UTC",
    },
    locale,
  );
}

export function formatDueDateShort(
  value: DateInput,
  timeZone?: string,
  locale?: string,
) {
  return formatDueDate(value, timeZone, locale, false);
}

export function formatDueDateMedium(
  value: DateInput,
  timeZone?: string,
  locale?: string,
) {
  return formatDueDate(value, timeZone, locale, true);
}

/** Locale-aware full date and time (for tooltips next to relative labels like "yesterday"). */
export function formatDateTime(value: DateInput, locale?: string) {
  return formatDate(
    value,
    {
      dateStyle: "medium",
      timeStyle: "short",
    },
    locale,
  );
}

export function formatRelativeTime(
  value: DateInput,
  locale?: string,
  now = new Date(),
) {
  const target = toDate(value);
  const diffMs = target.getTime() - now.getTime();
  const diffSeconds = Math.round(diffMs / 1000);
  const absSeconds = Math.abs(diffSeconds);

  const units: Array<[Intl.RelativeTimeFormatUnit, number]> = [
    ["year", 60 * 60 * 24 * 365],
    ["month", 60 * 60 * 24 * 30],
    ["week", 60 * 60 * 24 * 7],
    ["day", 60 * 60 * 24],
    ["hour", 60 * 60],
    ["minute", 60],
    ["second", 1],
  ];

  const formatter = new Intl.RelativeTimeFormat(getLocale(locale), {
    numeric: "auto",
  });

  for (const [unit, unitSeconds] of units) {
    if (absSeconds >= unitSeconds || unit === "second") {
      return formatter.format(Math.round(diffSeconds / unitSeconds), unit);
    }
  }

  return formatter.format(0, "second");
}
