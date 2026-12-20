import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import db from "../../database";
import { projectTable } from "../../database/schema";
import type { IdempotentWriteReservation } from "../../middleware/idempotency";
import { completeIdempotentWrite } from "../../middleware/idempotency.repository";

async function reorderProjects(
  workspaceId: string,
  projects: Array<{ id: string; position: number }>,
  reachableProjectIds: readonly string[],
  reservation?: IdempotentWriteReservation,
  options: { enforceKeyBulkLimit?: boolean } = {},
) {
  const ids = projects.map((project) => project.id);
  const uniqueIds = new Set(ids);

  if (uniqueIds.size !== ids.length) {
    throw new HTTPException(400, {
      message: "Duplicate project ids in reorder payload",
    });
  }

  return db.transaction(async (tx) => {
    // Serialize ordering writes per workspace so a concurrent create (which
    // appends at max(position) + 1) cannot interleave with a renumber.
    // `createProject` takes the same lock with the same key.
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(1524, hashtext(${workspaceId}))`,
    );

    // The whole workspace, not just the payload: the client only ever sees
    // non-archived projects, so archived ones have to hold their place in the
    // ordering without being sent. Ordering here defines each project's current
    // rank, which is what the renumbering below pins them to.
    // #187: a soft-deleted project never holds a place -- unlike `archivedAt`, it is
    // excluded here the same way `get-projects.ts` excludes it from the list.
    const existing = await tx
      .select({ id: projectTable.id, position: projectTable.position })
      .from(projectTable)
      .where(
        and(
          eq(projectTable.workspaceId, workspaceId),
          isNull(projectTable.deletedAt),
        ),
      )
      .orderBy(
        asc(projectTable.position),
        asc(projectTable.createdAt),
        asc(projectTable.id),
      );

    // A missing, deleted, foreign, or unreachable id has the same response.
    const reachableIds = new Set(reachableProjectIds);
    const existingIds = new Set(existing.map((project) => project.id));
    if (ids.some((id) => !reachableIds.has(id) || !existingIds.has(id))) {
      throw new HTTPException(404, { message: "Project not found" });
    }
    const visible = existing.filter((project) => reachableIds.has(project.id));

    // Positions are derived server-side rather than trusted from the client:
    // the payload only expresses a relative order. This keeps stored positions
    // compact among reachable projects, without changing hidden rows.
    const requestedOrder = [...projects]
      .sort((a, b) => a.position - b.position)
      .map((project) => project.id);
    const requestedIds = new Set(requestedOrder);

    // Projects the payload omits keep the rank they already hold, and the
    // payload fills the slots around them in the order it asked for. Appending
    // them instead would sink an archived project to the bottom of the
    // workspace the first time anyone dragged a visible one.
    const requested = requestedOrder[Symbol.iterator]();
    const finalOrder = visible.map((project) =>
      requestedIds.has(project.id)
        ? // Every requested id was matched against `existing` above, so the
          // slots and the payload are the same length and this never falls back.
          (requested.next().value ?? project.id)
        : project.id,
    );

    const currentPositions = new Map(
      existing.map((project) => [project.id, project.position]),
    );
    const changedRows = finalOrder
      .map((id, position) => ({ id, position }))
      .filter(({ id, position }) => currentPositions.get(id) !== position);

    if (
      options.enforceKeyBulkLimit === true &&
      (projects.length > 50 || changedRows.length > 50)
    ) {
      throw new HTTPException(422, {
        message:
          "project_reorder_exceeds_key_limit: API and MCP keys can reorder at most 50 projects per call (effective writes limited to 50); reorder larger sets in the TaskDesk browser UI.",
      });
    }

    for (const { id, position } of changedRows) {
      // Hidden rows are not written, even when their positions overlap this range.
      await tx
        .update(projectTable)
        .set({ position })
        .where(eq(projectTable.id, id));
    }

    const rows =
      visible.length === 0
        ? []
        : await tx.query.projectTable.findMany({
            // #187: same exclusion as the read above -- a soft-deleted project must not
            // reappear in the response either.
            where: and(
              eq(projectTable.workspaceId, workspaceId),
              isNull(projectTable.deletedAt),
              inArray(
                projectTable.id,
                visible.map((project) => project.id),
              ),
            ),
            orderBy: [
              asc(projectTable.position),
              asc(projectTable.createdAt),
              asc(projectTable.id),
            ],
          });
    await completeIdempotentWrite(tx, reservation, {
      __kind: "project_reorder_replay",
      workspaceId,
      requestedOrder,
    });
    return rows;
  });
}

export default reorderProjects;
