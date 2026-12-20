import { type ServiceCalendar, validateCalendar } from "@taskdesk/domain";
import { HTTPException } from "hono/http-exception";
import { calendarDataSchema } from "./schema";

/** Parse and validate persisted calendar content with the same contract the write path uses. */
export function calendarValue(value: {
  timezone: string;
  windows: unknown;
  holidays: unknown;
}): ServiceCalendar {
  const parsed = calendarDataSchema.parse(value);
  const calendar = {
    timezone: parsed.timezone,
    windows: parsed.windows,
    holidays: parsed.holidays,
  } as ServiceCalendar;
  const result = validateCalendar(calendar);
  if (!result.valid)
    throw new HTTPException(400, { message: result.errors.join("; ") });
  return calendar;
}
