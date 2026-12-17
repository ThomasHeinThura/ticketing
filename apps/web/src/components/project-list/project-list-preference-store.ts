/**
 * Synchronous client state for the personal project-list preference (#1476, ST-17).
 *
 * One entry per `(userId, workspaceId)` pair holds the optimistic display value, the last
 * server-confirmed value and revision, and the latest unsent intent. The entry is seeded
 * synchronously from a bounded, user-attributed browser copy so the first paint already
 * reflects the person's arrangement; the network driver (`project-list-preference-driver.ts`,
 * lazily imported) reconciles it with the scoped API.
 *
 * The cache key itself carries the user id, so a copy can never be read as another person's.
 * This module is render-path code: no network, no React, no query client.
 */
import {
  createDefaultProjectListPreference,
  intersectProjectListPreference,
  normalizeProjectListPreference,
  type ProjectListPreferenceValue,
  parseStoredProjectListPreferenceValue,
  projectListPreferenceReferenceCount,
} from "@/components/project-list/project-list-order";
import {
  getPreferenceMarkerStorage,
  hasPreferenceMarker,
  setPreferenceMarker,
} from "@/lib/user-preference-sync";

export const PROJECT_LIST_PREFERENCE_STORAGE_KEY = "project-list";
const CACHE_KEY_PREFIX = "taskdesk:project-list-cache:";
/** The wire allows 72 KiB; the browser copy follows the same bound and never grows unbounded. */
const CACHE_MAX_BYTES = 72 * 1024;

export type ProjectListPreferenceErrorKind =
  /** The server state moved underneath the local edit; the server version is now shown. */
  | "conflict"
  /** A referenced project disappeared or access was lost; the rejected value was dropped. */
  | "stale"
  /** The server permanently refused the value (or it never fitted the bound); reverted. */
  | "refused"
  /** The intent would exceed the 512-reference bound; nothing was applied. */
  | "too_large";

export type ProjectListPreferenceError = {
  kind: ProjectListPreferenceErrorKind;
  /** Monotonic per-entry id so consumers react to each failure once. */
  id: number;
};

export type ProjectListPreferenceSyncNotice = {
  kind: "retrying";
  /** Monotonic per-entry id so consumers react to each transient failure once. */
  id: number;
};

export type ProjectListEntry = {
  /** What both surfaces render right now (optimistic). */
  value: ProjectListPreferenceValue;
  /** The last server-confirmed value. */
  serverValue: ProjectListPreferenceValue;
  /** The last server-confirmed revision; undefined when no read/write ever succeeded. */
  revision: string | undefined;
  /** Server-confirmed state has been adopted or acknowledged in this session. */
  serverLoaded: boolean;
  /**
   * The newest unsent intent: a full value, `null` for an unsent reset (clear), or
   * `undefined` when everything is acknowledged.
   */
  unsentValue: ProjectListPreferenceValue | null | undefined;
  /** The server revision the unsent chain of intents is based on. */
  unsentBaseRevision: string | undefined;
  error: ProjectListPreferenceError | undefined;
  /** Bumped on every state change; React subscribes to this. */
  version: number;
  listeners: Set<() => void>;
  /** Write serialization: one chain per entry, one in-flight send at a time. */
  chain: Promise<unknown>;
  writeGeneration: number;
  writeInFlight: boolean;
  /** Set synchronously from intent until the queued write actually starts. */
  writePending: boolean;
  /** A transient write failure left an unsent intent queued for the next sync. */
  syncNotice: ProjectListPreferenceSyncNotice | undefined;
  /** The last GET data object reconciled, so both surfaces do not reconcile twice. */
  reconciledData: unknown;
  lastErrorId: number;
  lastSyncNoticeId: number;
};

const entries = new Map<string, ProjectListEntry>();
/** Mounted consumers per `(userId, workspaceId)` pair; sends only happen while one is mounted. */
const pairMounts = new Map<string, number>();

