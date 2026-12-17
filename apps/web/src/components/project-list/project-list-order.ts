/** Pure ordering, filtering and arrangement rules for the personal project list (#1476). */

export const PROJECT_LIST_SORTS = [
  "custom",
  "name_asc",
  "name_desc",
  "updated_desc",
  "created_desc",
] as const;
export type ProjectListSort = (typeof PROJECT_LIST_SORTS)[number];

export const PROJECT_LIST_KIND_FILTERS = [
  "all",
  "project",
  "managed_service",
] as const;
export type ProjectListKindFilter = (typeof PROJECT_LIST_KIND_FILTERS)[number];

export type ProjectListPreferenceValue = {
  sort: ProjectListSort;
  kind: ProjectListKindFilter;
  /** Pinned projects first, in their own manual display order. */
  pinnedIds: string[];
  /** Custom arrangement of unpinned projects. Newly visible IDs append in API order. */
  order: string[];
};

export const PROJECT_LIST_PREFERENCE_MAX_IDS = 512;
const SAFE_PROJECT_LIST_ID = /^[A-Za-z0-9_-]{1,128}$/u;

export function createDefaultProjectListPreference(): ProjectListPreferenceValue {
  return { sort: "custom", kind: "all", pinnedIds: [], order: [] };
}

export function isProjectListSort(value: unknown): value is ProjectListSort {
  return (PROJECT_LIST_SORTS as readonly unknown[]).includes(value);
}

export function isProjectListKindFilter(
  value: unknown,
): value is ProjectListKindFilter {
  return (PROJECT_LIST_KIND_FILTERS as readonly unknown[]).includes(value);
}

function uniqueStrings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string" || seen.has(entry)) continue;
    seen.add(entry);
    result.push(entry);
  }
  return result;
}

/**
 * Leniently normalize a value for rendering. Disjointness is resolved in favour of the pin:
 * rendering must never duplicate a project even when a browser cache was hand-edited.
 */
export function normalizeProjectListPreference(
  value: unknown,
): ProjectListPreferenceValue {
  if (typeof value !== "object" || value === null)
    return createDefaultProjectListPreference();
  const candidate = value as Partial<ProjectListPreferenceValue>;
  const pinnedIds = uniqueStrings(candidate.pinnedIds);
  const pinned = new Set(pinnedIds);
  return {
    sort: isProjectListSort(candidate.sort) ? candidate.sort : "custom",
    kind: isProjectListKindFilter(candidate.kind) ? candidate.kind : "all",
    pinnedIds,
    order: uniqueStrings(candidate.order).filter((id) => !pinned.has(id)),
  };
}

/** Strictly parse a browser-copy value. Unlike rendering normalization, invalid input is dropped. */
export function parseStoredProjectListPreferenceValue(
  value: unknown,
): ProjectListPreferenceValue | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return undefined;
  const candidate = value as Record<string, unknown>;
  if (
    !isProjectListSort(candidate.sort) ||
    !isProjectListKindFilter(candidate.kind) ||
    !Array.isArray(candidate.pinnedIds) ||
    !Array.isArray(candidate.order)
  )
    return undefined;
  const idList = (ids: unknown[]) =>
    ids.every((id) => typeof id === "string" && SAFE_PROJECT_LIST_ID.test(id));
  if (!idList(candidate.pinnedIds) || !idList(candidate.order))
    return undefined;
  const normalized = normalizeProjectListPreference({
    sort: candidate.sort,
    kind: candidate.kind,
    pinnedIds: candidate.pinnedIds,
    order: candidate.order,
  });
  if (
    normalized.pinnedIds.length !== candidate.pinnedIds.length ||
    normalized.order.length !== candidate.order.length ||
    normalized.pinnedIds.length + normalized.order.length >
      PROJECT_LIST_PREFERENCE_MAX_IDS
  )
    return undefined;
  return normalized;
}

export function projectListPreferenceReferenceCount(
  preference: ProjectListPreferenceValue,
): number {
  return preference.pinnedIds.length + preference.order.length;
}

export type ProjectListOrderProject = {
  id: string;
  name: string;
  slug: string;
  kind: string;
  createdAt: string;
  lastProjectEditAt?: string | null;
};

export type PartitionedProjectList<TProject extends ProjectListOrderProject> = {
  orderedProjects: TProject[];
  pinnedProjects: TProject[];
  unpinnedProjects: TProject[];
  pinnedIds: string[];
  unpinnedIds: string[];
  pinnedIdSet: ReadonlySet<string>;
};

