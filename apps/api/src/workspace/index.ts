import type { Context, Next } from "hono";
import { HTTPException } from "hono/http-exception";
import { writeAuditRead } from "../audit/controllers/audit-read-common";
import { auditRequestContext } from "../audit/request-context";
import { runWithStepUp, stepUpTokenHeader } from "../auth/step-up-spend";
import db from "../database";
import { idempotentWriteReservation } from "../middleware/idempotency";
import {
  apiRouter,
  type BaseVariables,
  createRoute,
  errorResponse,
  jsonResponse,
  z,
} from "../openapi";
import {
  registeredDeletionRequestSchema,
  requestRegisteredDeletion,
} from "../pending-action/deletion-targets";
import { requestMcpWorkspaceAccess } from "../pending-action/mcp-workspace-access";
import { pendingMcpActionRequestSchema } from "../pending-action/response";
import {
  ensurePolicyRequestId,
  markShadowLegacyAuthorizationUnknown,
  setShadowLegacyAuthorization,
} from "../permissions/shadow-context";
import { checkWorkspaceName } from "../utils/check-workspace-name";
import { resolveCallerIdentity } from "../utils/has-project-reach";
import { requireAgentBrowserSession } from "../utils/require-agent-browser-session";
import { requireCopyInvitationLinkRateLimit } from "../utils/require-copy-link-rate-limit";
import { requireInvitationCopyAccess } from "../utils/require-invitation-copy-access";
import { requireInviteAbuseGate } from "../utils/require-invite-abuse-gate";
import { requireInviteRateLimit } from "../utils/require-invite-rate-limit";
import { requireWorkspaceCreationAllowed } from "../utils/require-session";
import {
  isRemoteMcpOAuthRequest,
  requireSessionOnly,
} from "../utils/require-session-only";
import {
  assertCallerHasCapability,
  capabilityCredential,
  requireWorkspaceCapability,
} from "../utils/require-workspace-capability";
import { requireWorkspaceMembership } from "../utils/require-workspace-membership";
import { requireWorkspacePermission } from "../utils/require-workspace-permission";
import { requireWorkspaceRoleAuthority } from "../utils/require-workspace-role-authority";
import { workspaceAccess } from "../utils/workspace-access-middleware";
import { invalidateNativeAuthorization } from "../ws";
import activateWorkspaceCtrl from "./controllers/activate-workspace";
import addWorkspaceMemberCtrl from "./controllers/add-workspace-member";
import copyWorkspaceInvitationLinkCtrl from "./controllers/copy-workspace-invitation-link";
import createWorkspaceCtrl, {
  WorkspaceOwnerNotEligibleError,
  WorkspaceSlugTakenError,
} from "./controllers/create-workspace";
import getUserWorkspacesCtrl from "./controllers/get-user-workspaces";
import getWorkspaceDetailCtrl from "./controllers/get-workspace-detail";
import getWorkspaceInvitationsCtrl from "./controllers/get-workspace-invitations";
import getWorkspaceMembersCtrl from "./controllers/get-workspace-members";
import inviteWorkspaceMemberCtrl from "./controllers/invite-workspace-member";
import leaveWorkspaceCtrl from "./controllers/leave-workspace";
import removeWorkspaceMemberCtrl from "./controllers/remove-workspace-member";
import transferWorkspaceOwnershipCtrl from "./controllers/transfer-workspace-ownership";
import updateWorkspaceCtrl from "./controllers/update-workspace";
import updateWorkspaceMemberRoleCtrl from "./controllers/update-workspace-member-role";
import {
  InvitationAlreadyPendingError,
  InvitationLimitReachedError,
} from "./controllers/workspace-invitation-errors";
import {
  AlreadyOwnerError,
  AmbiguousMembershipError,
  CallerNotOwnerError,
  CannotChangeOwnerRoleHereError,
  LastOwnerCannotLeaveError,
  MemberNotFoundError,
  NewOwnerNotAMemberError,
  NotAMemberError,
  OwnerRoleNotAssignableHereError,
  TargetUserNotFoundError,
  UserAlreadyMemberError,
  WorkspaceRoleNotFoundError,
} from "./controllers/workspace-membership-errors";
import {
  InsufficientPermissionToGrantError,
  RoleRankError,
} from "./controllers/workspace-role-errors";
import {
  revalidateActivateWorkspaceReplay,
  revalidateAddWorkspaceMemberReplay,
  revalidateCopyWorkspaceInvitationLinkReplay,
  revalidateCreateWorkspaceReplay,
  revalidateCreateWorkspaceRoleReplay,
  revalidateInviteWorkspaceMemberReplay,
  revalidateReassignWorkspaceRoleReplay,
  revalidateUpdateWorkspaceMemberRoleReplay,
  revalidateUpdateWorkspaceReplay,
  revalidateUpdateWorkspaceRoleReplay,
} from "./replay";
import {
  activatedWorkspaceSchema,
  invitedWorkspaceMemberSchema,
  leftWorkspaceSchema,
  removedWorkspaceMemberSchema,
  roleRefusalSchema,
  transferredWorkspaceOwnershipSchema,
  workspaceDetailSchema,
  workspaceInvitationCopiedLinkSchema,
  workspaceInvitationListSchema,
  workspaceMemberListSchema,
  workspaceMemberRoleSchema,
  workspaceMemberSchema,
  workspaceRoleHistorySchema,
  workspaceRoleHoldersSchema,
  workspaceRoleListSchema,
  workspaceRolePreviewSchema,
  workspaceRoleReassignResultSchema,
  workspaceRoleSchema,
  workspaceSchema,
  workspaceSummaryListSchema,
} from "./response";
import { assertMayAssignRole } from "./role-assignment-guard";
import type { RoleAuditActor } from "./role-governance";
import { roleErrorToHttp } from "./role-http";
import {
  assertProjectRoleDetailsOnly,
  createRole,
  findProjectRole,
  getRole,
  getRoleHistory,
  getRoleHolders,
  listRoles,
  previewCapabilitySet,
  reassignRoleHolders,
  resolveRoleCaller,
  updateProjectRoleDetails,
  updateRole,
} from "./role-service";
import {
  addWorkspaceMemberBody,
  createWorkspaceBody,
  createWorkspaceRoleBody,
  inviteWorkspaceMemberBody,
  previewWorkspaceRoleBody,
  reassignWorkspaceRoleBody,
  transferWorkspaceOwnershipBody,
  updateWorkspaceBody,
  updateWorkspaceMemberRoleBody,
  updateWorkspaceRoleBody,
  workspaceIdParam,
  workspaceInvitationIdParam,
  workspaceMemberIdParam,
  workspaceRoleParam,
} from "./schema";
import {
  WORKSPACE_DELETION_ROUTE,
  WORKSPACE_ROLE_DELETION_ROUTE,
} from "./workspace-deletion-target";

/** RL-10: the credential behind a role write, for its audit row. */
function roleAuditActor(c: {
  get(key: "userId"): string;
  get(key: "apiKey"): { id: string } | undefined | null;
}): RoleAuditActor {
  const apiKey = c.get("apiKey");
  return {
    userId: c.get("userId"),
    actorType: apiKey ? "api_key" : "person",
    apiKeyId: apiKey?.id ?? null,
  };
}

const listWorkspacesRoute = createRoute({
  method: "get",
  operationId: "listWorkspaces",
  path: "/",
  tags: ["Workspaces"],
  summary: "List the caller's workspaces",
  description:
    "List every workspace the calling user is a member of, each with the caller's own role. Native replacement for authClient.organization.list().",
  middleware: [requireSessionOnly()] as const,
  responses: {
    200: jsonResponse("The caller's workspaces", workspaceSummaryListSchema),
  },
});

const getWorkspaceRoute = createRoute({
  method: "get",
  operationId: "getWorkspace",
  path: "/{workspaceId}",
  tags: ["Workspaces"],
  summary: "Get a workspace",
  description:
    "Get a workspace's details, its members, and its pending invitations in one call. Native replacement for authClient.organization.getFullOrganization().",
  middleware: [
    requireSessionOnly(),
    workspaceAccess.fromParam("workspaceId"),
  ] as const,
  request: { params: workspaceIdParam },
  responses: {
    200: jsonResponse(
      "The workspace, its members, and its pending invitations",
      workspaceDetailSchema,
    ),
    400: errorResponse("Workspace ID could not be determined"),
    403: errorResponse("No access to the workspace"),
    404: errorResponse("Workspace not found"),
  },
});

