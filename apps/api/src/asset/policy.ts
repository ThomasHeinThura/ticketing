import type { PolicyMap } from "@taskdesk/permissions";

/**
 * `GET /api/asset/{id}` — issue #8's own H2 section names this route as the canonical
 * example of the failure H2 exists to refuse: it was registered above the app-wide auth
 * guard in `apps/api/src/index.ts`, so `isWithinAuthGuardScope()`
 * (`packages/permissions/src/route-coverage.ts`) correctly refused to let it be declared
 * `capability` -- stamping one anyway would have turned the coverage gate green with zero
 * runtime change, while the route kept serving above the guard. Fixed alongside this
 * classification (issue #8's integration pass): the route's registration was moved below
 * the guard in `index.ts` (see that file's comment at the route), so the declaration below
 * now describes what the runtime actually enforces, not an aspiration.
 *
 * **Not actually public.** `authGuard` authenticates every caller (session, personal
 * API key, MCP key, or OAuth bearer) and populates `userId` / `apiKey`; `loadReachableAsset`
 * (`apps/api/src/utils/authorize-asset-access.ts`) fails closed with 401 if `userId` is missing,
 * then folds `reachableWorkspacePredicate(asset.workspaceId, userId, apiKeyId)`
 * (`apps/api/src/utils/workspace-access-middleware.ts`) into the same query that loads the
 * asset row -- a 404 covers both "no such asset" and "not a platform admin or member of the
 * asset's own workspace" (#317 S1/S4, closing the existence-and-timing oracle #307/#338 left
 * open on this route). Since #720 there IS a project-reach check on this path: the asset
 * belongs to a project (and may be bound to a task in it), so `requireAssetProjectReach`
 * (`authorize-asset-access.ts`) also requires the caller to reach that project, and an
 * out-of-reach asset answers the same 404 as a missing one. The policy stays workspace-scoped
 * because the capability this route enforces is still `workspace:read` on the workspace; the
 * project reach is carried by the route's middleware mark, which
 * `tests/permissions/project-reach-guard.test.ts` requires.
 *
 * **`scope: "workspace"`, not `project` or `work_item`.** The asset table
 * (`apps/api/src/database/schema.ts`) carries `workspaceId`, `projectId` and optional
 * `taskId`/`activityId` columns, so a narrower scope was plausible before reading
 * `loadReachableAsset` -- but the runtime check only ever evaluates `asset.workspaceId`.
 * Declaring `project` or `work_item` here would assert an authority boundary this route does
 * not actually enforce, exactly the false-precision this registry exists to refuse.
 * `scopeSource: "row"`: the workspace id is read from the same query that loads the asset by
 * its path `{id}`, never from a request parameter -- this route names no `workspaceId` of
 * its own.
 *
 * **`capability: "workspace:read"`, reused for the same reason `label/policy.ts` reuses it
 * for its own workspace-membership-only reads (see that file's own comment).** rbac.md's
 * Attachments group (`docs/01-architecture/rbac.md`) has `attachment:create`,
 * `attachment:delete_own` and `attachment:delete_any` but no `attachment:read` -- there is no
 * capability in the closed list that names "read an attachment" at all. `workspace:read` is
 * every built-in role from `viewer` up (`docs/01-architecture/rbac.md` § "Built-in roles"),
 * matching the read access this route grants to workspace members after the capability check.
 * Recorded here as a gap for #7 to
 * resolve (a dedicated `attachment:read` capability would be the precise fix), the same way
 * `invitation/policy.ts` and `workspace/policy.ts` already record their own reuse gaps.
 *
 * No `sessionOnly`: unlike the native organization routes the 2026-09-08 decision log entry
 * covers, this is a plain authenticated data read with no accept/reject/cancel-style session
 * semantics, and no sibling GET route in this batch (e.g. `label/policy.ts`'s
 * workspace-scoped reads) declares it either -- a personal API key or MCP key reaching this
 * route is the intended, documented shape (see `docs/01-architecture/rbac.md` § "MCP — the
 * same RBAC, not a second one").
 */
export const assetPolicies = {
  "GET /api/asset/{id}": {
    capability: "workspace:read",
    scope: "workspace",
    scopeSource: "row",
    reach: "required",
  },
} as const satisfies PolicyMap;
