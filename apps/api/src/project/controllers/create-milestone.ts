import { appendAuditLog } from "../../audit/audit-writer";
import db from "../../database";
import { milestoneTable } from "../../database/schema";
import type { IdempotentWriteReservation } from "../../middleware/idempotency";
import { completeIdempotentWrite } from "../../middleware/idempotency.repository";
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
        customerVisible: input.customerVisible ?? false,
      })
      .returning();
    // Private is the default, so only a milestone created visible changes what customers see.
    if (created?.customerVisible)
      await appendAuditLog(tx, {
        ...actor,
        workspaceId,
        projectId,
        action: "milestone.visibility_changed",
        entityType: "milestone",
        entityId: created.id,
        before: null,
        after: { customerVisible: true },
      });
    await completeIdempotentWrite(tx, reservation, created);
    return created;
  });
}

export default createMilestone;
