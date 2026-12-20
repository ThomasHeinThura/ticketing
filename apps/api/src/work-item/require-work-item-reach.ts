import { and, eq, isNull } from "drizzle-orm";
import type { Context, Next } from "hono";
import { HTTPException } from "hono/http-exception";
import db, { schema } from "../database";
import { hasParkedIdempotentReplay } from "../middleware/idempotency";
import { policyShadowEnabled } from "../permissions/shadow-config";
import {
  markShadowLegacyAuthorizationUnknown,
  setShadowLegacyAuthorization,
} from "../permissions/shadow-context";
import {
  loadProjectAncestorIdsForRequest,
  loadProjectOwnerTeamId,
} from "../project/hierarchy.repository";
import {
  projectCapabilityRefused,
  projectReadDecision,
} from "../utils/has-project-reach";
import { isCustomerPrincipal } from "../utils/is-customer-principal";
import {
  WORK_ITEM_REACH_MARK,
  type WorkItemReachMark,
} from "../utils/reach-mark";
import { validateWorkspaceAccess } from "../utils/validate-workspace-access";

/**
 * `GET /api/work-items/{key}` middleware: resolves the caller's workspace reach from the
 * work item's own key, via a genuine DB lookup, and sets `workspaceId` in context for
 * downstream workspace access. Project-scoped reads also evaluate the registered
 * capability against the canonical target authority in this middleware.
 *
 * A LOCAL middleware, not an addition to the shared `workspace-access-middleware.ts`
 * (`workspaceAccess.fromProject`/`fromTaskId`/etc.), deliberately -- see #20 in
 * `AGENTS.md`'s do-not list ("let two lanes edit the same file... concurrently") and this
 * project's own "partition by file" guidance. It also behaves DIFFERENTLY from every
 * `workspaceAccess.*` lookup source: those return a generic `400 Workspace ID could not
 * be determined` when the looked-up id doesn't resolve (`get-project.ts`'s own route
 * docs this for an unknown project id) -- but this task's own verification requirement is
 * explicit: "the two read routes return ... 404 on a nonexistent key". A `work_item.key`
 * that resolves to no row is a genuinely missing RESOURCE, not a malformed request, so
 * this middleware 404s instead of reusing the generic-lookup 400.
 *
 * `validateWorkspaceAccess` still governs "exists, but caller isn't a member of its
 * workspace" -- but UNLIKE every other `workspaceAccess.*`-gated route in this codebase,
 * that is answered here with 404, not 403 (#23's mandatory Opus security review of PR
 * #261, finding F2). `work_item.key` is `{project.slug}-{number}` -- low-entropy and
 * guessable, the first such identifier in this codebase (contrast the cuid2 every other
 * `workspaceAccess.*`-gated route addresses, where #8's own Opus review found "no
 * enumeration primitive"). A 403-vs-404 split on a guessable key lets a caller enumerate,
 * across the whole instance and without ever touching a tenant they belong to, which
 * project slugs exist anywhere and roughly how many work items each holds. It also
 * disagreed with `tests/permissions/matrix.fixture.json`, which this same PR regenerated
 * and which already declares `"outOfReach": "404 not_found"` for every role on this
 * route -- the declared answer and the live answer must not disagree (the whole reason
 * `require-workspace-capability.ts`'s policy-registry machinery exists). So a 403 from
 * `validateWorkspaceAccess` here is caught and re-thrown as 404, making "not yours" and
 * "not there" indistinguishable from the outside -- this route deliberately does NOT
 * match the broader "no 404-for-out-of-reach path live anywhere in this codebase today"
 * gap `workspace/policy.ts`'s file comment documents elsewhere: this route is new, owns
 * its own middleware, and its identifier is newly guessable, so closing the gap here does
 * not require touching the shared `workspace-access-middleware.ts` other routes still use.
 */
/**
 * Reach mode for `requireWorkItemReach`. PROJECT reach is the DEFAULT: every
 * item-scoped route declares `reach: "required"` on the `work_item` scope, so the caller
 * must be able to reach the item's project (404 when not, 403 when reachable but lacking
 * the registered capability), exactly as the policy and the permission matrix declare.
 * Workspace-only reach is an explicit opt-out that must name its reason, so a new route
 * cannot silently inherit the weaker check. `work-item-reach-guard.test.ts` fails on any
 * opt-out without a reason.
 */
