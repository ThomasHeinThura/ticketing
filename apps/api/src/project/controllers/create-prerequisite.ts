import db from "../../database";
import { prerequisiteTable } from "../../database/schema";
import type { IdempotentWriteReservation } from "../../middleware/idempotency";
import { completeIdempotentWrite } from "../../middleware/idempotency.repository";
import { requireActiveProject } from "../require-active-project";

export type CreatePrerequisiteInput = {
  title: string;
  ownerSide: "us" | "customer" | "both";
  dueDate?: Date | null;
  isBlocking?: boolean;
};

async function createPrerequisite(
  projectId: string,
  workspaceId: string,
  input: CreatePrerequisiteInput,
  reservation?: IdempotentWriteReservation,
) {
  return db.transaction(async (tx) => {
    await requireActiveProject(projectId, workspaceId, { tx, lock: "share" });

    const [created] = await tx
      .insert(prerequisiteTable)
      .values({
        projectId,
        title: input.title,
        ownerSide: input.ownerSide,
        dueDate: input.dueDate ?? null,
        isBlocking: input.isBlocking ?? false,
      })
      .returning();

    await completeIdempotentWrite(tx, reservation, created);
    return created;
  });
}

export default createPrerequisite;
