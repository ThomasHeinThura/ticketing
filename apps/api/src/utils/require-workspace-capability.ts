import {
  BUILT_IN_ROLES,
  type BuiltInRoleKey,
  type Capability,
  expandCapabilities,
} from "@taskdesk/permissions";
import type { Context, Next } from "hono";
import { HTTPException } from "hono/http-exception";
import { type Executor, executorOrDefault } from "../database/executor";
import {
  markShadowLegacyAuthorizationUnknown,
  setShadowLegacyAuthorization,
} from "../permissions/shadow-context";
import {
  expandedRoleCapabilities,
  findWorkspaceRoleByKey,
} from "../permissions/workspace-role-authority.repository";
import { findRoleIsSystem } from "./access-lookups.repository";
import {
  type ApiKeyPermissionScope,
  apiKeyHasCapabilityScope,
} from "./require-api-key-permission-scope";
import {
  serviceKeyHolds,
  serviceKeyOfCredential,
  serviceKeyOfRequest,
} from "./service-key-gate";
import {
  isGenuineBuiltInRoleGrant,
  isUnambiguousMembership,
  workspaceMemberRoles,
} from "./workspace-member-roles";

/** Anything `db` or `db.transaction`'s callback argument can run a `select` through. */
type DbOrTx = Executor;

function apiKeyHasCapability(
  apiKey: ApiKeyPermissionScope | undefined,
  capability: Capability,
): boolean {
  return apiKeyHasCapabilityScope(apiKey, capability);
}

/**
 * Require the caller's OWN, freshly-read workspace role to hold `capability` — evaluated
 * against the CANONICAL capability vocabulary (`@taskdesk/permissions`'s `BUILT_IN_ROLES`,
 * documented in `docs/01-architecture/rbac.md`), never the inherited better-auth-shaped
 * `{ resource: action[] }` statements `requireWorkspacePermission`
 * (`require-workspace-permission.ts`) reads.
 *
 * WHY THIS FILE EXISTS — the defect it closes. `POST
 * /api/workspace/{workspaceId}/transfer-ownership` used to declare the capability
 * `workspace:manage_members` in its route policy (metadata only — nothing wired it to a
 * runtime check) while its ACTUAL authority came from a hardcoded string comparison inside
 * `transferWorkspaceOwnership`'s transaction: `caller.role !== "owner"`. That produced THREE
 * different answers to "who may transfer ownership": the route policy said
 * `workspace:manage_members`, the permission-matrix fixture (generated from the route
 * policy) therefore read `manager → allow`, and the only role that could actually call the
 * route successfully was `owner`. This module is what makes the declared capability
 * (`workspace:transfer_ownership`, granted only to `owner` — rbac.md § Capabilities) the
 * thing the runtime actually checks, so the three answers can never disagree again.
 *
 * DELIBERATELY NOT `requireWorkspacePermission` + `requireWorkspaceRoleAuthority`. Those two
 * read `workspace_role.permission`, the inherited better-auth statements shape, which has no
 * notion of `workspace:transfer_ownership` (or of `manager`/`lead`/`customer` at all — those
 * three TaskDesk roles are not defined on the better-auth `ac` side, only in
 * `@taskdesk/permissions`'s `BUILT_IN_ROLES`). Re-keying the seeded rows to the
 * `workspace:*` vocabulary is #7's capability migration, not this lane's. This module reads
 * the caller's plain `workspace_member.role` string (the same column
 * `requireWorkspaceMembership` and the controller's own in-transaction check read) and asks
 * only whether that string names a `BUILT_IN_ROLES` key whose (compiled) capability set
 * includes `capability` — which today means exactly `"owner"`, because `owner` is the only
 * built-in role `workspace:transfer_ownership` is granted to, and there is nowhere yet a
 * custom, editable role could acquire it (`role.capabilities` — the NEW capability-string
 * column — does not exist on `workspace_role` yet; only `.permission`, the legacy shape,
 * does). An unrecognised role string (a custom role's own kebab-slug `key`) simply holds no
 * built-in capability at all here and is refused, which is the correct, fail-closed answer
 * until that migration lands.
 *
 * NO INSTANCE-ADMIN BYPASS, ON PURPOSE. Unlike `requireWorkspaceRoleAuthority`, this
 * middleware never calls `isInstanceAdmin`. `transferWorkspaceOwnership`'s own doc comment
 * already establishes the intended behaviour: "An instance admin who is not this workspace's
 * owner fails that read exactly like anyone else." Adding a bypass here — even a
 * fail-closed one resolved from the caller's own row, the way that other middleware does for
 * the two S4 mutation routes — would be inventing new behaviour this route never had; it
 * would also number a NINTH bypass to be tracked separately. There is nothing to bypass:
 * this function only reads `workspace_member.role`, exactly like the in-transaction check
 * it runs alongside.
 *
 * TWO INDEPENDENT CHECKS, ONE SHARED ANSWER. This middleware runs BEFORE the handler, outside
 * any transaction — the same shape every other S4/S5 write route's authority gate runs in.
 * `transferWorkspaceOwnership`'s in-transaction re-read of `workspace_member.role` under
 * `pg_advisory_xact_lock` still runs afterwards, unchanged in its OWN role, as the
 * concurrency-safety check that makes two simultaneous transfers from the same owner mutually
 * exclusive (see that file and `workspace-membership-writes-negative.test.ts`'s concurrent
 * probe). Both checks now call `builtInRoleHasCapability` — the same function, reading the
 * same `BUILT_IN_ROLES` data and (issue #318) the same `workspace_role.is_system` genuine-row
 * check — so they can never independently drift out of agreement the way the declared policy
 * and the old hardcoded check did.
 */
