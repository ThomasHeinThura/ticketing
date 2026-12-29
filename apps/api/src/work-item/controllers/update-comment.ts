import { and, count, eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { appendAuditLog } from "../../audit/audit-writer";
import db from "../../database";
import {
  commentTable,
  commentVersionTable,
  workItemTable,
} from "../../database/schema";
import type { ApiKey } from "../../openapi";
import {
  assertProjectStillLive,
  assertWorkItemStillLive,
  workItemProjectChanged,
} from "../assert-work-item-live";
import {
  commentAccess,
  loadCommentCaller,
  resolveCommentAuthors,
} from "../comment-access";
import {
  findCommentWorkItemId,
  findWorkItemProjectIdById,
} from "../repository";

// `CA-17`: "Editing is allowed for 15 minutes by the author."

/**
 * `PATCH /api/comments/{id}`. `rbac.md`'s own worked example: `comment:update_any` is an
 * unconditional override; `comment:update_own` additionally requires ownership
 * (`authorId === actorId`) AND the 15-minute window from `comment.createdAt` (`CA-17`) --
 * a conjunction, never a bypass, the same shape `packages/permissions`'s `orOwner` +
 * `withinMinutes` declares for this exact route (`policy.ts`'s own comment). Nothing here
 * calls that declarative evaluator (issue #8's runtime-integration work, not this slice's
 * scope) -- this is the same "declared target, `requireWorkspaceCapability`-family runtime
 * check" split every other route in this codebase already uses.
 *
 * `CA-4`: visibility cannot be changed after posting -- `updateCommentBody` (`comment-
 * schema.ts`) has no `visibility` field at all, so there is nothing here that could change
 * it.
 */
export async function updateComment(
  commentId: string,
  workspaceId: string,
  actorId: string,
  newBody: unknown,
  apiKey?: ApiKey,
  impersonated = false,
) {
  return db.transaction(async (tx) => {
    const workItemId = await findCommentWorkItemId(tx, commentId, workspaceId);
    if (!workItemId)
      throw new HTTPException(404, { message: "Comment not found" });

    const projectId = await findWorkItemProjectIdById(tx, workItemId);
    if (!projectId)
      throw new HTTPException(404, { message: "Work item not found" });
    await assertProjectStillLive(tx, projectId);

    const [workItem] = await tx
      .select({
        id: workItemTable.id,
        projectId: workItemTable.projectId,
        deletedAt: workItemTable.deletedAt,
        archivedAt: workItemTable.archivedAt,
      })
      .from(workItemTable)
      .where(
        and(
          eq(workItemTable.id, workItemId),
          eq(workItemTable.workspaceId, workspaceId),
        ),
      )
      .for("share");
    assertWorkItemStillLive(workItem);
    if (workItem.projectId !== projectId) throw workItemProjectChanged();

    const [locked] = await tx
      .select()
      .from(commentTable)
      .where(
        and(
          eq(commentTable.id, commentId),
          eq(commentTable.workspaceId, workspaceId),
        ),
      )
      .for("update");
    if (
      !locked ||
      locked.deletedAt !== null ||
      locked.workItemId !== workItem.id
    )
      throw new HTTPException(404, { message: "Comment not found" });

    const caller = await loadCommentCaller(
      tx,
      { userId: actorId, apiKey, impersonated },
      {
        workspaceId,
        projectId: workItem.projectId,
        workItemId: locked.workItemId,
      },
    );
    const authors = await resolveCommentAuthors(tx, [locked.authorId]);
    if (
      !commentAccess(
        caller,
        locked.authorId ? (authors.get(locked.authorId) ?? null) : null,
        locked,
      ).canEdit
    ) {
      throw new HTTPException(403, {
        message:
          "Not the author within the 15-minute edit window, or missing comment:update_own/comment:update_any permission",
      });
    }

    // `CA-17` (owner decision 2026-10-09): an omitted body is a write-free no-op -- no
    // version, no `editedAt`/`updatedAt` change -- but only after the same reach,
    // live-parent, membership, ownership and edit-window checks as a real edit.
    if (newBody === undefined) return locked;

    // `CA-17`: "Each edit writes a new `comment_version` row" -- the row this writes
    // captures the CURRENT (pre-edit) body, so the version history is every PAST body,
    // not the latest (which lives on `comment.body` itself).
    const [existing] = await tx
      .select({ value: count() })
      .from(commentVersionTable)
      .where(eq(commentVersionTable.commentId, commentId));

    await tx.insert(commentVersionTable).values({
      commentId,
      number: (existing?.value ?? 0) + 1,
      body: locked.body,
      editedBy: actorId,
    });

    const [updated] = await tx
      .update(commentTable)
      .set({ body: newBody, editedAt: new Date() })
      .where(eq(commentTable.id, commentId))
      .returning();

    if (!updated) {
      throw new HTTPException(500, { message: "Failed to update comment" });
    }

    await appendAuditLog(tx, {
      actorId,
      actorType: apiKey ? "api_key" : "person",
      apiKeyId: apiKey?.id ?? null,
      workspaceId,
      projectId: workItem.projectId,
      action: "comment.updated",
      entityType: "comment",
      entityId: updated.id,
      // Text is never copied into the append-only audit chain (purge on delete).
      before: { bodyRedacted: true },
      after: { bodyRedacted: true, authorId: updated.authorId },
    });

    return updated;
  });
}

export default updateComment;
