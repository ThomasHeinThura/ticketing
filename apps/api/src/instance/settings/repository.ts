import { eq } from "drizzle-orm";
import type { Executor } from "../../database/executor";
import { executorOrDefault } from "../../database/executor";
import { instanceSettingTable, workspaceTable } from "../../database/schema";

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

/**
 * The current timezone, held until the transaction ends: a timezone change waits for it, so an
 * overdue decision cannot commit under a zone that has already been replaced. Take it before any
 * item lock, as the settings write does.
 */
export async function shareInstanceTimezone(
  executor: Executor,
): Promise<string> {
  const [row] = await executor
    .select({ timezone: instanceSettingTable.timezone })
    .from(instanceSettingTable)
    .where(eq(instanceSettingTable.id, "singleton"))
    .for("share");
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

/** Whether at least one workspace exists anywhere on the instance. */
export async function hasAnyWorkspace(executor?: Executor): Promise<boolean> {
  const [workspace] = await executorOrDefault(executor)
    .select({ id: workspaceTable.id })
    .from(workspaceTable)
    .limit(1);
  return Boolean(workspace);
}
