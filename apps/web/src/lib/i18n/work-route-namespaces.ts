/**
 * Namespaces the work-list route paints with: the application shell (`common`, `navigation`)
 * and the work-item screen itself. A direct visit to that route loads only these before first
 * paint and the remaining namespaces after it (G11). A string used on the first paint of the
 * route and missing from this list would render as its raw key until the second group lands,
 * so `work-route-namespaces.test.ts` pins the contents against the catalog.
 */
export const WORK_ROUTE_I18N_NAMESPACES = [
  "common",
  "navigation",
  "workItems",
  "tasks",
  "term",
] as const;

/** The route this applies to; keep in step with the HTML preload in `vite.config.ts`. */
export const WORK_LIST_PATH_PATTERN = /^\/agent\/projects\/[^/]+\/work\/?$/;

/**
 * Work-route modules rendered before any namespace boundary (the board layout and the side-pane
 * shell). The build adds their chunks' static closures to the first-paint set the guard scans.
 */
export const WORK_ROUTE_BOUNDARY_FREE_MODULES = [
  "/components/work-item/work-item-board.tsx",
  "/components/work-item/work-item-side-pane.tsx",
] as const;

/**
 * Namespaces split out of the first-paint ones to keep the work list small. Like every deferred
 * namespace, a read of them on the work route or shell must sit behind a namespace boundary (or
 * be allowlisted below with a reason); the render-graph guard fails the build otherwise.
 */
export const SPLIT_OUT_NAMESPACES = ["tasksExtra", "workItemsExtra"] as const;

/**
 * Import edges into screens that render only on other paths. `routes/agent/__root.tsx`
 * (beforeLoad) awaits `whenAllNamespacesLoaded()` for every path except the work list, so these
 * screens cannot paint before the deferred group lands. The render-graph guard skips an edge only
 * when BOTH the importing module and the screen match; any other importer of the screen is still
 * followed. (The command palette's `void import` of projects-page is a preload and is already
 * ignored.) Removing the root gate means removing this list.
 */
export const WORK_ROUTE_NON_WORK_SCREENS = [
  {
    importer: "/main.tsx",
    target: "/components/agent-not-found.tsx",
  },
  {
    importer: "/routes/agent/_layout/_authenticated/agent.tsx",
    target: "/components/project-list/projects-page.tsx",
  },
  {
    importer:
      "/routes/agent/_layout/_authenticated/agent/projects/$projectKey.tsx",
    target: "/components/project/overview/project-overview-page.tsx",
  },
] as const;

/** Entry points of the agent work route and shell render graph (relative to `apps/web/src`). */
export const WORK_ROUTE_RENDER_ROOTS = [
  "main.tsx",
  "routes/agent/__root.tsx",
  "routes/agent/_layout.tsx",
  "routes/agent/_layout/_authenticated.tsx",
  "routes/agent/_layout/_authenticated/agent.tsx",
  "routes/agent/_layout/_authenticated/agent/projects/$projectKey.tsx",
  "routes/agent/_layout/_authenticated/agent/projects/$projectKey/work.tsx",
] as const;

/**
 * Optional surfaces that read the split-out namespaces. Each is rendered inside the shared
 * `NamespaceBoundary` by its importer, so it can never paint before the deferred group lands.
 * The render-graph guard stops at an import into one of these only when the importer renders the
 * boundary; strip the boundary and the surface's reads fail the build.
 */
export const WORK_ROUTE_GATED_SURFACES = [
  "/components/work-item/work-item-side-pane-body.tsx",
  "/components/work-item/work-item-context-menu-content.tsx",
  "/components/pending-action/pending-action-approval.tsx",
  "/components/work-item/create-work-item-dialog-form.tsx",
  "/components/task/task-details-sheet-body.tsx",
  "/components/notification/notification-menu.tsx",
  "/components/notification/notification-clear-dialog.tsx",
  "/components/shared/modals/create-workspace-modal.tsx",
  "/components/nav-projects-options-popover.tsx",
  "/components/nav-projects-item-menu.tsx",
  "/components/command-palette/command-palette-settings-items.tsx",
] as const;

/**
 * Modules that are part of the work route's first-paint chunks and still read a deferred
 * namespace, with the exact keys they may read per namespace (a template hole is `*`; bare
 * literal-key t() calls count under every namespace the file binds). Keys are stored without
 * the `ns:` prefix so this file never reads as a deferred-namespace user itself. The build fails for any
 * other module or any other key (see `findDeferredNamespaceUsers`), so a new deferred read in
 * a first-paint screen is a deliberate decision: either move the namespace into the first-paint
 * group, or add the key here with the reason it cannot paint before the deferred group lands.
 */
export const DEFERRED_NAMESPACE_ALLOWLIST: Readonly<
  Record<string, Readonly<Record<string, readonly string[]>>>
> = {
  // Renders nothing until `useTranslation(..).ready` reports the namespace loaded, and only
  // after an impersonation status request resolves, so it can never paint raw keys.
  "/components/god-mode/impersonation-banner.tsx": {
    instanceUsers: [
      "dynamic.impersonation.banner",
      "dynamic.impersonation.countdown",
      "dynamic.impersonation.exit",
    ],
  },
  // The bulk cycle/module/estimate actions are part of the bulk toolbar, which appears only after
  // the user selects work items, long after the deferred group has landed.
  "/components/agile/bulk-agile-actions.tsx": {
    agile: ["bulk.action"],
  },
  "/components/agile/bulk-agile-dialog.tsx": {
    agile: [
      "common.close",
      "common.cancel",
      "bulk.title",
      "bulk.description",
      "bulk.outcome.added",
      "bulk.outcome.already.*",
      "bulk.outcome.moved.*",
      "bulk.outcome.refused",
      "bulk.kindLabel",
      "bulk.kind.*",
      "bulk.none.*",
      "bulk.targetLabel.*",
      "bulk.cycleNote",
      "bulk.failed",
      "bulk.confirm",
    ],
  },
  // The two reads are the toasts after the user confirms inside the approval, which sits behind
  // its own namespace boundary in this module.
  "/components/pending-action/pending-action-approval-dialog.tsx": {
    pendingActions: ["dialog.executed", "dialog.cancelled"],
  },
  // The shell imports only `isForbiddenError`; the `settings` strings are in the access-denied
  // components, which render on settings routes (gated by the root route).
  "/components/settings/settings-access.tsx": {
    settings: [
      "accessDenied.title",
      "accessDenied.description",
      "accessDenied.checking",
      "accessDenied.loadErrorTitle",
      "accessDenied.loadErrorDescription",
    ],
  },
  // The key is the fallback message of a failed holiday import, which the user triggers.
  "/fetchers/service-calendar.ts": {
    serviceCalendars: ["clientErrors.importHolidays"],
  },
  // Drag handles upgrade after primary paint + an idle frame via useDeferredEnhancement.
  "/components/nav-projects-sortable.tsx": {
    workspace: ["projects.dragProject"],
  },
  // Sortable DnD announcements and refusals run only inside an active drag after enhancement mounts.
  "/components/project-list/use-project-list-sortable-dnd.ts": {
    workspace: [
      "projects.crossGroupMove",
      "projects.movedToPosition",
      "projects.saveTooLargeDrag",
    ],
  },
  // Write-status toasts wait for `whenAllNamespacesLoaded()` before resolving these keys,
  // including cold-reload reconciliation that surfaces an existing unsent intent.
  "/hooks/use-project-list-preference.ts": {
    workspace: [
      "projects.saveConflict",
      "projects.saveTooLarge",
      "projects.saveFailed",
      "projects.savePending",
    ],
  },
};