export function requireWorkspaceCapability(capability: Capability) {
  return async (c: Context, next: Next) => {
    markShadowLegacyAuthorizationUnknown(c);
    const workspaceId = c.get("workspaceId");
    const userId = c.get("userId");
    if (!workspaceId || (!userId && !serviceKeyOfRequest(c))) {
      setShadowLegacyAuthorization(c, "denied");
      throw new HTTPException(403, { message: "Insufficient permissions" });
    }

    try {
      await assertCallerHasCapability(
        workspaceId,
        userId,
        capability,
        capabilityCredential(
          c.get("apiKey") as ApiKeyPermissionScope | undefined,
        ),
      );
    } catch (error) {
      if (error instanceof HTTPException && error.status === 403) {
        setShadowLegacyAuthorization(c, "denied");
      }
      throw error;
    }

    setShadowLegacyAuthorization(c, "allowed");

    return next();
  };
}

export type CapabilityCredential =
  | { kind: "session" }
  | { kind: "api_key"; scope: ApiKeyPermissionScope };

/** Make the authenticated credential explicit at every manual capability call site. */
export function capabilityCredential(
  apiKey: ApiKeyPermissionScope | undefined,
): CapabilityCredential {
  return apiKey ? { kind: "api_key", scope: apiKey } : { kind: "session" };
}

