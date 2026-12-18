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
  dropProjectListUnsent,
  getProjectListEntry,
  hasProjectListLiveMismatch,
  isProjectListPairActive,
  noteProjectListScopeDenied,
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

function isWriteContextCurrent(
  userId: string,
  workspaceId: string,
  host: string,
) {
  return (
    window.location.host === host &&
    isProjectListPairActive(userId, workspaceId)
  );
}

async function refetchAndAdopt(input: {
  userId: string;
  workspaceId: string;
  queryClient: QueryClient;
  generation: number;
  host: string;
  scopeEpoch: number;
}) {
  const { userId, workspaceId, queryClient, generation, host, scopeEpoch } =
    input;
  const entry = getProjectListEntry(userId, workspaceId);
  try {
    const fresh = await queryClient.fetchQuery({
      queryKey: projectListPreferenceQueryKey(userId, workspaceId),
      queryFn: () => getWorkspaceProjectListPreference(workspaceId),
      staleTime: 0,
    });
    // The person may have edited again, or the pair/host may have changed mid-refetch.
    if (generation !== entry.writeGeneration) return;
    if (scopeEpoch !== entry.scopeEpoch) return;
    if (!isWriteContextCurrent(userId, workspaceId, host)) return;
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
    if (
      error instanceof HttpError &&
      error.status === 404 &&
      generation === entry.writeGeneration &&
      scopeEpoch === entry.scopeEpoch &&
      isWriteContextCurrent(userId, workspaceId, host)
    )
      noteProjectListScopeDenied(userId, workspaceId, entry);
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
  const scopeEpoch = entry.scopeEpoch;
  const queryKey = projectListPreferenceQueryKey(userId, workspaceId);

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
    if (scopeEpoch !== entry.scopeEpoch) return "superseded" as const;
    const unsent = entry.unsentValue;
    if (unsent === undefined) return "superseded" as const;
    entry.writeInFlight = true;
    try {
      if (!sessionId || !isWriteContextCurrent(userId, workspaceId, host))
        throw new QuarantinedWrite();
      // Every non-null replacement needs a confirmed server revision. Explicit resets
      // stay immediate and unconditional; other writes wait for a scoped GET base.
      const unconfirmedWrite = () =>
        entry.unsentValue !== null &&
        entry.unsentValue !== undefined &&
        (!entry.serverLoaded ||
          !entry.revision ||
          hasProjectListLiveMismatch(entry));
      if (unconfirmedWrite()) return "held" as const;
      if (scopeEpoch !== entry.scopeEpoch) return "superseded" as const;
      try {
        await profileSessionGuard(userId, sessionId)();
      } catch {
        throw new QuarantinedWrite();
      }
      // The asynchronous session check is a suspension point: workspace, host and write
      // generation are all re-validated before the network write becomes possible.
      if (!isWriteContextCurrent(userId, workspaceId, host))
        throw new QuarantinedWrite();
      if (generation !== entry.writeGeneration) return "superseded" as const;
      if (scopeEpoch !== entry.scopeEpoch) return "superseded" as const;
      const sendValue = entry.unsentValue;
      if (sendValue === undefined) return "superseded" as const;
      if (unconfirmedWrite()) return "held" as const;
      const outcome = await patchWorkspaceProjectListPreference(
        workspaceId,
        sendValue === null
          ? { value: null }
          : {
              value: sendValue,
              ...(entry.revision ? { ifRevision: entry.revision } : {}),
            },
      );
      // Update a superseded acknowledgement inside the write chain itself, before the next
      // queued link can start. Otherwise that link could still send the pre-write revision
      // and turn its own ordering into a false 409 conflict.
      if (
        scopeEpoch === entry.scopeEpoch &&
        isWriteContextCurrent(userId, workspaceId, host) &&
        generation !== entry.writeGeneration
      ) {
        entry.ackEpoch += 1;
        void queryClient.cancelQueries({ queryKey });
        noteProjectListWriteAcknowledged(
          userId,
          workspaceId,
          entry,
          outcome.value,
          outcome.revision,
        );
      }
      return outcome;
    } finally {
      entry.writeInFlight = false;
    }
  };

  const result = entry.chain.then(send, send);
  entry.chain = result.catch(() => undefined);

  result.then(
    (outcome) => {
      if (scopeEpoch !== entry.scopeEpoch) return;
      if (outcome === "held") {
        if (!entry.serverLoaded || !entry.revision) {
          void queryClient.invalidateQueries({ queryKey });
        } else if (
          hasProjectListLiveMismatch(entry) &&
          !entry.mismatchSyncRequested
        ) {
          entry.mismatchSyncRequested = true;
          input.invalidateProjects?.();
          void queryClient.invalidateQueries({ queryKey });
        }
        return;
      }
      if (outcome === "superseded" || outcome === undefined) return;
      // A response that settles after the surface/account context changed must not mutate
      // the old pair's entry, refresh its cache, or invalidate queries in the new context.
      if (!isWriteContextCurrent(userId, workspaceId, host)) return;
      // Every committed write withdraws its History target while this exact context is
      // current, even when a newer local write is already queued behind it.
      withdrawSelfPreferencesHistory(queryClient);
      // A superseded acknowledgement was already folded into the confirmed base inside the
      // write chain before the next link started. Nothing further is visible here.
      if (generation !== entry.writeGeneration) return;
      entry.ackEpoch += 1;
      adoptProjectListServerState(
        userId,
        workspaceId,
        entry,
        outcome.value,
        outcome.revision,
        false,
      );
      entry.reconciledData = outcome;
      void queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData(queryKey, outcome);
    },
    (error: unknown) => {
      if (scopeEpoch !== entry.scopeEpoch) return;
      if (!isWriteContextCurrent(userId, workspaceId, host)) return;
      if (generation !== entry.writeGeneration) return;
      if (error instanceof QuarantinedWrite) {
        persistProjectListEntryState(userId, workspaceId, entry);
        noteProjectListWriteRetrying(entry);
        notifyProjectListEntry(entry);
        return;
      }
      const status = statusOf(error);

      if (status === 409) {
        // Stale base revision: drop the pending value, adopt the server's.
        dropProjectListUnsent(userId, workspaceId, entry);
        setProjectListEntryError(entry, "conflict");
        void refetchAndAdopt({
          userId,
          workspaceId,
          queryClient,
          generation,
          host,
          scopeEpoch,
        });
        return;
      }
      if (status === 404) {
        // A reference went missing or access was revoked: no automatic replay of rejected
        // IDs. Refresh projects and preference; show the generic save error.
        dropProjectListUnsent(userId, workspaceId, entry);
        setProjectListEntryError(entry, "stale");
        input.invalidateProjects?.();
        void refetchAndAdopt({
          userId,
          workspaceId,
          queryClient,
          generation,
          host,
          scopeEpoch,
        });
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
            host,
            scopeEpoch,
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
