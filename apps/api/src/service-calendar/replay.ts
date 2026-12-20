import {
  generateHolidayPreset,
  HOLIDAY_PRESET_DATASET_VERSION,
  type Holiday,
  HolidayImportError,
  holidayImportIdentity,
  listHolidayPresets,
  parseHolidayIcs,
} from "@taskdesk/domain";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { resolveCatalogueKey } from "../label/catalogue-key";
import {
  parseReplayBody,
  parseReplayReceipt,
  replayResultUnavailable,
  replayTimestamp,
  revalidateIdempotent200,
  sameJson,
  timestampEqual,
  utf8StoredForm,
  utf8StoredJsonForm,
} from "../middleware/replay-200";
import { z } from "../openapi";
import { calendarValue } from "./calendar-value";
import { getCalendar } from "./repository";
import {
  calendarHolidayImportSchema,
  calendarSchema,
  calendarUpdateSchema,
  holidayPresetResultSchema,
} from "./response";
import {
  createCalendarBody,
  holidayPresetBody,
  importHolidayBody,
  updateCalendarBody,
} from "./schema";

const replayWindowSchema = z.strictObject({
  from: z.number().int(),
  to: z.number().int(),
});
const replayWindowsSchema = z.strictObject({
  sun: z.array(replayWindowSchema).optional(),
  mon: z.array(replayWindowSchema).optional(),
  tue: z.array(replayWindowSchema).optional(),
  wed: z.array(replayWindowSchema).optional(),
  thu: z.array(replayWindowSchema).optional(),
  fri: z.array(replayWindowSchema).optional(),
  sat: z.array(replayWindowSchema).optional(),
});
const replayHolidaySchema = z.union([
  z.strictObject({ date: z.iso.date(), name: z.string().optional() }),
  z.strictObject({
    from: z.iso.date(),
    to: z.iso.date(),
    name: z.string().optional(),
  }),
  z.strictObject({
    recurs: z.literal("annually"),
    month: z.number().int(),
    day: z.number().int(),
    name: z.string().optional(),
  }),
]);
const replayPresetHolidaySchema = z.strictObject({
  date: z.string(),
  name: z.string(),
  existing: z.boolean(),
});

export const replayedCalendarSchema = z.strictObject({
  ...calendarSchema.shape,
  windows: replayWindowsSchema,
  holidays: z.array(replayHolidaySchema),
  createdAt: replayTimestamp,
  updatedAt: replayTimestamp,
});
export const replayedCalendarUpdateSchema = replayedCalendarSchema.extend({
  affectedWorkItemCount: calendarUpdateSchema.shape.affectedWorkItemCount,
});
export const replayedCalendarHolidayImportSchema = z.strictObject({
  ...calendarHolidayImportSchema.shape,
  calendar: replayedCalendarSchema,
});
export const replayedHolidayPresetResultSchema = z.strictObject({
  ...holidayPresetResultSchema.shape,
  holidays: z.array(replayPresetHolidaySchema),
  calendar: replayedCalendarSchema.nullable(),
});
export type ReplayedServiceCalendar = z.infer<typeof replayedCalendarSchema>;
type ReplayedCalendarUpdate = z.infer<typeof replayedCalendarUpdateSchema>;
type ReplayedHolidayImport = z.infer<
  typeof replayedCalendarHolidayImportSchema
>;
type ReplayedHolidayPreset = z.infer<typeof replayedHolidayPresetResultSchema>;

export function unavailableServiceCalendarReplay(): never {
  replayResultUnavailable("service_calendar_replay_result_unavailable");
}

function calendarReceipt(value: unknown): ReplayedServiceCalendar {
  return parseReplayReceipt(
    replayedCalendarSchema,
    value,
    unavailableServiceCalendarReplay,
  );
}

function updateReceipt(value: unknown): ReplayedCalendarUpdate {
  return parseReplayReceipt(
    replayedCalendarUpdateSchema,
    value,
    unavailableServiceCalendarReplay,
  );
}

function importReceipt(value: unknown): ReplayedHolidayImport {
  return parseReplayReceipt(
    replayedCalendarHolidayImportSchema,
    value,
    unavailableServiceCalendarReplay,
  );
}

function presetReceipt(value: unknown): ReplayedHolidayPreset {
  return parseReplayReceipt(
    replayedHolidayPresetResultSchema,
    value,
    unavailableServiceCalendarReplay,
  );
}

