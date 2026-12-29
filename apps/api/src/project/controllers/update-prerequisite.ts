import { HTTPException } from "hono/http-exception";
import type { AppendAuditLogInput } from "../../audit/audit-writer";
import db from "../../database";
import { appendAuditSavepoint } from "../../events/audit-savepoint";
import type { IdempotentWriteReservation } from "../../middleware/idempotency";
import { completeIdempotentWrite } from "../../middleware/idempotency.repository";
import {
  lockPrerequisiteForUpdate,
  type PrerequisiteUpdate,
  savePrerequisiteUpdate,
} from "../prerequisite-update.repository";
import { requireActiveProject } from "../require-active-project";

export type UpdatePrerequisiteInput = PrerequisiteUpdate;

async function updatePrerequisite(
  projectId: string,
  prerequisiteId: string,
  workspaceId: string,
  input: UpdatePrerequisiteInput,
  expectedUpdatedAt: Date | undefined,
  reservation: IdempotentWriteReservation | undefined,
  actor: Pick<
    AppendAuditLogInput,
    | "actorId"
    | "actorType"
    | "apiKeyId"
    | "impersonatorId"
    | "actorIp"
    | "userAgent"
    | "traceId"
  >,
) {
  return db.transaction(async (tx) => {
    await requireActiveProject(projectId, workspaceId, { tx, lock: "share" });

    const before = await lockPrerequisiteForUpdate(
      tx,
      projectId,
      prerequisiteId,
    );
    if (!before)
      throw new HTTPException(404, { message: "Prerequisite not found" });
    if (
      expectedUpdatedAt &&
      expectedUpdatedAt.getTime() !== before.updatedAt.getTime()
    )
      throw new HTTPException(409, {
        message:
          "Prerequisite changed. Read the current prerequisite before retrying.",
      });
    const changes = input;

    const updated = await savePrerequisiteUpdate(
      tx,
      projectId,
      prerequisiteId,
      changes,
      before,
    );

    if (!updated) {
      throw new HTTPException(404, { message: "Prerequisite not found" });
    }

    const changedFields = [
      ...(before.title !== updated.title ? ["title"] : []),
      ...(before.ownerSide !== updated.ownerSide ? ["ownerSide"] : []),
      ...(before.dueDate?.getTime() !== updated.dueDate?.getTime()
        ? ["dueDate"]
        : []),
      ...(before.isBlocking !== updated.isBlocking ? ["isBlocking"] : []),
      ...(before.completedAt?.getTime() !== updated.completedAt?.getTime()
        ? ["completed"]
        : []),
    ];
    const auditFailed = changedFields.length
      ? await appendAuditSavepoint(tx, {
          ...actor,
          workspaceId,
          projectId,
          action: "prerequisite.updated",
          entityType: "prerequisite",
          entityId: prerequisiteId,
          after: { changedFields },
        })
      : false;
    await completeIdempotentWrite(tx, reservation, updated);
    return { updated, auditFailed };
  });
}

export default updatePrerequisite;
