/**
 * Write pipeline for the personal project-list preference (#1476). Lazily imported on first
 * intent and after primary content, so the work-list entry graph never pays for it.
 *
 * Serialization and identity rules mirror the density preference's queue, scoped to one
 * `(userId, workspaceId)` entry:
 * - writes go one at a time, in intent order; superseded chain links collapse so only the
 *   newest snapshot is sent;
 * - a send happens only while a live surface still vouches for the exact person+workspace
 *   pair and while the browser session captured at intent time is still current;
 * - a write acknowledges with the server's projected value and revision, which become the
 *   base for the next queued write;
 * - 409/404/terminal 4xx clear the pending value and adopt the server state with a visible
 *   error; transient failures keep the unsent intent for the next successful load.
 */
import type { QueryClient } from "@tanstack/react-query";
import {
  getWorkspaceProjectListPreference,
  patchWorkspaceProjectListPreference,
} from "@/fetchers/user-settings/project-list-preference";
import { HttpError } from "@/lib/http-error";
import { profileSessionGuard } from "@/lib/profile-session-guard";
import { isTerminalWriteRejection } from "@/lib/user-preference-sync";
import { withdrawHistoryTargets } from "@/query-client/settings-history-key";
import {
  adoptProjectListServerState,
  dropProjectListCache,
  dropProjectListUnsent,
  getProjectListEntry,
  isProjectListPairActive,
  noteProjectListWriteAcknowledged,
  noteProjectListWriteRetrying,
  notifyProjectListEntry,
  persistProjectListEntryState,
  projectListPreferenceQueryKey,
  setProjectListEntryError,
} from "./project-list-preference-store";

class QuarantinedWrite extends Error {}

function statusOf(error: unknown): number | undefined {
  return error instanceof HttpError ? error.status : undefined;
}

function withdrawSelfPreferencesHistory(queryClient: QueryClient) {
  withdrawHistoryTargets(queryClient, [
    { kind: "self", audience: "staff", section: "preferences" },
  ]);
}

async function refetchAndAdopt(input: {
  userId: string;
  workspaceId: string;
  queryClient: QueryClient;
  generation: number;
}) {
  const { userId, workspaceId, queryClient, generation } = input;
  const entry = getProjectListEntry(userId, workspaceId);
  try {
    const fresh = await queryClient.fetchQuery({
      queryKey: projectListPreferenceQueryKey(userId, workspaceId),
      queryFn: () => getWorkspaceProjectListPreference(workspaceId),
      staleTime: 0,
    });
    // The person may have edited again, or the pair may have been unmounted, mid-refetch.
    if (generation !== entry.writeGeneration) return;
    if (!isProjectListPairActive(userId, workspaceId)) return;
    adoptProjectListServerState(
      userId,
      workspaceId,
      entry,
      fresh.value,
      fresh.revision,
    );
  } catch (error) {
    // A scoped 404 is observed scope denial: the user-attributed browser copy must not
    // survive it. Other failures keep the confirmed state; the next load retries.
    if (error instanceof HttpError && error.status === 404)
      dropProjectListCache(userId, workspaceId);
  }
}