export function projectListEntryKey(userId: string, workspaceId: string) {
  return `${userId}\u001f${workspaceId}`;
}

/** The one scoped query key shared by the controller, driver and tests. */
export function projectListPreferenceQueryKey(
  userId: string | undefined,
  workspaceId: string | undefined,
) {
  return [
    "me",
    "settings",
    "workspace-project-list",
    userId,
    workspaceId,
  ] as const;
}

export function noteProjectListPairMounted(
  userId: string,
  workspaceId: string,
): () => void {
  const key = projectListEntryKey(userId, workspaceId);
  pairMounts.set(key, (pairMounts.get(key) ?? 0) + 1);
  return () => {
    const remaining = (pairMounts.get(key) ?? 1) - 1;
    if (remaining > 0) pairMounts.set(key, remaining);
    else pairMounts.delete(key);
  };
}

/** True while at least one live surface vouches for this exact person+workspace pair. */
export function isProjectListPairActive(userId: string, workspaceId: string) {
  return (pairMounts.get(projectListEntryKey(userId, workspaceId)) ?? 0) > 0;
}

function cacheKey(userId: string, workspaceId: string) {
  return `${CACHE_KEY_PREFIX}${userId}\u001f${workspaceId}`;
}

type CacheRecord = {
  value: unknown;
  revision?: unknown;
  unsent?: unknown;
};

function readCache(
  userId: string,
  workspaceId: string,
): {
  value: ProjectListPreferenceValue;
  revision: string | undefined;
  unsent: "value" | "clear" | undefined;
} | null {
  const storage = getPreferenceMarkerStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(cacheKey(userId, workspaceId));
    if (!raw) return null;
    const record = JSON.parse(raw) as CacheRecord;
    if (typeof record !== "object" || record === null) return null;
    const value = parseStoredProjectListPreferenceValue(record.value);
    if (!value) return null;
    return {
      value,
      revision:
        typeof record.revision === "string" ? record.revision : undefined,
      unsent:
        record.unsent === "value" || record.unsent === "clear"
          ? record.unsent
          : undefined,
    };
  } catch {
    return null;
  }
}

export function writeProjectListCache(
  userId: string,
  workspaceId: string,
  record: {
    value: ProjectListPreferenceValue;
    revision: string | undefined;
    unsent: "value" | "clear" | undefined;
  },
) {
  const storage = getPreferenceMarkerStorage();
  if (!storage) return;
  try {
    const serialized = JSON.stringify({
      value: record.value,
      revision: record.revision,
      unsent: record.unsent,
    });
    // A copy too large for the bound is dropped rather than truncated: a partial order
    // would silently rearrange projects on the next load (A2: never silent truncation).
    const key = cacheKey(userId, workspaceId);
    if (serialized.length <= CACHE_MAX_BYTES) storage.setItem(key, serialized);
    else storage.removeItem(key);
  } catch {
    // Storage may be unavailable or full; the server value still wins next load.
  }
}

/** Observed scope denial (scoped GET 404): the cached copy must never outlive access. */
export function dropProjectListCache(userId: string, workspaceId: string) {
  const storage = getPreferenceMarkerStorage();
  if (!storage) return;
  try {
    storage.removeItem(cacheKey(userId, workspaceId));
  } catch {
    // Unavailable storage holds nothing readable anyway.
  }
  setPreferenceMarker(
    storage,
    "dirty",
    userId,
    PROJECT_LIST_PREFERENCE_STORAGE_KEY,
    false,
    workspaceId,
  );
}

