import { createHash } from "node:crypto";
import type { Capability, ResolvedIdentity } from "@taskdesk/permissions";
import { can } from "@taskdesk/permissions";
import { HTTPException } from "hono/http-exception";
import db, { type schema } from "../database";
import { notifyCurrentInstanceAdminsOfAuditFailure } from "../instance/observability/audit-failure-notifier";
import { recordAuditWriteFailure } from "../instance/observability/runtime";
import { grantDeadlines } from "../mcp-oauth/grant-lifetime";
import { readMcpOAuthSettings } from "../mcp-oauth/settings";
import type { IdempotentWriteReservation } from "../middleware/idempotency";
import { completeIdempotentWrite } from "../middleware/idempotency.repository";
import { assertInviteAbuseAllowed } from "../utils/require-invite-abuse-gate";
import { assertInviteRateLimitForUser } from "../utils/require-invite-rate-limit";
import { sendNativeWorkspaceInvitationEmail } from "../utils/send-workspace-invitation-email";
import {
  addWorkspaceMemberInTransaction,
  assertCanAddWorkspaceMemberInTransaction,
} from "../workspace/controllers/add-workspace-member";
import {
  assertCanInviteWorkspaceMemberInTransaction,
  inviteWorkspaceMemberInTransaction,
} from "../workspace/controllers/invite-workspace-member";
import {
  InvitationAlreadyPendingError,
  InvitationLimitReachedError,
} from "../workspace/controllers/workspace-invitation-errors";
import {
  OwnerRoleNotAssignableHereError,
  TargetUserNotFoundError,
  UserAlreadyMemberError,
  WorkspaceRoleNotFoundError,
} from "../workspace/controllers/workspace-membership-errors";
import {
  InsufficientPermissionToGrantError,
  RoleRankError,
} from "../workspace/controllers/workspace-role-errors";
import { roleErrorToHttp } from "../workspace/role-http";
import {
  findWorkspaceInvitationInviter,
  findWorkspaceInvitationWorkspace,
} from "../workspace/workspace-invitation.repository";
import { invalidateNativeAuthorization } from "../ws";
import {
  approveClickDeletion,
  type ClickDeletionApprovalInput,
} from "./click-deletion-executor";
import { failOnExecutorError } from "./execution-failure";
import {
  findMcpWorkspaceAccessOAuthGrant,
  findMcpWorkspaceAccessRequester,
  findMcpWorkspaceAccessWorkspace,
  findMcpWorkspaceInvitationAction,
} from "./mcp-workspace-access.repository";
import {
  canonicalPendingActionPayload,
  hashPendingActionPayload,
  MCP_WORKSPACE_INVITATION_ROUTE,
  MCP_WORKSPACE_MEMBER_ADD_ROUTE,
  type McpWorkspaceAccess,
  type McpWorkspaceAccessRequest,
} from "./payload";
import type {
  ActionRequiredAccessInput,
  RequiredAccessDecision,
} from "./required-access";
import { pendingMcpActionRequestSchema } from "./response";
import {
  type CreatePendingActionInput,
  createPendingActionInTransaction,
  type PendingActionRequestResult,
  type PendingActionTransaction,
} from "./service";

export const MCP_WORKSPACE_MEMBER_ADD_TARGET = "workspace_member_add" as const;
export const MCP_WORKSPACE_INVITATION_TARGET = "workspace_invitation" as const;

type EvaluateActionRequiredAccess = (
  tx: PendingActionTransaction,
  input: ActionRequiredAccessInput,
) => Promise<RequiredAccessDecision>;

type McpWorkspaceAccessRequestScope = {
  workspaceId: string;
  projectId: null;
  organisationId: null;
  actorName: string;
  summary: Record<string, unknown>;
  confirmationRequired: "click";
  mcpWorkspaceAccess: McpWorkspaceAccess;
};

function inviteeHash(email: string): string {
  return createHash("sha256").update(email, "utf8").digest("hex");
}

function accessDenied(decision: RequiredAccessDecision): never {
  const status =
    decision.status === 404 ? 404 : decision.status === 409 ? 409 : 403;
  const message =
    decision.failure === "reach"
      ? "Workspace not found"
      : decision.failure === "credential"
        ? "session_required"
        : decision.failure === "unsupported"
          ? "Pending action target/action/route is unsupported"
          : "Insufficient permissions to request this workspace access action";
  throw new HTTPException(status, { message });
}

