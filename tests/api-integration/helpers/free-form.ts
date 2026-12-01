/** Fixtures for the free-form (General request type) portal tests. */
import { randomUUID } from "node:crypto";
import { and, eq, like } from "drizzle-orm";
import db, { schema } from "../../../apps/api/src/database";
import { ensureGeneralRequestTypes } from "../../../apps/api/src/intake/general-request-type.repository";
import { buildTenant, portalRequest } from "./approval-fixtures";
import { createProjectFixture, requireRow } from "./fixtures";
import { type Customer, type IntakeSeed, seedIntake } from "./intake-http";

/** The tenant's own type is a change; a real workspace has the default Service Request type. */
export async function addServiceRequestType(seed: Pick<IntakeSeed, "t">) {
  await db.insert(schema.workItemTypeTable).values({
    workspaceId: seed.t.workspaceId,
    key: "service-request",
    name: "Service Request",
    category: "service",
    workflowId: seed.t.workflow.id,
  });
}

/** One tenant with its customer, plus the seeded General request type of its workspace. */
export async function seedFreeForm(label: string) {
  const seed = await seedIntake(label);
  await addServiceRequestType(seed);
  await db.transaction((tx) => ensureGeneralRequestTypes(tx));
  const general = await generalTypeOf(seed.t.workspaceId);
  return { ...seed, general };
}
export type FreeFormSeed = Awaited<ReturnType<typeof seedFreeForm>>;

export async function generalTypeOf(workspaceId: string) {
  return requireRow(
    await db
      .select()
      .from(schema.requestTypeTable)
      .where(
        and(
          eq(schema.requestTypeTable.workspaceId, workspaceId),
          like(schema.requestTypeTable.key, "general-%"),
        ),
      )
      .limit(1),
    "general request type",
  );
}

/** Another project of `workspaceId` that belongs to `organisationId`, with access for `people`. */
export async function extraProject(
  workspaceId: string,
  organisationId: string | null,
  people: Customer[] = [],
) {
  const { project } = await createProjectFixture({
    workspaceId,
    slug: `extra-${randomUUID().slice(0, 8)}`,
  });
  await db
    .update(schema.projectTable)
    .set({ organisationId })
    .where(eq(schema.projectTable.id, project.id));
  for (const person of people)
    await db
      .insert(schema.customerProjectAccessTable)
      .values({ personId: person.person.id, projectId: project.id });
  return project;
}

/** A second, unrelated tenant (own workspace and project) serving the same customer organisation. */
export async function otherWorkspaceProject(
  seed: IntakeSeed,
  people: Customer[],
) {
  const other = await buildTenant(`other-${randomUUID().slice(0, 6)}`);
  await db
    .update(schema.projectTable)
    .set({ organisationId: seed.customer.orgId })
    .where(eq(schema.projectTable.id, other.project.id));
  for (const person of people)
    await db
      .insert(schema.customerProjectAccessTable)
      .values({ personId: person.person.id, projectId: other.project.id });
  return other.project;
}

export function submitFree(
  seed: Pick<IntakeSeed, "t">,
  customer: Customer,
  body: Record<string, unknown>,
) {
  return portalRequest(seed.t, customer, "/api/portal/submissions", {
    method: "POST",
    body,
  });
}

export const freeBody = (
  key: string,
  extra: Record<string, unknown> = {},
  formData: Record<string, unknown> = { title: "Printer is on fire" },
) => ({ key, formData, ...extra });