function createEntry(userId: string, workspaceId: string): ProjectListEntry {
  const fallback = createDefaultProjectListPreference();
  const cached = readCache(userId, workspaceId);
  const dirty =
    cached !== null &&
    hasPreferenceMarker(
      getPreferenceMarkerStorage(),
      "dirty",
      userId,
      PROJECT_LIST_PREFERENCE_STORAGE_KEY,
      workspaceId,
    );
  const unsentValue: ProjectListEntry["unsentValue"] =
    dirty && cached?.unsent === "value"
      ? cached.value
      : dirty && cached?.unsent === "clear"
        ? null
        : undefined;
  const displayValue =
    unsentValue === undefined
      ? (cached?.value ?? fallback)
      : (unsentValue ?? createDefaultProjectListPreference());
  return {
    value: displayValue,
    serverValue:
      unsentValue === undefined ? (cached?.value ?? fallback) : fallback,
    revision: cached?.revision,
    serverLoaded: false,
    unsentValue,
    unsentBaseRevision:
      unsentValue === undefined ? undefined : cached?.revision,
    error: undefined,
    version: 0,
    listeners: new Set(),
    chain: Promise.resolve(),
    writeGeneration: 0,
    writeInFlight: false,
    writePending: false,
    syncNotice: undefined,
    reconciledData: undefined,
    lastErrorId: 0,
    lastSyncNoticeId: 0,
  };
}

export function getProjectListEntry(
  userId: string,
  workspaceId: string,
): ProjectListEntry {
  const key = projectListEntryKey(userId, workspaceId);
  let entry = entries.get(key);
  if (!entry) {
    entry = createEntry(userId, workspaceId);
    entries.set(key, entry);
  }
  return entry;
}

export function notifyProjectListEntry(entry: ProjectListEntry) {
  entry.version += 1;
  for (const listener of entry.listeners) listener();
}

export function subscribeProjectListEntry(
  entry: ProjectListEntry,
  listener: () => void,
): () => void {
  entry.listeners.add(listener);
  return () => entry.listeners.delete(listener);
}

export function setProjectListEntryError(
  entry: ProjectListEntry,
  kind: ProjectListPreferenceErrorKind,
) {
  entry.lastErrorId += 1;
  entry.error = { kind, id: entry.lastErrorId };
  notifyProjectListEntry(entry);
}

/** Marks the retained unsent intent as waiting for the next successful sync. */
export function noteProjectListWriteRetrying(entry: ProjectListEntry) {
  entry.lastSyncNoticeId += 1;
  entry.syncNotice = { kind: "retrying", id: entry.lastSyncNoticeId };
}

export function persistProjectListEntryState(
  userId: string,
  workspaceId: string,
  entry: ProjectListEntry,
) {
  const dirty = entry.unsentValue !== undefined;
  setPreferenceMarker(
    getPreferenceMarkerStorage(),
    "dirty",
    userId,
    PROJECT_LIST_PREFERENCE_STORAGE_KEY,
    dirty,
    workspaceId,
  );
  writeProjectListCache(userId, workspaceId, {
    value: entry.value,
    revision: entry.revision,
    unsent:
      entry.unsentValue === undefined
        ? undefined
        : entry.unsentValue === null
          ? "clear"
          : "value",
  });
}

/**
 * Applies one user intent synchronously: the display value changes at once on every mounted
 * surface, the browser copy and dirty marker are written, and the entry is ready for the
 * driver to serialize the write. `null` is a reset (clear). Returns false when the intent
 * would exceed the reference bound — nothing is applied in that case.
 */
export function applyProjectListIntent(
  userId: string,
  workspaceId: string,
  next: ProjectListPreferenceValue | null,
  maxReferences: number,
): boolean {
  const entry = getProjectListEntry(userId, workspaceId);
  if (next !== null) {
    const references = projectListPreferenceReferenceCount(next);
    if (references > maxReferences) {
      setProjectListEntryError(entry, "too_large");
      return false;
    }
  }
  if (entry.unsentValue === undefined)
    entry.unsentBaseRevision = entry.revision;
  entry.unsentValue =
    next === null ? null : normalizeProjectListPreference(next);
  entry.value = entry.unsentValue ?? createDefaultProjectListPreference();
  entry.error = undefined;
  entry.syncNotice = undefined;
  entry.writePending = true;
  persistProjectListEntryState(userId, workspaceId, entry);
  notifyProjectListEntry(entry);
  return true;
}