const getWorkspaceMembersRoute = createRoute({
  method: "get",
  operationId: "getWorkspaceMembers",
  path: "/{workspaceId}/members",
  tags: ["Workspaces"],
  summary: "Get workspace members",
  description: "Get all members of a workspace, with their role.",
  // `requireSessionOnly()` closes the one gap on this router: every sibling
  // read below (`GET /api/workspace`, `GET /api/workspace/{workspaceId}`,
  // `GET /api/workspace/{workspaceId}/invitations`) already carries it, and
  // membership data is exactly what the 2026-09-08 decision names ("workspace,
  // membership, invitation or capability data"). This route is pre-existing
  // inherited surface awaiting #8's classification (`workspace/policy.ts`
  // documents it as deliberately absent, and it stays listed, unmodified, in
  // `tests/permissions/inherited-uncovered.json`) — adding this middleware is
  // runtime enforcement only, exactly like the three siblings' own
  // `requireSessionOnly()` calls, and does NOT declare a route policy: #8
  // still owns classifying this route's capability/scope shape.
  middleware: [
    requireSessionOnly(),
    workspaceAccess.fromParam("workspaceId"),
    requireWorkspaceCapability("workspace:read"),
  ] as const,
  request: { params: workspaceIdParam },
  responses: {
    200: jsonResponse("List of workspace members", workspaceMemberListSchema),
    400: errorResponse("Workspace ID could not be determined"),
    403: errorResponse("No access to the workspace"),
  },
});

const getWorkspaceInvitationsRoute = createRoute({
  method: "get",
  operationId: "getWorkspaceInvitations",
  path: "/{workspaceId}/invitations",
  tags: ["Workspaces"],
  summary: "Get a workspace's pending invitations",
  description:
    "List a workspace's invitations that are still pending -- expired or not (issue #160). Native replacement for authClient.organization.listInvitations().",
  middleware: [
    requireSessionOnly(),
    workspaceAccess.fromParam("workspaceId"),
    requireWorkspaceCapability("workspace:read"),
  ] as const,
  request: { params: workspaceIdParam },
  responses: {
    200: jsonResponse(
      "List of pending invitations",
      workspaceInvitationListSchema,
    ),
    400: errorResponse("Workspace ID could not be determined"),
    403: errorResponse("No access to the workspace"),
  },
});

// ── S4: the native workspace write routes ────────────────────────────────
// Issue #6, retrofit plan §3 (S4 row). Additive: the `organization()` plugin
// stays mounted and every client still writes through it until S3/S8a
// repoint them, so these ship dark.
//
// All three require a real browser session (`requireSessionOnly()`, #65)
// rather than accepting an API key — see that middleware for R10 and why
// this preserves rather than widens the inherited reachability. The two
// mutation routes also close a second boundary: an instance admin's
// TaskDesk-wide authority must not silently substitute for the workspace
// role their own membership carries (`requireWorkspaceRoleAuthority`) —
// see that file for why, and for #66's boundary with it.

const createWorkspaceRoute = createRoute({
  method: "post",
  operationId: "createWorkspace",
  path: "/",
  tags: ["Workspaces"],
  summary: "Create a workspace",
  description:
    "Create a workspace, its owner membership, its default roles and its default team in a single transaction. Only a current instance administrator (checked against the database at request time, browser session only) may call this. The request names the workspace owner, an existing active staff user; the administrator becomes a member only by naming themselves. The creator and the named owner are recorded in the audit log.",
  middleware: [
    requireSessionOnly(),
    requireWorkspaceCreationAllowed,
    revalidateCreateWorkspaceReplay,
  ] as const,
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: createWorkspaceBody } },
    },
  },
  responses: {
    200: jsonResponse("The created workspace", workspaceSchema),
    400: errorResponse(
      "Invalid body, the name was rejected, or the named owner is not an existing, active, unsuspended staff user",
    ),
    401: errorResponse("No credential at all"),
    403: errorResponse(
      "An API key or impersonation session (session_required), or the caller is not a current instance administrator",
    ),
    409: errorResponse("The requested slug is already taken"),
  },
});

const updateWorkspaceRoute = createRoute({
  method: "patch",
  operationId: "updateWorkspace",
  path: "/{workspaceId}",
  tags: ["Workspaces"],
  summary: "Update a workspace",
  description:
    "Update a workspace's name, slug, logo or description. Native replacement for authClient.organization.update().",
  middleware: [
    requireSessionOnly(),
    workspaceAccess.fromParam("workspaceId"),
    requireWorkspaceMembership,
    // The INHERITED capability key, which is what the seeded `workspace_role`
    // rows actually carry. Re-keying these to the TaskDesk `workspace:*`
    // vocabulary is #7's capability migration (retrofit plan §3.1 item 1),
    // not this lane's to invent — and choosing a different key here would
    // silently change who may update a workspace.
    requireWorkspacePermission({ organization: ["update"] }),
    // Retains strict role-row validation for this authority-changing mutation;
    // global reach is not a substitute for the caller's workspace role.
    requireWorkspaceRoleAuthority({ organization: ["update"] }),
    revalidateUpdateWorkspaceReplay,
  ] as const,
  request: {
    params: workspaceIdParam,
    body: {
      required: true,
      content: { "application/json": { schema: updateWorkspaceBody } },
    },
  },
  responses: {
    200: jsonResponse("The updated workspace", workspaceSchema),
    400: errorResponse("Invalid body, or the name was rejected"),
    401: errorResponse("No credential at all"),
    403: errorResponse(
      "An API key or impersonation session (session_required), no workspace access, or missing organization:update permission",
    ),
    404: errorResponse("Workspace not found"),
    409: errorResponse("The requested slug is already taken"),
  },
});

const deleteWorkspaceRoute = createRoute({
  method: "delete",
  operationId: "deleteWorkspace",
  path: "/{workspaceId}",
  tags: ["Workspaces"],
  summary: "Delete a workspace",
  description:
    "Request deletion of a workspace and everything cascading off it. Native replacement for authClient.organization.delete(). Returns a durable pending action (202); nothing changes until the requester approves it in a current browser session by typing the exact workspace name and completing step-up.",
  middleware: [
    requireSessionOnly(),
    workspaceAccess.fromParam("workspaceId"),
    requireWorkspaceMembership,
    requireWorkspacePermission({ organization: ["delete"] }),
    // Retains strict role-row validation for this authority-changing mutation;
    // global reach is not a substitute for the caller's workspace role.
    requireWorkspaceRoleAuthority({ organization: ["delete"] }),
  ] as const,
  request: { params: workspaceIdParam },
  responses: {
    202: jsonResponse(
      "Pending deletion; workspace unchanged",
      registeredDeletionRequestSchema,
    ),
    401: errorResponse("No credential at all"),
    403: errorResponse(
      "An API key or impersonation session (session_required), no workspace access, or missing organization:delete permission",
    ),
    404: errorResponse("Workspace not found"),
    409: errorResponse(
      "An equivalent deletion is already pending (execution-time refusals such as an identity connection default_workspace_id are returned by the approval)",
    ),
  },
});

// ── S8a: the native set-active route ──────────────────────────────────────
// Issue #6, retrofit plan §3 (S8a row). Same authorization shape as the
// S5 self-actions below (`leaveWorkspaceRoute`): `requireWorkspaceMembership`
// alone, no capability check, because setting one's own active workspace is
// a self-action every member has -- exactly what the plugin's own
// `checkMembership` refusal (`USER_IS_NOT_A_MEMBER_OF_THE_ORGANIZATION`,
// `plugins/organization/routes/crud-org.mjs`) already gated on.

const activateWorkspaceRoute = createRoute({
  method: "post",
  operationId: "activateWorkspace",
  path: "/{workspaceId}/activate",
  tags: ["Workspaces"],
  summary: "Set the caller's active workspace",
  description:
    "Set the calling session's active workspace. Native replacement for authClient.organization.setActive().",
  middleware: [
    requireSessionOnly(),
    workspaceAccess.fromParam("workspaceId"),
    requireWorkspaceMembership,
    revalidateActivateWorkspaceReplay,
  ] as const,
  request: { params: workspaceIdParam },
  responses: {
    200: jsonResponse("The activated workspace's id", activatedWorkspaceSchema),
    401: errorResponse("No credential at all"),
    403: errorResponse(
      "An API key or impersonation session (session_required), or no workspace access",
    ),
  },
});