function timestampOrFallback(
  value: string | null | undefined,
  fallback: string,
): number {
  const primary = value ? Date.parse(value) : Number.NaN;
  if (Number.isFinite(primary)) return primary;
  const secondary = Date.parse(fallback);
  return Number.isFinite(secondary) ? secondary : 0;
}

/**
 * Partition reachable active projects into the pin group and the sorted unpinned group.
 * The input array is the API order (`position, createdAt, id`) and is never mutated.
 */
export function partitionProjectsForDisplay<
  TProject extends ProjectListOrderProject,
>(
  projects: readonly TProject[],
  preferenceInput: unknown,
  locale?: string,
): PartitionedProjectList<TProject> {
  const preference = normalizeProjectListPreference(preferenceInput);
  const projectById = new Map(projects.map((project) => [project.id, project]));
  const apiRank = new Map(
    projects.map((project, index) => [project.id, index] as const),
  );
  const pinnedIds: string[] = [];
  const pinnedSeen = new Set<string>();
  for (const id of preference.pinnedIds) {
    if (!projectById.has(id) || pinnedSeen.has(id)) continue;
    pinnedSeen.add(id);
    pinnedIds.push(id);
  }
  const pinnedIdSet: ReadonlySet<string> = new Set(pinnedIds);
  const pinnedProjects = pinnedIds.map((id) => projectById.get(id) as TProject);
  const unpinnedProjects = projects.filter(
    (project) => !pinnedIdSet.has(project.id),
  );

  const tieBreak = (left: TProject, right: TProject) => {
    const rankDelta =
      (apiRank.get(left.id) ?? Number.MAX_SAFE_INTEGER) -
      (apiRank.get(right.id) ?? Number.MAX_SAFE_INTEGER);
    return rankDelta || left.id.localeCompare(right.id);
  };

  let orderedUnpinned: TProject[];
  if (preference.sort === "custom") {
    const saved: TProject[] = [];
    const savedIds = new Set<string>();
    for (const id of preference.order) {
      const project = projectById.get(id);
      if (!project || pinnedIdSet.has(id) || savedIds.has(id)) continue;
      savedIds.add(id);
      saved.push(project);
    }
    orderedUnpinned = [
      ...saved,
      ...unpinnedProjects.filter((project) => !savedIds.has(project.id)),
    ];
  } else {
    orderedUnpinned = [...unpinnedProjects].sort((left, right) => {
      if (preference.sort === "name_asc")
        return (
          left.name.localeCompare(right.name, locale) || tieBreak(left, right)
        );
      if (preference.sort === "name_desc")
        return (
          right.name.localeCompare(left.name, locale) || tieBreak(left, right)
        );
      if (preference.sort === "updated_desc") {
        const delta =
          timestampOrFallback(right.lastProjectEditAt, right.createdAt) -
          timestampOrFallback(left.lastProjectEditAt, left.createdAt);
        return delta || tieBreak(left, right);
      }
      const delta =
        timestampOrFallback(right.createdAt, right.createdAt) -
        timestampOrFallback(left.createdAt, left.createdAt);
      return delta || tieBreak(left, right);
    });
  }

  const unpinnedIds = orderedUnpinned.map((project) => project.id);
  return {
    orderedProjects: [...pinnedProjects, ...orderedUnpinned],
    pinnedProjects,
    unpinnedProjects: orderedUnpinned,
    pinnedIds,
    unpinnedIds,
    pinnedIdSet,
  };
}

function normalizedSearchText(value: string, locale?: string) {
  return value.normalize("NFKC").toLocaleLowerCase(locale);
}

/** Apply the transient search and pinned-only constraints plus the effective kind filter. */
export function filterProjectsForDisplay<
  TProject extends ProjectListOrderProject,
>(
  projects: readonly TProject[],
  {
    query = "",
    kind = "all",
    pinnedOnly = false,
    pinnedIds = [],
    locale,
  }: {
    query?: string;
    kind?: ProjectListKindFilter;
    pinnedOnly?: boolean;
    pinnedIds?: Iterable<string>;
    locale?: string;
  } = {},
): TProject[] {
  const needle = normalizedSearchText(query.trim(), locale);
  const pinned = new Set(pinnedIds);
  return projects.filter((project) => {
    if (kind !== "all" && project.kind !== kind) return false;
    if (pinnedOnly && !pinned.has(project.id)) return false;
    if (!needle) return true;
    return (
      normalizedSearchText(project.name, locale).includes(needle) ||
      normalizedSearchText(project.slug, locale).includes(needle)
    );
  });
}

