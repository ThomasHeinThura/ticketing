import { apiFetch } from "@taskdesk/libs";
import { HttpError } from "@/lib/http-error";
import { getApiUrl } from "../get-api-url";

export type McpOAuthSettings = {
  enabled: boolean;
  allowedOrigins: string[];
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

export async function getMcpOAuthSettings(): Promise<McpOAuthSettings> {
  return (await (await request("oauth-settings")).json()) as McpOAuthSettings;
}

export async function patchMcpOAuthSettings(
  patch: McpOAuthSettingsPatch,
): Promise<McpOAuthSettings> {
  const response = await request("oauth-settings", {
    method: "PATCH",
    body: JSON.stringify(patch),
  });
  return (await response.json()) as McpOAuthSettings;
}

export async function listMcpOAuthGrants(): Promise<McpOAuthGrant[]> {
  const body = (await (await request("grants")).json()) as {
    grants: McpOAuthGrant[];
  };
  return body.grants;
}

export async function revokeAllMcpOAuthGrants(): Promise<number> {
  const body = (await (
    await request("revoke-all", { method: "POST" })
  ).json()) as { revoked: number };
  return body.revoked;
}