export type WorkItemReachOptions =
  | {
      readonly requireProjectReach?: true;
      /**
       * For WRITE routes whose next gate is the key-aware `requireWorkspaceCapability` /
       * handler capability check: an API-key credential still needs project reach here
       * (404), but its key SCOPE is decided by that downstream gate (which still speaks the
       * stored legacy statements). The key identity now carries its stored capability subset
       * (#750), so the owner's own project authority is still enforced here (#724). Session
       * callers are unaffected.
       */
      readonly deferApiKeyCapability?: boolean;
      /**
       * Decide REACH only; the handler owns the capability decision (approvals, whose
       * named-approver and CAB predicates it evaluates itself). Used so reach is resolved
       * before request validation without second-guessing those predicates.
       */
      readonly deferCapability?: boolean;
      /** Allow archived rows only for explicitly opted-in read-only GET routes. */
      readonly allowArchivedForRead?: true;
      /**
       * Resolve an old-key alias only while a replay is already parked for this exact keyed
       * request. The strict terminal step still consumes that replay before the handler, so this
       * never makes a first write follow an alias; it only lets a move route's post-terminal
       * receipt revalidator see the current row before answering the parked response.
       */
      readonly resolveAliasForParkedReplay?: true;
      /**
       * Allow an archived row only while this exact keyed write already has a parked
       * replay. First executions still see the ordinary active-row 404; the replay
       * revalidator then decides whether the archived receipt is still exact.
       */
      readonly allowArchivedForParkedReplay?: true;
    }
  | {
      readonly requireProjectReach: false;
      readonly workspaceReachOnlyReason: string;
      /** No project reach is resolved on this branch, so there is no capability to defer. */
      readonly deferApiKeyCapability?: never;
      readonly deferCapability?: never;
      readonly allowArchivedForRead?: never;
      readonly resolveAliasForParkedReplay?: never;
      readonly allowArchivedForParkedReplay?: never;
    };

export { WORK_ITEM_REACH_MARK, type WorkItemReachMark };