/**
 * The non-middleware twin of `requireWorkspaceCapability`, for a FIELD-level check that can
 * only run after the request body has been parsed (route `middleware` runs before Hono's
 * request validators -- `apiRouter`'s own comment in `../openapi.ts` -- so a check that needs
 * `c.req.valid("json")` cannot live in the `middleware` array at all).
 *
 * `PATCH /api/work-items/{key}` is the first caller: the route's declared policy capability
 * (`work_item:update`) is necessary but not sufficient when the body sets `priority` --
 * `docs/01-architecture/rbac.md` scopes that field to `work_item:set_priority` specifically
 * -- so the handler calls this directly, after body validation, instead of a second
 * `middleware` entry.
 *
 * Deliberately the SAME resolution as the middleware above (`workspaceMemberRoles` +
 * `isUnambiguousMembership` + `builtInRoleHasCapability`), factored out rather than
 * reimplemented, so a field-level gate and the route-level gate can never independently
 * drift out of agreement -- the exact failure this module's own file comment documents for
 * `transferWorkspaceOwnership`'s in-transaction re-check.
 *
 * TWO CONTRACT NOTES FOR ANY FUTURE CALLER (S6, independent Opus security review of PR
 * #271 -- safe today, but a trap for a caller that doesn't hold both):
 *
 * 1. `workspaceId` MUST be a server-resolved id, read from a row a reach/access
 *    middleware already loaded (e.g. `c.get("workspaceId")` as `requireWorkItemReach`
 *    sets it) -- **never** taken from request input (a body field, a query parameter, a
 *    header). This function only checks whether the caller holds `capability` IN the
 *    workspace it is given; it cannot tell whether that workspace is the one the caller's
 *    write will actually land in. A future field-level call that trusted a body- or
 *    query-supplied `workspaceId` would check authority in workspace A and let the
 *    handler write workspace B -- a confused-deputy gap this function cannot detect on
 *    its own.
 * 2. The caller's capability is intersected with the authenticated API key's own stored
 *    resource/action permissions. A role grant cannot widen a missing or narrower key
 *    scope; a browser session has no API-key scope and follows the role check alone.
 */
export async function assertCallerHasCapability(
  workspaceId: string,
  userId: string | null,
  capability: Capability,
  credential: CapabilityCredential,
  executor: DbOrTx = executorOrDefault(),
): Promise<void> {
  if (
    credential.kind === "api_key" &&
    !apiKeyHasCapability(credential.scope, capability)
  ) {
    throw new HTTPException(403, { message: "Insufficient API key scope" });
  }
  // AK-7: a workspace service key holds exactly its stored subset in its own workspace; there
  // is no membership row to read.
  const service =
    credential.kind === "api_key"
      ? serviceKeyOfCredential(credential.scope)
      : null;
  if (service) {
    if (!serviceKeyHolds(service, workspaceId, capability))
      throw new HTTPException(403, { message: "Insufficient permissions" });
    return;
  }
  if (!userId) {
    throw new HTTPException(403, { message: "Insufficient permissions" });
  }
  // Fail-closed against duplicate `workspace_member` rows for this pair
  // (`workspace_member` has no unique constraint on
  // `(workspace_id, user_id)` -- `workspaceMemberRoles`'s doc comment):
  // the capability is granted only when EVERY row for the pair grants it,
  // never when an arbitrary one does. `roles.length === 0` is checked
  // explicitly rather than relying on `.every()` alone -- `[].every(...)`
  // is vacuously `true` in JS, which would silently grant a non-member
  // every capability.
  const roles = await workspaceMemberRoles(executor, workspaceId, userId);

  // ONE predicate, shared with `transferWorkspaceOwnership`'s own
  // in-transaction check, so the two cannot reduce the same rows
  // differently. They used to: this gate reduced with `.every(...)` while
  // the controller reduced with `length !== 1`, so for `["owner", "owner"]`
  // the gate GRANTED and the controller REFUSED. Fail-closed, and therefore
  // not an escalation -- but it locked the only owner out of the transfer
  // route while nobody else held the capability, making ownership unmovable
  // without database surgery. Found by the independent security review of
  // pull request #77.
  //
  // `isUnambiguousMembership` subsumes the old `roles.length === 0` guard
  // (which existed because `[].every(...)` is vacuously `true` in JS and
  // would have granted a non-member every capability) and additionally
  // denies the duplicated-row case instead of reasoning about it. Refusing
  // to answer when the membership state is corrupt is the fail-closed
  // reading, and issue #88's `UNIQUE (workspace_id, user_id)` constraint
  // makes that case unreachable once it lands.
  if (
    !isUnambiguousMembership(roles) ||
    !(await builtInRoleHasCapability(
      workspaceId,
      roles[0],
      capability,
      executor,
    ))
  ) {
    throw new HTTPException(403, { message: "Insufficient permissions" });
  }
}

