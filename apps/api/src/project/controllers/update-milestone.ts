import { HTTPException } from "hono/http-exception";
import { appendAuditLog } from "../../audit/audit-writer";
import db from "../../database";
import { milestoneTable } from "../../database/schema";
import {
  lockMilestoneVisibility,
  milestoneScope,
} from "../milestone.repository";
import { requireActiveProject } from "../require-active-project";
import type { DocumentLinkActor } from "./document-link-audit";

export type UpdateMilestoneInput = {
  name?: string;
  date?: Date;
  /** `true` stamps `reachedAt` to now; `false` clears it. Omitted leaves it untouched. */
  reached?: boolean;
  customerVisible?: boolean;
};

async function updateMilestone(
  projectId: string,
  milestoneId: string,
  workspaceId: string,
  input: UpdateMilestoneInput,
  actor: DocumentLinkActor,
) {
  return db.transaction(async (tx) => {
    await requireActiveProject(projectId, workspaceId, { tx, lock: "share" });
    const wasVisible = await lockMilestoneVisibility(
      tx,
      projectId,
      milestoneId,
    );
    if (wasVisible === null) {
      throw new HTTPException(404, { message: "Milestone not found" });
    }

    const [updated] = await tx
      .update(milestoneTable)
      .set({
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.date !== undefined ? { date: input.date } : {}),
        ...(input.reached !== undefined
          ? { reachedAt: input.reached ? new Date() : null }
          : {}),
        ...(input.customerVisible !== undefined
          ? { customerVisible: input.customerVisible }
          : {}),
      })
      .where(milestoneScope(projectId, milestoneId))
      .returning();
    if (!updated) {
      throw new HTTPException(404, { message: "Milestone not found" });
    }

    if (updated.customerVisible !== wasVisible)
      await appendAuditLog(tx, {
        ...actor,
        workspaceId,
        projectId,
        action: "milestone.visibility_changed",
        entityType: "milestone",
        entityId: updated.id,
        before: { customerVisible: wasVisible },
        after: { customerVisible: updated.customerVisible },
      });
    return updated;
  });
}

export default updateMilestone;
