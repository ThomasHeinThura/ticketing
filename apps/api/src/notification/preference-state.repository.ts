import { and, eq, isNull } from "drizzle-orm";
import type { Executor } from "../database/executor";
import { executorOrDefault } from "../database/executor";
import { notificationPreferenceTable } from "../database/schema";
import type { PreferenceSelector } from "./preference-link";

/** Read the exact stored email preference row for one selector; absence means the default applies. */
export async function readExactEmailPreferenceState(
  personId: string,
  selector: PreferenceSelector,
  executor?: Executor,
): Promise<{ enabled: boolean; digest: "off" | "hourly" | "daily" } | null> {
  const rows = await executorOrDefault(executor)
    .select({
      enabled: notificationPreferenceTable.enabled,
      digest: notificationPreferenceTable.digest,
    })
    .from(notificationPreferenceTable)
    .where(
      and(
        eq(notificationPreferenceTable.personId, personId),
        eq(notificationPreferenceTable.eventKind, selector.eventKind),
        eq(notificationPreferenceTable.channel, selector.channel),
        eq(notificationPreferenceTable.scope, selector.scope),
        selector.scopeId === null
          ? isNull(notificationPreferenceTable.scopeId)
          : eq(notificationPreferenceTable.scopeId, selector.scopeId),
      ),
    )
    .limit(1);
  const row = rows[0];
  return row
    ? {
        enabled: row.enabled,
        digest: row.digest as "off" | "hourly" | "daily",
      }
    : null;
}
