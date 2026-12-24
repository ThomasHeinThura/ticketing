import { dueCalendarDate } from "@taskdesk/domain/due-date";

/**
 * The stored instant for a picked calendar day. An existing value keeps its UTC time of day; a
 * new date uses UTC midnight. With a time zone, a timed value lands on the UTC date whose instant
 * reads back as the picked day in that zone.
 */
export function dayToIso(
  day: Date | undefined,
  original: string | null,
  timeZone?: string,
) {
  if (!day) return null;
  if (
    original !== null &&
    isoToDay(original, timeZone)?.getTime() === startOfDay(day, 0).getTime()
  )
    return original;
  const timeOfDay = original?.slice(10) || "T00:00:00.000Z";
  const isoOn = (shift: number, time = timeOfDay) => {
    const date = startOfDay(day, shift);
    const m = String(date.getMonth() + 1).padStart(2, "0");
    const d = String(date.getDate()).padStart(2, "0");
    return `${date.getFullYear()}-${m}-${d}${time}`;
  };
  const picked = startOfDay(day, 0).getTime();
  const shift = [0, -1, 1].find(
    (candidate) => isoToDay(isoOn(candidate), timeZone)?.getTime() === picked,
  );
  // A clock change can leave no instant with that time on the picked day; UTC midnight always
  // reads back as its own date.
  return shift === undefined ? isoOn(0, "T00:00:00.000Z") : isoOn(shift);
}

function startOfDay(day: Date, shift: number) {
  return new Date(day.getFullYear(), day.getMonth(), day.getDate() + shift);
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