// ── S5: the native membership write routes ───────────────────────────────
// Issue #6, retrofit plan §3 (S5 row). Additive and still ships dark: the
// `organization()` plugin stays mounted and every client still writes
// through it until S3/S8a repoint them.
//
// Same authorization shape as S4's two mutation routes above --
// `requireWorkspaceMembership` first (closes the instance-admin-non-member
// gap), then `requireWorkspacePermission` against the INHERITED `member`
// resource (the actions the seeded `workspace_role` rows actually carry --
// see `policy.ts`), then `requireWorkspaceRoleAuthority` to close the
// instance-admin bypass on the capability check itself -- EXCEPT
// `transfer-ownership` and `leave`.
//
// `transfer-ownership` never calls `hasWorkspacePermission`/
// `requireWorkspacePermission` at all -- the INHERITED better-auth statements
// those read have no concept of `workspace:transfer_ownership` (or of
// `manager`/`lead`/`customer`, the TaskDesk roles that must be refused it).
// Its own gate, `requireWorkspaceCapability("workspace:transfer_ownership")`
// (`apps/api/src/utils/require-workspace-capability.ts`), evaluates the
// canonical `@taskdesk/permissions` capability data instead, granted to
// `owner` alone, and -- like the hardcoded check it replaced -- never calls
// `isInstanceAdmin`, so there is no bypass to close here either. See that
// file and `transfer-workspace-ownership.ts` for the full reasoning.
//
// `leave` carries no capability check because leaving is a self-action
// every member has.

const addWorkspaceMemberRoute = createRoute({
  method: "post",
  operationId: "addWorkspaceMember",
  path: "/{workspaceId}/members",
  tags: ["Workspaces"],
  summary: "Add a member to a workspace",
  description:
    "Browser sessions add an existing platform user directly. Remote OAuth MCP requests create a pending action; only the requester can approve it in the browser, and no membership is added before approval.",
  middleware: [
    requireSessionOnly({ allowRemoteMcpOAuth: true }),
    workspaceAccess.fromParam("workspaceId"),
    requireWorkspaceMembership,
    requireWorkspacePermission({ member: ["create"] }),
    requireWorkspaceRoleAuthority({ member: ["create"] }),
    revalidateAddWorkspaceMemberReplay,
  ] as const,
  request: {
    params: workspaceIdParam,
    body: {
      required: true,
      content: { "application/json": { schema: addWorkspaceMemberBody } },
    },
  },
  responses: {
    200: jsonResponse("The added member", workspaceMemberSchema),
    202: jsonResponse(
      "A pending action for the requester to approve in the browser",
      pendingMcpActionRequestSchema,
    ),
    400: errorResponse(
      "Invalid body, an unknown role, or the role was 'owner'",
    ),
    401: errorResponse("No credential at all"),
    403: errorResponse(
      "A non-exempt API key or impersonation session (session_required), no workspace access, or missing member:create permission",
    ),
    404: errorResponse("The target user does not exist"),
    409: errorResponse("The target user is already a member"),
  },
});

const removeWorkspaceMemberRoute = createRoute({
  method: "delete",
  operationId: "removeWorkspaceMember",
  path: "/{workspaceId}/members/{userId}",
  tags: ["Workspaces"],
  summary: "Remove a workspace member",
  description:
    "Remove a member from a workspace. Native replacement for authClient.organization.removeMember().",
  middleware: [
    requireSessionOnly(),
    workspaceAccess.fromParam("workspaceId"),
    requireWorkspaceMembership,
    requireWorkspacePermission({ member: ["delete"] }),
    requireWorkspaceRoleAuthority({ member: ["delete"] }),
  ] as const,
  request: { params: workspaceMemberIdParam },
  responses: {
    200: jsonResponse(
      "The removed member's user id",
      removedWorkspaceMemberSchema,
    ),
    401: errorResponse("No credential at all"),
    400: errorResponse("Cannot remove the workspace's only owner"),
    403: errorResponse(
      "An API key or impersonation session (session_required), no workspace access, missing member:delete permission, or the target outranks the caller (rank_guard)",
    ),
    404: errorResponse("The target is not a member of this workspace"),
  },
});

const updateWorkspaceMemberRoleRoute = createRoute({
  method: "patch",
  operationId: "updateWorkspaceMemberRole",
  path: "/{workspaceId}/members/{userId}/role",
  tags: ["Workspaces"],
  summary: "Change a member's role",
  description:
    "Change a member's assigned role. Native replacement for authClient.organization.updateMemberRole(). Can never grant or touch the owner role -- use transfer-ownership for that.",
  middleware: [
    requireSessionOnly(),
    workspaceAccess.fromParam("workspaceId"),
    requireWorkspaceMembership,
    requireWorkspacePermission({ member: ["update"] }),
    requireWorkspaceRoleAuthority({ member: ["update"] }),
    revalidateUpdateWorkspaceMemberRoleReplay,
  ] as const,
  request: {
    params: workspaceMemberIdParam,
    body: {
      required: true,
      content: {
        "application/json": { schema: updateWorkspaceMemberRoleBody },
      },
    },
  },
  responses: {
    200: jsonResponse("The member's new role", workspaceMemberRoleSchema),
    400: errorResponse(
      "Invalid body, an unknown role, the role was 'owner', or the target is currently the owner",
    ),
    401: errorResponse("No credential at all"),
    403: errorResponse(
      "An API key or impersonation session (session_required), no workspace access, or missing member:update permission",
    ),
    404: errorResponse("The target is not a member of this workspace"),
  },
});

const leaveWorkspaceRoute = createRoute({
  method: "post",
  operationId: "leaveWorkspace",
  path: "/{workspaceId}/leave",
  tags: ["Workspaces"],
  summary: "Leave a workspace",
  description:
    "The caller leaves a workspace of their own accord. Native replacement for authClient.organization.leave(). Refused when the caller is the workspace's only owner.",
  middleware: [
    requireSessionOnly(),
    workspaceAccess.fromParam("workspaceId"),
    requireWorkspaceMembership,
  ] as const,
  request: { params: workspaceIdParam },
  responses: {
    200: jsonResponse("The workspace left", leftWorkspaceSchema),
    400: errorResponse("The caller is the workspace's only owner"),
    401: errorResponse("No credential at all"),
    403: errorResponse(
      "An API key or impersonation session (session_required), or no workspace access",
    ),
    404: errorResponse("The caller is not a member of this workspace"),
  },
});

const transferWorkspaceOwnershipRoute = createRoute({
  method: "post",
  operationId: "transferWorkspaceOwnership",
  path: "/{workspaceId}/transfer-ownership",
  tags: ["Workspaces"],
  summary: "Transfer workspace ownership",
  description:
    "Elevated: spends a one-use PA-15 step-up proof (`workspace_ownership_transfer`) sent in `X-TaskDesk-Step-Up-Token`. Atomically install a new owner and demote the caller in one transaction. Replaces the client's promote/demote pair (use-transfer-workspace-ownership.ts). Callable only by the workspace's current owner.",
  middleware: [
    requireSessionOnly(),
    workspaceAccess.fromParam("workspaceId"),
    requireWorkspaceMembership,
    requireWorkspaceCapability("workspace:transfer_ownership"),
  ] as const,
  request: {
    headers: stepUpTokenHeader,
    params: workspaceIdParam,
    body: {
      required: true,
      content: {
        "application/json": { schema: transferWorkspaceOwnershipBody },
      },
    },
  },
  responses: {
    200: jsonResponse(
      "The transfer result",
      transferredWorkspaceOwnershipSchema,
    ),
    400: errorResponse("The new owner is the caller themselves"),
    401: errorResponse("No credential at all"),
    403: errorResponse(
      "An API key or impersonation session (session_required), no workspace access, the caller is not the current owner, or the step-up proof is missing (step_up_required) or unusable (step_up_unavailable)",
    ),
    404: errorResponse("The new owner is not a member of this workspace"),
    409: errorResponse(
      "The new owner has more than one membership row in this workspace, so no single role can be trusted; repair the duplicate first",
    ),
  },
});

