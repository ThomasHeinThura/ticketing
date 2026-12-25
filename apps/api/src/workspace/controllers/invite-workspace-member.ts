import { createHash } from "node:crypto";
import { HTTPException } from "hono/http-exception";
import db from "../../database";
import type { Transaction } from "../../database/executor";
import { appendAuditSavepoint } from "../../events/audit-savepoint";
import { notifyCurrentInstanceAdminsOfAuditFailure } from "../../instance/observability/audit-failure-notifier";
import { sendNativeWorkspaceInvitationEmail } from "../../utils/send-workspace-invitation-email";
import { MAX_PENDING_INVITATIONS_PER_WORKSPACE } from "../../utils/workspace-invitation-limits";
import { roleGrantsOwner } from "../../utils/workspace-member-roles";
import { assertMayAssignRole } from "../role-assignment-guard";
import {
  countPendingWorkspaceInvitations,
  findExistingWorkspaceMemberByEmail,
  findPendingWorkspaceInvitation,
  findWorkspaceInvitationInviter,
  findWorkspaceInvitationRole,
  findWorkspaceInvitationWorkspace,
  insertWorkspaceInvitation,
  readInvitationLifetimeHours,
  refreshWorkspaceInvitation,
} from "../workspace-invitation.repository";
import { lockWorkspaceRoleAssignment } from "../workspace-role-assignment.repository";
import {
  InvitationAlreadyPendingError,
  InvitationLimitReachedError,
} from "./workspace-invitation-errors";
import {
  OwnerRoleNotAssignableHereError,
  UserAlreadyMemberError,
  WorkspaceRoleNotFoundError,
} from "./workspace-membership-errors";

export type InviteWorkspaceMemberInput = {
  workspaceId: string;
  email: string;
  role?: string;
  inviterId: string;
  actorType: "person" | "api_key";
  apiKeyId: string | null;
  traceId: string;
  resend?: boolean;
  expectedInvitationId?: string | null;
};

export type InvitedWorkspaceMember = {
  id: string;
  email: string;
  role: string | null;
  status: string;
  expiresAt: Date;
  createdAt: Date;
  inviterId: string;
  delivered: boolean;
};

type InviteEligibility = {
  email: string;
  inviteeHash: string;
  role: string;
  existingInvitation:
    | Awaited<ReturnType<typeof findPendingWorkspaceInvitation>>[number]
    | undefined;
  now: Date;
};

export async function assertCanInviteWorkspaceMemberInTransaction(
  tx: Transaction,
  input: Pick<
    InviteWorkspaceMemberInput,
    "workspaceId" | "email" | "role" | "inviterId" | "resend"
  >,
): Promise<InviteEligibility> {
  await lockWorkspaceRoleAssignment(tx, input.workspaceId);

  const email = input.email.trim().toLowerCase();
  const inviteeHash = createHash("sha256").update(email).digest("hex");
  const [existingMember] = await findExistingWorkspaceMemberByEmail(
    tx,
    input.workspaceId,
    email,
  );
  if (existingMember) throw new UserAlreadyMemberError();

  const now = new Date();
  const [existingInvitation] = await findPendingWorkspaceInvitation(
    tx,
    input.workspaceId,
    email,
    now,
  );
  if (existingInvitation && !input.resend)
    throw new InvitationAlreadyPendingError();

  const role =
    input.role ?? (input.resend ? existingInvitation?.role : undefined);
  if (!role) throw new HTTPException(400, { message: "A role is required" });
  if (roleGrantsOwner(role)) throw new OwnerRoleNotAssignableHereError();
  const [roleRow] = await findWorkspaceInvitationRole(
    tx,
    input.workspaceId,
    role,
  );
  if (!roleRow) throw new WorkspaceRoleNotFoundError(role);
  await assertMayAssignRole(tx, {
    workspaceId: input.workspaceId,
    actorUserId: input.inviterId,
    targetRoleKey: role,
  });

  if (!existingInvitation) {
    // Expired rows still occupy the ceiling until their status is resolved.
    const [pendingCountRow] = await countPendingWorkspaceInvitations(
      tx,
      input.workspaceId,
    );
    if (
      (pendingCountRow?.value ?? 0) >= MAX_PENDING_INVITATIONS_PER_WORKSPACE
    ) {
      throw new InvitationLimitReachedError(
        MAX_PENDING_INVITATIONS_PER_WORKSPACE,
      );
    }
  }

  return { email, inviteeHash, role, existingInvitation, now };
}

