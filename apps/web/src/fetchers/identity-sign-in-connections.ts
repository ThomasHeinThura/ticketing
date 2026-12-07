import { apiFetch } from "@taskdesk/libs";
import { getApiUrl } from "./get-api-url";

export type AgentSignInConnection = {
  id: string;
  displayName: string;
  kind: string;
};

/** Enabled staff SSO connections; the server returns only id, display name and kind. */
export async function getAgentSignInConnections(): Promise<
  AgentSignInConnection[]
> {
  const response = await apiFetch(getApiUrl("/identity/sign-in-connections"));
  if (!response.ok) throw new Error("Failed to load sign-in connections");
  const body = (await response.json()) as {
    connections: AgentSignInConnection[];
  };
  return body.connections;
}

export function agentSignInStartUrl(
  connectionId: string,
  options?: { invitationId?: string },
) {
  const query = options?.invitationId
    ? `?invitationId=${encodeURIComponent(options.invitationId)}`
    : "";
  return getApiUrl(
    `/auth/identity/${encodeURIComponent(connectionId)}/start${query}`,
  );
}