/** URL kind wins when present and valid; otherwise the saved preference applies. */
export function resolveEffectiveProjectListKind(
  urlKind: unknown,
  savedKind: unknown,
): ProjectListKindFilter {
  if (isProjectListKindFilter(urlKind)) return urlKind;
  return isProjectListKindFilter(savedKind) ? savedKind : "all";
}

function moveItem<T>(items: readonly T[], from: number, to: number): T[] {
  const result = [...items];
  const [item] = result.splice(from, 1);
  result.splice(to, 0, item);
  return result;
}

export type ProjectListGroupMove = {
  changed: boolean;
  order: string[];
  reason: "moved" | "same_slot" | "invalid";
};

/**
 * Move inside the visible subsequence of one group and splice the result back into the
 * exact full-list slots occupied by visible rows. Hidden projects keep their positions.
 */
export function moveProjectInGroup({
  groupOrder,
  visibleOrder,
  activeId,
  overId,
}: {
  groupOrder: readonly string[];
  visibleOrder: readonly string[];
  activeId: string;
  overId: string;
}): ProjectListGroupMove {
  const unchanged = (reason: ProjectListGroupMove["reason"]) => ({
    changed: false,
    order: [...groupOrder],
    reason,
  });
  if (activeId === overId) return unchanged("same_slot");
  const groupIds = new Set(groupOrder);
  const visibleIds = new Set(visibleOrder);
  if (
    !groupIds.has(activeId) ||
    !groupIds.has(overId) ||
    !visibleIds.has(activeId) ||
    !visibleIds.has(overId)
  )
    return unchanged("invalid");
  for (const id of visibleOrder)
    if (!groupIds.has(id)) return unchanged("invalid");

  const groupVisibleOrder = groupOrder.filter((id) => visibleIds.has(id));
  if (
    groupVisibleOrder.length !== visibleOrder.length ||
    groupVisibleOrder.some((id, index) => visibleOrder[index] !== id)
  )
    return unchanged("invalid");

  const from = visibleOrder.indexOf(activeId);
  const to = visibleOrder.indexOf(overId);
  if (from === -1 || to === -1 || from === to) return unchanged("same_slot");
  const movedVisible = moveItem(visibleOrder, from, to);
  const result = [...groupOrder];
  let visibleIndex = 0;
  for (let index = 0; index < result.length; index += 1) {
    if (!visibleIds.has(result[index])) continue;
    result[index] = movedVisible[visibleIndex];
    visibleIndex += 1;
  }
  return result.every((id, index) => id === groupOrder[index])
    ? unchanged("same_slot")
    : { changed: true, order: result, reason: "moved" };
}

export type ProjectListMoveResult = {
  changed: boolean;
  value: ProjectListPreferenceValue;
  order: string[];
  group?: "pinned" | "unpinned";
  reason: "moved" | "same_slot" | "invalid" | "cross_group" | "boundary";
};

function moveResult(
  preference: ProjectListPreferenceValue,
  reason: ProjectListMoveResult["reason"],
  group?: "pinned" | "unpinned",
): ProjectListMoveResult {
  return {
    changed: false,
    value: preference,
    order: [],
    ...(group ? { group } : {}),
    reason,
  };
}

/**
 * Compose one manual move into a preference value. Every successful unpinned move snapshots
 * the effective pre-filter order and switches to custom ordering atomically; pin-group moves
 * update only the pin order.
 */
export function moveProjectInPreference<
  TProject extends ProjectListOrderProject,
>({
  projects,
  preference: preferenceInput,
  visibleProjectIds,
  activeId,
  overId,
  locale,
}: {
  projects: readonly TProject[];
  preference: unknown;
  /** IDs visible after search/kind/pinned-only filtering, in display order. */
  visibleProjectIds: readonly string[];
  activeId: string;
  overId: string;
  locale?: string;
}): ProjectListMoveResult {
  const preference = normalizeProjectListPreference(preferenceInput);
  const partition = partitionProjectsForDisplay(projects, preference, locale);
  const activePinned = partition.pinnedIdSet.has(activeId);
  const overPinned = partition.pinnedIdSet.has(overId);
  const activeExists = projects.some((project) => project.id === activeId);
  const overExists = projects.some((project) => project.id === overId);
  if (!activeExists || !overExists) return moveResult(preference, "invalid");
  if (activePinned !== overPinned)
    return moveResult(
      preference,
      "cross_group",
      activePinned ? "pinned" : "unpinned",
    );

  const group = activePinned ? "pinned" : "unpinned";
  const groupOrder = activePinned ? partition.pinnedIds : partition.unpinnedIds;
  const groupIds = new Set(groupOrder);
  const visibleOrder = visibleProjectIds.filter((id) => groupIds.has(id));
  const move = moveProjectInGroup({
    groupOrder,
    visibleOrder,
    activeId,
    overId,
  });
  if (!move.changed)
    return {
      ...moveResult(
        preference,
        move.reason === "moved" ? "invalid" : move.reason,
        group,
      ),
      order: move.order,
    };

  const value = activePinned
    ? { ...preference, pinnedIds: move.order }
    : { ...preference, sort: "custom" as const, order: move.order };
  return {
    changed: true,
    value,
    order: move.order,
    group,
    reason: "moved",
  };
}

