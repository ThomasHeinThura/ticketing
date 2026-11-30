/**
 * The per-workspace General request type (decision 29 Nov 2026): created once per workspace with a
 * portal-enabled customer project, with a distinct key, and never touched again.
 */
import { and, eq, like, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import { invalidateFeatureFlagCache } from "../../apps/api/src/feature-flag/enforce";
import { ensureGeneralRequestTypes } from "../../apps/api/src/intake/general-request-type.repository";
import { portalRequest } from "./helpers/approval-fixtures";
import { resetTestDatabase } from "./helpers/database";
import { addServiceRequestType, generalTypeOf } from "./helpers/free-form";
import { seedIntake } from "./helpers/intake-http";

const run = () => db.transaction((tx) => ensureGeneralRequestTypes(tx));

async function typesOf(workspaceId: string) {
  return db
    .select()
    .from(schema.requestTypeTable)
    .where(
      and(
        eq(schema.requestTypeTable.workspaceId, workspaceId),
        like(schema.requestTypeTable.key, "general-%"),
      ),
    );
}

async function catalogueKeys(seed: Awaited<ReturnType<typeof seedIntake>>) {
  const response = await portalRequest(
    seed.t,
    seed.customer,
    "/api/portal/catalogue",
  );
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    requestTypes: Array<{ key: string }>;
  };
  return body.requestTypes.map((row) => row.key);
}

