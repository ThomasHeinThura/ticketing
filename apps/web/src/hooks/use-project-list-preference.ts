/**
 * Shared per-person, per-workspace controller for the personal project list (#1476).
 * Both the sidebar (`NavProjects`) and the projects page use this one hook: they share the
 * scoped TanStack query, the optimistic entry state and the write pipeline, so a pin or move
 * in one surface is visible in the other in the same frame.
 *
 * Render-path cost stays small: the entry seeds synchronously from the bounded user-attributed
 * browser copy, the scoped read is deferred until after primary content, and the write
 * pipeline (`project-list-preference-driver.ts`) is only imported on first intent or once the
 * first read lands.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
} from "react";
import { useTranslation } from "react-i18next";
import {
  createDefaultProjectListPreference,
  normalizeProjectListPreference,
  PROJECT_LIST_PREFERENCE_MAX_IDS,
  type ProjectListPreferenceValue,
} from "@/components/project-list/project-list-order";
import {
  adoptProjectListServerState,
  applyProjectListIntent,
  getProjectListEntry,
  hasProjectListLiveMismatch,
  isProjectListPairActive,
  noteProjectListPairMounted,
  noteProjectListScopeDenied,
  notifyProjectListEntry,
  type ProjectListEntry,
  type ProjectListPreferenceError,
  persistProjectListEntryState,
  projectedProjectListPreference,
  projectListPreferenceQueryKey,
  subscribeProjectListEntry,
  trimProjectListEntryToProjects,
} from "@/components/project-list/project-list-preference-store";
import useAuth from "@/components/providers/auth-provider/hooks/use-auth";
import { getWorkspaceProjectListPreference } from "@/fetchers/user-settings/project-list-preference";
import { afterPrimaryContent } from "@/lib/after-primary-content";
import { authClient } from "@/lib/auth-client";
import { HttpError } from "@/lib/http-error";
import { areAllNamespacesLoaded, whenAllNamespacesLoaded } from "@/lib/i18n";
import { toast } from "@/lib/toast";

type Driver =
  typeof import("@/components/project-list/project-list-preference-driver");

let driverPromise: Promise<Driver> | undefined;
/** The write/reconcile pipeline is a lazy chunk; one cached promise for every surface. */
export function loadProjectListPreferenceDriver(): Promise<Driver> {
  if (!driverPromise) {
    driverPromise = import(
      "@/components/project-list/project-list-preference-driver"
    ).catch((error: unknown) => {
      // A stale hashed chunk after a deploy must not break the shell: the optimistic value
      // stays visible and dirty, and the next load retries.
      driverPromise = undefined;
      throw error;
    });
  }
  return driverPromise;
}

function sameIdList(left: readonly string[], right: readonly string[]) {
  return (
    left.length === right.length &&
    left.every((id, index) => id === right[index])
  );
}

function sameProjectListValue(
  left: ProjectListPreferenceValue,
  right: ProjectListPreferenceValue,
) {
  return (
    left.sort === right.sort &&
    left.kind === right.kind &&
    sameIdList(left.pinnedIds, right.pinnedIds) &&
    sameIdList(left.order, right.order)
  );
}

const toastedErrors = new WeakMap<ProjectListEntry, number>();
const toastedSyncNotices = new WeakMap<ProjectListEntry, number>();
const responseAckEpochs = new WeakMap<object, number>();

function runAfterNamespacesLoaded(language: string, run: () => void) {
  if (areAllNamespacesLoaded(language)) {
    run();
    return;
  }
  void whenAllNamespacesLoaded().then(
    () => {
      if (!areAllNamespacesLoaded(language)) return;
      run();
    },
    () => {},
  );
}

