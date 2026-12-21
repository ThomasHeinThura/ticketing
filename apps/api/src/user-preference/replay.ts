import type { Context } from "hono";
import db from "../database";
import {
  parseReplayReceipt,
  replayResultUnavailable,
  sameJson,
  utf8StoredJsonForm,
} from "../middleware/replay-200";
import { z } from "../openapi";
import { resolveRequestIdentity } from "../permissions/resolve-request-identity";
import {
  getWorkspaceProjectListRow,
  workspaceStaffMembershipExists,
} from "./repository";
import {
  projectListPreferenceIds,
  projectWorkspaceProjectListValue,
  reachableWorkspaceProjectIds,
  unavailableProjectListNamespace,
} from "./service";
import {
  PROJECT_LIST_NULL_REVISION,
  PROJECT_LIST_PREFERENCE_VALUE_SCHEMA,
  WORKSPACE_PROJECT_LIST_WRITE_SCHEMA,
} from "./whitelist";

const replayedProjectListSettings = z.strictObject({
  value: PROJECT_LIST_PREFERENCE_VALUE_SCHEMA.nullable(),
  revision: z.string(),
});

function unavailableProjectListReplay(): never {
  replayResultUnavailable("project_list_replay_result_unavailable");
}

/**
 * Read-only revalidation of a parked `PATCH /me/settings/workspaces/{workspaceId}/project-list`
 * replay (#1490). The write admitted the caller into a workspace staff membership and required
 * every submitted project to be live and reachable; a replay must re-prove both before the
 * parked response is served, and the receipt must still be exactly what the caller's current
 * stored row projects to. Clearing stays deliberately reach-free (ST-15): a clear replay is
 * valid while the caller's row is absent or already null, so a stale row can never get stuck
 * behind a revoked membership, but a row that exists with a live value makes the clear receipt
 * unprovable (409).
 */
export async function revalidatePatchWorkspaceProjectListReplay(
  c: Context,
  replay: unknown,
): Promise<void> {
  const unavailable: () => never = unavailableProjectListReplay;
  const paramWorkspaceId = c.req.param("workspaceId");
  const contextUserId = c.get("userId") as string | undefined;
  if (!paramWorkspaceId || !contextUserId) unavailable();
  const workspaceId = paramWorkspaceId;
  const userId = contextUserId;

  let rawBody: unknown;
  try {
    rawBody = await c.req.json();
  } catch {
    unavailable();
  }
  const body = WORKSPACE_PROJECT_LIST_WRITE_SCHEMA.safeParse(rawBody);
  if (!body.success) unavailable();
  const input = body.data;

  const session = c.get("session") as {
    impersonatedBy?: string | null;
  } | null;
  const identity = await resolveRequestIdentity({
    userId,
    apiKey: c.get("apiKey"),
    impersonatedBy: session?.impersonatedBy,
  });
  if (!identity) unavailable();

  const receipt = parseReplayReceipt(
    replayedProjectListSettings,
    replay,
    unavailable,
  );

  const row = await getWorkspaceProjectListRow(
    db,
    identity.personId,
    workspaceId,
  );
  const storedValue = row
    ? PROJECT_LIST_PREFERENCE_VALUE_SCHEMA.safeParse(row.value)
    : undefined;
  const storedIds = storedValue?.success
    ? projectListPreferenceIds(storedValue.data)
    : [];

  if (input.value === null) {
    // Clear-after-revocation: the receipt must be the canonical empty state and the caller's
    // row must still be absent or unparseable-as-null. A live non-null row means the clear's
    // effect no longer matches the stored state, so the replay is unprovable.
    if (
      receipt.value !== null ||
      receipt.revision !== PROJECT_LIST_NULL_REVISION
    )
      unavailable();
    if (storedValue?.success) unavailable();
    return;
  }

  if (!(await workspaceStaffMembershipExists(db, identity, workspaceId))) {
    throw unavailableProjectListNamespace();
  }

  const submittedIds = projectListPreferenceIds(input.value);
  const reachable = await reachableWorkspaceProjectIds(
    identity,
    workspaceId,
    [...new Set([...submittedIds, ...storedIds])],
    db,
  );
  if (submittedIds.some((id) => !reachable.has(id))) {
    throw unavailableProjectListNamespace();
  }

  // The write echoed the submitted value verbatim, so the replayed request must carry that
  // same value; PostgreSQL text comparison happens in the stored UTF-8 form.
  if (!sameJson(utf8StoredJsonForm(input.value), receipt.value)) unavailable();

  const projected = row
    ? projectWorkspaceProjectListValue(row.value, reachable)
    : { value: null, revision: PROJECT_LIST_NULL_REVISION };
  if (
    projected.revision !== receipt.revision ||
    !sameJson(utf8StoredJsonForm(projected.value), receipt.value)
  )
    unavailable();
}
