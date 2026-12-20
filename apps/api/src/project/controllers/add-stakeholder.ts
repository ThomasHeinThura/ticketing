import { and, eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import db from "../../database";
import {
  personTable,
  stakeholderTable,
  workspaceTable,
} from "../../database/schema";
import type { IdempotentWriteReservation } from "../../middleware/idempotency";
import { completeIdempotentWrite } from "../../middleware/idempotency.repository";
import { requireActiveProject } from "../require-active-project";

export type AddStakeholderInput = {
  personId: string;
  role: string;
  escalationOrder: number;
  escalationWaitMinutes?: number;
};

async function addStakeholder(
  projectId: string,
  workspaceId: string,
  input: AddStakeholderInput,
  reservation?: IdempotentWriteReservation,
) {
  return db.transaction(async (tx) => {
    await requireActiveProject(projectId, workspaceId, { tx, lock: "share" });

    // Scoped to the CALLER'S organisation, not merely "this person id exists anywhere" --
    // `personTable.organisationId` and `workspaceTable.organisationId` are both NOT NULL
    // (#192), and without this join a caller holding `project:update` on one workspace
    // could attach a person from an entirely different organisation as a stakeholder.
    // Same shape `assign-work-item.ts` uses for its own roster check (a join scoped to the
    // resource's own tenant boundary), adapted here to organisation rather than project
    // membership, since a stakeholder need not be a project member.
    const [person] = await tx
      .select({ id: personTable.id })
      .from(personTable)
      .innerJoin(
        workspaceTable,
        eq(workspaceTable.organisationId, personTable.organisationId),
      )
      .where(
        and(
          eq(personTable.id, input.personId),
          eq(workspaceTable.id, workspaceId),
        ),
      )
      .limit(1);

    if (!person) {
      throw new HTTPException(404, { message: "Person not found" });
    }

    const [created] = await tx
      .insert(stakeholderTable)
      .values({
        projectId,
        personId: input.personId,
        role: input.role,
        escalationOrder: input.escalationOrder,
        escalationWaitMinutes: input.escalationWaitMinutes ?? 0,
      })
      .returning();

    await completeIdempotentWrite(tx, reservation, created);
    return created;
  });
}

export default addStakeholder;