describe("ensureGeneralRequestTypes", () => {
  beforeEach(async () => {
    await resetTestDatabase();
  });

  it("creates one published, assigned, never auto-accepted type per workspace with distinct keys", async () => {
    const a = await seedIntake("seed-a");
    const b = await seedIntake("seed-b");
    await addServiceRequestType(a);
    await addServiceRequestType(b);
    const result = await run();
    expect(result.created.sort()).toEqual(
      [a.t.workspaceId, b.t.workspaceId].sort(),
    );
    const [typeA] = await typesOf(a.t.workspaceId);
    const [typeB] = await typesOf(b.t.workspaceId);
    expect(typeA?.key).not.toBe(typeB?.key);
    expect(typeA).toMatchObject({
      published: true,
      customerVisible: true,
      autoAccept: false,
      defaultProjectId: null,
    });
    const versions = await db
      .select()
      .from(schema.requestTypeVersionTable)
      .where(eq(schema.requestTypeVersionTable.requestTypeId, typeA?.id ?? ""));
    expect(versions).toHaveLength(1);
    expect(versions[0]?.autoAccept).toBe(false);
    const assigned = await db
      .select()
      .from(schema.organisationRequestTypeTable)
      .where(
        eq(schema.organisationRequestTypeTable.requestTypeId, typeA?.id ?? ""),
      );
    expect(assigned.map((row) => row.organisationId)).toEqual([
      a.customer.orgId,
    ]);
    expect(await catalogueKeys(a)).toContain(typeA?.key);
    expect(await catalogueKeys(a)).not.toContain(typeB?.key);
    // The audit append never throws, so assert the row exists rather than trust the call.
    const audit = (await db.select().from(schema.auditLogTable)).filter(
      (row) =>
        row.action === "request_type.created" && row.entityId === typeA?.id,
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]?.after).toMatchObject({ seeded: "general" });
  });

  it("is idempotent on a second run", async () => {
    const a = await seedIntake("idem");
    await addServiceRequestType(a);
    await run();
    const before = await typesOf(a.t.workspaceId);
    const second = await run();
    expect(second.created).toEqual([]);
    expect(second.skipped).toContain(a.t.workspaceId);
    expect(await typesOf(a.t.workspaceId)).toEqual(before);
    const [versions] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(schema.requestTypeVersionTable)
      .where(
        eq(schema.requestTypeVersionTable.requestTypeId, before[0]?.id ?? ""),
      );
    expect(versions?.n).toBe(1);
  });

  it("does not bring back a General type an admin deleted", async () => {
    const a = await seedIntake("deleted");
    await addServiceRequestType(a);
    await run();
    const [seeded] = await typesOf(a.t.workspaceId);
    expect(seeded).toBeDefined();
    await db.transaction(async (tx) => {
      await tx
        .delete(schema.organisationRequestTypeTable)
        .where(
          eq(
            schema.organisationRequestTypeTable.requestTypeId,
            seeded?.id ?? "",
          ),
        );
      await tx
        .delete(schema.requestTypeVersionTable)
        .where(
          eq(schema.requestTypeVersionTable.requestTypeId, seeded?.id ?? ""),
        );
      await tx
        .delete(schema.requestTypeTable)
        .where(eq(schema.requestTypeTable.id, seeded?.id ?? ""));
    });
    const again = await run();
    expect(again.created).toEqual([]);
    expect(again.skipped).toContain(a.t.workspaceId);
    expect(await typesOf(a.t.workspaceId)).toEqual([]);
  });

  it("ignores an unrelated type already named general", async () => {
    const a = await seedIntake("unrelated");
    await addServiceRequestType(a);
    await db.insert(schema.requestTypeTable).values({
      workspaceId: a.t.workspaceId,
      key: "general",
      name: "General",
      group: "General",
      workItemTypeId: a.t.type.id,
      formSchema: { fields: [] },
    });
    const result = await run();
    expect(result.created).toEqual([a.t.workspaceId]);
    const ours = await generalTypeOf(a.t.workspaceId);
    expect(ours.key).toBe(`general-${await slugOf(a.t.workspaceId)}`);
    const [unrelated] = await db
      .select()
      .from(schema.requestTypeTable)
      .where(eq(schema.requestTypeTable.key, "general"));
    expect(unrelated).toMatchObject({ name: "General", published: false });
  });

  it("never overwrites an edited type or an organisation's unassignment", async () => {
    const a = await seedIntake("no-overwrite");
    await addServiceRequestType(a);
    await run();
    const ours = await generalTypeOf(a.t.workspaceId);
    await db
      .update(schema.requestTypeTable)
      .set({ name: "Anything else", published: false, customerVisible: false })
      .where(eq(schema.requestTypeTable.id, ours.id));
    await db
      .delete(schema.organisationRequestTypeTable)
      .where(eq(schema.organisationRequestTypeTable.requestTypeId, ours.id));
    await run();
    expect(await generalTypeOf(a.t.workspaceId)).toMatchObject({
      name: "Anything else",
      published: false,
      customerVisible: false,
    });
    const assigned = await db
      .select()
      .from(schema.organisationRequestTypeTable)
      .where(eq(schema.organisationRequestTypeTable.requestTypeId, ours.id));
    expect(assigned).toEqual([]);
  });

  it("picks the next free key when another workspace holds it, and stays stable", async () => {
    const a = await seedIntake("collide-a");
    const b = await seedIntake("collide-b");
    await addServiceRequestType(a);
    await addServiceRequestType(b);
    const slugA = await slugOf(a.t.workspaceId);
    await db.insert(schema.requestTypeTable).values({
      workspaceId: b.t.workspaceId,
      key: `general-${slugA}`,
      name: "Squatter",
      group: "Other",
      workItemTypeId: b.t.type.id,
      formSchema: { fields: [] },
    });
    await run();
    expect((await typesOf(a.t.workspaceId)).map((row) => row.key)).toEqual([
      `general-${slugA}-2`,
    ]);
    await run();
    expect((await typesOf(a.t.workspaceId)).map((row) => row.key)).toEqual([
      `general-${slugA}-2`,
    ]);
  });

  it("gives a workspace without a portal-enabled customer project none", async () => {
    const noOrg = await seedIntake("no-org");
    const off = await seedIntake("portal-off");
    await addServiceRequestType(noOrg);
    await addServiceRequestType(off);
    await db
      .update(schema.projectTable)
      .set({ organisationId: null })
      .where(eq(schema.projectTable.id, noOrg.t.project.id));
    await db.insert(schema.projectFeatureFlagTable).values({
      projectId: off.t.project.id,
      featureKey: "feature.customer_portal",
      enabled: false,
    });
    invalidateFeatureFlagCache();
    const result = await run();
    expect(result.created).toEqual([]);
    expect(await typesOf(noOrg.t.workspaceId)).toEqual([]);
    expect(await typesOf(off.t.workspaceId)).toEqual([]);
  });

  it("is honoured by the catalogue: unassigning the type removes it", async () => {
    const a = await seedIntake("catalogue");
    await addServiceRequestType(a);
    await run();
    const ours = await generalTypeOf(a.t.workspaceId);
    expect(await catalogueKeys(a)).toContain(ours.key);
    await db
      .delete(schema.organisationRequestTypeTable)
      .where(
        and(
          eq(schema.organisationRequestTypeTable.requestTypeId, ours.id),
          eq(
            schema.organisationRequestTypeTable.organisationId,
            a.customer.orgId,
          ),
        ),
      );
    expect(await catalogueKeys(a)).not.toContain(ours.key);
  });
});

async function slugOf(workspaceId: string) {
  const [row] = await db
    .select({ slug: schema.workspaceTable.slug })
    .from(schema.workspaceTable)
    .where(eq(schema.workspaceTable.id, workspaceId));
  return row?.slug ?? "";
}