// ── S6a: the native invitation-create write route ───────────────────────
// Issue #6, retrofit plan §3 (S6a row). This is the one S6a route scoped
// under `/workspace` rather than `/invitation` — creating an invitation
// needs a workspace id the caller supplies, where accept/reject/cancel only
// ever need the invitation's own id (see `apps/api/src/invitation/index.ts`).
//
// Same authorization shape as S4/S5's mutation routes:
// `requireWorkspaceMembership` first, then `requireWorkspacePermission`
// against the INHERITED `invitation` resource (`{ create: [...] }` /
// `{ cancel: [...] }` on `viewer`/`member`/`admin`/`owner` — see
// `packages/permissions/src/legacy-better-auth-access-control.ts`, which
// mirrors better-auth's own `defaultStatements.invitation`), then
// `requireWorkspaceRoleAuthority` to close the instance-admin bypass, same
// as every other S4/S5 mutation.
//
// TWO ADDITIONAL, INVITE-SPECIFIC GUARDS not needed by any S4/S5 route:
// `requireInviteRateLimit()` and `requireInviteAbuseGate()` — the native
// equivalents of the two path-keyed better-auth controls this same change
// moves off the plugin (`apps/api/src/auth.ts`'s `rateLimit.customRules`
// and cloud disposable-email/anonymous gate). See those two middleware
// modules' own doc comments.
async function noStoreHeader(c: Context, next: Next) {
  c.header("Cache-Control", "no-store");
  await next();
}

const inviteWorkspaceMemberRoute = createRoute({
  method: "post",
  operationId: "inviteWorkspaceMember",
  path: "/{workspaceId}/invitations",
  tags: ["Workspaces"],
  summary: "Invite a user to a workspace",
  description:
    "Browser sessions invite a user by email. Remote OAuth MCP requests create a pending action; only the requester can approve it in the browser, and no invitation or email is sent before approval.",
  middleware: [
    requireSessionOnly({ allowRemoteMcpOAuth: true }),
    workspaceAccess.fromParam("workspaceId"),
    requireWorkspaceMembership,
    requireWorkspacePermission({ invitation: ["create"] }),
    requireWorkspaceRoleAuthority({ invitation: ["create"] }),
    requireInviteRateLimit(),
    requireInviteAbuseGate(),
    revalidateInviteWorkspaceMemberReplay,
  ] as const,
  request: {
    params: workspaceIdParam,
    body: {
      required: true,
      content: { "application/json": { schema: inviteWorkspaceMemberBody } },
    },
  },
  responses: {
    200: jsonResponse(
      "The created (or resent) invitation (browser sessions)",
      invitedWorkspaceMemberSchema,
    ),
    202: jsonResponse(
      "A pending action for the requester to approve in the browser",
      pendingMcpActionRequestSchema,
    ),
    400: errorResponse(
      "Invalid body, an unknown role, or the role was 'owner'",
    ),
    401: errorResponse("No credential at all"),
    403: errorResponse(
      "A non-exempt API key (anything other than the approved remote OAuth MCP transport) or impersonation session (session_required), no workspace access, missing invitation:create permission, a guest account inviting on cloud, or a disposable-email invitee on cloud",
    ),
    409: errorResponse(
      "The target email is already a member, or already has a pending invitation and resend was not set",
    ),
    429: {
      description: "Too many invitations from this client recently",
      content: {
        "text/plain": { schema: z.string() },
        "application/json": {
          schema: z.object({
            code: z.literal("invitation_rate_limited").optional(),
            message: z.string(),
          }),
        },
      },
    },
  },
});

const assignableInvitationRolesRoute = createRoute({
  method: "get",
  operationId: "listAssignableInvitationRoles",
  path: "/{workspaceId}/invitation-roles",
  tags: ["Workspaces"],
  summary: "List roles the caller may invite",
  middleware: [
    requireSessionOnly(),
    workspaceAccess.fromParam("workspaceId"),
    requireWorkspaceMembership,
    requireWorkspacePermission({ invitation: ["create"] }),
    requireWorkspaceRoleAuthority({ invitation: ["create"] }),
  ] as const,
  request: { params: workspaceIdParam },
  responses: {
    200: jsonResponse(
      "Assignable roles",
      z.array(z.object({ id: z.string(), name: z.string(), rank: z.number() })),
    ),
    401: errorResponse("No credential"),
    403: errorResponse("Invitation permission required"),
  },
});

const copyWorkspaceInvitationLinkRoute = createRoute({
  method: "post",
  operationId: "copyWorkspaceInvitationLink",
  path: "/{workspaceId}/invitations/{invitationId}/copy-link",
  tags: ["Workspaces"],
  summary: "Copy the accept link for a pending workspace invitation",
  description:
    "Agent-host browser session only (never an API key, MCP key or impersonation session). Requires `member:invite` in the workspace at request time. Only pending, unexpired invitations may be copied; copying never extends expiry, sets `Cache-Control: no-store`, is rate-limited per actor and records `invitation.link_copied` in the audit log.",
  middleware: [
    noStoreHeader,
    requireAgentBrowserSession(),
    workspaceAccess.fromParam("workspaceId"),
    requireInvitationCopyAccess({ scope: "staff", idParam: "invitationId" }),
    requireCopyInvitationLinkRateLimit(),
    revalidateCopyWorkspaceInvitationLinkReplay,
  ] as const,
  request: {
    params: workspaceInvitationIdParam,
  },
  responses: {
    200: jsonResponse(
      "The workspace invitation accept link",
      workspaceInvitationCopiedLinkSchema,
    ),
    401: errorResponse("Unauthorized"),
    403: errorResponse("Browser session and invite capability required"),
    404: errorResponse("Invitation not found"),
    409: errorResponse("Invitation is expired, revoked or already accepted"),
    429: errorResponse("Too many copy requests"),
  },
});

// ── S7: the native role list + write routes ──────────────────────────────
// Issue #6, retrofit plan §3 (S7 row) — the last item on the organization()
// retrofit's critical path before S10 can unmount the plugin. Repoints
// authClient.organization.{listRoles,createRole,updateRole,deleteRole} in the
// SAME change (see the web hook repointing this stage also carries) — shipping
// these routes without repointing the client is explicitly NOT sufficient;
// S7's acceptance criterion is zero executable authClient.organization.*
// callers, not "routes exist".
//
// Same authorization shape as every other mutation on this router:
// requireWorkspaceMembership, then requireWorkspacePermission against the
// INHERITED `ac` resource — the exact resource better-auth's own
// hasPermission({permissions:{ac:[...]}}) checks, already present in every
// seeded role's permission JSON via defaultRolePayloads (see
// legacy-better-auth-access-control.ts / workspace-member-roles.ts) — then
// requireWorkspaceRoleAuthority to close the instance-admin bypass, same as
// every S4/S5/S6a mutation. The GET route adds requireWorkspaceRoleAuthority
// too, for symmetry with every other route on this file even though nothing
// reachable today distinguishes it from requireWorkspacePermission alone (S7
// blueprint §2's own reasoning for the list route).
//
// The declared CAPABILITY strings below are again the TARGET vocabulary and do
// not match the runtime `ac:[...]` check — the identical transitional gap S4's
// `organization:update`/`workspace:update` comment already documents. Re-keying
// the seeded rows (and this evaluator) to `workspace:*` is #7's capability
// migration, not this stage's.
//
// `POST/PATCH` additionally enforce `RL-3` — the caller can never grant a
// capability they do not themselves hold — plus the rank guards (`RL-4`,
// `RL-14`) and the last-manager guard (`RL-7`), all in `role-service.ts`. All
// of `POST/PATCH/DELETE` are `elevated: true` in `policy.ts`
// (`workspace:manage_roles` is in `AUTHORITY_GRANTING`): POST and PATCH spend a one-use PA-15
// proof (`workspace_role_create` / `workspace_role_update`) inside the write transaction, and
// DELETE is a click-level pending action (RL-8; see `elevated-enforcement.ts`). Capabilities live
// in the canonical `role` row; `workspace_member.role` holds the role key.

/** A role refusal is coded JSON or a plain message, depending on which guard refused. */
const roleRefusalResponse = (description: string) => ({
  description,
  content: {
    "text/plain": { schema: z.string() },
    "application/json": { schema: roleRefusalSchema },
  },
});

