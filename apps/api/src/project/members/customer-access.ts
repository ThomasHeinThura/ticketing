import { randomUUID } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { appendAuditLog } from "../../audit/audit-writer";
import db, { schema } from "../../database";
import type { Transaction } from "../../database/executor";
import { retryDatabaseDeadlock } from "../../utils/retry-database-deadlock";
import { broadcastNativeWorkItemHint } from "../../ws";
import { lockProjectCustomerAccessTarget } from "./roster.repository";

export async function listProjectCustomers(projectId: string) {
  return db
    .select({
      personId: schema.personTable.id,
      name: schema.personTable.displayName,
      hasAccess: schema.customerProjectAccessTable.projectId,
    })
    .from(schema.projectTable)
    .innerJoin(
      schema.personTable,
      eq(schema.personTable.organisationId, schema.projectTable.organisationId),
    )
    .leftJoin(
      schema.customerProjectAccessTable,
      and(
        eq(schema.customerProjectAccessTable.personId, schema.personTable.id),
        eq(schema.customerProjectAccessTable.projectId, schema.projectTable.id),
      ),
    )
    .where(
      and(
        eq(schema.projectTable.id, projectId),
        eq(schema.personTable.side, "customer"),
        eq(schema.personTable.active, true),
        eq(schema.personTable.isPlaceholder, false),
        isNull(schema.projectTable.deletedAt),
      ),
    )
    .then((rows) =>
      rows.map((row) => ({ ...row, hasAccess: row.hasAccess !== null })),
    );
}

export async function changeProjectCustomerAccess(input: {
  projectId: string;
  workspaceId: string;
  personId: string;
  actorId: string;
  actorPersonId: string;
  granted: boolean;
}) {
  async function change(tx: Transaction) {
    const row = await lockProjectCustomerAccessTarget(tx, {
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      personId: input.personId,
      actorPersonId: input.actorPersonId,
    });
    if (!row?.organisationId)
      throw new HTTPException(404, {
        message: "Project or customer not found",
      });
    const changed = input.granted
      ? await tx
          .insert(schema.customerProjectAccessTable)
          .values({
            personId: input.personId,
            projectId: input.projectId,
            grantedBy: input.actorPersonId,
          })
          .onConflictDoNothing()
          .returning()
      : await tx
          .delete(schema.customerProjectAccessTable)
          .where(
            and(
              eq(schema.customerProjectAccessTable.personId, input.personId),
              eq(schema.customerProjectAccessTable.projectId, input.projectId),
            ),
          )
          .returning();
    if (changed.length)
      await appendAuditLog(tx, {
        actorId: input.actorId,
        actorType: "person",
        workspaceId: input.workspaceId,
        organisationId: row.organisationId,
        action: "membership.changed",
        entityType: "membership",
        entityId: input.personId,
        before: {
          scope: "project",
          scopeId: input.projectId,
          granted: !input.granted,
        },
        after: {
          scope: "project",
          scopeId: input.projectId,
          granted: input.granted,
        },
      });
    return { granted: input.granted, changed: changed.length > 0 };
  }
  const result = await retryDatabaseDeadlock(() => db.transaction(change));
  if (result.changed)
    await broadcastNativeWorkItemHint({
      projectId: input.projectId,
      topics: [`project:${input.projectId}`],
      eventId: `hint_${randomUUID()}`,
      eventType: "project.customer_access_changed",
      at: new Date().toISOString(),
      key: "",
      customerVisible: false,
    });
  return { granted: result.granted };
}
