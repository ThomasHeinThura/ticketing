import { useParams } from "@tanstack/react-router";
import { useCallback, useRef } from "react";
import useGetWorkspaces from "@/hooks/queries/workspace/use-get-workspaces";
import { authClient } from "@/lib/auth-client";
import { getActiveOrganizationId } from "@/lib/session-active-organization-id";

// S3 (issue #6, retrofit plan §3): replaces authClient.useActiveOrganization()
// (a plugin read) with the native workspace list plus the session's own
// `activeOrganizationId` column -- a core better-auth field, not an
// organization-plugin one (apps/web/src/routes/_layout/_authenticated/
// dashboard/index.tsx already reads it this same way via
// authClient.getSession()).
//
// This still reacts correctly when the four organization.setActive() call
// sites fire (workspace-switcher.tsx, onboarding-flow.tsx,
// create-workspace-modal.tsx, accept.$inviteId.tsx), which stay on the
// plugin per S8a: better-auth's organization client plugin declares
// `/organization/set-active*` as an atomListener for `$sessionSignal`
// (node_modules/better-auth/dist/plugins/organization/client.mjs), which is
// exactly the signal authClient.useSession() is driven by. Verified against
// that source rather than assumed.
function useActiveWorkspace() {
  const { data: session, error } = authClient.useSession();
  // Once this caller has its workspace, only the list itself may re-render it: a failed background
  // refresh must not re-render every list row through this hook (G11). Tracked properties would
  // otherwise keep `error` subscribed after an unresolved first render.
  const resolved = useRef(false);
  const notifyOn = useCallback(
    (): Array<"data" | "error" | "isPending"> =>
      resolved.current ? ["data"] : ["data", "error", "isPending"],
    [],
  );
  const workspaceQuery = useGetWorkspaces(false, true, notifyOn);
  const workspaces = workspaceQuery.data;
  // Select the id itself: the router compares selections by identity, so a fresh object here
  // re-rendered every caller (each list row's permission check) on any navigation, a search
  // change included (G11 list-to-detail paint).
  const workspaceId = useParams({
    strict: false,
    select: (params) =>
      "workspaceId" in params && typeof params.workspaceId === "string"
        ? params.workspaceId
        : undefined,
  });

  const activeOrganizationId = getActiveOrganizationId(session);
  const targetId = workspaceId ?? activeOrganizationId ?? undefined;
  const workspace = targetId
    ? workspaces?.find((ws) => ws.id === targetId)
    : undefined;

  // Read the list's loading and error state only while the workspace is unresolved: once it is
  // found, a failed background refresh keeps the cached workspace and must not re-render every
  // list row through this hook (G11).
  resolved.current = Boolean(workspace);
  const workspacesError = workspace ? null : workspaceQuery.error;
  const isWorkspacesLoading = workspace ? false : workspaceQuery.isLoading;
  const combinedError = workspacesError ?? error ?? null;
  const isLoading =
    isWorkspacesLoading || (!!targetId && !workspace && !combinedError);

  return {
    data: workspace,
    error: combinedError,
    isLoading,
    isError: !!combinedError,
    refetch: workspaceQuery.refetch,
  };
}

export default useActiveWorkspace;