/**
 * `assertCallerHasCapability` with the alternate-path branch a `PolicyMap` route expresses
 * as `orSelfTarget` -- the shape `POST /api/work-items/{key}/assign` needs, and the one
 * `task/policy.ts`'s own comment named as not honestly declarable before that route
 * existed. ONE predicate, shared with the strict function above: the same role read, the
 * same `isUnambiguousMembership` fail-closed rule, the same `builtInRoleHasCapability`
 * (#318's genuine-row check).
 *
 * `isSelfTarget` is the CALLER's computation of the field the declared policy's predicate
 * names (`body.assigneeId === identity.personId`). It has to be passed in because the body
 * is only parsed in the handler -- middleware runs before it exists (the same reason
 * `PATCH /api/work-items/{key}` checks `work_item:set_priority` in its handler). Passing
 * `true` unconditionally would widen authority; the route's declared policy is the
 * contract this function implements, and the two are reviewed together.
 */
export async function assertCallerHasCapabilityOrSelf(
  workspaceId: string,
  userId: string,
  capability: Capability,
  selfCapability: Capability,
  isSelfTarget: boolean,
  apiKey?: ApiKeyPermissionScope,
): Promise<void> {
  const roles = await workspaceMemberRoles(
    executorOrDefault(),
    workspaceId,
    userId,
  );
  if (!isUnambiguousMembership(roles)) {
    throw new HTTPException(403, { message: "Insufficient permissions" });
  }
  if (
    apiKeyHasCapability(apiKey, capability) &&
    (await builtInRoleHasCapability(workspaceId, roles[0], capability))
  ) {
    return;
  }
  if (
    isSelfTarget &&
    apiKeyHasCapability(apiKey, selfCapability) &&
    (await builtInRoleHasCapability(workspaceId, roles[0], selfCapability))
  ) {
    return;
  }
  throw new HTTPException(403, { message: "Insufficient permissions" });
}

/**
 * Enforce the capability-policy `orOwner` shape for a row already resolved through
 * workspace reach. Both alternatives remain intersected with the caller's API-key scope;
 * an owner predicate alone never grants access. The route policy and its row facts remain
 * the source of which two capabilities are allowed to reach this helper.
 */
export async function assertCallerHasCapabilityOrOwner(
  workspaceId: string,
  userId: string,
  capability: Capability,
  ownerCapability: Capability,
  isOwner: boolean,
  credential: CapabilityCredential,
  executor: DbOrTx = executorOrDefault(),
): Promise<void> {
  const roles = await workspaceMemberRoles(executor, workspaceId, userId);
  if (!isUnambiguousMembership(roles)) {
    throw new HTTPException(403, { message: "Insufficient permissions" });
  }

  const role = roles[0];
  const credentialAllows = (required: Capability) =>
    credential.kind === "session" ||
    apiKeyHasCapability(credential.scope, required);

  if (
    credentialAllows(capability) &&
    (await builtInRoleHasCapability(workspaceId, role, capability, executor))
  ) {
    return;
  }
  if (
    isOwner &&
    credentialAllows(ownerCapability) &&
    (await builtInRoleHasCapability(
      workspaceId,
      role,
      ownerCapability,
      executor,
    ))
  ) {
    return;
  }
  throw new HTTPException(403, { message: "Insufficient permissions" });
}