export async function inviteWorkspaceMemberInTransaction(
  tx: Transaction,
  input: InviteWorkspaceMemberInput,
): Promise<{
  invitation: Omit<InvitedWorkspaceMember, "delivered">;
  auditFailed: boolean;
}> {
  const { email, inviteeHash, role, existingInvitation, now } =
    await assertCanInviteWorkspaceMemberInTransaction(tx, input);

  if (
    input.expectedInvitationId !== undefined &&
    (existingInvitation?.id ?? null) !== input.expectedInvitationId
  )
    throw new HTTPException(409, { message: "pending_action_target_changed" });

  const invitationLifetimeHours = await readInvitationLifetimeHours(tx);
  const expiresAt = new Date(
    now.getTime() + invitationLifetimeHours * 3_600_000,
  );
  let invitation: Omit<InvitedWorkspaceMember, "delivered">;
  let auditFailed: boolean;
  if (existingInvitation) {
    const [updated] = await refreshWorkspaceInvitation(
      tx,
      existingInvitation.id,
      expiresAt,
      role,
      input.inviterId,
      input.expectedInvitationId !== undefined,
    );
    if (!updated) {
      if (input.expectedInvitationId !== undefined)
        throw new HTTPException(409, {
          message: "pending_action_target_changed",
        });
      throw new Error("invitation update returned no row");
    }
    auditFailed = await appendAuditSavepoint(tx, {
      actorId: input.inviterId,
      actorType: input.actorType,
      apiKeyId: input.apiKeyId,
      traceId: input.traceId,
      workspaceId: input.workspaceId,
      action: "invitation.sent",
      entityType: "invitation",
      entityId: updated.id,
      before: { role: existingInvitation.role },
      after: { scope: "staff", inviteeHash, resend: true, role },
    });
    invitation = updated;
  } else {
    const [created] = await insertWorkspaceInvitation(tx, {
      workspaceId: input.workspaceId,
      email,
      role,
      status: "pending",
      expiresAt,
      createdAt: now,
      inviterId: input.inviterId,
    });
    if (!created) throw new Error("invitation insert returned no row");
    auditFailed = await appendAuditSavepoint(tx, {
      actorId: input.inviterId,
      actorType: input.actorType,
      apiKeyId: input.apiKeyId,
      traceId: input.traceId,
      workspaceId: input.workspaceId,
      action: "invitation.sent",
      entityType: "invitation",
      entityId: created.id,
      before: null,
      after: { scope: "staff", inviteeHash, resend: false, role },
    });
    invitation = created;
  }

  return { invitation, auditFailed };
}

/**
 * Invite a user, by email, into a workspace. Native replacement for
 * `authClient.organization.inviteMember()` (retrofit plan §3, S6a row).
 *
 * Mirrors better-auth's own `createInvitation` (`crud-invites.mjs`) for the
 * shape this app's client actually exercises -- team assignment is NOT
 * reproduced (no client call site ever passes a `teamId`, and `apps/web`'s
 * only caller, `use-invite-workspace-user.ts`, has no equivalent). Reproduced
 * faithfully:
 *
 *  - `role` must already be a `workspace_role` row for this workspace, same
 *    ROLE_NOT_FOUND semantics as `addWorkspaceMember`. `"owner"` is refused
 *    outright, same reasoning as that controller: ownership only ever moves
 *    through `transferWorkspaceOwnership`.
 *  - a target email that already has a `workspace_member` row is refused
 *    (`UserAlreadyMemberError`, reused from S5 -- same meaning, discovered by
 *    email here instead of by user id).
 *  - a still-pending, unexpired invitation for the same `(workspaceId,
 *    email)` pair is refused UNLESS `resend` is set, in which case its
 *    expiry is refreshed and the email is re-sent rather than a second row
 *    being created.
 *  - a brand-new invitation row is refused once the workspace already holds
 *    `MAX_PENDING_INVITATIONS_PER_WORKSPACE` pending invitations
 *    (`InvitationLimitReachedError`, issue #6 NB-1). This is the ONE thing
 *    the docblock above used to admit was missing -- the per-organization
 *    invitation-count limit the still-mounted plugin has always enforced.
 *    It is now reproduced natively too, ahead of the plugin's eventual
 *    unmount. See `workspace-invitation-limits.ts` for why the number is
 *    100 and why this is not a "shared constant" situation the way the
 *    workspace-role ceiling is.
 *
 * Takes the shared membership→role lock pair even though this controller does not
 * materialize `workspace_member`: the transaction validates a role that a later acceptance
 * will assign, and its existing-member check must serialize with membership writers. Pending
 * invitations do not prevent role deletion; acceptance revalidates the role under this same
 * pair and leaves an invitation pending if its role has since been removed.
 *
 * The email send happens AFTER the transaction commits, matching
 * `create-workspace.ts`'s own reasoning: nothing should be mailed for a
 * write that a rollback later undid.
 */
async function inviteWorkspaceMember(
  input: InviteWorkspaceMemberInput,
): Promise<InvitedWorkspaceMember> {
  const { invitation, auditFailed } = await db.transaction((tx) =>
    inviteWorkspaceMemberInTransaction(tx, input),
  );

  if (auditFailed) await notifyCurrentInstanceAdminsOfAuditFailure("mutation");

  const [workspace] = await findWorkspaceInvitationWorkspace(input.workspaceId);
  const [inviter] = await findWorkspaceInvitationInviter(input.inviterId);

  const delivered = Boolean(
    await sendNativeWorkspaceInvitationEmail({
      invitationId: invitation.id,
      email: invitation.email,
      workspaceName: workspace?.name ?? "",
      inviterName: inviter?.name ?? "",
      inviterEmail: inviter?.email ?? "",
    }),
  );

  return { ...invitation, delivered };
}

export default inviteWorkspaceMember;