export function enqueueProjectListWrite(input: {
  userId: string;
  workspaceId: string;
  queryClient: QueryClient;
  /** Captured synchronously at intent time; checked again immediately before PATCH. */
  sessionId: string | undefined;
  host: string;
  /** Invalidates the live project query on a stale-reference (404) rejection. */
  invalidateProjects?: () => void;
}) {
  const { userId, workspaceId, queryClient, sessionId, host } = input;
  const entry = getProjectListEntry(userId, workspaceId);
  const generation = ++entry.writeGeneration;

  const send = async () => {
    // This chain link started. Clear only the current intent's pending flag: a superseded
    // link must not clear the newer intent whose send is queued immediately behind it.
    if (generation === entry.writeGeneration) entry.writePending = false;
    // Send-time quarantine: never write one person's intent with another session, and never
    // fire an intent whose surface context (user or workspace) has been left.
    if (!isProjectListPairActive(userId, workspaceId))
      throw new QuarantinedWrite();
    // A superseded link collapses: the newest queued intent is a full snapshot composed on
    // top of every earlier one, so skipping straight to it preserves the final state.
    if (generation !== entry.writeGeneration) return "superseded" as const;
    const unsent = entry.unsentValue;
    if (unsent === undefined) return "superseded" as const;
    entry.writeInFlight = true;
    try {
      if (!sessionId || window.location.host !== host)
        throw new QuarantinedWrite();
      try {
        await profileSessionGuard(userId, sessionId)();
      } catch {
        throw new QuarantinedWrite();
      }
      const outcome = await patchWorkspaceProjectListPreference(
        workspaceId,
        unsent === null
          ? { value: null }
          : {
              value: unsent,
              ...(entry.revision ? { ifRevision: entry.revision } : {}),
            },
      );
      // Update a superseded acknowledgement inside the write chain itself, before the next
      // queued link can start. Otherwise that link could still send the pre-write revision
      // and turn its own ordering into a false 409 conflict.
      if (
        isProjectListPairActive(userId, workspaceId) &&
        generation !== entry.writeGeneration
      )
        noteProjectListWriteAcknowledged(
          userId,
          workspaceId,
          entry,
          outcome.value,
          outcome.revision,
        );
      return outcome;
    } finally {
      entry.writeInFlight = false;
    }
  };

  const result = entry.chain.then(send, send);
  entry.chain = result.catch(() => undefined);

  result.then(
    (outcome) => {
      if (outcome === "superseded" || outcome === undefined) return;
      // A response that settles after the surface/account context changed must not mutate
      // the old pair's entry, refresh its cache, or invalidate queries in the new context.
      if (!isProjectListPairActive(userId, workspaceId)) return;
      // A superseded acknowledgement was already folded into the confirmed base inside the
      // write chain before the next link started. Nothing further is visible here.
      if (generation !== entry.writeGeneration) return;
      adoptProjectListServerState(
        userId,
        workspaceId,
        entry,
        outcome.value,
        outcome.revision,
      );
      void queryClient.invalidateQueries({
        queryKey: projectListPreferenceQueryKey(userId, workspaceId),
      });
      withdrawSelfPreferencesHistory(queryClient);
    },
    (error: unknown) => {
      if (!isProjectListPairActive(userId, workspaceId)) return;
      if (error instanceof QuarantinedWrite) {
        persistProjectListEntryState(userId, workspaceId, entry);
        noteProjectListWriteRetrying(entry);
        notifyProjectListEntry(entry);
        return;
      }
      if (generation !== entry.writeGeneration) return;
      const status = statusOf(error);

      if (status === 409) {
        // Stale base revision: drop the pending value, adopt the server's.
        dropProjectListUnsent(userId, workspaceId, entry);
        setProjectListEntryError(entry, "conflict");
        void refetchAndAdopt({ userId, workspaceId, queryClient, generation });
        return;
      }
      if (status === 404) {
        // A reference went missing or access was revoked: no automatic replay of rejected
        // IDs. Refresh projects and preference; show the generic save error.
        dropProjectListUnsent(userId, workspaceId, entry);
        setProjectListEntryError(entry, "stale");
        input.invalidateProjects?.();
        void refetchAndAdopt({ userId, workspaceId, queryClient, generation });
        return;
      }
      if (status === 413 || status === 422 || isTerminalWriteRejection(error)) {
        // A permanent refusal: revert the optimistic value to the confirmed server state.
        // After a reload the confirmed state may not be loaded yet; read it before showing
        // an empty rollback.
        dropProjectListUnsent(userId, workspaceId, entry);
        setProjectListEntryError(entry, "refused");
        if (!entry.serverLoaded)
          void refetchAndAdopt({
            userId,
            workspaceId,
            queryClient,
            generation,
          });
        return;
      }
      // Transient (offline, 5xx, 401/408/429): keep the unsent intent and its dirty marker;
      // the next successful read pushes it again.
      persistProjectListEntryState(userId, workspaceId, entry);
      noteProjectListWriteRetrying(entry);
      notifyProjectListEntry(entry);
    },
  );
}