function useProjectListErrorToasts(
  entry: ProjectListEntry | undefined,
  active: boolean,
) {
  const { t, i18n } = useTranslation();
  const error = active ? entry?.error : undefined;
  const syncNotice = active ? entry?.syncNotice : undefined;
  useEffect(() => {
    if (!entry || !error) return undefined;
    let cancelled = false;
    runAfterNamespacesLoaded(i18n.language, () => {
      if (cancelled || !active || entry.error?.id !== error.id) return;
      if (toastedErrors.get(entry) === error.id) return;
      toastedErrors.set(entry, error.id);
      if (error.kind === "conflict") {
        toast.warning(t("workspace:projects.saveConflict"));
      } else if (error.kind === "too_large") {
        toast.error(t("workspace:projects.saveTooLarge"));
      } else {
        toast.error(t("workspace:projects.saveFailed"));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [active, entry, error, t, i18n.language]);
  useEffect(() => {
    if (!entry || !syncNotice) return undefined;
    let cancelled = false;
    runAfterNamespacesLoaded(i18n.language, () => {
      if (cancelled || !active || entry.syncNotice?.id !== syncNotice.id)
        return;
      if (toastedSyncNotices.get(entry) === syncNotice.id) return;
      toastedSyncNotices.set(entry, syncNotice.id);
      toast.info(t("workspace:projects.savePending"));
    });
    return () => {
      cancelled = true;
    };
  }, [active, entry, syncNotice, t, i18n.language]);
}

export type ProjectListPreferenceController = {
  /** The optimistic value both surfaces render. */
  value: ProjectListPreferenceValue;
  /** The last server-confirmed revision. */
  revision: string | undefined;
  /** True once confirmed server state is loaded (or there is nothing to load). */
  settled: boolean;
  /** A local intent has not been acknowledged yet. */
  unsent: boolean;
  /** Incremented by an explicit reset in either mounted surface. */
  resetGeneration: number;
  error: ProjectListPreferenceError | undefined;
  /**
   * Saves a full replacement value optimistically. Returns false without applying anything
   * when the value would exceed the reference bound — the caller surfaces the refusal and
   * the current order stays in place.
   */
  save: (
    next: ProjectListPreferenceValue,
    liveProjectIds?: Iterable<string>,
  ) => boolean;
  /** Clears the resource (`{value: null}`): default custom order, all kinds, no pins. */
  reset: () => boolean;
  /** Trims disappeared live-project references without enqueueing a replacement write. */
  trimToProjects: (projectIds: Iterable<string>) => void;
};

export function useProjectListPreference(
  workspaceId: string | undefined,
): ProjectListPreferenceController {
  const { user } = useAuth();
  const { data: session } = authClient.useSession();
  const userId = user?.id;
  const sessionId = session?.session?.id;
  const queryClient = useQueryClient();
  const active = Boolean(userId && workspaceId);
  const pairUserId = active ? (userId as string) : undefined;
  const pairWorkspaceId = active ? (workspaceId as string) : undefined;

  // Mount vouching: a queued write may only fire while at least one surface still renders
  // this exact person+workspace pair. Sign-out and workspace switches unmount every vouching
  // surface, which quarantines (not sends) anything still in the queue.
  useLayoutEffect(() => {
    if (!pairUserId || !pairWorkspaceId) return;
    return noteProjectListPairMounted(pairUserId, pairWorkspaceId);
  }, [pairUserId, pairWorkspaceId]);

  // The scoped read never competes with first paint: the browser copy already supplies the
  // arrangement, so the GET waits for primary content and idle.
  const [readReady, setReadReady] = useState(false);
  useEffect(() => {
    let cancelled = false;
    let frame: number | undefined;
    let fallbackFrame: ReturnType<typeof setTimeout> | undefined;
    const abort = new AbortController();
    void afterPrimaryContent({ signal: abort.signal }).then(
      () => {
        if (cancelled) return;
        const nextFrame = new Promise<void>((resolve) => {
          if (typeof requestAnimationFrame === "function") {
            frame = requestAnimationFrame(() => resolve());
          } else {
            fallbackFrame = setTimeout(resolve, 0);
          }
        });
        void nextFrame.then(() => {
          if (!cancelled) setReadReady(true);
        });
      },
      () => {},
    );
    return () => {
      cancelled = true;
      abort.abort();
      if (frame !== undefined) cancelAnimationFrame(frame);
      if (fallbackFrame !== undefined) clearTimeout(fallbackFrame);
    };
  }, []);

  const query = useQuery({
    queryKey: projectListPreferenceQueryKey(pairUserId, pairWorkspaceId),
    queryFn: async () => {
      const startEpoch = getProjectListEntry(
        pairUserId as string,
        pairWorkspaceId as string,
      ).ackEpoch;
      const response = await getWorkspaceProjectListPreference(
        pairWorkspaceId as string,
      );
      const tracked = { ...response };
      responseAckEpochs.set(tracked, startEpoch);
      return tracked;
    },
    enabled: Boolean(pairUserId && pairWorkspaceId && readReady),
    // Focus and reconnect refetch the scoped read; its reconcile is also the retry path
    // for an unsent intent (ST-17).
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    retry: false,
    staleTime: 30_000,
    // The reconcile effect keys off the response object. Structural sharing would keep the
    // previous reference for a deep-equal read — exactly the unchanged-base case in which a
    // refetch must re-push an unsent intent (ST-17 retry).
    structuralSharing: false,
  });

  const entry = active
    ? getProjectListEntry(pairUserId as string, pairWorkspaceId as string)
    : undefined;

  const enqueueWrite = useCallback(() => {
    if (!pairUserId || !pairWorkspaceId) return;
    // The pending flag is synchronous: a read that lands while the lazy driver chunk is
    // still loading must not treat this queued intent as absent or enqueue it twice.
    const current = getProjectListEntry(pairUserId, pairWorkspaceId);
    current.writePending = true;
    const host = window.location.host;
    const capturedSessionId = sessionId;
    void loadProjectListPreferenceDriver().then(
      (driver) =>
        driver.enqueueProjectListWrite({
          userId: pairUserId,
          workspaceId: pairWorkspaceId,
          queryClient,
          sessionId: capturedSessionId,
          host,
          invalidateProjects: () =>
            void queryClient.invalidateQueries({ queryKey: ["projects"] }),
        }),
      () => {
        // A stale chunk or offline loader failure leaves the intent dirty; the next read
        // may enqueue it again instead of treating the never-started write as pending.
        current.writePending = false;
        notifyProjectListEntry(current);
      },
    );
  }, [pairUserId, pairWorkspaceId, queryClient, sessionId]);

  // Reconcile a successful read exactly once per response object across both surfaces.
  useEffect(() => {
    const data = query.data;
    if (!data || !pairUserId || !pairWorkspaceId) return;
    const current = getProjectListEntry(pairUserId, pairWorkspaceId);
    const responseAckEpoch = responseAckEpochs.get(data);
    if (responseAckEpoch !== undefined && responseAckEpoch < current.ackEpoch)
      return;
    if (current.reconciledData === data) return;
    current.reconciledData = data;
    if (!isProjectListPairActive(pairUserId, pairWorkspaceId)) return;

    if (current.unsentValue === undefined) {
      adoptProjectListServerState(
        pairUserId,
        pairWorkspaceId,
        current,
        data.value,
        data.revision,
        true,
      );
      return;
    }

    if (current.writeInFlight) {
      // The write's own resolution adopts or retries; a mid-flight read must not overwrite
      // the optimistic state.
      notifyProjectListEntry(current);
      return;
    }

    const serverValue = normalizeProjectListPreference(data.value);
    current.serverValue = serverValue;
    current.revision = data.revision;
    current.serverLoaded = true;
    if (
      current.unsentBaseRevision === undefined &&
      (data.value === null || current.unsentValue === null)
    ) {
      // A pre-first-read edit has no base revision yet. An empty server value is a safe
      // base for a full snapshot, and a reset is unconditional, so this read supplies the
      // missing base instead of wiping the fresh intent as a false conflict.
      current.unsentBaseRevision = data.revision;
      persistProjectListEntryState(pairUserId, pairWorkspaceId, current);
    }

    if (data.revision === current.unsentBaseRevision) {
      // The server still shows exactly the base the unsent intent builds on: it never
      // arrived (offline, lost response before commit). Push it again unless the write
      // already queued by the intent is only waiting for its lazy driver or chain link.
      if (!current.writePending && !hasProjectListLiveMismatch(current))
        enqueueWrite();
      return;
    }

    // The revision moved underneath the unsent intent. Either the write landed and its
    // acknowledgement was lost — then the server already carries the person's choice — or
    // another session changed the list. Either way the server state is adopted; a real
    // difference is surfaced once.
    const unsentDisplay = projectedProjectListPreference(
      current,
      current.unsentValue === null
        ? createDefaultProjectListPreference()
        : current.unsentValue,
    );
    const sameOutcome = sameProjectListValue(
      projectedProjectListPreference(current, serverValue),
      unsentDisplay,
    );
    adoptProjectListServerState(
      pairUserId,
      pairWorkspaceId,
      current,
      data.value,
      data.revision,
    );
    if (!sameOutcome) {
      current.lastErrorId += 1;
      current.error = { kind: "conflict", id: current.lastErrorId };
      notifyProjectListEntry(current);
    }
  }, [query.data, pairUserId, pairWorkspaceId, enqueueWrite]);

  // Observed scope denial discards the browser copy and the optimistic state.
  useEffect(() => {
    const error = query.error;
    if (!error || !pairUserId || !pairWorkspaceId) return;
    if (error instanceof HttpError && error.status === 404) {
      noteProjectListScopeDenied(
        pairUserId,
        pairWorkspaceId,
        getProjectListEntry(pairUserId, pairWorkspaceId),
      );
    }
  }, [query.error, pairUserId, pairWorkspaceId]);

  const subscribe = useCallback(
    (listener: () => void) => {
      if (!pairUserId || !pairWorkspaceId) return () => {};
      return subscribeProjectListEntry(
        getProjectListEntry(pairUserId, pairWorkspaceId),
        listener,
      );
    },
    [pairUserId, pairWorkspaceId],
  );
  const getVersion = useCallback(() => {
    if (!pairUserId || !pairWorkspaceId) return 0;
    return getProjectListEntry(pairUserId, pairWorkspaceId).version;
  }, [pairUserId, pairWorkspaceId]);
  useSyncExternalStore(subscribe, getVersion, getVersion);

  useProjectListErrorToasts(entry, active);

  const save = useCallback(
    (next: ProjectListPreferenceValue, liveProjectIds?: Iterable<string>) => {
      if (!pairUserId || !pairWorkspaceId) return false;
      const applied = applyProjectListIntent(
        pairUserId,
        pairWorkspaceId,
        next,
        PROJECT_LIST_PREFERENCE_MAX_IDS,
        liveProjectIds,
      );
      if (!applied) return false;
      enqueueWrite();
      return true;
    },
    [pairUserId, pairWorkspaceId, enqueueWrite],
  );

  const reset = useCallback(() => {
    if (!pairUserId || !pairWorkspaceId) return false;
    const applied = applyProjectListIntent(
      pairUserId,
      pairWorkspaceId,
      null,
      PROJECT_LIST_PREFERENCE_MAX_IDS,
    );
    if (!applied) return false;
    enqueueWrite();
    return true;
  }, [pairUserId, pairWorkspaceId, enqueueWrite]);

  const trimToProjects = useCallback(
    (projectIds: Iterable<string>) => {
      if (!pairUserId || !pairWorkspaceId) return;
      trimProjectListEntryToProjects(pairUserId, pairWorkspaceId, projectIds);
      const updated = getProjectListEntry(pairUserId, pairWorkspaceId);
      if (
        updated.unsentValue !== undefined &&
        !updated.writePending &&
        !updated.writeInFlight &&
        (updated.unsentValue === null ||
          (updated.serverLoaded &&
            updated.revision &&
            !hasProjectListLiveMismatch(updated)))
      )
        enqueueWrite();
    },
    [pairUserId, pairWorkspaceId, enqueueWrite],
  );

  if (!entry) {
    return {
      value: createDefaultProjectListPreference(),
      revision: undefined,
      settled: true,
      unsent: false,
      resetGeneration: 0,
      error: undefined,
      save,
      reset,
      trimToProjects,
    };
  }
  return {
    value: entry.value,
    revision: entry.revision,
    settled: entry.serverLoaded || !active,
    unsent: entry.unsentValue !== undefined,
    resetGeneration: entry.resetGeneration,
    error: entry.error,
    save,
    reset,
    trimToProjects,
  };
}
