import { dueCalendarDate } from "@taskdesk/domain/due-date";

/** Calendar-day edits retain an existing UTC time; new dates use UTC midnight. */
export function dayToIso(
  day: Date | undefined,
  original: string | null,
  timeZone?: string,
) {
  if (!day) return null;
  const y = day.getFullYear();
  const m = String(day.getMonth() + 1).padStart(2, "0");
  const d = String(day.getDate()).padStart(2, "0");
  if (original !== null) {
    const existing = isoToDay(original, timeZone);
    if (
      existing?.getFullYear() === y &&
      existing.getMonth() + 1 === Number(m) &&
      existing.getDate() === Number(d)
    )
      return original;
  }
  if (timeZone !== undefined) return `${y}-${m}-${d}T00:00:00.000Z`;
  const timeOfDay = original?.slice(10) || "T00:00:00.000Z";
  return `${y}-${m}-${d}${timeOfDay}`;
}

export function isStartDateOptionDisabled(
  day: Date,
  currentStart: string | null,
  dueDate: string | null,
): boolean {
  if (!dueDate) return false;
  const dueMs = Date.parse(dueDate);
  if (Number.isNaN(dueMs)) return false;
  const candidateIso = dayToIso(day, currentStart);
  if (!candidateIso) return false;
  const candidateMs = Date.parse(candidateIso);
  return !Number.isNaN(candidateMs) && candidateMs > dueMs;
}

export function isDueDateOptionDisabled(
  day: Date,
  startDate: string | null,
  currentDue: string | null,
  timeZone?: string,
): boolean {
  if (!startDate) return false;
  const startMs = Date.parse(startDate);
  if (Number.isNaN(startMs)) return false;
  const candidateIso = dayToIso(day, currentDue, timeZone);
  if (!candidateIso) return false;
  const candidateMs = Date.parse(candidateIso);
  return !Number.isNaN(candidateMs) && candidateMs < startMs;
}

export function isoToDay(value: string | null, timeZone?: string) {
  if (!value) return undefined;
  if (timeZone && timeZone !== "UTC") {
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) return undefined;
    const { year, month, day } = dueCalendarDate(parsed, timeZone);
    return new Date(year, month - 1, day);
  }
  const [y, m, d] = value.slice(0, 10).split("-").map(Number);
  return new Date(y, m - 1, d);
}

/** Whether a day picked on a schedule differs from the stored calendar day. */
export function dayMoved(day: Date, stored: string | null) {
  const before = isoToDay(stored);
  return !before || before.getTime() !== day.getTime();
}
