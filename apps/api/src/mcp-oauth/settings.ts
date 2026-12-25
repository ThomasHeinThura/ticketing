import type { Executor } from "../database/executor";
import { mcpFeatureEnabled } from "../utils/mcp-feature-enabled";
import { MCP_OAUTH_DEFAULTS } from "./config";
import { DEFAULT_DCR_ALLOWED_HOSTS } from "./redirect-uri";
import {
  lockMcpOAuthSettingsRow,
  type McpOAuthSettingsRow,
  readMcpOAuthSettingsRow,
} from "./settings.repository";

export type McpOAuthSettings = {
  enabled: boolean;
  allowedOrigins: string[];
  dcrAllowedHosts: string[];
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

function toSettings(row: McpOAuthSettingsRow): McpOAuthSettings {
  return {
    enabled: row.enabled === true,
    allowedOrigins: row.allowedOrigins ?? [],
    dcrAllowedHosts: row.dcrAllowedHosts ?? [...DEFAULT_DCR_ALLOWED_HOSTS],
    accessTtlSec: clampCap(row.accessTtlSec, MCP_OAUTH_DEFAULTS.accessTtlSec),
    refreshIdleSec: clampCap(
      row.refreshIdleSec,
      MCP_OAUTH_DEFAULTS.refreshIdleSec,
    ),
    absoluteSec: clampCap(row.absoluteSec, MCP_OAUTH_DEFAULTS.absoluteSec),
  };
}

/** Throws when the row cannot be read; admin routes use it so defaults are never shown as real. */
export async function readMcpOAuthSettings(
  executor?: Executor,
): Promise<McpOAuthSettings> {
  const row = await readMcpOAuthSettingsRow(executor);
  if (!row) throw new Error("instance settings unavailable");
  return toSettings(row);
}

/** Fails closed: an unreadable setting is "off" with the default caps. */
export async function getMcpOAuthSettings(): Promise<McpOAuthSettings> {
  try {
    return await readMcpOAuthSettings();
  } catch {
    return {
      enabled: false,
      allowedOrigins: [],
      dcrAllowedHosts: [],
      ...MCP_OAUTH_DEFAULTS,
    };
  }
}

/**
 * Same settings, read under a row lock in the caller's transaction. A missing row reads as
 * off; a database error propagates and rolls the transaction back (also fails closed).
 */
export async function lockMcpOAuthSettings(
  tx: Executor,
  mode: "share" | "update",
): Promise<McpOAuthSettings> {
  const row = await lockMcpOAuthSettingsRow(tx, mode);
  return row
    ? toSettings(row)
    : {
        enabled: false,
        allowedOrigins: [],
        dcrAllowedHosts: [],
        ...MCP_OAUTH_DEFAULTS,
      };
}

/** Remote MCP is served only when `feature.mcp` and the remote setting are both on. */
export async function mcpOAuthAvailable(): Promise<boolean> {
  return (await getMcpOAuthSettings()).enabled && (await mcpFeatureEnabled());
}
