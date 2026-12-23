import { eq } from "drizzle-orm";
import type { Executor } from "../../database/executor";
import { executorOrDefault } from "../../database/executor";
import { instanceSettingTable } from "../../database/schema";

/** The configured instance IANA timezone, falling back to UTC when the singleton is absent. */
export async function findInstanceTimezone(
  executor?: Executor,
): Promise<string> {
  const [row] = await executorOrDefault(executor)
    .select({ timezone: instanceSettingTable.timezone })
    .from(instanceSettingTable)
    .where(eq(instanceSettingTable.id, "singleton"))
    .limit(1);
  return row?.timezone ?? "UTC";
}

/** Reads the current timezone while serializing a settings write on the singleton row. */
export async function lockInstanceTimezone(
  executor: Executor,
): Promise<string | undefined> {
  const [row] = await executor
    .select({ timezone: instanceSettingTable.timezone })
    .from(instanceSettingTable)
    .where(eq(instanceSettingTable.id, "singleton"))
    .for("update");
  return row?.timezone;
}
