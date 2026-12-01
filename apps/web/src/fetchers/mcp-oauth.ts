import { apiFetch } from "@taskdesk/libs";
import { getApiUrl } from "@/fetchers/get-api-url";
import {
  HttpError,
  httpErrorFromResponse,
  readErrorDetail,
} from "@/lib/http-error";

/** `X-TaskDesk-Step-Up-Token`: the one-use proof a write consent spends. */
const STEP_UP_HEADER = "X-TaskDesk-Step-Up-Token";

export type McpConsent = {
  clientId: string;
  clientName: string;
  redirectHost: string;
  signedInAs: { name: string; email: string };
  offeredCapabilities: string[];
  defaultCapabilities: string[];
  writeRequiresStepUp: boolean;
};

export type ConnectedApp = {
  id: string;
  clientName: string;
  capabilities: string[];
  lastUsedAt: string | null;
  createdAt: string;
};

async function ensureOk(response: Response, message: string) {
  if (response.ok) return;
  if (response.status >= 500)
    throw await httpErrorFromResponse(response, message);
  const detail =
    response.status === 400 || response.status === 403
      ? await readErrorDetail(response, message)
      : message;
  throw new HttpError(response.status, detail);
}

export async function getMcpConsent(requestId: string): Promise<McpConsent> {
  const response = await apiFetch(
    getApiUrl(`/oauth/consent/${encodeURIComponent(requestId)}`),
    { credentials: "include", cache: "no-store" },
  );
  await ensureOk(response, "Unable to load the connection request");
  return (await response.json()) as McpConsent;
}

/** Approve (a write set sends its step-up proof) or deny; resolves to where the browser goes next. */
export async function decideMcpConsent(
  requestId: string,
  input: { decision: "approve" | "deny"; capabilities: string[] },
  stepUpToken?: string,
): Promise<string> {
  const response = await apiFetch(
    getApiUrl(`/oauth/consent/${encodeURIComponent(requestId)}`),
    {
      method: "POST",
      credentials: "include",
      headers: {
        "Content-Type": "application/json",
        ...(stepUpToken ? { [STEP_UP_HEADER]: stepUpToken } : {}),
      },
      body: JSON.stringify(input),
    },
  );
  await ensureOk(response, "Unable to complete the connection request");
  return ((await response.json()) as { redirectTo: string }).redirectTo;
}

export async function getConnectedApps(): Promise<ConnectedApp[]> {
  const response = await apiFetch(getApiUrl("/me/connected-apps"), {
    credentials: "include",
    cache: "no-store",
  });
  await ensureOk(response, "Unable to load connected apps");
  return ((await response.json()) as { connectedApps: ConnectedApp[] })
    .connectedApps;
}

export async function revokeConnectedApp(id: string): Promise<void> {
  const response = await apiFetch(
    getApiUrl(`/me/connected-apps/${encodeURIComponent(id)}/revoke`),
    { method: "POST", credentials: "include" },
  );
  await ensureOk(response, "Failed to revoke the connected app");
}