export async function resolveMcpWorkspaceAccessRequestScope(
  tx: PendingActionTransaction,
  input: CreatePendingActionInput,
  evaluateAccess: EvaluateActionRequiredAccess,
): Promise<McpWorkspaceAccessRequestScope> {
  const intent = input.mcpWorkspaceAccess;
  const workspaceId = input.workspaceId ?? input.targetIds[0];
  const isMemberAdd =
    input.action === "mcp_destructive" &&
    input.targetType === MCP_WORKSPACE_MEMBER_ADD_TARGET &&
    input.routeKey === MCP_WORKSPACE_MEMBER_ADD_ROUTE;
  const isInvitation =
    input.action === "mcp_destructive" &&
    input.targetType === MCP_WORKSPACE_INVITATION_TARGET &&
    input.routeKey === MCP_WORKSPACE_INVITATION_ROUTE;
  if (input.credentialType !== "api_key" || input.origin !== "mcp")
    throw new HTTPException(403, { message: "session_required" });
  if (!intent || !workspaceId || (!isMemberAdd && !isInvitation))
    throw new HTTPException(409, {
      message: "MCP workspace access intent is not supported",
    });

  const workspace = await findMcpWorkspaceAccessWorkspace(tx, workspaceId);
  if (!workspace)
    throw new HTTPException(404, { message: "Workspace not found" });

  const requester = await findMcpWorkspaceAccessRequester(
    tx,
    input.requesterPersonId,
  );
  if (!requester || requester.userId !== input.actorId)
    throw new HTTPException(403, { message: "Forbidden" });

  let mcpWorkspaceAccess: McpWorkspaceAccess;
  let summary: Record<string, unknown>;
  if (isMemberAdd && intent.kind === "workspace_member_add") {
    const user = await assertCanAddWorkspaceMemberInTransaction(tx, {
      workspaceId,
      userId: intent.user_id,
      role: intent.role,
      actorUserId: requester.userId,
    });
    mcpWorkspaceAccess = {
      kind: intent.kind,
      user_id: intent.user_id,
      role: intent.role,
    };
    summary = {
      kind: intent.kind,
      workspaceId,
      workspaceName: workspace.name,
      userId: intent.user_id,
      name: user.name,
      email: user.email,
      role: intent.role,
    };
  } else if (isInvitation && intent.kind === "workspace_invitation") {
    const email = intent.email.trim().toLowerCase();
    const resend = intent.resend;
    const invitation = await assertCanInviteWorkspaceMemberInTransaction(tx, {
      workspaceId,
      email,
      role: intent.role,
      inviterId: requester.userId,
      resend,
    });
    await assertInviteAbuseAllowed({
      userId: requester.userId,
      email: invitation.email,
      executor: tx,
    });
    mcpWorkspaceAccess = {
      kind: intent.kind,
      email: invitation.email,
      role: invitation.role,
      resend: Boolean(invitation.existingInvitation),
      invitation_id: invitation.existingInvitation?.id ?? null,
    };
    summary = {
      kind: intent.kind,
      workspaceId,
      workspaceName: workspace.name,
      email: invitation.email,
      role: invitation.role,
      resend: Boolean(invitation.existingInvitation),
    };
  } else {
    throw new HTTPException(409, {
      message: "MCP workspace access intent does not match its route",
    });
  }

  const confirmationRequired = "click" as const;
  const payload = canonicalPendingActionPayload({
    action: input.action,
    route_key: input.routeKey,
    target_type: input.targetType,
    target_ids: input.targetIds,
    workspace_id: workspaceId,
    project_id: null,
    organisation_id: null,
    confirmation_required: confirmationRequired,
    mcp_workspace_access: mcpWorkspaceAccess,
  });
  const decision = await evaluateAccess(tx, {
    requestedByPersonId: input.requesterPersonId,
    credentialType: input.credentialType,
    credentialId: input.credentialId,
    origin: input.origin,
    action: input.action,
    targetType: input.targetType,
    targetIds: input.targetIds,
    routeKey: input.routeKey,
    workspaceId,
    projectId: null,
    organisationId: null,
    confirmationRequired,
    payload,
    payloadHash: hashPendingActionPayload(payload),
  });
  if (!decision.allowed) accessDenied(decision);

  return {
    workspaceId,
    projectId: null,
    organisationId: null,
    actorName: requester.name,
    summary,
    confirmationRequired,
    mcpWorkspaceAccess,
  };
}

function workspaceInReach(
  identity: ResolvedIdentity,
  workspaceId: string,
): boolean {
  return (
    identity.reach.kind === "all" ||
    (identity.reach.kind !== "organisation" &&
      ((identity.reach.kind === "membership_with_workspaces" &&
        identity.reach.workspaceIds.includes(workspaceId)) ||
        identity.memberships.some(
          (membership) =>
            membership.scope === "workspace" &&
            membership.scopeId === workspaceId,
        )))
  );
}