/**
 * Does the built-in role named `role` hold `capability`, per the compiled
 * `BUILT_IN_ROLES` capability data (`@taskdesk/permissions`) — implications expanded, exactly
 * as `capabilityGrid()` (the permission-matrix fixture generator) computes it.
 *
 * Exported (rather than kept private to this module) so
 * `transferWorkspaceOwnership`'s own in-transaction check can call the identical function —
 * see that file. A role string that names no `BUILT_IN_ROLES` key (a custom, editable role's
 * own slug) holds no built-in capability here and returns `false`: fail-closed, never a
 * silent "unknown means allow".
 */
export async function builtInRoleHasCapability(
  workspaceId: string,
  role: string | null | undefined,
  capability: Capability,
  executor: DbOrTx = executorOrDefault(),
): Promise<boolean> {
  if (!role) return false;

  // The canonical `role` row is the source of truth for every non-owner key (owner decision,
  // 23 Oct): a custom role's capabilities live only there, and the six seeded built-in rows hold
  // the compiled lists. `owner` is never read from a row: compiled, so an administrator can never
  // edit the workspace creator's authority away.
  if (role !== "owner") {
    const row = await findWorkspaceRoleByKey(executor, workspaceId, role);
    if (row) {
      // A custom row squatting on a built-in key is never trusted as that built-in (issue #318).
      if (Object.hasOwn(BUILT_IN_ROLES, role) && !row.isSystem) return false;
      return expandedRoleCapabilities(row.capabilities).has(capability);
    }
  }

  // No canonical row: the transitional legacy path for a built-in name. `Object.hasOwn`, not
  // `role in BUILT_IN_ROLES` -- `in` also matches `Object.prototype` members (`"constructor"`,
  // `"toString"`, `"__proto__"`), whose `capabilities` is undefined and would throw in
  // `expandCapabilities`. A `workspace_member.role` of that shape is reachable through role
  // creation, so this is a live guard, not a defensive one.
  if (!Object.hasOwn(BUILT_IN_ROLES, role)) return false;
  const key = role as BuiltInRoleKey;
  if (!expandCapabilities(BUILT_IN_ROLES[key].capabilities).has(capability)) {
    // Cheap and DB-free: most (role, capability) pairs fail here, so the genuine-row
    // check below only ever runs for a pair that would otherwise be granted.
    return false;
  }
  return isGenuineBuiltInRoleAssignment(executor, workspaceId, key);
}

/**
 * Is `role` -- a `BUILT_IN_ROLES` key that `workspaceId`'s `workspace_member.role` column
 * names -- backed by a GENUINE seeded row, rather than a custom row that merely shares the
 * name? Issue #318 (security), Opus review of PR #315, finding S2: before this function
 * existed, `builtInRoleHasCapability` granted a built-in's full capability set to any
 * `workspace_member.role` string equal to a `BUILT_IN_ROLES` key, with no way to tell a
 * genuine seeded row (`seed-default-workspace-roles.ts`, `create-workspace.ts`) from a
 * custom row `create-workspace-role.ts` had inserted for a name it did not yet reserve --
 * for example a holder of only `ac:create` + `member:update` minting a role literally named
 * `"manager"` and self-assigning it, then reading as a built-in manager with all 57 of that
 * role's capabilities.
 *
 * This function's own job is only the I/O: read `workspace_role.is_system` for
 * `(workspaceId, role)`, then hand the answer to `isGenuineBuiltInRoleGrant`
 * (`workspace-member-roles.ts`) -- the exact same predicate `resolve-identity.ts`'s pure
 * mapper calls, so the two can never independently drift out of agreement. `UNIQUE
 * (workspace_id, role)` (migration 0051) means at most one row can ever match, so the
 * `.limit(1)` below is a presence check, not a most-recent-wins one.
 */
async function isGenuineBuiltInRoleAssignment(
  executor: DbOrTx,
  workspaceId: string,
  role: BuiltInRoleKey,
): Promise<boolean> {
  if (role === "owner") return true;

  const row = await findRoleIsSystem(executor, workspaceId, role);

  return isGenuineBuiltInRoleGrant(role, row?.isSystem === true);
}