const listWorkspaceRolesRoute = createRoute({
  method: "get",
  operationId: "listWorkspaceRoles",
  path: "/{workspaceId}/roles",
  tags: ["Workspaces"],
  summary: "List a workspace's roles",
  description:
    "List every workspace-scope role (the six built-ins and the custom ones) with capabilities, rank and holder count. Capabilities live in the canonical role row; `permission` is a deprecated derived view. Never ordering-guaranteed beyond rank descending. `?scope=project` lists this workspace's project-scope roles instead, with holder and project counts taken from project memberships.",
  middleware: [
    requireSessionOnly(),
    workspaceAccess.fromParam("workspaceId"),
    requireWorkspaceMembership,
    requireWorkspaceCapability("workspace:read"),
    requireWorkspacePermission({ ac: ["read"] }),
    requireWorkspaceRoleAuthority({ ac: ["read"] }),
  ] as const,
  request: {
    params: workspaceIdParam,
    query: z.object({ scope: z.enum(["workspace", "project"]).optional() }),
  },
  responses: {
    200: jsonResponse("The workspace's roles", workspaceRoleListSchema),
    400: errorResponse("Workspace ID could not be determined"),
    401: errorResponse("No credential at all"),
    403: errorResponse(
      "An API key or impersonation session (session_required), no workspace access, or missing ac:read permission",
    ),
  },
});

const getWorkspaceRoleRoute = createRoute({
  method: "get",
  operationId: "getWorkspaceRole",
  path: "/{workspaceId}/roles/{roleId}",
  tags: ["Workspaces"],
  summary: "Get one workspace role",
  description:
    "One workspace-scope role with capabilities, rank, holder count and its concurrency `version`.",
  middleware: [
    requireSessionOnly(),
    workspaceAccess.fromParam("workspaceId"),
    requireWorkspaceMembership,
    requireWorkspaceCapability("workspace:read"),
    requireWorkspacePermission({ ac: ["read"] }),
    requireWorkspaceRoleAuthority({ ac: ["read"] }),
  ] as const,
  request: { params: workspaceRoleParam },
  responses: {
    200: jsonResponse("The role", workspaceRoleSchema),
    401: errorResponse("No credential at all"),
    403: errorResponse("No workspace access, or missing ac:read permission"),
    404: errorResponse("The role does not exist"),
  },
});

const listWorkspaceRoleHoldersRoute = createRoute({
  method: "get",
  operationId: "listWorkspaceRoleHolders",
  path: "/{workspaceId}/roles/{roleId}/holders",
  tags: ["Workspaces"],
  summary: "List the people who hold a role",
  description:
    "The role and the people holding it (RL-8 bulk reassignment lists them). Includes suspended and deactivated holders, flagged.",
  middleware: [
    requireSessionOnly(),
    workspaceAccess.fromParam("workspaceId"),
    requireWorkspaceMembership,
    requireWorkspaceCapability("workspace:read"),
    requireWorkspacePermission({ ac: ["read"] }),
    requireWorkspaceRoleAuthority({ ac: ["read"] }),
  ] as const,
  request: { params: workspaceRoleParam },
  responses: {
    200: jsonResponse("The role and its holders", workspaceRoleHoldersSchema),
    401: errorResponse("No credential at all"),
    403: errorResponse("No workspace access, or missing ac:read permission"),
    404: errorResponse("The role does not exist"),
  },
});

const getWorkspaceRoleHistoryRoute = createRoute({
  method: "get",
  operationId: "getWorkspaceRoleHistory",
  path: "/{workspaceId}/roles/{roleId}/history",
  tags: ["Workspaces"],
  summary: "The audit history of a role",
  description:
    "RL-10: who changed which capabilities of this role, and when, newest first.",
  middleware: [
    requireSessionOnly(),
    workspaceAccess.fromParam("workspaceId"),
    requireWorkspaceMembership,
    requireWorkspaceCapability("workspace:read"),
    requireWorkspacePermission({ ac: ["read"] }),
    requireWorkspaceRoleAuthority({ ac: ["read"] }),
  ] as const,
  request: { params: workspaceRoleParam },
  responses: {
    200: jsonResponse("The role's history", workspaceRoleHistorySchema),
    401: errorResponse("No credential at all"),
    403: errorResponse("No workspace access, or missing ac:read permission"),
    404: errorResponse("The role does not exist"),
  },
});

const previewWorkspaceRoleRoute = createRoute({
  method: "post",
  operationId: "previewWorkspaceRole",
  path: "/{workspaceId}/roles/{roleId}/preview",
  tags: ["Workspaces"],
  summary: "Preview a draft capability set",
  description:
    "RL-12 'Test as this role': the navigation entries and sample work-item actions a holder of the DRAFT capability set in the body would have. Reads nothing about any person and persists nothing; it is a preview, not impersonation.",
  middleware: [
    requireSessionOnly(),
    workspaceAccess.fromParam("workspaceId"),
    requireWorkspaceMembership,
    requireWorkspaceCapability("workspace:read"),
    requireWorkspacePermission({ ac: ["read"] }),
    requireWorkspaceRoleAuthority({ ac: ["read"] }),
  ] as const,
  request: {
    params: workspaceRoleParam,
    body: {
      required: true,
      content: { "application/json": { schema: previewWorkspaceRoleBody } },
    },
  },
  responses: {
    200: jsonResponse(
      "What the draft set would see",
      workspaceRolePreviewSchema,
    ),
    400: errorResponse("An unknown or non-grantable capability"),
    401: errorResponse("No credential at all"),
    403: errorResponse("No workspace access, or missing ac:read permission"),
    404: errorResponse("The role does not exist"),
  },
});

const reassignWorkspaceRoleRoute = createRoute({
  method: "post",
  operationId: "reassignWorkspaceRole",
  path: "/{workspaceId}/roles/{roleId}/reassign",
  tags: ["Workspaces"],
  summary: "Move a role's holders to another role",
  description:
    "RL-8: move every holder (or the listed people) from this role to another workspace role, in one transaction under the membership and role locks. Refuses the owner role in either direction, roles at or above the caller's rank, and a move that would leave nobody able to manage roles (RL-7).",
  middleware: [
    requireSessionOnly(),
    workspaceAccess.fromParam("workspaceId"),
    requireWorkspaceMembership,
    requireWorkspacePermission({ member: ["update"] }),
    requireWorkspaceRoleAuthority({ member: ["update"] }),
    revalidateReassignWorkspaceRoleReplay,
  ] as const,
  request: {
    params: workspaceRoleParam,
    body: {
      required: true,
      content: { "application/json": { schema: reassignWorkspaceRoleBody } },
    },
  },
  responses: {
    200: jsonResponse(
      "How many people moved",
      workspaceRoleReassignResultSchema,
    ),
    400: errorResponse("Same role, owner role, or invalid target"),
    401: errorResponse("No credential at all"),
    403: errorResponse(
      "No workspace access, missing member:update, or rank guard",
    ),
    404: errorResponse("A role does not exist"),
    409: errorResponse("RL-7: the move would leave no active role manager"),
  },
});

const createWorkspaceRoleRoute = createRoute({
  method: "post",
  operationId: "createWorkspaceRole",
  path: "/{workspaceId}/roles",
  tags: ["Workspaces"],
  summary: "Create a workspace role",
  description:
    "Elevated: spends a one-use PA-15 step-up proof (`workspace_role_create`) sent in `X-TaskDesk-Step-Up-Token`. Create a custom role: a name (the immutable key is derived from it), an optional description and rank, and a capability set given as `capabilities`, the deprecated `permission` statements, or `cloneFromRoleId`. The caller cannot grant a capability they do not hold (RL-3) nor create a role at or above their own rank (RL-14).",
  middleware: [
    requireSessionOnly(),
    workspaceAccess.fromParam("workspaceId"),
    requireWorkspaceMembership,
    requireWorkspacePermission({ ac: ["create"] }),
    requireWorkspaceRoleAuthority({ ac: ["create"] }),
    revalidateCreateWorkspaceRoleReplay,
  ] as const,
  request: {
    headers: stepUpTokenHeader,
    params: workspaceIdParam,
    body: {
      required: true,
      content: { "application/json": { schema: createWorkspaceRoleBody } },
    },
  },
  responses: {
    200: jsonResponse("The created role", workspaceRoleSchema),
    400: errorResponse(
      "Invalid body, the name 'owner', an unknown permission resource, or the 25-role ceiling was reached",
    ),
    401: errorResponse("No credential at all"),
    403: errorResponse(
      "An API key or impersonation session (session_required), no workspace access, missing ac:create permission, granting a permission the caller does not themselves hold, or the step-up proof is missing (step_up_required) or unusable (step_up_unavailable)",
    ),
    409: errorResponse(
      "A role with that name already exists in this workspace",
    ),
  },
});

