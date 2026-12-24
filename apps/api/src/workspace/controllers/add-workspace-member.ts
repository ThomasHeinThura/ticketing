import { and, eq } from "drizzle-orm";
import db, { schema } from "../../database";
import type { Transaction } from "../../database/executor";
import { appendAuditSavepoint } from "../../events/audit-savepoint";
import { notifyCurrentInstanceAdminsOfAuditFailure } from "../../instance/observability/audit-failure-notifier";
import { findWorkspaceRoleByKey } from "../../permissions/workspace-role-authority.repository";
import { roleGrantsOwner } from "../../utils/workspace-member-roles";
import { assertMayAssignRole } from "../role-assignment-guard";
import { syncWorkspaceAdminReach } from "../workspace-admin-reach";
import { lockWorkspaceRoleAssignment } from "../workspace-role-assignment.repository";
import {
  OwnerRoleNotAssignableHereError,
  TargetUserNotFoundError,
  UserAlreadyMemberError,
  WorkspaceRoleNotFoundError,
} from "./workspace-membership-errors";

export type AddWorkspaceMemberInput = {
  workspaceId: string;
  userId: string;
  role: string;
  /** Who is adding the person: the rank guard compares the role given with theirs. */
  actorUserId: string;
  actorType: "person" | "api_key";
  apiKeyId: string | null;
  traceId: string;
};

export type AddedWorkspaceMember = {
  id: string;
  workspaceMemberId: string;
  name: string;
  email: string;
  image: string | null;
  role: string;
  joinedAt: Date;
};

export async function assertCanAddWorkspaceMemberInTransaction(
  tx: Transaction,
  input: Pick<
    AddWorkspaceMemberInput,
    "workspaceId" | "userId" | "role" | "actorUserId"
  >,
) {
  await lockWorkspaceRoleAssignment(tx, input.workspaceId);

  // `roleGrantsOwner`, not `=== "owner"`: a comma-joined incoming value like
  // `"owner,admin"` also grants owner and must be refused here too.
  if (roleGrantsOwner(input.role)) throw new OwnerRoleNotAssignableHereError();

  const roleRow = await findWorkspaceRoleByKey(
    tx,
    input.workspaceId,
    input.role,
  );
  if (!roleRow) throw new WorkspaceRoleNotFoundError(input.role);
  await assertMayAssignRole(tx, {
    workspaceId: input.workspaceId,
    actorUserId: input.actorUserId,
    targetRoleKey: input.role,
  });

  const [user] = await tx
    .select({
      id: schema.userTable.id,
      name: schema.userTable.name,
      email: schema.userTable.email,
      image: schema.userTable.image,
    })
    .from(schema.userTable)
    .where(eq(schema.userTable.id, input.userId))
    .limit(1);
  if (!user) throw new TargetUserNotFoundError();

  const [existing] = await tx
    .select({ userId: schema.workspaceUserTable.userId })
    .from(schema.workspaceUserTable)
    .where(
      and(
        eq(schema.workspaceUserTable.workspaceId, input.workspaceId),
        eq(schema.workspaceUserTable.userId, input.userId),
      ),
    )
    .limit(1);
  if (existing) throw new UserAlreadyMemberError();
  return user;
}

/**
 * Add an EXISTING platform user directly to a workspace, by id.
 *
 * This has no inherited plugin equivalent to reproduce: better-auth's own
 * `addMember` (`crud-members.mjs`) is `createAuthEndpoint.serverOnly` --
 * never a public HTTP route -- and is reached only from the internals of
 * accept-invitation (S6a's, not this batch's). The S5 row of the retrofit
 * plan names `POST /api/workspace/{id}/members` explicitly, so this is new
 * surface, modelled on `addMember`'s own validation (user must exist, must
 * not already be a member) rather than on a byte-for-byte equivalence
 * obligation -- there is nothing to be equivalent TO.
 *
 * `role` must already be a `workspace_role` row for this workspace (the
 * seeded `viewer`/`member`/`admin`, or a custom role an admin created) --
 * same ROLE_NOT_FOUND semantics `tests/api-integration/
 * organization-plugin-characterization.test.ts` pins for role assignment
 * generally. `"owner"` is refused outright: ownership is granted only by
 * `transferWorkspaceOwnership`, atomically, so this route can never produce
 * a second owner.
 */
export async function addWorkspaceMemberInTransaction(
  tx: Transaction,
  input: AddWorkspaceMemberInput,
): Promise<{ member: AddedWorkspaceMember; auditFailed: boolean }> {
  const user = await assertCanAddWorkspaceMemberInTransaction(tx, input);
  const joinedAt = new Date();
  const [member] = await tx
    .insert(schema.workspaceUserTable)
    .values({
      workspaceId: input.workspaceId,
      userId: input.userId,
      role: input.role,
      joinedAt,
    })
    .returning({ id: schema.workspaceUserTable.id });
  if (!member) throw new Error("Workspace member insert returned no row");
  await syncWorkspaceAdminReach(tx, input.workspaceId, input.userId);

  const auditFailed = await appendAuditSavepoint(tx, {
    actorId: input.actorUserId,
    actorType: input.actorType,
    apiKeyId: input.apiKeyId,
    traceId: input.traceId,
    workspaceId: input.workspaceId,
    action: "membership.changed",
    entityType: "workspace_member",
    entityId: input.userId,
    before: null,
    after: { kind: "member_added", userId: input.userId, role: input.role },
  });
  return {
    member: {
      ...user,
      workspaceMemberId: member.id,
      role: input.role,
      joinedAt,
    },
    auditFailed,
  };
}

async function addWorkspaceMember(
  input: AddWorkspaceMemberInput,
): Promise<AddedWorkspaceMember> {
  const result = await db.transaction((tx) =>
    addWorkspaceMemberInTransaction(tx, input),
  );
  if (result.auditFailed)
    await notifyCurrentInstanceAdminsOfAuditFailure("mutation");
  return result.member;
}

export default addWorkspaceMember;
