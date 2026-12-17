import { HTTPException } from "hono/http-exception";
import { appendAuditLog } from "../../audit/audit-writer";
import db from "../../database";
import { milestoneTable } from "../../database/schema";
import type { IdempotentWriteReservation } from "../../middleware/idempotency";
import { completeIdempotentWrite } from "../../middleware/idempotency.repository";
import {
  lockMilestoneForUpdate,
  milestoneScope,
} from "../milestone.repository";
import { requireActiveProject } from "../require-active-project";
import type { DocumentLinkActor } from "./document-link-audit";

type MilestoneChanges = {
  name?: string;
  date?: Date;
  /** `true` stamps `reachedAt` to now; `false` clears it. Omitted leaves it untouched. */
  reached?: boolean;
  customerVisible?: boolean;
};

type UpdateMilestoneInput =
  | MilestoneChanges
  | {
      changes: MilestoneChanges;
      expected: Pick<
        typeof milestoneTable.$inferSelect,
        "name" | "date" | "reachedAt" | "customerVisible"
      >;
    };

async function updateMilestone(
  projectId: string,
  milestoneId: string,
  workspaceId: string,
  input: UpdateMilestoneInput,
  actor: DocumentLinkActor,
  reservation?: IdempotentWriteReservation,
) {
  return db.transaction(async (tx) => {
    await requireActiveProject(projectId, workspaceId, { tx, lock: "share" });
    const before = await lockMilestoneForUpdate(tx, projectId, milestoneId);
    if (!before)
      throw new HTTPException(404, { message: "Milestone not found" });
    const changes = "changes" in input ? input.changes : input;
    if (
      "expected" in input &&
      (input.expected.name !== before.name ||
        input.expected.date.getTime() !== before.date.getTime() ||
        input.expected.reachedAt?.getTime() !== before.reachedAt?.getTime() ||
        input.expected.customerVisible !== before.customerVisible)
    ) {
      throw new HTTPException(409, {
        message:
          "Milestone changed. Read the current milestone before retrying.",
      });
    }

    const [updated] = await tx
      .update(milestoneTable)
      .set({
        ...(changes.name !== undefined ? { name: changes.name } : {}),
        ...(changes.date !== undefined ? { date: changes.date } : {}),
        ...(changes.reached !== undefined
          ? { reachedAt: changes.reached ? new Date() : null }
          : {}),
        ...(changes.customerVisible !== undefined
          ? { customerVisible: changes.customerVisible }
          : {}),
      })
      .where(milestoneScope(projectId, milestoneId))
      .returning();
    if (!updated) {
      throw new HTTPException(404, { message: "Milestone not found" });
    }

    if (updated.customerVisible !== before.customerVisible)
      await appendAuditLog(tx, {
        ...actor,
        workspaceId,
        projectId,
        action: "milestone.visibility_changed",
        entityType: "milestone",
        entityId: updated.id,
        before: { customerVisible: before.customerVisible },
        after: { customerVisible: updated.customerVisible },
      });
    await completeIdempotentWrite(tx, reservation, updated);
    return updated;
  });
}

export default updateMilestone;