function calendarRowMatches(
  row: NonNullable<Awaited<ReturnType<typeof getCalendar>>>,
  body: ReplayedServiceCalendar,
): boolean {
  return (
    row.id === body.id &&
    row.workspaceId === body.workspaceId &&
    row.key === body.key &&
    row.name === body.name &&
    row.timezone === body.timezone &&
    sameJson(row.windows, body.windows) &&
    sameJson(row.holidays, body.holidays) &&
    row.version === body.version &&
    timestampEqual(body.createdAt, row.createdAt) &&
    timestampEqual(body.updatedAt, row.updatedAt)
  );
}

async function requireLiveCalendar(
  body: ReplayedServiceCalendar,
  workspaceId: string,
) {
  if (body.workspaceId !== workspaceId) unavailableServiceCalendarReplay();
  const live = await getCalendar(body.id, workspaceId);
  if (!live)
    throw new HTTPException(404, { message: "Service calendar not found" });
  if (!calendarRowMatches(live, body)) unavailableServiceCalendarReplay();
  return live;
}

function assertedVersion(c: Context): number | undefined {
  const value = c.req.header("if-match");
  return value === undefined ? undefined : Number(value.slice(1, -1));
}

function versionMatches(
  body: ReplayedServiceCalendar,
  c: Context,
  incremented: boolean,
): boolean {
  const asserted = assertedVersion(c);
  if (asserted === undefined) return true;
  return body.version === asserted + (incremented ? 1 : 0);
}

export function createdCalendarReceiptMatches(
  input: z.infer<typeof createCalendarBody>,
  body: ReplayedServiceCalendar,
): boolean {
  return (
    body.workspaceId === input.workspaceId &&
    body.name === utf8StoredForm(input.name) &&
    body.key === resolveCatalogueKey(input.name, input.key) &&
    body.timezone === input.timezone &&
    sameJson(body.windows, utf8StoredJsonForm(input.windows)) &&
    sameJson(body.holidays, utf8StoredJsonForm(input.holidays)) &&
    body.version === 1
  );
}

export function updatedCalendarReceiptMatches(
  input: z.infer<typeof updateCalendarBody>,
  body: ReplayedCalendarUpdate,
  id: string,
): boolean {
  if (body.id !== id) return false;
  if (input.name !== undefined && body.name !== utf8StoredForm(input.name))
    return false;
  if (input.timezone !== undefined && body.timezone !== input.timezone)
    return false;
  if (
    input.windows !== undefined &&
    !sameJson(body.windows, utf8StoredJsonForm(input.windows))
  )
    return false;
  if (
    input.holidays !== undefined &&
    !sameJson(body.holidays, utf8StoredJsonForm(input.holidays))
  )
    return false;
  return true;
}

async function validateCreate(c: Context, value: unknown) {
  const input = await parseReplayBody(
    c,
    createCalendarBody,
    unavailableServiceCalendarReplay,
  );
  const body = calendarReceipt(value);
  if (!createdCalendarReceiptMatches(input, body))
    unavailableServiceCalendarReplay();
  await requireLiveCalendar(body, input.workspaceId);
}

async function validateUpdate(c: Context, value: unknown) {
  const input = await parseReplayBody(
    c,
    updateCalendarBody,
    unavailableServiceCalendarReplay,
  );
  const body = updateReceipt(value);
  if (
    !updatedCalendarReceiptMatches(input, body, c.req.param("id") ?? "") ||
    !versionMatches(body, c, true)
  )
    unavailableServiceCalendarReplay();
  await requireLiveCalendar(body, c.get("workspaceId") as string);
}

function importEvidenceMatches(input: {
  holidays: readonly Holiday[];
  importedCount: number;
  duplicateCount: number;
  affectedWorkItemCount: number;
  liveRow: NonNullable<Awaited<ReturnType<typeof getCalendar>>>;
}): boolean {
  const liveHolidays = calendarValue(input.liveRow).holidays;
  const liveIdentities = new Set(liveHolidays.map(holidayImportIdentity));
  const inputIdentities = input.holidays.map(holidayImportIdentity);
  const uniqueInputIdentities = new Set(inputIdentities);
  const inputCount = input.holidays.length;
  const intraInputDuplicates = inputCount - uniqueInputIdentities.size;
  return (
    inputIdentities.every((identity) => liveIdentities.has(identity)) &&
    input.importedCount + input.duplicateCount === inputCount &&
    input.duplicateCount >= intraInputDuplicates &&
    input.importedCount <= uniqueInputIdentities.size &&
    input.importedCount <= liveHolidays.length &&
    (input.importedCount > 0 || input.affectedWorkItemCount === 0)
  );
}

