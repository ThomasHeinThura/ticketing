import { eq } from "drizzle-orm";
import db from "../database";
import { instanceSettingTable } from "../database/schema";

export type McpOAuthSettingsRow = {
  enabled: boolean;
  allowedOrigins: string[];
  accessTtlSec: number;
  refreshIdleSec: number;
  absoluteSec: number;
};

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