const updateWorkspaceRoleRoute = createRoute({
  method: "patch",
  operationId: "updateWorkspaceRole",
  path: "/{workspaceId}/roles/{roleId}",
  tags: ["Workspaces"],
  summary: "Update a workspace role's permissions",
  description:
    "Elevated: spends a one-use PA-15 step-up proof (`workspace_role_update`) sent in `X-TaskDesk-Step-Up-Token`. Replace -- never merge -- a role's capability set, and/or rename it, re-describe it or change its rank. RL-3, RL-4, RL-7 and RL-14 apply; a stale `expectedVersion` is a 409 carrying the current role; removing capabilities from your own role needs `confirmSelfEdit`. Built-in roles are cloned, not edited. `?dryRun=true` validates the same draft and CAS without spending proof or writing, and returns affected active holders and their current canonical-reach projects/work items. A project-scope role (id from `GET ...?scope=project`) takes the same step-up operation but only a new `name` and `description`: `capabilities`, `rank` and `permission` are a 400 `project_role_details_only`, built-in project roles are a 403 `role_not_editable`, a name already used by another project role is a 409, and the role key never changes.",
  middleware: [
    requireSessionOnly(),
    workspaceAccess.fromParam("workspaceId"),
    requireWorkspaceMembership,
    requireWorkspacePermission({ ac: ["update"] }),
    requireWorkspaceRoleAuthority({ ac: ["update"] }),
    revalidateUpdateWorkspaceRoleReplay,
  ] as const,
  request: {
    headers: stepUpTokenHeader,
    params: workspaceRoleParam,
    query: z.object({ dryRun: z.enum(["true"]).optional() }),
    body: {
      required: true,
      content: { "application/json": { schema: updateWorkspaceRoleBody } },
    },
  },
  responses: {
    200: jsonResponse(
      "The updated role or read-only impact preview",
      z.union([
        workspaceRoleSchema,
        z.object({
          affected: z.object({
            people: z.number().int().nonnegative(),
            workItems: z.number().int().nonnegative(),
            projects: z.number().int().nonnegative(),
          }),
        }),
      ]),
    ),
    400: roleRefusalResponse(
      "Invalid body, an unknown permission resource, or (project role) project_role_details_only",
    ),
    401: errorResponse("No credential at all"),
    403: roleRefusalResponse(
      "An API key or impersonation session (session_required), no workspace access, missing ac:update permission, granting a permission the caller does not themselves hold, the step-up proof is missing (step_up_required) or unusable (step_up_unavailable), or a built-in or higher-ranked role (role_not_editable, rank_guard)",
    ),
    404: errorResponse("The role does not exist"),
    409: roleRefusalResponse(
      "RL-7: the save would leave no active person able to manage roles; a stale version (role_changed, carries `current`); or a project role name already in use",
    ),
  },
});

const deleteWorkspaceRoleRoute = createRoute({
  method: "delete",
  operationId: "deleteWorkspaceRole",
  path: "/{workspaceId}/roles/{roleId}",
  tags: ["Workspaces"],
  summary: "Delete a workspace role",
  description:
    "Request deletion of a custom role (202 pending action, executed on the requester's click approval). Refused for 'owner' and for a role still assigned to any member, at request and again at approval. Identified by the role's opaque id, not its name. Native replacement for authClient.organization.deleteRole(). A project-scope role is refused with a 409 `role_in_use` (holder, project counts and the projects) while anyone holds it, a 409 `role_has_revoked_grants` while revoked grants reference it, and a 400 `role_not_deletable` for a built-in project role.",
  middleware: [
    requireSessionOnly(),
    workspaceAccess.fromParam("workspaceId"),
    requireWorkspaceMembership,
    requireWorkspacePermission({ ac: ["delete"] }),
    requireWorkspaceRoleAuthority({ ac: ["delete"] }),
  ] as const,
  request: { params: workspaceRoleParam },
  responses: {
    202: jsonResponse(
      "Pending deletion; role unchanged",
      registeredDeletionRequestSchema,
    ),
    400: roleRefusalResponse(
      "The role is 'owner', or is still assigned to one or more members; a built-in project role is role_not_deletable",
    ),
    401: errorResponse("No credential at all"),
    403: errorResponse(
      "An API key or impersonation session (session_required), no workspace access, or missing ac:delete permission",
    ),
    404: errorResponse("The role does not exist"),
    409: roleRefusalResponse(
      "An equivalent deletion is already pending, or a project role is still held (role_in_use with holderCount, projectCount, projects) or has revoked grants (role_has_revoked_grants)",
    ),
  },
});

/**
 * `checkWorkspaceName` is the security control on the name, moved off
 * `beforeCreateOrganization` unchanged. It runs before anything is written.
 */
function assertWorkspaceNameAllowed(name: string) {
  const check = checkWorkspaceName(name);
  if (!check.ok) {
    throw new HTTPException(400, { message: check.reason });
  }
}

/**
 * The row id of the session making the call — needed by create (effects 7
 * and 8 of the create contract) and delete (clearing the caller's own
 * `active_organization_id`/`active_team_id` if they pointed at the deleted
 * workspace). Read directly from `c.get("session")` rather than through a
 * second context variable set by a bespoke middleware: `requireSessionOnly()`
 * has already guaranteed a real, non-impersonated session by the time any of
 * these handlers run, so this is a defensive re-check, not the control
 * itself, and there is exactly one implementation of "require a session" on
 * this router now.
 */
function requireSessionId(c: {
  get(key: "session"): { id?: string } | null;
}): string {
  const session = c.get("session");
  if (!session?.id) {
    throw new HTTPException(401, { message: "Unauthorized" });
  }
  return session.id;
}