export function visibleGroupOrderForProject<
  TProject extends ProjectListOrderProject,
>({
  projects,
  preference,
  visibleProjectIds,
  projectId,
  locale,
}: {
  projects: readonly TProject[];
  preference: unknown;
  visibleProjectIds: readonly string[];
  projectId: string;
  locale?: string;
}):
  | {
      group: "pinned" | "unpinned";
      visibleOrder: string[];
      index: number;
    }
  | undefined {
  const partition = partitionProjectsForDisplay(projects, preference, locale);
  const pinned = partition.pinnedIdSet.has(projectId);
  const groupOrder = pinned ? partition.pinnedIds : partition.unpinnedIds;
  const groupIds = new Set(groupOrder);
  if (!groupIds.has(projectId)) return undefined;
  const visibleOrder = visibleProjectIds.filter((id) => groupIds.has(id));
  const index = visibleOrder.indexOf(projectId);
  if (index === -1) return undefined;
  return { group: pinned ? "pinned" : "unpinned", visibleOrder, index };
}

export function canMoveProjectByOffset<
  TProject extends ProjectListOrderProject,
>(input: {
  projects: readonly TProject[];
  preference: unknown;
  visibleProjectIds: readonly string[];
  projectId: string;
  offset: -1 | 1;
  locale?: string;
}): boolean {
  const position = visibleGroupOrderForProject(input);
  if (!position) return false;
  const target = position.index + input.offset;
  return target >= 0 && target < position.visibleOrder.length;
}

/** Menu/keyboard move by one visible position inside the item's own pin group. */
export function moveProjectByOffsetInPreference<
  TProject extends ProjectListOrderProject,
>(input: {
  projects: readonly TProject[];
  preference: unknown;
  visibleProjectIds: readonly string[];
  projectId: string;
  offset: -1 | 1;
  locale?: string;
}): ProjectListMoveResult {
  const preference = normalizeProjectListPreference(input.preference);
  const position = visibleGroupOrderForProject(input);
  if (!position) return moveResult(preference, "invalid");
  const targetIndex = position.index + input.offset;
  if (targetIndex < 0 || targetIndex >= position.visibleOrder.length)
    return moveResult(preference, "boundary", position.group);
  return moveProjectInPreference({
    projects: input.projects,
    preference,
    visibleProjectIds: input.visibleProjectIds,
    activeId: input.projectId,
    overId: position.visibleOrder[targetIndex],
    locale: input.locale,
  });
}

/** Pinning inserts at the top of the pin group and removes the ID from the unpinned order. */
export function pinProjectInPreference(
  preferenceInput: unknown,
  projectId: string,
): ProjectListPreferenceValue {
  const preference = normalizeProjectListPreference(preferenceInput);
  return {
    ...preference,
    pinnedIds: [
      projectId,
      ...preference.pinnedIds.filter((id) => id !== projectId),
    ],
    order: preference.order.filter((id) => id !== projectId),
  };
}

/** Unpinning only changes membership; custom mode appends the unsaved ID in API-order tail position. */
export function unpinProjectInPreference(
  preferenceInput: unknown,
  projectId: string,
): ProjectListPreferenceValue {
  const preference = normalizeProjectListPreference(preferenceInput);
  return {
    ...preference,
    pinnedIds: preference.pinnedIds.filter((id) => id !== projectId),
  };
}

/** Projected rendering copy: drop IDs not present in the live project set without reordering survivors. */
export function intersectProjectListPreference(
  preferenceInput: unknown,
  projectIds: Iterable<string>,
): ProjectListPreferenceValue {
  const preference = normalizeProjectListPreference(preferenceInput);
  const reachable = new Set(projectIds);
  const pinnedIds = preference.pinnedIds.filter((id) => reachable.has(id));
  const pinned = new Set(pinnedIds);
  return {
    ...preference,
    pinnedIds,
    order: preference.order.filter(
      (id) => reachable.has(id) && !pinned.has(id),
    ),
  };
}
