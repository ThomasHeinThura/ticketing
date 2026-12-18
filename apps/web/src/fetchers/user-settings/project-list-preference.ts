import { client } from "@taskdesk/libs";
import { HttpError } from "@/lib/http-error";
import { SettingsSyncUnauthorizedError } from "./user-settings";

/**
 * Scoped personal project-list preference (settings-hierarchy.md ST-12..ST-17, issue #1476):
 * `GET/PATCH /api/me/settings/workspaces/{workspaceId}/project-list`. Browser session only —
 * the API answers 403 for API/MCP keys and impersonation, and one generic 404 for an
 * unreachable workspace or reference.
 */
const scoped = client.me.settings.workspaces[":workspaceId"]["project-list"];

export type WorkspaceProjectListPreferenceResponse = {
  /** The projected value, or null when no row exists. Shape is validated by the controller. */
  value: unknown;
  /** Base64url SHA-256 revision of the canonical projected value, including the empty state. */
  revision: string;
};

export type WorkspaceProjectListPreferenceWrite =
  | { value: unknown; ifRevision?: string }
  | { value: null; ifRevision?: string };

function parseResponse(body: unknown): WorkspaceProjectListPreferenceResponse {
  const candidate =
    typeof body === "object" && body !== null
      ? (body as { value?: unknown; revision?: unknown })
      : undefined;
  if (!candidate || typeof candidate.revision !== "string") {
    throw new HttpError(502, "Unexpected project-list settings response");
  }
  return { value: candidate.value ?? null, revision: candidate.revision };
}

export async function getWorkspaceProjectListPreference(
  workspaceId: string,
): Promise<WorkspaceProjectListPreferenceResponse> {
  const response = await scoped.$get({ param: { workspaceId } });
  // The typed client narrows `status` to the documented 200; widen it to see a 401.
  const status: number = response.status;
  // A background sync 401 must never trigger the global sign-in redirect (see user-settings.ts).
  if (status === 401) throw new SettingsSyncUnauthorizedError();
  if (!response.ok) {
    throw new HttpError(response.status, "Unable to load project list order");
  }
  return parseResponse(await response.json());
}

export async function patchWorkspaceProjectListPreference(
  workspaceId: string,
  body: WorkspaceProjectListPreferenceWrite,
): Promise<WorkspaceProjectListPreferenceResponse> {
  const response = await scoped.$patch({
    param: { workspaceId },
    json: body,
  });
  const status: number = response.status;
  // Queued background retries must not tear down the shell on a transiently invalid session.
  if (status === 401) throw new SettingsSyncUnauthorizedError();
  if (!response.ok) {
    throw new HttpError(response.status, "Unable to save project list order");
  }
  return parseResponse(await response.json());
}
