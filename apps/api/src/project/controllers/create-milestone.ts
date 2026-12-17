import { appendAuditLog } from "../../audit/audit-writer";
import db from "../../database";
import { milestoneTable } from "../../database/schema";
import type { IdempotentWriteReservation } from "../../middleware/idempotency";
import { completeIdempotentCreation } from "../../middleware/idempotency.repository";
import { requireActiveProject } from "../require-active-project";
import type { DocumentLinkActor } from "./document-link-audit";

export type CreateMilestoneInput = {
  name: string;
  date: Date;
  customerVisible?: boolean;
};

async function createMilestone(
  projectId: string,
  workspaceId: string,
  input: CreateMilestoneInput,
  actor: DocumentLinkActor,
  reservation?: IdempotentWriteReservation,
) {
  return db.transaction(async (tx) => {
    await requireActiveProject(projectId, workspaceId, { tx, lock: "share" });
    const [created] = await tx
      .insert(milestoneTable)
      .values({
        projectId,
        name: input.name,
        date: input.date,
        ...(input.customerVisible !== undefined
          ? { customerVisible: input.customerVisible }
          : {}),
      })
      .returning();
    // Visible is the default, so only a milestone created hidden changes what customers see.
    if (created && !created.customerVisible)
      await appendAuditLog(tx, {
        ...actor,
        workspaceId,
        projectId,
        action: "milestone.visibility_changed",
        entityType: "milestone",
        entityId: created.id,
        before: null,
        after: { customerVisible: false },
      });
    await completeIdempotentCreation(tx, reservation, created);
    return created;
  });
}

export default createMilestone;
