import { apiFetch } from "@taskdesk/libs";
import { HttpError } from "@/lib/http-error";
import { getApiUrl } from "../get-api-url";

export type McpOAuthSettings = {
  enabled: boolean;
  allowedOrigins: string[];
  dcrAllowedHosts: string[];
  accessTtlSec: number;
  refreshIdleSec: number;
  absoluteSec: number;
  featureMcpEnabled: boolean;
  maxima: {
    accessTtlSec: number;
    refreshIdleSec: number;
    absoluteSec: number;
  };
};

export type McpOAuthSettingsPatch = Partial<
  Pick<
    McpOAuthSettings,
    | "enabled"
    | "allowedOrigins"
    | "dcrAllowedHosts"
    | "accessTtlSec"
    | "refreshIdleSec"
    | "absoluteSec"
  >
>;

export type McpOAuthGrant = {
  id: string;
  clientName: string;
  personName: string | null;
  personEmail: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  absoluteExpiresAt: string;
};

async function request(path: string, init?: RequestInit): Promise<Response> {
  const response = await apiFetch(getApiUrl(`instance/mcp/${path}`), {
    ...init,
    credentials: "include",
    cache: "no-store",
    headers: { "content-type": "application/json", ...init?.headers },
  });
  if (!response.ok)
    throw new HttpError(response.status, "MCP connectors request failed");
  return response;
}

const isNumber = (value: unknown) => typeof value === "number";

/** A body that is not the settings shape is a failed read, never a render-time crash. */
function parseSettings(body: unknown): McpOAuthSettings {
  const s = body as Partial<McpOAuthSettings> | null;
  if (
    !s ||
    typeof s.enabled !== "boolean" ||
    typeof s.featureMcpEnabled !== "boolean" ||
    !Array.isArray(s.allowedOrigins) ||
    !Array.isArray(s.dcrAllowedHosts) ||
    !isNumber(s.accessTtlSec) ||
    !isNumber(s.refreshIdleSec) ||
    !isNumber(s.absoluteSec) ||
    !s.maxima ||
    !isNumber(s.maxima.accessTtlSec) ||
    !isNumber(s.maxima.refreshIdleSec) ||
    !isNumber(s.maxima.absoluteSec)
  )
    throw new HttpError(502, "MCP connectors response was malformed");
  return s as McpOAuthSettings;
}

export async function getMcpOAuthSettings(): Promise<McpOAuthSettings> {
  return parseSettings(await (await request("oauth-settings")).json());
}

export async function patchMcpOAuthSettings(
  patch: McpOAuthSettingsPatch,
): Promise<McpOAuthSettings> {
  const response = await request("oauth-settings", {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
  return parseSettings(await response.json());
}

export async function listMcpOAuthGrants(): Promise<McpOAuthGrant[]> {
  const body = (await (await request("grants")).json()) as {
    grants?: McpOAuthGrant[];
  } | null;
  if (!Array.isArray(body?.grants))
    throw new HttpError(502, "MCP connectors response was malformed");
  return body.grants;
}

export async function revokeAllMcpOAuthGrants(): Promise<number> {
  const body = (await (
    await request("revoke-all", { method: "POST" })
  ).json()) as { revoked: number };
  return body.revoked;
}
