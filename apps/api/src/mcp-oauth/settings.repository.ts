import { eq } from "drizzle-orm";
import db from "../database";
import type { Executor } from "../database/executor";
import { instanceSettingTable } from "../database/schema";

export type McpOAuthSettingsRow = {
  enabled: boolean;
  allowedOrigins: string[];
  accessTtlSec: number;
  refreshIdleSec: number;
  absoluteSec: number;
};

const settingsColumns = () => ({
  enabled: instanceSettingTable.mcpRemoteEnabled,
  allowedOrigins: instanceSettingTable.mcpOauthAllowedOrigins,
  accessTtlSec: instanceSettingTable.mcpOauthAccessTtlSec,
  refreshIdleSec: instanceSettingTable.mcpOauthRefreshIdleSec,
  absoluteSec: instanceSettingTable.mcpOauthAbsoluteSec,
});

/**
 * Reads the singleton row under a row lock inside the caller's transaction. Token issuance
 * takes "share", the kill switch takes "update", so one of them always waits for the other.
 */
export async function lockMcpOAuthSettingsRow(
  executor: Executor,
  mode: "share" | "update",
): Promise<McpOAuthSettingsRow | undefined> {
  const [row] = await executor
    .select(settingsColumns())
    .from(instanceSettingTable)
    .where(eq(instanceSettingTable.id, "singleton"))
    .for(mode)
    .limit(1);
  return row;
}

export async function readMcpOAuthSettingsRow(): Promise<
  McpOAuthSettingsRow | undefined
> {
  const [row] = await db
    .select({
      enabled: instanceSettingTable.mcpRemoteEnabled,
      allowedOrigins: instanceSettingTable.mcpOauthAllowedOrigins,
      accessTtlSec: instanceSettingTable.mcpOauthAccessTtlSec,
      refreshIdleSec: instanceSettingTable.mcpOauthRefreshIdleSec,
      absoluteSec: instanceSettingTable.mcpOauthAbsoluteSec,
    })
    .from(instanceSettingTable)
    .where(eq(instanceSettingTable.id, "singleton"))
    .limit(1);
  return row;
}

export type McpOAuthSettingsPatch = Partial<McpOAuthSettingsRow>;

/** Updates the singleton settings row; the caller has validated every value. */
export async function updateMcpOAuthSettingsRow(
  executor: Executor,
  patch: McpOAuthSettingsPatch,
): Promise<void> {
  await executor
    .update(instanceSettingTable)
    .set({
      ...(patch.enabled === undefined
        ? {}
        : { mcpRemoteEnabled: patch.enabled }),
      ...(patch.allowedOrigins === undefined
        ? {}
        : { mcpOauthAllowedOrigins: patch.allowedOrigins }),
      ...(patch.accessTtlSec === undefined
        ? {}
        : { mcpOauthAccessTtlSec: patch.accessTtlSec }),
      ...(patch.refreshIdleSec === undefined
        ? {}
        : { mcpOauthRefreshIdleSec: patch.refreshIdleSec }),
      ...(patch.absoluteSec === undefined
        ? {}
        : { mcpOauthAbsoluteSec: patch.absoluteSec }),
    })
    .where(eq(instanceSettingTable.id, "singleton"));
}