export async function evaluateMcpWorkspaceAccess(
  tx: PendingActionTransaction,
  input: ActionRequiredAccessInput,
  identity: ResolvedIdentity,
  options: { readOnly?: boolean; ignoreGrantDeadline?: boolean } = {},
): Promise<RequiredAccessDecision> {
  const isMemberAdd =
    input.action === "mcp_destructive" &&
    input.targetType === MCP_WORKSPACE_MEMBER_ADD_TARGET &&
    input.routeKey === MCP_WORKSPACE_MEMBER_ADD_ROUTE;
  const isInvitation =
    input.action === "mcp_destructive" &&
    input.targetType === MCP_WORKSPACE_INVITATION_TARGET &&
    input.routeKey === MCP_WORKSPACE_INVITATION_ROUTE;
  if (
    (!isMemberAdd && !isInvitation) ||
    input.confirmationRequired !== "click" ||
    input.targetIds.length !== 2 ||
    input.workspaceId === null ||
    input.projectId !== null ||
    input.organisationId !== null ||
    input.targetIds[0] !== input.workspaceId ||
    !input.payload ||
    typeof input.payload !== "object" ||
    Array.isArray(input.payload)
  )
    return { allowed: false, failure: "unsupported", status: 409 };

  const payload = input.payload as {
    mcp_workspace_access?: McpWorkspaceAccess;
  };
  const access = payload.mcp_workspace_access;
  if (!access) return { allowed: false, failure: "unsupported", status: 409 };

  let capability: Capability;
  if (
    isMemberAdd &&
    access.kind === "workspace_member_add" &&
    input.targetIds[1] === access.user_id
  ) {
    capability = "workspace:manage_members";
  } else if (
    isInvitation &&
    access.kind === "workspace_invitation" &&
    input.targetIds[1] === inviteeHash(access.email)
  ) {
    capability = "member:invite";
  } else {
    return { allowed: false, failure: "target_scope", status: 409 };
  }

  const workspace = await findMcpWorkspaceAccessWorkspace(
    tx,
    input.workspaceId,
  );
  if (!workspace) return { allowed: false, failure: "reach", status: 404 };

  if (input.credentialType === "api_key") {
    if (input.origin !== "mcp" || !input.credentialId)
      return { allowed: false, failure: "credential", status: 403 };
    const grant = await findMcpWorkspaceAccessOAuthGrant(tx, {
      credentialId: input.credentialId,
      requestedByPersonId: input.requestedByPersonId,
      readOnly: options.readOnly ?? false,
    });
    const now = Date.now();
    const settings = await readMcpOAuthSettings(tx);
    const deadlines = grant && grantDeadlines(grant, settings);
    if (
      !settings.enabled ||
      !grant ||
      grant.keyOrigin !== "oauth" ||
      grant.keyGrantId !== grant.grantId ||
      grant.revokedAt !== null ||
      !deadlines ||
      (!options.ignoreGrantDeadline &&
        (deadlines.idleAt <= now || deadlines.absoluteAt <= now))
    )
      return { allowed: false, failure: "credential", status: 403 };
  } else if (input.credentialType !== "session") {
    return { allowed: false, failure: "credential", status: 403 };
  }

  if (!workspaceInReach(identity, input.workspaceId))
    return { allowed: false, failure: "reach", status: 404 };
  if (
    !can(identity, capability, "workspace", {
      workspaceId: input.workspaceId,
    })
  )
    return { allowed: false, failure: "capability", status: 403 };
  return { allowed: true };
}

type WorkspaceAccessExecutionResult =
  | {
      kind: "workspace_member_add";
      userId: string;
      role: string;
    }
  | {
      kind: "workspace_invitation";
      role: string;
      resend: boolean;
    };

function payloadForRow(
  row: typeof schema.pendingActionTable.$inferSelect,
): McpWorkspaceAccess {
  const payload = row.payload as {
    mcp_workspace_access?: McpWorkspaceAccess;
  };
  const access = payload.mcp_workspace_access;
  if (
    !access ||
    !row.workspaceId ||
    row.projectId !== null ||
    row.organisationId !== null ||
    row.targetIds[0] !== row.workspaceId
  )
    throw new HTTPException(409, {
      message: "pending_action_target_changed",
    });
  return access;
}

