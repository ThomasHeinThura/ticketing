/**
 * Pure rules for project pages (feature-contracts-p5.md, "Project pages"). No database, no clock.
 */

export const MAX_PAGE_TITLE_LENGTH = 200;
/** The deepest a page may sit in the tree (a top-level page has depth 1). */
export const MAX_PAGE_TREE_DEPTH = 8;
/** Soft-deleted pages are retained this long (PG-7 restore window) before they become purgeable. */
export const PAGE_RESTORE_WINDOW_DAYS = 30;
export const PAGE_SNIPPET_LENGTH = 160;
/**
 * List and search read only this many leading characters of `body_text` to build a snippet, not the
 * whole body. shortcut: a body that opens with over ~2,400 characters of whitespace gets a shorter
 * snippet than the full text would; raise the factor if that ever shows up.
 */
export const PAGE_SNIPPET_SOURCE_LENGTH = PAGE_SNIPPET_LENGTH * 16;

export type TreeNode = { id: string; parentId: string | null };

export type ParentRefusal = "parent_is_self" | "parent_cycle" | "too_deep";

/**
 * Whether moving `pageId` under `newParentId` is allowed, given every live page of the project.
 * Refuses a self-parent, a cycle (the new parent is a descendant of the page) and a tree deeper
 * than `MAX_PAGE_TREE_DEPTH` counting the page's own subtree. A null parent is always allowed.
 */
export function checkParent(
  pages: readonly TreeNode[],
  pageId: string | null,
  newParentId: string | null,
): ParentRefusal | null {
  if (newParentId === null) return null;
  if (pageId !== null && newParentId === pageId) return "parent_is_self";
  const byId = new Map(pages.map((page) => [page.id, page]));
  let depthAbove = 0;
  const seen = new Set<string>();
  let cursor: string | null = newParentId;
  while (cursor !== null) {
    if (pageId !== null && cursor === pageId) return "parent_cycle";
    // A pre-existing loop in stored data must never hang the request.
    if (seen.has(cursor)) return "parent_cycle";
    seen.add(cursor);
    depthAbove += 1;
    cursor = byId.get(cursor)?.parentId ?? null;
  }
  const subtree = pageId === null ? 1 : subtreeHeight(pages, pageId);
  return depthAbove + subtree > MAX_PAGE_TREE_DEPTH ? "too_deep" : null;
}

/** Levels in the subtree rooted at `rootId`, counting the root itself (a leaf is 1). */
export function subtreeHeight(
  pages: readonly TreeNode[],
  rootId: string,
): number {
  const children = new Map<string, string[]>();
  for (const page of pages) {
    if (page.parentId === null) continue;
    const list = children.get(page.parentId) ?? [];
    list.push(page.id);
    children.set(page.parentId, list);
  }
  let height = 0;
  let level = [rootId];
  const seen = new Set<string>(level);
  while (level.length > 0) {
    height += 1;
    const next: string[] = [];
    for (const id of level)
      for (const child of children.get(id) ?? [])
        if (!seen.has(child)) {
          seen.add(child);
          next.push(child);
        }
    level = next;
  }
  return height;
}

/**
 * PG-4 autosave coalescing (product decision, 31 Oct 2026): a save by the author of the page's latest
 * "edit" version, within this many minutes of that version's creation (database clock), updates
 * it instead of writing a new version. Measured from creation, so a long session still produces a
 * version at least every window. Migration 0212's trigger repeats this rule with the same literal
 * (`make_interval(mins => 10)`); change both together (an integration test checks they match).
 */
export const PAGE_VERSION_COALESCE_WINDOW_MINUTES = 10;

export type LatestVersion = {
  kind: string;
  /** Coalescing needs this to be the page's current version (0212 renumbers it by exactly one). */
  number: number;
  createdBy: string | null;
  /** Created less than `PAGE_VERSION_COALESCE_WINDOW_MINUTES` ago, by the database clock. */
  withinWindow: boolean;
};

/**
 * PG-4: whether a save updates the latest version rather than writing a new one. Only a plain
 * content save coalesces: a rename or a move always writes its own version, and create and
 * restore versions, another author's version and an erased author's version are never updated.
 */
export function shouldCoalesceVersion(input: {
  latest: LatestVersion | undefined;
  personId: string;
  /** The page's version before this save. */
  pageVersion: number;
  titleChanged: boolean;
  parentChanged: boolean;
}): boolean {
  const { latest } = input;
  if (!latest || input.titleChanged || input.parentChanged) return false;
  return (
    latest.kind === "edit" &&
    latest.number === input.pageVersion &&
    latest.createdBy !== null &&
    latest.createdBy === input.personId &&
    latest.withinWindow
  );
}

/** PG-5: a save is stale when the page has moved on from the version the client edited. */
export function isStale(currentVersion: number, expectedVersion: number) {
  return currentVersion !== expectedVersion;
}

export function snippetOf(bodyText: string): string {
  const flat = bodyText.replace(/\s+/g, " ").trim();
  return flat.length > PAGE_SNIPPET_LENGTH
    ? `${flat.slice(0, PAGE_SNIPPET_LENGTH - 1)}…`
    : flat;
}

/** The purge deadline for a page deleted at `now`. */
export function purgeDeadline(now: Date): Date {
  return new Date(now.getTime() + PAGE_RESTORE_WINDOW_DAYS * 86_400_000);
}