const workspace = apiRouter<BaseVariables & { workspaceId: string }>()
  .openapi(listWorkspacesRoute, async (c) =>
    c.json(await getUserWorkspacesCtrl(c.get("userId")), 200),
  )
  .openapi(getWorkspaceRoute, async (c) => {
    // Load first so an instance admin cannot turn an unverified nonexistent path id into
    // a capability denial; the detail controller preserves the established 404 response.
    const detail = await getWorkspaceDetailCtrl(c.get("workspaceId"));
    try {
      await assertCallerHasCapability(
        c.get("workspaceId"),
        c.get("userId"),
        "workspace:read",
        capabilityCredential(c.get("apiKey")),
      );
    } catch (error) {
      if (error instanceof HTTPException && error.status === 403) {
        setShadowLegacyAuthorization(c, "denied");
      }
      throw error;
    }
    setShadowLegacyAuthorization(c, "allowed");
    return c.json(detail, 200);
  })
  .openapi(getWorkspaceMembersRoute, async (c) =>
    c.json(await getWorkspaceMembersCtrl(c.get("workspaceId")), 200),
  )
  .openapi(getWorkspaceInvitationsRoute, async (c) =>
    c.json(await getWorkspaceInvitationsCtrl(c.get("workspaceId")), 200),
  )
  .openapi(createWorkspaceRoute, async (c) => {
    const body = c.req.valid("json");
    assertWorkspaceNameAllowed(body.name);

    try {
      const created = await createWorkspaceCtrl({
        name: body.name.trim(),
        slug: body.slug,
        logo: body.logo,
        description: body.description,
        ownerId: body.ownerUserId,
        creatorId: c.get("userId"),
        sessionId: requireSessionId(c),
        audit: auditRequestContext(c),
      });
      return c.json(created, 200);
    } catch (error) {
      if (error instanceof WorkspaceSlugTakenError) {
        throw new HTTPException(409, {
          message: "That workspace slug is already taken",
        });
      }
      if (error instanceof WorkspaceOwnerNotEligibleError) {
        throw new HTTPException(400, { message: error.message });
      }
      throw error;
    }
  })
  .openapi(updateWorkspaceRoute, async (c) => {
    const body = c.req.valid("json");
    if (body.name !== undefined) {
      assertWorkspaceNameAllowed(body.name);
    }

    try {
      const updated = await updateWorkspaceCtrl(
        c.get("workspaceId"),
        {
          ...body,
          name: body.name?.trim(),
        },
        { userId: c.get("userId") ?? null, audit: auditRequestContext(c) },
      );
      if (!updated) {
        throw new HTTPException(404, { message: "Workspace not found" });
      }
      return c.json(updated, 200);
    } catch (error) {
      if (error instanceof WorkspaceSlugTakenError) {
        throw new HTTPException(409, {
          message: "That workspace slug is already taken",
        });
      }
      throw error;
    }
  })
  .openapi(deleteWorkspaceRoute, async (c) => {
    const workspaceId = c.get("workspaceId");
    const pending = await requestRegisteredDeletion(c, {
      routeKey: WORKSPACE_DELETION_ROUTE,
      targetType: "workspace",
      id: workspaceId,
      workspaceId,
    });
    return c.json(pending, 202);
  })
  .openapi(activateWorkspaceRoute, async (c) => {
    const activated = await activateWorkspaceCtrl(
      c.get("workspaceId"),
      requireSessionId(c),
    );
    void invalidateNativeAuthorization({ workspaceId: c.get("workspaceId") });
    return c.json(activated, 200);
  })
  .openapi(addWorkspaceMemberRoute, async (c) => {
    const body = c.req.valid("json");
    try {
      if (isRemoteMcpOAuthRequest(c)) {
        const identity = await resolveCallerIdentity(c, c.get("userId"));
        if (!identity)
          throw new HTTPException(403, { message: "session_required" });
        const pending = await requestMcpWorkspaceAccess({
          workspaceId: c.get("workspaceId"),
          identity,
          apiKeyId: c.get("apiKey")?.id ?? "",
          intent: {
            kind: "workspace_member_add",
            user_id: body.userId,
            role: body.role,
          },
          userAgent: c.req.header("user-agent"),
          reservation: idempotentWriteReservation(c),
        });
        return c.json(pendingMcpActionRequestSchema.parse(pending), 202);
      }
      const added = await addWorkspaceMemberCtrl({
        workspaceId: c.get("workspaceId"),
        userId: body.userId,
        role: body.role,
        actorUserId: c.get("userId"),
        actorType: c.get("apiKey") ? "api_key" : "person",
        apiKeyId: c.get("apiKey")?.id ?? null,
        traceId: ensurePolicyRequestId(c),
      });
      void invalidateNativeAuthorization({
        userId: body.userId,
        workspaceId: c.get("workspaceId"),
      });
      return c.json(added, 200);
    } catch (error) {
      if (
        error instanceof RoleRankError ||
        error instanceof InsufficientPermissionToGrantError
      )
        return roleErrorToHttp(error);
      if (error instanceof OwnerRoleNotAssignableHereError) {
        throw new HTTPException(400, { message: error.message });
      }
      if (error instanceof WorkspaceRoleNotFoundError) {
        throw new HTTPException(400, { message: error.message });
      }
      if (error instanceof TargetUserNotFoundError) {
        throw new HTTPException(404, { message: error.message });
      }
      if (error instanceof UserAlreadyMemberError) {
        throw new HTTPException(409, { message: error.message });
      }
      throw error;
    }
  })
  .openapi(removeWorkspaceMemberRoute, async (c) => {
    try {
      const removed = await removeWorkspaceMemberCtrl(
        c.get("workspaceId"),
        c.req.valid("param").userId,
        // Instance admins too: instance reach is not workspace rank (retained constraint).
        c.get("userId"),
      );
      void invalidateNativeAuthorization({
        userId: c.req.valid("param").userId,
        workspaceId: c.get("workspaceId"),
      });
      return c.json(removed, 200);
    } catch (error) {
      if (error instanceof RoleRankError) return roleErrorToHttp(error);
      if (error instanceof MemberNotFoundError) {
        throw new HTTPException(404, { message: error.message });
      }
      if (error instanceof LastOwnerCannotLeaveError) {
        throw new HTTPException(400, { message: error.message });
      }
      throw error;
    }
  })
  .openapi(updateWorkspaceMemberRoleRoute, async (c) => {
    const body = c.req.valid("json");
    try {
      const updated = await updateWorkspaceMemberRoleCtrl(
        c.get("workspaceId"),
        c.req.valid("param").userId,
        body.role,
        c.get("userId"),
      );
      void invalidateNativeAuthorization({
        userId: c.req.valid("param").userId,
        workspaceId: c.get("workspaceId"),
      });
      return c.json(updated, 200);
    } catch (error) {
      if (
        error instanceof RoleRankError ||
        error instanceof InsufficientPermissionToGrantError
      )
        return roleErrorToHttp(error);
      if (error instanceof OwnerRoleNotAssignableHereError) {
        throw new HTTPException(400, { message: error.message });
      }
      if (error instanceof CannotChangeOwnerRoleHereError) {
        throw new HTTPException(400, { message: error.message });
      }
      if (error instanceof WorkspaceRoleNotFoundError) {
        throw new HTTPException(400, { message: error.message });
      }
      if (error instanceof MemberNotFoundError) {
        throw new HTTPException(404, { message: error.message });
      }
      throw error;
    }
  })
  .openapi(leaveWorkspaceRoute, async (c) => {
    markShadowLegacyAuthorizationUnknown(c);
    try {
      const left = await leaveWorkspaceCtrl(
        c.get("workspaceId"),
        c.get("userId"),
        requireSessionId(c),
      );
      void invalidateNativeAuthorization({
        userId: c.get("userId"),
        workspaceId: c.get("workspaceId"),
      });
      setShadowLegacyAuthorization(c, "allowed");
      return c.json(left, 200);
    } catch (error) {
      if (error instanceof NotAMemberError) {
        setShadowLegacyAuthorization(c, "denied");
        throw new HTTPException(404, { message: error.message });
      }
      if (error instanceof LastOwnerCannotLeaveError) {
        // Membership was confirmed; this is a last-owner business constraint, not
        // an authorization denial.
        setShadowLegacyAuthorization(c, "allowed");
        throw new HTTPException(400, { message: error.message });
      }
      throw error;
    }
  })
  .openapi(transferWorkspaceOwnershipRoute, async (c) => {
    const body = c.req.valid("json");
    markShadowLegacyAuthorizationUnknown(c);
    try {
      // Elevated (retained-constraints.md: ownership transfer needs operation-bound step-up):
      // the proof is bound to this workspace and this new owner and spent in the transfer's own
      // transaction, after the ownership and membership checks.
      const transferred = await runWithStepUp(
        c,
        {
          operation: "workspace_ownership_transfer",
          workspaceId: c.get("workspaceId"),
          newOwnerUserId: body.newOwnerUserId,
        },
        (spend) =>
          transferWorkspaceOwnershipCtrl(
            c.get("workspaceId"),
            c.get("userId"),
            body.newOwnerUserId,
            spend,
          ),
      );
      void invalidateNativeAuthorization({ workspaceId: c.get("workspaceId") });
      setShadowLegacyAuthorization(c, "allowed");
      return c.json(transferred, 200);
    } catch (error) {
      if (error instanceof AlreadyOwnerError) {
        throw new HTTPException(400, { message: error.message });
      }
      if (error instanceof CallerNotOwnerError) {
        setShadowLegacyAuthorization(c, "denied");
        throw new HTTPException(403, { message: error.message });
      }
      if (error instanceof AmbiguousMembershipError) {
        throw new HTTPException(409, { message: error.message });
      }
      if (error instanceof NewOwnerNotAMemberError) {
        throw new HTTPException(404, { message: error.message });
      }
      throw error;
    }
  })
  .openapi(inviteWorkspaceMemberRoute, async (c) => {
    const body = c.req.valid("json");
    try {
      if (isRemoteMcpOAuthRequest(c)) {
        const identity = await resolveCallerIdentity(c, c.get("userId"));
        if (!identity)
          throw new HTTPException(403, { message: "session_required" });
        const pending = await requestMcpWorkspaceAccess({
          workspaceId: c.get("workspaceId"),
          identity,
          apiKeyId: c.get("apiKey")?.id ?? "",
          intent: {
            kind: "workspace_invitation",
            email: body.email,
            role: body.role,
            resend: body.resend ?? false,
          },
          userAgent: c.req.header("user-agent"),
          reservation: idempotentWriteReservation(c),
        });
        return c.json(pendingMcpActionRequestSchema.parse(pending), 202);
      }
      const invitation = await inviteWorkspaceMemberCtrl({
        workspaceId: c.get("workspaceId"),
        email: body.email,
        role: body.role,
        resend: body.resend,
        inviterId: c.get("userId"),
        actorType: c.get("apiKey") ? "api_key" : "person",
        apiKeyId: c.get("apiKey")?.id ?? null,
        traceId: ensurePolicyRequestId(c),
      });
      return c.json(invitation, 200);
    } catch (error) {
      if (
        error instanceof RoleRankError ||
        error instanceof InsufficientPermissionToGrantError
      )
        return roleErrorToHttp(error);
      if (error instanceof OwnerRoleNotAssignableHereError) {
        throw new HTTPException(400, { message: error.message });
      }
      if (error instanceof WorkspaceRoleNotFoundError) {
        throw new HTTPException(400, { message: error.message });
      }
      if (error instanceof UserAlreadyMemberError) {
        throw new HTTPException(409, { message: error.message });
      }
      if (error instanceof InvitationAlreadyPendingError) {
        throw new HTTPException(409, { message: error.message });
      }
      if (error instanceof InvitationLimitReachedError) {
        throw new HTTPException(400, { message: error.message });
      }
      throw error;
    }
  })
  .openapi(assignableInvitationRolesRoute, async (c) => {
    const workspaceId = c.get("workspaceId");
    const roles = await listRoles(workspaceId);
    const allowed = [];
    for (const role of roles) {
      if (role.role === "owner") continue;
      try {
        await assertMayAssignRole(db, {
          workspaceId,
          actorUserId: c.get("userId"),
          targetRoleKey: role.role,
        });
        allowed.push({ id: role.role, name: role.name, rank: role.rank });
      } catch (error) {
        if (
          !(error instanceof RoleRankError) &&
          !(error instanceof InsufficientPermissionToGrantError)
        )
          throw error;
      }
    }
    return c.json(allowed, 200);
  })
  .openapi(copyWorkspaceInvitationLinkRoute, async (c) => {
    const { workspaceId, invitationId } = c.req.valid("param");
    c.header("Cache-Control", "no-store");
    const copied = await copyWorkspaceInvitationLinkCtrl({
      workspaceId,
      invitationId,
      actorUserId: c.get("userId"),
    });
    return c.json(copied, 200);
  })
  .openapi(listWorkspaceRolesRoute, async (c) =>
    c.json(
      await listRoles(c.get("workspaceId"), c.req.valid("query").scope),
      200,
    ),
  )
  .openapi(getWorkspaceRoleRoute, async (c) => {
    try {
      return c.json(
        await getRole(c.get("workspaceId"), c.req.valid("param").roleId),
        200,
      );
    } catch (error) {
      return roleErrorToHttp(error);
    }
  })
  .openapi(listWorkspaceRoleHoldersRoute, async (c) => {
    try {
      return c.json(
        await getRoleHolders(c.get("workspaceId"), c.req.valid("param").roleId),
        200,
      );
    } catch (error) {
      return roleErrorToHttp(error);
    }
  })
  .openapi(getWorkspaceRoleHistoryRoute, async (c) => {
    try {
      const history = await getRoleHistory(
        c.get("workspaceId"),
        c.req.valid("param").roleId,
      );
      // AU-13: reading the audit log is itself audited, including an empty result.
      await writeAuditRead(c, { workspaceId: c.get("workspaceId") });
      return c.json(history, 200);
    } catch (error) {
      return roleErrorToHttp(error);
    }
  })
  .openapi(previewWorkspaceRoleRoute, async (c) => {
    try {
      await getRole(c.get("workspaceId"), c.req.valid("param").roleId);
      return c.json(
        previewCapabilitySet(c.req.valid("json").capabilities),
        200,
      );
    } catch (error) {
      return roleErrorToHttp(error);
    }
  })
  .openapi(createWorkspaceRoleRoute, async (c) => {
    const body = c.req.valid("json");
    try {
      // Elevated: the proof is bound to this exact role and spent in the creating transaction.
      const created = await runWithStepUp(
        c,
        {
          ...body,
          operation: "workspace_role_create",
          workspaceId: c.get("workspaceId"),
        },
        async (spend) =>
          createRole({
            workspaceId: c.get("workspaceId"),
            name: body.role,
            description: body.description,
            rank: body.rank,
            capabilities: body.capabilities,
            permission: body.permission,
            cloneFromRoleId: body.cloneFromRoleId,
            caller: await resolveRoleCaller(
              c.get("workspaceId"),
              c.get("userId"),
              roleAuditActor(c),
            ),
            beforeWrite: spend,
          }),
      );
      return c.json(created, 200);
    } catch (error) {
      return roleErrorToHttp(error);
    }
  })
  .openapi(updateWorkspaceRoleRoute, async (c) => {
    const body = c.req.valid("json");
    try {
      const roleId = c.req.valid("param").roleId;
      if (await findProjectRole(c.get("workspaceId"), roleId)) {
        assertProjectRoleDetailsOnly(body);
        const details = {
          workspaceId: c.get("workspaceId"),
          roleId,
          name: body.name,
          description: body.description,
          expectedVersion: body.expectedVersion,
        };
        const caller = await resolveRoleCaller(
          c.get("workspaceId"),
          c.get("userId"),
          roleAuditActor(c),
        );
        if (c.req.valid("query").dryRun === "true") {
          const preview = await updateProjectRoleDetails({
            ...details,
            caller,
            dryRun: true,
          });
          if (!("affected" in preview))
            throw new Error("Role preview returned a role mutation result");
          return c.json(preview, 200);
        }
        // `workspace_role_update` covers project scope: the proof binds this role and exactly
        // these details, the same as for a workspace role.
        const renamed = await runWithStepUp(
          c,
          { operation: "workspace_role_update", ...details },
          async (spend) =>
            updateProjectRoleDetails({
              ...details,
              caller,
              beforeWrite: spend,
            }),
        );
        if ("affected" in renamed)
          throw new Error("Role update returned a preview");
        return c.json(renamed, 200);
      }
      if (c.req.valid("query").dryRun === "true") {
        const preview = await updateRole({
          workspaceId: c.get("workspaceId"),
          roleId,
          name: body.name,
          description: body.description,
          rank: body.rank,
          capabilities: body.capabilities,
          permission: body.permission,
          expectedVersion: body.expectedVersion,
          confirmSelfEdit: body.confirmSelfEdit,
          caller: await resolveRoleCaller(
            c.get("workspaceId"),
            c.get("userId"),
            roleAuditActor(c),
          ),
          dryRun: true,
        });
        if (!("affected" in preview)) {
          throw new Error(
            "Role impact preview returned a role mutation result",
          );
        }
        return c.json(preview, 200);
      }
      // Elevated: the proof is bound to this role and these exact changes. `confirmSelfEdit` only
      // acknowledges a warning, so a confirmation retry spends no second proof.
      const updated = await runWithStepUp(
        c,
        {
          operation: "workspace_role_update",
          workspaceId: c.get("workspaceId"),
          roleId,
          name: body.name,
          description: body.description,
          rank: body.rank,
          capabilities: body.capabilities,
          permission: body.permission,
          expectedVersion: body.expectedVersion,
        },
        async (spend) =>
          updateRole({
            workspaceId: c.get("workspaceId"),
            roleId,
            name: body.name,
            description: body.description,
            rank: body.rank,
            capabilities: body.capabilities,
            permission: body.permission,
            expectedVersion: body.expectedVersion,
            confirmSelfEdit: body.confirmSelfEdit,
            caller: await resolveRoleCaller(
              c.get("workspaceId"),
              c.get("userId"),
              roleAuditActor(c),
            ),
            beforeWrite: spend,
          }),
      );
      void invalidateNativeAuthorization({ workspaceId: c.get("workspaceId") });
      return c.json(updated, 200);
    } catch (error) {
      return roleErrorToHttp(error);
    }
  })
  .openapi(reassignWorkspaceRoleRoute, async (c) => {
    const body = c.req.valid("json");
    try {
      const result = await reassignRoleHolders({
        workspaceId: c.get("workspaceId"),
        fromRoleId: c.req.valid("param").roleId,
        toRoleId: body.toRoleId,
        userIds: body.userIds,
        caller: await resolveRoleCaller(
          c.get("workspaceId"),
          c.get("userId"),
          roleAuditActor(c),
        ),
      });
      void invalidateNativeAuthorization({ workspaceId: c.get("workspaceId") });
      return c.json(result, 200);
    } catch (error) {
      return roleErrorToHttp(error);
    }
  })
  .openapi(deleteWorkspaceRoleRoute, async (c) => {
    const pending = await requestRegisteredDeletion(c, {
      routeKey: WORKSPACE_ROLE_DELETION_ROUTE,
      targetType: "workspace_role",
      id: c.req.valid("param").roleId,
      workspaceId: c.get("workspaceId"),
    });
    return c.json(pending, 202);
  });

export default workspace;