function mapWorkspaceAccessError(error: unknown): never {
  if (
    error instanceof RoleRankError ||
    error instanceof InsufficientPermissionToGrantError
  )
    return roleErrorToHttp(error);
  if (error instanceof OwnerRoleNotAssignableHereError)
    return workspaceAccessRefusal(
      400,
      "owner_role_not_assignable",
      "The owner role cannot be assigned here.",
    );
  if (error instanceof WorkspaceRoleNotFoundError)
    return workspaceAccessRefusal(
      400,
      "workspace_role_not_found",
      "The requested workspace role is no longer available.",
    );
  if (error instanceof UserAlreadyMemberError)
    return workspaceAccessRefusal(
      409,
      "workspace_user_already_member",
      "The user is already a member of this workspace.",
    );
  if (error instanceof InvitationAlreadyPendingError)
    return workspaceAccessRefusal(
      409,
      "workspace_invitation_already_pending",
      "A pending invitation already exists for this email.",
    );
  if (error instanceof InvitationLimitReachedError)
    return workspaceAccessRefusal(
      400,
      "workspace_invitation_limit_reached",
      "This workspace has reached its pending invitation limit.",
      { limit: error.limit },
    );
  if (error instanceof TargetUserNotFoundError)
    return workspaceAccessRefusal(
      404,
      "target_user_not_found",
      "The user no longer exists.",
    );
  if (
    error instanceof HTTPException &&
    error.status === 403 &&
    error.message === "Guest accounts may not send workspace invitations."
  )
    return workspaceAccessRefusal(
      403,
      "guest_invitation_forbidden",
      "Guest accounts may not send workspace invitations.",
    );
  if (
    error instanceof HTTPException &&
    error.status === 400 &&
    error.message ===
      "Invitations to disposable-email addresses are not allowed."
  )
    return workspaceAccessRefusal(
      400,
      "disposable_invitation_email",
      "Invitations to disposable-email addresses are not allowed.",
    );
  throw error;
}

function workspaceAccessRefusal(
  status: 400 | 403 | 404 | 409,
  code: string,
  message: string,
  extra: Record<string, unknown> = {},
): never {
  throw new HTTPException(status, {
    res: Response.json({ error: code, message, ...extra }, { status }),
  });
}

export async function requestMcpWorkspaceAccess(input: {
  workspaceId: string;
  identity: ResolvedIdentity;
  apiKeyId: string;
  intent: McpWorkspaceAccessRequest;
  actorIp?: string | null;
  userAgent?: string | null;
  reservation?: IdempotentWriteReservation;
}): Promise<PendingActionRequestResult> {
  const requesterPersonId = input.identity.personId;
  const actorId = input.identity.userId;
  if (
    input.identity.credential !== "mcp_key" ||
    !requesterPersonId ||
    !actorId ||
    !input.apiKeyId
  )
    throw new HTTPException(403, { message: "session_required" });

  const normalizedIntent: McpWorkspaceAccessRequest =
    input.intent.kind === "workspace_member_add"
      ? input.intent
      : {
          ...input.intent,
          email: input.intent.email.trim().toLowerCase(),
          resend: input.intent.resend ?? false,
        };
  const routeKey =
    normalizedIntent.kind === "workspace_member_add"
      ? MCP_WORKSPACE_MEMBER_ADD_ROUTE
      : MCP_WORKSPACE_INVITATION_ROUTE;
  const targetType =
    normalizedIntent.kind === "workspace_member_add"
      ? MCP_WORKSPACE_MEMBER_ADD_TARGET
      : MCP_WORKSPACE_INVITATION_TARGET;
  const targetIds =
    normalizedIntent.kind === "workspace_member_add"
      ? [input.workspaceId, normalizedIntent.user_id]
      : [input.workspaceId, inviteeHash(normalizedIntent.email)];

  try {
    const result = await db.transaction(async (tx) => {
      const result = await createPendingActionInTransaction(tx, {
        requesterPersonId,
        credentialType: "api_key",
        credentialId: input.apiKeyId,
        origin: "mcp",
        action: "mcp_destructive",
        routeKey,
        targetType,
        targetIds,
        workspaceId: input.workspaceId,
        mcpWorkspaceAccess: normalizedIntent,
        actorId,
        actorType: "api_key",
        actorIp: input.actorIp,
        userAgent: input.userAgent,
      });
      const publicResult = pendingMcpActionRequestSchema.parse(result);
      await completeIdempotentWrite(
        tx,
        input.reservation,
        {
          ...publicResult,
          summary: { redacted: true, targetCount: targetIds.length },
        },
        202,
      );
      return result;
    });
    if (result.auditFailure) {
      recordAuditWriteFailure("mutation");
      await notifyCurrentInstanceAdminsOfAuditFailure("mutation");
    }
    return result;
  } catch (error) {
    if (input.reservation) input.reservation.completedInTransaction = false;
    throw error;
  }
}

