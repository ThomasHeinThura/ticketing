/**
 * The per-workspace General request type (decision 29 Nov 2026): created once per workspace with a
 * portal-enabled customer project, with a distinct key, and never touched again.
 */
import { and, eq, like, sql } from "drizzle-orm";
import { Client } from "pg";
import { beforeEach, describe, expect, it, vi } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import { invalidateFeatureFlagCache } from "../../apps/api/src/feature-flag/enforce";
import {
  patchInstanceFeatures,
  patchProjectFeatures,
  patchWorkspaceFeatures,
} from "../../apps/api/src/feature-flag/repository";
import {
  loadOrganisationProfileForDeletion,
  patchOrganisationProfile,
} from "../../apps/api/src/instance/organisation-lifecycle";
import {
  ensureGeneralRequestTypes,
  ensureGeneralRequestTypesAfterCommit,
} from "../../apps/api/src/intake/general-request-type.repository";
import createProjectCtrl from "../../apps/api/src/project/controllers/create-project";
import restoreProjectCtrl from "../../apps/api/src/project/controllers/restore-project";
import unarchiveProjectCtrl from "../../apps/api/src/project/controllers/unarchive-project";
import { portalRequest } from "./helpers/approval-fixtures";
import { resetTestDatabase } from "./helpers/database";
import { createProjectFixture } from "./helpers/fixtures";
import { addServiceRequestType, generalTypeOf } from "./helpers/free-form";
import { seedIntake } from "./helpers/intake-http";
import {
  backendPid,
  settlePromise,
  waitForBackendBlockedBy,
} from "./helpers/postgres-lock-wait";
import { projectKey } from "./helpers/project-key";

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

  it("offers the type to an organisation onboarded later, and an unassignment still sticks", async () => {
    const a = await seedIntake("later-org");
    await addServiceRequestType(a);
    await run();
    const ours = await generalTypeOf(a.t.workspaceId);
    // The first organisation unassigns; a second one gets a portal project afterwards.
    await db
      .delete(schema.organisationRequestTypeTable)
      .where(eq(schema.organisationRequestTypeTable.requestTypeId, ours.id));
    await db.insert(schema.organisationTable).values({
      id: "later-org-2",
      key: "later-org-2",
      name: "Later org",
      isInternal: false,
      portalAccess: true,
    });
    await createProjectFixture({ workspaceId: a.t.workspaceId }).then((p) =>
      db
        .update(schema.projectTable)
        .set({ organisationId: "later-org-2" })
        .where(eq(schema.projectTable.id, p.project.id)),
    );
    invalidateFeatureFlagCache();
    const again = await run();
    expect(again.created).toEqual([]);
    const assigned = await db
      .select()
      .from(schema.organisationRequestTypeTable)
      .where(eq(schema.organisationRequestTypeTable.requestTypeId, ours.id));
    expect(assigned.map((row) => row.organisationId)).toEqual(["later-org-2"]);
    await run();
    expect(
      await db
        .select()
        .from(schema.organisationRequestTypeTable)
        .where(eq(schema.organisationRequestTypeTable.requestTypeId, ours.id)),
    ).toHaveLength(1);
  });

  async function onboardLaterOrg(
    a: Awaited<ReturnType<typeof seedIntake>>,
    id: string,
  ) {
    await db.insert(schema.organisationTable).values({
      id,
      key: id,
      name: id,
      isInternal: false,
      portalAccess: true,
    });
    const p = await createProjectFixture({ workspaceId: a.t.workspaceId });
    await db
      .update(schema.projectTable)
      .set({ organisationId: id })
      .where(eq(schema.projectTable.id, p.project.id));
    invalidateFeatureFlagCache();
  }

  const assignedTo = async (typeId: string) =>
    (
      await db
        .select()
        .from(schema.organisationRequestTypeTable)
        .where(eq(schema.organisationRequestTypeTable.requestTypeId, typeId))
    ).map((row) => row.organisationId);

  it("writes an instance.settings_changed audit row for an organisation it assigns later", async () => {
    const a = await seedIntake("audit-later");
    await addServiceRequestType(a);
    await run();
    const ours = await generalTypeOf(a.t.workspaceId);
    await onboardLaterOrg(a, "audit-later-2");
    await run();
    expect(await assignedTo(ours.id)).toContain("audit-later-2");
    const rows = (await db.select().from(schema.auditLogTable)).filter(
      (row) =>
        row.action === "instance.settings_changed" &&
        row.entityId === "audit-later-2",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorType: "system",
      organisationId: "audit-later-2",
      entityType: "organisation",
    });
    expect(rows[0]?.after).toMatchObject({
      changedKeys: ["requestCatalogue"],
      requestTypeIds: [ours.id],
    });
  });

  it.each([
    ["unpublished", { published: false }],
    ["not customer-visible", { customerVisible: false }],
  ])(
    "records but does not assign a General type that is %s",
    async (_n, patch) => {
      const a = await seedIntake(`skip-${_n.replace(/\W/gu, "")}`);
      await addServiceRequestType(a);
      await run();
      const ours = await generalTypeOf(a.t.workspaceId);
      await db
        .update(schema.requestTypeTable)
        .set(patch)
        .where(eq(schema.requestTypeTable.id, ours.id));
      await db
        .delete(schema.organisationRequestTypeTable)
        .where(eq(schema.organisationRequestTypeTable.requestTypeId, ours.id));
      await onboardLaterOrg(a, "skip-later");
      await run();
      expect(await assignedTo(ours.id)).toEqual([]);
      const offers = await db
        .select()
        .from(schema.generalRequestTypeOfferTable)
        .where(eq(schema.generalRequestTypeOfferTable.requestTypeId, ours.id));
      expect(offers.map((row) => row.organisationId)).toContain("skip-later");
      const audit = (await db.select().from(schema.auditLogTable)).filter(
        (row) =>
          row.action === "instance.settings_changed" &&
          row.entityId === "skip-later",
      );
      expect(audit).toEqual([]);
    },
  );

  it("records but does not assign a General type whose latest version is auto-accept", async () => {
    const a = await seedIntake("skip-auto");
    await addServiceRequestType(a);
    await run();
    const ours = await generalTypeOf(a.t.workspaceId);
    await db
      .update(schema.requestTypeVersionTable)
      .set({ autoAccept: true })
      .where(eq(schema.requestTypeVersionTable.requestTypeId, ours.id));
    await db
      .delete(schema.organisationRequestTypeTable)
      .where(eq(schema.organisationRequestTypeTable.requestTypeId, ours.id));
    await onboardLaterOrg(a, "skip-auto-2");
    await run();
    expect(await assignedTo(ours.id)).toEqual([]);
    const offers = await db
      .select()
      .from(schema.generalRequestTypeOfferTable)
      .where(eq(schema.generalRequestTypeOfferTable.requestTypeId, ours.id));
    expect(offers.map((row) => row.organisationId)).toContain("skip-auto-2");
  });

  it("records but does not assign a General type an admin bound to a project", async () => {
    const a = await seedIntake("skip-bound");
    await addServiceRequestType(a);
    await run();
    const ours = await generalTypeOf(a.t.workspaceId);
    const bound = await createProjectFixture({ workspaceId: a.t.workspaceId });
    await db
      .update(schema.requestTypeTable)
      .set({ defaultProjectId: bound.project.id })
      .where(eq(schema.requestTypeTable.id, ours.id));
    await db
      .delete(schema.organisationRequestTypeTable)
      .where(eq(schema.organisationRequestTypeTable.requestTypeId, ours.id));
    await onboardLaterOrg(a, "skip-bound-2");
    await run();
    expect(await assignedTo(ours.id)).toEqual([]);
    const offers = await db
      .select()
      .from(schema.generalRequestTypeOfferTable)
      .where(eq(schema.generalRequestTypeOfferTable.requestTypeId, ours.id));
    expect(offers.map((row) => row.organisationId)).toContain("skip-bound-2");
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

  it("offers General immediately when a project inherits an enabled portal", async () => {
    const a = await seedIntake("immediate");
    await addServiceRequestType(a);
    const actor = {
      userId: a.t.requester.user.id,
      personId: a.t.requesterPerson.id,
    };
    await db.insert(schema.projectFeatureFlagTable).values({
      projectId: a.t.project.id,
      featureKey: "feature.customer_portal",
      enabled: false,
    });
    await patchWorkspaceFeatures(
      a.t.workspaceId,
      [{ key: "feature.customer_portal", enabled: true }],
      actor,
    );
    expect(await typesOf(a.t.workspaceId)).toHaveLength(0);
    await patchProjectFeatures(
      a.t.project.id,
      a.t.workspaceId,
      [{ key: "feature.customer_portal", enabled: null }],
      actor,
    );
    const general = await generalTypeOf(a.t.workspaceId);
    expect(await catalogueKeys(a)).toContain(general.key);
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

  it("lets two parallel first customer-project creates both succeed with one General type", async () => {
    const a = await seedIntake("parallel-create");
    await addServiceRequestType(a);
    // The tenant fixture hands the workspace to the customer; only an internal one serves it.
    const [internal] = await db
      .select({ id: schema.organisationTable.id })
      .from(schema.organisationTable)
      .where(eq(schema.organisationTable.isInternal, true));
    await db
      .update(schema.workspaceTable)
      .set({ organisationId: internal?.id })
      .where(eq(schema.workspaceTable.id, a.t.workspaceId));
    const create = () =>
      createProjectCtrl(
        a.t.workspaceId,
        "Customer support",
        "Folder",
        projectKey(),
        {
          kind: "project",
          supportLevel: null,
          organisationId: a.customer.orgId,
        },
        a.t.requester.user.id,
      );
    const connectionString = process.env.TASKDESK_DATABASE_URL;
    const holder = new Client({ connectionString });
    const observer = new Client({ connectionString });
    await Promise.all([holder.connect(), observer.connect()]);
    try {
      // Both creates hold the workspace share lock and queue on project ordering.
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock(1524, hashtext($1))", [
        a.t.workspaceId,
      ]);
      const holderPid = await backendPid(holder);
      const both = Promise.allSettled([create(), create()]);
      const first = await waitForBackendBlockedBy(observer, holderPid);
      await waitForBackendBlockedBy(observer, holderPid, [first]);
      await holder.query("COMMIT");
      expect((await both).map((result) => result.status)).toEqual([
        "fulfilled",
        "fulfilled",
      ]);
    } finally {
      await Promise.all([holder.end(), observer.end()]);
    }
    expect(await typesOf(a.t.workspaceId)).toHaveLength(1);
  });

  it("does not deadlock with a concurrent organisation project-defaults edit", async () => {
    const a = await seedIntake("defaults-race");
    await addServiceRequestType(a);
    // Project defaults may only name an internal organisation's workspace.
    const [internal] = await db
      .select({ id: schema.organisationTable.id })
      .from(schema.organisationTable)
      .where(eq(schema.organisationTable.isInternal, true));
    await db
      .update(schema.workspaceTable)
      .set({ organisationId: internal?.id })
      .where(eq(schema.workspaceTable.id, a.t.workspaceId));
    await db
      .insert(schema.requestTypeGroupOrderTable)
      .values({ workspaceId: a.t.workspaceId, orderedGroups: [] })
      .onConflictDoNothing();
    const [calendar] = await db
      .insert(schema.serviceCalendarTable)
      .values({
        workspaceId: a.t.workspaceId,
        name: "Hours",
        timezone: "UTC",
        windows: [],
        holidays: [],
      })
      .returning({ id: schema.serviceCalendarTable.id });
    const current = await db.transaction((tx) =>
      loadOrganisationProfileForDeletion(tx, a.customer.orgId),
    );
    const connectionString = process.env.TASKDESK_DATABASE_URL;
    const holder = new Client({ connectionString });
    const observer = new Client({ connectionString });
    await Promise.all([holder.connect(), observer.connect()]);
    try {
      // Park the seeder between its workspace lock and the organisation assignment.
      await holder.query("BEGIN");
      await holder.query(
        "SELECT 1 FROM request_type_group_order WHERE workspace_id = $1 FOR UPDATE",
        [a.t.workspaceId],
      );
      const holderPid = await backendPid(holder);
      const seeding = settlePromise(run());
      const seederPid = await waitForBackendBlockedBy(observer, holderPid);
      const edit = settlePromise(
        patchOrganisationProfile({
          id: a.customer.orgId,
          body: {
            projectDefaults: [
              {
                workspaceId: a.t.workspaceId,
                serviceCalendarId: calendar?.id ?? null,
                slaPolicyId: null,
              },
            ],
            expectedProfileEtag: current?.profile.profileEtag ?? "",
          },
          actor: {
            kind: "admin",
            userId: a.t.requester.user.id,
            actorType: "person",
            apiKeyId: null,
          },
          actorId: a.t.requester.user.id,
          traceId: "defaults-race",
        }),
      );
      await waitForBackendBlockedBy(observer, seederPid);
      await holder.query("COMMIT");
      expect(await seeding).toMatchObject({ status: "fulfilled" });
      expect(await edit).toMatchObject({
        status: "fulfilled",
        value: { kind: "updated" },
      });
    } finally {
      await Promise.all([holder.end(), observer.end()]);
    }
    expect(await typesOf(a.t.workspaceId)).toHaveLength(1);
  });

  it("seeds the remaining workspaces when one workspace fails", async () => {
    const seeds = [await seedIntake("fail-a"), await seedIntake("fail-b")];
    for (const seed of seeds) await addServiceRequestType(seed);
    // Seeding walks workspaces in id order, so fail the first one.
    const [failing, healthy] = seeds.map((seed) => seed.t.workspaceId).sort();
    await db.execute(
      sql.raw(`
        CREATE FUNCTION fail_general_seed() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF NEW.workspace_id = '${failing}' THEN RAISE EXCEPTION 'seed failure'; END IF;
          RETURN NEW;
        END $$;
        CREATE TRIGGER fail_general_seed BEFORE INSERT ON request_type
          FOR EACH ROW EXECUTE FUNCTION fail_general_seed();
      `),
    );
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await ensureGeneralRequestTypesAfterCommit();
      expect(log).toHaveBeenCalledWith(
        `General request type seeding failed for workspace ${failing}`,
      );
    } finally {
      log.mockRestore();
      await db.execute(sql.raw("DROP FUNCTION fail_general_seed() CASCADE"));
    }
    expect(await typesOf(failing ?? "")).toHaveLength(0);
    expect(await typesOf(healthy ?? "")).toHaveLength(1);
  });

  it("seeds General when a customer project is unarchived", async () => {
    const a = await seedIntake("unarchive-seed");
    await addServiceRequestType(a);
    await db
      .update(schema.projectTable)
      .set({ archivedAt: new Date() })
      .where(eq(schema.projectTable.id, a.t.project.id));
    await run();
    expect(await typesOf(a.t.workspaceId)).toHaveLength(0);
    await unarchiveProjectCtrl(a.t.project.id, a.t.workspaceId);
    expect(await typesOf(a.t.workspaceId)).toHaveLength(1);
  });

  it("seeds General when a customer project is restored", async () => {
    const a = await seedIntake("restore-seed");
    await addServiceRequestType(a);
    await db
      .update(schema.projectTable)
      .set({
        deletedAt: new Date(),
        purgeAfter: new Date(Date.now() + 86_400_000),
      })
      .where(eq(schema.projectTable.id, a.t.project.id));
    await restoreProjectCtrl(
      a.t.project.id,
      a.t.workspaceId,
      a.t.requesterPerson.id,
      "person",
    );
    expect(await typesOf(a.t.workspaceId)).toHaveLength(1);
  });

  it("seeds every workspace when the instance turns the portal on", async () => {
    const a = await seedIntake("instance-a");
    const b = await seedIntake("instance-b");
    await addServiceRequestType(a);
    await addServiceRequestType(b);
    await patchInstanceFeatures(
      [{ key: "feature.customer_portal", enabled: true }],
      { userId: a.t.requester.user.id, personId: a.t.requesterPerson.id },
      async () => {
        throw new Error("unexpected step-up");
      },
    );
    expect(await typesOf(a.t.workspaceId)).toHaveLength(1);
    expect(await typesOf(b.t.workspaceId)).toHaveLength(1);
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