/** Adopts server-confirmed state (successful read or write acknowledgement). */
export function adoptProjectListServerState(
  userId: string,
  workspaceId: string,
  entry: ProjectListEntry,
  value: unknown,
  revision: string,
) {
  const normalized =
    value === null
      ? createDefaultProjectListPreference()
      : normalizeProjectListPreference(value);
  entry.serverValue = normalized;
  entry.revision = revision;
  entry.serverLoaded = true;
  entry.value = normalized;
  entry.unsentValue = undefined;
  entry.unsentBaseRevision = undefined;
  entry.writePending = false;
  entry.syncNotice = undefined;
  persistProjectListEntryState(userId, workspaceId, entry);
  notifyProjectListEntry(entry);
}

/** Advances the confirmed base after an acknowledgement while a newer intent is still queued. */
export function noteProjectListWriteAcknowledged(
  userId: string,
  workspaceId: string,
  entry: ProjectListEntry,
  value: unknown,
  revision: string,
) {
  entry.serverValue =
    value === null
      ? createDefaultProjectListPreference()
      : normalizeProjectListPreference(value);
  entry.revision = revision;
  entry.serverLoaded = true;
  entry.unsentBaseRevision = revision;
  persistProjectListEntryState(userId, workspaceId, entry);
  notifyProjectListEntry(entry);
}

function sameProjectListPreferenceValue(
  left: ProjectListPreferenceValue,
  right: ProjectListPreferenceValue,
) {
  const sameIds = (a: readonly string[], b: readonly string[]) =>
    a.length === b.length && a.every((id, index) => id === b[index]);
  return (
    left.sort === right.sort &&
    left.kind === right.kind &&
    sameIds(left.pinnedIds, right.pinnedIds) &&
    sameIds(left.order, right.order)
  );
}

/**
 * Trims disappeared project references out of the optimistic and browser-copy state. This is
 * projection-only maintenance: it neither clears the dirty marker nor enqueues a replacement
 * write, so a live-list read never becomes a spurious PATCH.
 */
export function trimProjectListEntryToProjects(
  userId: string,
  workspaceId: string,
  projectIds: Iterable<string>,
) {
  const entry = getProjectListEntry(userId, workspaceId);
  const liveIds = new Set(projectIds);
  const value = intersectProjectListPreference(entry.value, liveIds);
  const unsentValue =
    entry.unsentValue === null || entry.unsentValue === undefined
      ? entry.unsentValue
      : intersectProjectListPreference(entry.unsentValue, liveIds);
  const valueChanged = !sameProjectListPreferenceValue(value, entry.value);
  const unsentChanged =
    entry.unsentValue !== null &&
    entry.unsentValue !== undefined &&
    unsentValue !== null &&
    unsentValue !== undefined &&
    !sameProjectListPreferenceValue(unsentValue, entry.unsentValue);
  if (!valueChanged && !unsentChanged) return;
  entry.value = value;
  if (unsentChanged) entry.unsentValue = unsentValue;
  persistProjectListEntryState(userId, workspaceId, entry);
  notifyProjectListEntry(entry);
}

/** Drops the unsent intent without touching the server-confirmed state. */
export function dropProjectListUnsent(
  userId: string,
  workspaceId: string,
  entry: ProjectListEntry,
) {
  entry.unsentValue = undefined;
  entry.unsentBaseRevision = undefined;
  entry.writePending = false;
  entry.syncNotice = undefined;
  entry.value = entry.serverValue;
  persistProjectListEntryState(userId, workspaceId, entry);
  notifyProjectListEntry(entry);
}

/** Test-only reset of all module state. */
export function resetProjectListPreferenceEntries() {
  entries.clear();
  pairMounts.clear();
}