export async function approveMcpWorkspaceAccess(
  input: ClickDeletionApprovalInput & {
    targetType: string;
    routeKey: string;
  },
) {
  const isMemberAdd =
    input.targetType === MCP_WORKSPACE_MEMBER_ADD_TARGET &&
    input.routeKey === MCP_WORKSPACE_MEMBER_ADD_ROUTE;
  const isInvitation =
    input.targetType === MCP_WORKSPACE_INVITATION_TARGET &&
    input.routeKey === MCP_WORKSPACE_INVITATION_ROUTE;
  if (!isMemberAdd && !isInvitation)
    throw new HTTPException(409, {
      message: "pending_action_kind_unsupported",
    });

  if (isInvitation) {
    const action = await findMcpWorkspaceInvitationAction(
      {
        id: input.id,
        requesterPersonId: input.requesterPersonId,
      },
      db,
    );
    if (
      action?.state === "pending" &&
      action.targetType === input.targetType &&
      action.routeKey === input.routeKey
    )
      await assertInviteRateLimitForUser(input.userId, { format: "json" });
  }

  let auditFailed = false;
  let addedWorkspaceMember: { userId: string; workspaceId: string } | undefined;
  let invitationForDelivery:
    | {
        id: string;
        email: string;
        workspaceId: string;
        inviterId: string;
      }
    | undefined;

  return approveClickDeletion(input, {
    action: "mcp_destructive",
    targetType: input.targetType,
    routeKey: input.routeKey,
    confirmation: ["click"],
    summaryResult: (result) => result,
    execute: failOnExecutorError(
      async (
        tx: PendingActionTransaction,
        row: typeof schema.pendingActionTable.$inferSelect,
      ): Promise<WorkspaceAccessExecutionResult> => {
        const access = payloadForRow(row);
        const workspaceId = row.workspaceId;
        if (!workspaceId)
          throw new HTTPException(409, {
            message: "pending_action_target_changed",
          });
        try {
          if (access.kind === "workspace_member_add") {
            const added = await addWorkspaceMemberInTransaction(tx, {
              workspaceId,
              userId: access.user_id,
              role: access.role,
              actorUserId: input.userId,
              actorType: "person",
              apiKeyId: row.credentialId,
              traceId: row.traceId,
            });
            auditFailed = added.auditFailed;
            addedWorkspaceMember = {
              userId: access.user_id,
              workspaceId,
            };
            return {
              kind: "workspace_member_add",
              userId: access.user_id,
              role: access.role,
            };
          }

          await assertInviteAbuseAllowed({
            userId: input.userId,
            email: access.email,
            executor: tx,
          });
          const invited = await inviteWorkspaceMemberInTransaction(tx, {
            workspaceId,
            email: access.email,
            role: access.role,
            resend: access.resend,
            expectedInvitationId: access.invitation_id,
            inviterId: input.userId,
            actorType: "person",
            apiKeyId: row.credentialId,
            traceId: row.traceId,
          });
          auditFailed = invited.auditFailed;
          invitationForDelivery = {
            id: invited.invitation.id,
            email: invited.invitation.email,
            workspaceId,
            inviterId: input.userId,
          };
          return {
            kind: "workspace_invitation",
            role: access.role,
            resend: access.resend,
          };
        } catch (error) {
          return mapWorkspaceAccessError(error);
        }
      },
    ),
    afterCommit: async () => {
      if (auditFailed) {
        try {
          await notifyCurrentInstanceAdminsOfAuditFailure("mutation");
        } catch {
          // A committed access change must not become a failed approval if alert delivery fails.
        }
      }
      if (addedWorkspaceMember) {
        try {
          await invalidateNativeAuthorization({
            userId: addedWorkspaceMember.userId,
            workspaceId: addedWorkspaceMember.workspaceId,
          });
        } catch {
          // A committed access change must not become a failed approval if cache invalidation fails.
        }
      }
      if (invitationForDelivery) {
        try {
          const [workspace] = await findWorkspaceInvitationWorkspace(
            invitationForDelivery.workspaceId,
          );
          const [inviter] = await findWorkspaceInvitationInviter(
            invitationForDelivery.inviterId,
          );
          await sendNativeWorkspaceInvitationEmail({
            invitationId: invitationForDelivery.id,
            email: invitationForDelivery.email,
            workspaceName: workspace?.name ?? "",
            inviterName: inviter?.name ?? "",
            inviterEmail: inviter?.email ?? "",
          });
        } catch {
          // Email delivery is a committed follow-up; it cannot undo or fail the approval.
        }
      }
    },
  });
}