async function validateImport(c: Context, value: unknown) {
  const input = await parseReplayBody(
    c,
    importHolidayBody,
    unavailableServiceCalendarReplay,
  );
  let imported: ReturnType<typeof parseHolidayIcs>;
  try {
    imported = parseHolidayIcs(input.ics);
  } catch (error) {
    if (error instanceof HolidayImportError) unavailableServiceCalendarReplay();
    throw error;
  }
  const body = importReceipt(value);
  if (
    body.calendar.id !== (c.req.param("id") ?? "") ||
    body.calendar.workspaceId !== (c.get("workspaceId") as string) ||
    !versionMatches(body.calendar, c, body.importedCount > 0)
  )
    unavailableServiceCalendarReplay();
  const live = await requireLiveCalendar(
    body.calendar,
    c.get("workspaceId") as string,
  );
  if (
    !importEvidenceMatches({
      holidays: imported,
      importedCount: body.importedCount,
      duplicateCount: body.duplicateCount,
      affectedWorkItemCount: body.affectedWorkItemCount,
      liveRow: live,
    })
  )
    unavailableServiceCalendarReplay();
}

function presetProposalMatches(
  input: z.infer<typeof holidayPresetBody>,
  body: ReplayedHolidayPreset,
): boolean {
  const proposed = generateHolidayPreset(input.country, input.year);
  const preset = listHolidayPresets().find(
    (candidate) => candidate.country === input.country,
  );
  if (!proposed || !preset) return false;
  return (
    body.datasetVersion === HOLIDAY_PRESET_DATASET_VERSION &&
    body.country === input.country &&
    body.year === input.year &&
    body.notIncluded === preset.notIncluded &&
    body.applied === !input.preview &&
    body.holidays.length === proposed.length &&
    body.holidays.every(
      (holiday, index) =>
        holiday.date === proposed[index]?.date &&
        holiday.name === (proposed[index]?.name ?? ""),
    )
  );
}

function holidayCoverDate(holiday: Holiday, year: number): string | undefined {
  if ("date" in holiday) return holiday.date;
  if ("recurs" in holiday)
    return `${String(year).padStart(4, "0")}-${String(holiday.month).padStart(2, "0")}-${String(holiday.day).padStart(2, "0")}`;
  return undefined;
}

function presentHolidayDates(
  row: NonNullable<Awaited<ReturnType<typeof getCalendar>>>,
  year: number,
): Set<string> {
  const present = new Set<string>();
  for (const holiday of calendarValue(row).holidays) {
    const date = holidayCoverDate(holiday, year);
    if (date) present.add(date);
  }
  return present;
}

async function validatePreset(c: Context, value: unknown) {
  const input = await parseReplayBody(
    c,
    holidayPresetBody,
    unavailableServiceCalendarReplay,
  );
  const body = presetReceipt(value);
  if (!presetProposalMatches(input, body)) unavailableServiceCalendarReplay();
  const workspaceId = c.get("workspaceId") as string;
  const scoped = await getCalendar(c.req.param("id") ?? "", workspaceId);
  if (!scoped)
    throw new HTTPException(404, { message: "Service calendar not found" });
  const present = presentHolidayDates(scoped, input.year);
  if (input.preview) {
    const liveExistingCount = body.holidays.filter((holiday) =>
      present.has(holiday.date),
    ).length;
    if (
      body.calendar !== null ||
      body.importedCount !== 0 ||
      body.holidays.some(
        (holiday) => holiday.existing !== present.has(holiday.date),
      ) ||
      body.duplicateCount !== liveExistingCount ||
      body.affectedWorkItemCount !== 0
    )
      unavailableServiceCalendarReplay();
    return;
  }
  const proposed = generateHolidayPreset(input.country, input.year);
  if (
    body.calendar === null ||
    body.calendar.id !== (c.req.param("id") ?? "") ||
    body.calendar.workspaceId !== workspaceId ||
    proposed === null ||
    !versionMatches(body.calendar, c, body.importedCount > 0)
  )
    unavailableServiceCalendarReplay();
  const live = await requireLiveCalendar(body.calendar, workspaceId);
  if (
    proposed === null ||
    !importEvidenceMatches({
      holidays: proposed,
      importedCount: body.importedCount,
      duplicateCount: body.duplicateCount,
      affectedWorkItemCount: body.affectedWorkItemCount,
      liveRow: live,
    })
  )
    unavailableServiceCalendarReplay();
}

export const revalidateCreateServiceCalendarReplay = revalidateIdempotent200(
  unavailableServiceCalendarReplay,
  validateCreate,
);
export const revalidateUpdateServiceCalendarReplay = revalidateIdempotent200(
  unavailableServiceCalendarReplay,
  validateUpdate,
);
export const revalidateImportServiceCalendarHolidaysReplay =
  revalidateIdempotent200(unavailableServiceCalendarReplay, validateImport);
export const revalidateServiceCalendarHolidayPresetReplay =
  revalidateIdempotent200(unavailableServiceCalendarReplay, validatePreset);