export function requireWorkItemReach(
  idKey = "key",
  options: WorkItemReachOptions = {},
) {
  const projectReach = options.requireProjectReach !== false;
  const middleware = async (c: Context, next: Next) => {
    markShadowLegacyAuthorizationUnknown(c);
    const userId = c.get("userId");
    if (!userId) {
      throw new HTTPException(401, { message: "Unauthorized" });
    }

    const key = c.req.param(idKey);
    if (!key) {
      throw new HTTPException(400, { message: "Missing work item key" });
    }
    if (options.allowArchivedForRead && c.req.method !== "GET") {
      throw new HTTPException(500, {
        message: "Archived work-item access is only valid for GET requests",
      });
    }
    // T4 (independent Opus security review of PR #271, delta round): a NUL byte in `key`
    // reached the `eq(schema.workItemTable.key, key)` lookup below unvalidated -- Postgres
    // `text` rejects a NUL outright, so this used to throw an unhandled error and 500
    // before `workItemKeyParam`'s own schema (`schema.ts`) ever gets a chance to run: this
    // middleware is registered ahead of the request validators (`openapi.ts`'s own
    // comment), and reads the raw, unvalidated param for exactly that reason. Answered as
    // 400, the same as the adjacent "missing key" check above, since a NUL-bearing key is
    // a malformed request, not a missing resource -- consistent with this route already
    // treating an empty key as 400, not 404.
    if (key.includes("\u0000")) {
      throw new HTTPException(400, { message: "Invalid work item key" });
    }

    // #202 / PR #204's freeze invariant: a soft-deleted project's rows are frozen for
    // its 30-day recovery window, answered as 404 everywhere the subject resolves to a
    // project (`task/index.ts`'s upload-URL guard, `getProjectWorkspaceId`'s doc comment
    // in `utils/assert-assignable-user.ts`, and this route's own sibling,
    // `create-work-item.ts`'s `isNull(projectTable.deletedAt)` filter). `work_item`
    // belongs to exactly one project, so the inner join + `isNull` filter is applied
    // directly here (as `task/index.ts`'s own upload-URL guard does, rather than through
    // `getProjectWorkspaceId`, which takes a project id, not a work-item key) -- a
    // soft-deleted project's work item now 404s exactly like a nonexistent key, never
    // distinguishing the two from the outside, consistent with F2 above.
    // Issue #276: the work item's OWN `deleted_at`/`archived_at` are checked here too,
    // not only its project's. Filed before #23's delete slice existed ("nothing sets
    // those columns today"), it became live once PR #433 added `DELETE
    // /api/work-items/{key}` (a real soft-delete). Every route mounted with this
    // middleware -- `GET`/`PATCH /work-items/{key}`, assign/unassign, rank, parent
    // attach/detach, the tree, watch/unwatch, transitions, comment create, and the
    // attachment routes -- shares this one lookup, so the guard is added here once
    // rather than in each caller. `archived_at` is included alongside `deleted_at` even
    // though nothing writes it for `work_item` yet (no archive route exists) -- several
    // sibling controllers that bypass this middleware already treat the two identically
    // (`assign-work-item.ts`, `rank-work-item.ts`'s `target.archivedAt || target.deletedAt`,
    // `unassign-work-item.ts`'s inline check in `index.ts`), so this keeps every
    // single-item route answering the same way once an archive mechanism does land,
    // instead of leaving this one entry point to be remembered later. No route today
    // needs to reach a soft-deleted/archived work item through this middleware -- there
    // is no undelete/restore route for `work_item` in this codebase (grepped) -- so
    // nothing legitimate is broken by tightening it.
    // Issue #8, Slice 2: `id` and `projectId` are added to this SAME select -- no new
    // query, no new round trip -- so the shadow middleware's `RowScope` construction can
    // see a genuine, already-loaded work-item/project scope for this route. Read only by
    // `apps/api/src/permissions/shadow-middleware.ts`; the legacy check below still reads
    // `workItem.workspaceId` alone, unchanged.
    const workItemQuery =
      policyShadowEnabled || projectReach
        ? db
            .select({
              id: schema.workItemTable.id,
              projectId: schema.workItemTable.projectId,
              workspaceId: schema.workItemTable.workspaceId,
              organisationId: schema.workspaceTable.organisationId,
            })
            .from(schema.workItemTable)
            .innerJoin(
              schema.projectTable,
              eq(schema.workItemTable.projectId, schema.projectTable.id),
            )
            .innerJoin(
              schema.workspaceTable,
              eq(schema.workspaceTable.id, schema.workItemTable.workspaceId),
            )
        : db
            .select({
              id: schema.workItemTable.id,
              projectId: schema.workItemTable.projectId,
              workspaceId: schema.workItemTable.workspaceId,
            })
            .from(schema.workItemTable)
            .innerJoin(
              schema.projectTable,
              eq(schema.workItemTable.projectId, schema.projectTable.id),
            );
    const findByKey = (lookupKey: string) =>
      workItemQuery
        .where(
          and(
            eq(schema.workItemTable.key, lookupKey),
            isNull(schema.workItemTable.deletedAt),
            options.allowArchivedForRead ||
              (options.allowArchivedForParkedReplay === true &&
                hasParkedIdempotentReplay(c))
              ? undefined
              : isNull(schema.workItemTable.archivedAt),
            isNull(schema.projectTable.deletedAt),
          ),
        )
        .limit(1);
    let [workItem] = await findByKey(key);

    // `RH-12`: a cross-project move re-keys the item and records the old key in
    // `work_item_key_alias`. A READ of the old key resolves through the alias to the item's
    // current key and answers a permanent redirect, but only AFTER every reach and capability
    // check below ran against the real, current row: an alias never grants access, and a caller
    // who cannot reach the moved item gets the same 404 as for any unknown key. Writes never
    // follow an alias, so an old key can never mutate the item by accident. The single opt-in
    // exception is a write route with a replay ALREADY parked for this exact keyed request: the
    // strict terminal step consumes that replay instead of the handler, and the write still
    // receives no redirect.
    let redirectToKey: string | undefined;
    const parkedReplayAlias =
      options.resolveAliasForParkedReplay === true &&
      hasParkedIdempotentReplay(c);
    if (
      !workItem &&
      (c.req.method === "GET" || c.req.method === "HEAD" || parkedReplayAlias)
    ) {
      const [alias] = await db
        .select({ currentKey: schema.workItemTable.key })
        .from(schema.workItemKeyAliasTable)
        .innerJoin(
          schema.workItemTable,
          eq(schema.workItemKeyAliasTable.workItemId, schema.workItemTable.id),
        )
        .where(eq(schema.workItemKeyAliasTable.oldKey, key))
        .limit(1);
      if (alias && alias.currentKey !== key) {
        [workItem] = await findByKey(alias.currentKey);
        if (workItem) redirectToKey = alias.currentKey;
      }
    }

    if (!workItem) {
      throw new HTTPException(404, { message: "Work item not found" });
    }

    // Shadow-only facts from this authoritative row. Expose them before reach validation
    // so a denied request can still be compared against its declared row scope. These
    // context values do not affect the legacy decision below.
    c.set("workspaceId", workItem.workspaceId);
    c.set("workspaceIdSource", "row");
    c.set("workItemId", workItem.id);
    c.set("projectId", workItem.projectId);
    c.set("policyScopeResource", "work_item");
    // Same-query persisted project/workspace facts let the observer evaluate canonical
    // membership independently of this middleware's native reach result. Current schema
    // has no hierarchy or owner-team columns, so those remain explicit empty facts.
    // PR-2: inherited project membership, read at call time.
    const ancestorProjectIds = await loadProjectAncestorIdsForRequest(
      c,
      db,
      workItem.workspaceId,
      workItem.projectId,
    );
    const ownerTeamId = await loadProjectOwnerTeamId(
      db,
      workItem.workspaceId,
      workItem.projectId,
    );
    if (policyShadowEnabled && "organisationId" in workItem) {
      c.set("projectReachFacts", {
        projectId: workItem.projectId,
        workspaceId: workItem.workspaceId,
        organisationId: workItem.organisationId,
        ancestorProjectIds,
        ownerTeamId,
      });
    }

    const apiKey = c.get("apiKey");
    try {
      await validateWorkspaceAccess(userId, workItem.workspaceId, apiKey?.id);
    } catch (error) {
      if (error instanceof HTTPException && error.status === 403) {
        setShadowLegacyAuthorization(c, "denied");
        throw new HTTPException(404, { message: "Work item not found" });
      }
      throw error;
    }

    if (projectReach) {
      const organisationId =
        "organisationId" in workItem &&
        (typeof workItem.organisationId === "string" ||
          workItem.organisationId === null)
          ? workItem.organisationId
          : null;
      const decision = await projectReadDecision(c, userId, {
        projectId: workItem.projectId,
        workspaceId: workItem.workspaceId,
        organisationId,
        workItemId: workItem.id,
        ancestorProjectIds,
        ownerTeamId,
      });
      if (!decision) {
        throw new HTTPException(500, {
          message: "Project read policy could not be determined",
        });
      }
      if (!decision.reachable) {
        setShadowLegacyAuthorization(c, "denied");
        throw new HTTPException(404, { message: "Work item not found" });
      }
      if (
        projectCapabilityRefused(decision, {
          deferCapability: options.deferCapability,
          deferApiKeyCapability: options.deferApiKeyCapability,
          isApiKey: Boolean(apiKey),
        })
      ) {
        setShadowLegacyAuthorization(c, "denied");
        throw new HTTPException(403, { message: "Insufficient permissions" });
      }
      // The `customer` role is organisation-scope and portal-only (`rbac.md` § "The
      // customer role is special"); the permission matrix declares `403 forbidden` for it
      // on every item-scoped agent route even inside reach, including re-ranking (`WI-13`:
      // customers rank only their own organisation's backlog, which nothing here can yet
      // express, so it fails closed). A `customer` workspace role or a customer-side
      // person never acts through the agent API, whatever project role it was given.
      if (await isCustomerPrincipal(userId, workItem.workspaceId)) {
        setShadowLegacyAuthorization(c, "denied");
        throw new HTTPException(403, { message: "Insufficient permissions" });
      }
    }

    setShadowLegacyAuthorization(c, "allowed");
    if (
      redirectToKey !== undefined &&
      (c.req.method === "GET" || c.req.method === "HEAD")
    ) {
      const url = new URL(c.req.url);
      const oldSegment = encodeURIComponent(key);
      url.pathname = url.pathname
        .split("/")
        .map((segment) =>
          segment === oldSegment || segment === key
            ? encodeURIComponent(redirectToKey)
            : segment,
        )
        .join("/");
      return c.redirect(`${url.pathname}${url.search}`, 308);
    }
    return next();
  };
  const mark: WorkItemReachMark = {
    projectReach,
    ...(options.requireProjectReach === false
      ? { workspaceReachOnlyReason: options.workspaceReachOnlyReason }
      : {}),
  };
  return Object.assign(middleware, { [WORK_ITEM_REACH_MARK]: mark });
}
