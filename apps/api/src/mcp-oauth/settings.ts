import { mcpFeatureEnabled } from "../utils/mcp-feature-enabled";
import { MCP_OAUTH_DEFAULTS } from "./config";
import { readMcpOAuthSettingsRow } from "./settings.repository";

export type McpOAuthSettings = {
  enabled: boolean;
  allowedOrigins: string[];
  accessTtlSec: number;
  refreshIdleSec: number;
  absoluteSec: number;
};

/** An owner may lower a cap, never raise it: a stored value above the default is clamped. */
function clampCap(stored: number, max: number): number {
  return Number.isFinite(stored) && stored >= 1
    ? Math.min(Math.floor(stored), max)
    : max;
}

/** Fails closed: an unreadable setting is "off" with the default caps. */
export async function getMcpOAuthSettings(): Promise<McpOAuthSettings> {
  try {
    const row = await readMcpOAuthSettingsRow();
    if (!row) throw new Error("instance settings unavailable");
    return {
      enabled: row.enabled === true,
      allowedOrigins: row.allowedOrigins ?? [],
      accessTtlSec: clampCap(row.accessTtlSec, MCP_OAUTH_DEFAULTS.accessTtlSec),
      refreshIdleSec: clampCap(
        row.refreshIdleSec,
        MCP_OAUTH_DEFAULTS.refreshIdleSec,
      ),
      absoluteSec: clampCap(row.absoluteSec, MCP_OAUTH_DEFAULTS.absoluteSec),
    };
  } catch {
    return { enabled: false, allowedOrigins: [], ...MCP_OAUTH_DEFAULTS };
  }
}

/** Remote MCP is served only when `feature.mcp` and the remote setting are both on. */
export async function mcpOAuthAvailable(): Promise<boolean> {
  return (await getMcpOAuthSettings()).enabled && (await mcpFeatureEnabled());
}
