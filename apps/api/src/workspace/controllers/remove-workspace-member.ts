import { and, eq, sql } from "drizzle-orm";
import {
  captureWorkspaceServiceKeyAuthority,
  markServiceKeysForAuthorityLoss,
} from "../../api-key/authority-loss";
import { schema } from "../../database";
import { withWorkspaceDeletionAccessLifecycle } from "../../pending-action/workspace-access-invalidation";
import { revokeProjectCreatorGrantsForMember } from "../../project/project-creator-grant";
import {
  anyRoleIsOwner,
  distinctOwnerUserCount,
  workspaceMemberRoles,
} from "../../utils/workspace-member-roles";
import { assertMayRemoveMember } from "../role-assignment-guard";
import { syncWorkspaceAdminReach } from "../workspace-admin-reach";
import {
  LastOwnerCannotLeaveError,
  MemberNotFoundError,
} from "./workspace-membership-errors";
import { WORKSPACE_MEMBERSHIP_LOCK_NAMESPACE } from "./workspace-membership-lock";

/**
 * Remove a member from a workspace.
 *
 * Mirrors better-auth's own `removeMember` (`crud-members.mjs`): a target
 * whose role is the creator role (`owner`) can only be removed when the
 * workspace still has another owner behind them -- counted here inside the
 * SAME transaction, under `lockWorkspaceMembership`'s advisory lock, so two
 * concurrent removals of two different owners cannot both read "safe" before
 * either commits (see that file). This covers the sole owner removing
 * THEMSELVES through this route as well as `POST .../leave` -- the
 * dedicated leave route exists for the ordinary case, but nothing stops an
 * owner calling DELETE on their own membership instead, and the invariant
 * must hold either way.
 *
 * `actorUserId` is the acting member: they may not remove someone who outranks them
 * (`assertMayRemoveMember`). Omitted for the instance-admin path and for internal callers
 * without an actor; self-removal skips the guard.
 *
 * The caller's OWN authority to remove (whether they hold `member:delete`)
 * is checked by `requireWorkspacePermission`/`requireWorkspaceRoleAuthority`
 * in `apps/api/src/workspace/index.ts`, not here -- this function only
 * enforces the invariant that survives every caller.
 *
 * Any session belonging to the REMOVED user that has this workspace active
 * is cleared -- not only the calling session (contrast `deleteWorkspace`,
 * which only ever clears the caller's own session, because there the caller
 * and the affected user are always the same person). Here an admin can
 * remove someone else entirely, and a removed member's other browser tabs
 * must not keep pointing a "current workspace" selection at a workspace they
 * no longer belong to.
 *
 * The target's role is read via `workspaceMemberRoles`
 * (`apps/api/src/utils/workspace-member-roles.ts`), not a bare `.limit(1)`
 * select -- `workspace_member` has no unique constraint on
 * `(workspace_id, user_id)`, so a duplicate-row member could otherwise have
 * their owner-ness missed by an unordered read that returns their OTHER,
 * non-owner row, skipping the last-owner guard entirely. See that file's
 * doc comment and `workspace-membership-duplicate-rows.test.ts` (P2).
 */
async function removeWorkspaceMember(
  workspaceId: string,
  userId: string,
  actorUserId?: string,
): Promise<{ userId: string }> {
  return withWorkspaceDeletionAccessLifecycle(workspaceId, async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(${WORKSPACE_MEMBERSHIP_LOCK_NAMESPACE}, hashtext(${workspaceId}))`,
    );

    const targetRoles = await workspaceMemberRoles(tx, workspaceId, userId);
    if (targetRoles.length === 0) {
      throw new MemberNotFoundError();
    }

    if (anyRoleIsOwner(targetRoles)) {
      // DISTINCT USERS, not rows. Counting rows let a single owner user with
      // two `"owner"` rows read as "two owners", so this guard passed and the
      // delete below -- which matches `(workspaceId, userId)` and therefore
      // removes EVERY row for the pair -- left the workspace with zero owners.
      // Found by the independent security review of this pull request.
      if ((await distinctOwnerUserCount(tx, workspaceId)) <= 1) {
        throw new LastOwnerCannotLeaveError();
      }
    }

    // After the last-owner invariant, so a racing owner still gets that answer.
    if (actorUserId !== undefined && actorUserId !== userId) {
      await assertMayRemoveMember(tx, {
        workspaceId,
        actorUserId,
        targetRoleKeys: targetRoles,
      });
    }

    const authorityBefore = await captureWorkspaceServiceKeyAuthority(
      tx,
      userId,
      workspaceId,
    );

    await tx
      .delete(schema.workspaceUserTable)
      .where(
        and(
          eq(schema.workspaceUserTable.workspaceId, workspaceId),
          eq(schema.workspaceUserTable.userId, userId),
        ),
      );

    await syncWorkspaceAdminReach(tx, workspaceId, userId);
    const authorityAfter = await captureWorkspaceServiceKeyAuthority(
      tx,
      userId,
      workspaceId,
    );
    await markServiceKeysForAuthorityLoss(tx, {
      before: authorityBefore,
      after: authorityAfter,
      now: new Date(),
    });
    // Decision log 2026-10-14: creator project-lead grants end with the membership.
    await revokeProjectCreatorGrantsForMember(tx, workspaceId, userId);

    await tx
      .update(schema.sessionTable)
      .set({ activeOrganizationId: null, activeTeamId: null })
      .where(
        and(
          eq(schema.sessionTable.userId, userId),
          eq(schema.sessionTable.activeOrganizationId, workspaceId),
        ),
      );

    return { userId };
  });
}

export default removeWorkspaceMember;
