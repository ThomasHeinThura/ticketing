/**
 * Tenant isolation and locking for workspace-managed customer organisations: what a write
 * response may disclose, the catalogue-publication race, creator reach for custom roles, and
 * every refusal across the three sharing relationships.
 */
import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import {
  findInvitableOrganisation,
  listInvitableOrganisations,
} from "../../apps/api/src/customer-invitation/repository";
import {
  organisationIsShared,
  workspaceWriteAccess,
} from "../../apps/api/src/customer-organisation/reach.repository";
import db, { schema } from "../../apps/api/src/database";
import { patchOrganisationProfile } from "../../apps/api/src/instance/organisation-lifecycle";
import {
  publishRequestType,
  setRequestTypePublished,
  updateRequestType,
} from "../../apps/api/src/intake/repository";
import { resolveIdentity } from "../../apps/api/src/permissions/resolve-identity";
import { createCustomerPrincipal } from "./helpers/customer-principal";
import { resetTestDatabase } from "./helpers/database";
import { addMember } from "./helpers/reach-world";
import {
  assignCatalogue,
  assignCustomRole,
  type OrganisationWorld,
  organisationWorld,
  orgBody,
  serveOrganisation,
} from "./helpers/workspace-organisation-world";

let w: OrganisationWorld;
beforeEach(async () => {
  await resetTestDatabase();
  w = await organisationWorld();
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const rowOf = async (id: string) => {
  const [row] = await db
    .select()
    .from(schema.organisationTable)
    .where(eq(schema.organisationTable.id, id));
  if (!row) throw new Error("organisation missing");
  return row;
};
const etagOf = async (id: string) =>
  (await w.managed(w.manager)).find((row) => row.id === id)?.profileEtag;

describe("write responses never carry another workspace's configuration", () => {
  it("returns only the allowed fields from create, patch, suspend and unsuspend while workspace B has defaults on the row", async () => {
    const { id } = await w.created(w.manager);
    const [calendar] = await db
      .insert(schema.serviceCalendarTable)
      .values({
        workspaceId: w.foreignWorkspaceId,
        name: "B hours",
        timezone: "UTC",
        windows: [],
        holidays: [],
      })
      .returning();
    if (!calendar) throw new Error("calendar fixture missing");
    await db.insert(schema.organisationProjectDefaultTable).values({
      organisationId: id,
      workspaceId: w.foreignWorkspaceId,
      serviceCalendarId: calendar.id,
    });
    // B has no project and no catalogue, so A still owns the row and may write.
    const allowed = [
      "active",
      "defaultCustomerVisibility",
      "id",
      "key",
      "name",
      "portalAccess",
      "profileEtag",
    ];
    const steps: [string, string, Record<string, unknown>][] = [
      ["PATCH", "", { name: "Same name" }],
      ["POST", "/suspend", {}],
      ["POST", "/unsuspend", {}],
    ];
    for (const [method, suffix, extra] of steps) {
      const response = await w.call(w.manager, `${w.base()}/${id}${suffix}`, {
        method,
        body: { ...extra, expectedProfileEtag: await etagOf(id) },
      });
      expect(response.status, suffix).toBe(200);
      const text = await response.text();
      expect(text).not.toContain(w.foreignWorkspaceId);
      expect(text).not.toContain(calendar.id);
      const { data } = JSON.parse(text) as { data: Record<string, unknown> };
      expect(Object.keys(data).sort(), suffix).toEqual(allowed);
    }
    const created = await w.create(w.manager, orgBody({ key: "second" }));
    expect(
      Object.keys(((await created.json()) as { data: object }).data).sort(),
    ).toEqual(allowed);
  });
});

describe("catalogue publication takes the organisation lock", () => {
  type Transition = {
    name: string;
    draft: { published: boolean; customerVisible: boolean };
    run: (requestTypeId: string) => Promise<unknown>;
    form?: object;
  };
  const transitions: Transition[] = [
    {
      name: "publishRequestType",
      draft: { published: false, customerVisible: true },
      form: {
        fields: [
          {
            key: "summary",
            type: "text",
            label: "Summary",
            required: true,
            mapsTo: { field: "title" },
          },
        ],
      },
      run: (id) => publishRequestType(id, "test-actor"),
    },
    {
      name: "setRequestTypePublished",
      draft: { published: false, customerVisible: true },
      run: (id) => setRequestTypePublished(id, true, "test-actor"),
    },
    {
      name: "updateRequestType customerVisible",
      draft: { published: true, customerVisible: false },
      run: (id) =>
        updateRequestType(id, { customerVisible: true }, 1, "test-actor"),
    },
  ];

  it.each(transitions)(
    "$name waits for an in-flight workspace write, which commits first; the next write is shared",
    async ({ draft, form, run }) => {
      const { id } = await w.created(w.manager);
      const type = await assignCatalogue(w.foreignWorkspaceId, id, {
        ...draft,
        ...(form ? { formSchema: form as never } : {}),
      });
      expect(await organisationIsShared(db, id, w.workspaceId)).toBe(false);

      let release: () => void = () => {};
      const hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      let ready: () => void = () => {};
      const locked = new Promise<void>((resolve) => {
        ready = resolve;
      });
      // A's writer mid-flight: the organisation row lock, then a passing "not shared" check.
      const writing = db.transaction(async (tx) => {
        await tx.execute(
          sql`SELECT 1 FROM organisation WHERE id = ${id} FOR UPDATE`,
        );
        expect(await workspaceWriteAccess(tx, w.workspaceId, id)).toBe("ok");
        ready();
        await hold;
        await tx
          .update(schema.organisationTable)
          .set({ name: "Written first" })
          .where(eq(schema.organisationTable.id, id));
      });
      await locked;
      let settled = false;
      const publishing = run(type.id).then((result) => {
        settled = true;
        return result;
      });
      await sleep(400);
      expect(
        settled,
        "the transition must wait for the organisation lock",
      ).toBe(false);
      release();
      await writing;
      await publishing;
      expect((await rowOf(id)).name).toBe("Written first");
      expect(await organisationIsShared(db, id, w.workspaceId)).toBe(true);
      const after = await w.call(w.manager, `${w.base()}/${id}`, {
        method: "PATCH",
        body: { name: "Too late", expectedProfileEtag: await etagOf(id) },
      });
      expect(after.status).toBe(403);
      const suspend = await w.call(w.manager, `${w.base()}/${id}/suspend`, {
        method: "POST",
        body: { expectedProfileEtag: await etagOf(id) },
      });
      expect(suspend.status).toBe(403);
      expect((await rowOf(id)).active).toBe(true);
    },
  );
});

describe("visibility update and admin project-default edit share one lock order", () => {
  // Real operations, forced into the old cycle: the PATCH holds the organisation and waits on a
  // held quota row; the visibility update then starts; releasing the quota row lets the PATCH
  // reach the workspace. With workspace-then-organisation locking in the visibility path that is a
  // 40P01 deadlock; with the shared advisory lock taken first the two simply run one after another.
  it("completes both without a deadlock", async () => {
    const { id } = await w.created(w.manager);
    const type = await assignCatalogue(w.foreignWorkspaceId, id, {
      published: true,
      customerVisible: false,
    });
    const expectedProfileEtag = await etagOf(id);
    if (!expectedProfileEtag) throw new Error("etag missing");
    const [calendar] = await db
      .insert(schema.serviceCalendarTable)
      .values({
        workspaceId: w.foreignWorkspaceId,
        name: "Hours",
        timezone: "UTC",
        windows: [],
        holidays: [],
      })
      .returning({ id: schema.serviceCalendarTable.id });
    if (!calendar) throw new Error("calendar missing");
    const waiters = async () =>
      Number(
        (
          await db.execute(sql`
            SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'
              AND cardinality(pg_blocking_pids(pid)) > 0`)
        ).rows[0]?.n ?? 0,
      );
    const until = async (count: number) => {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline && (await waiters()) < count)
        await sleep(25);
      expect(await waiters()).toBeGreaterThanOrEqual(count);
    };

    let release: () => void = () => {};
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let ready: () => void = () => {};
    const locked = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const blocker = db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT 1 FROM organisation_quota WHERE organisation_id = ${id} FOR UPDATE`,
      );
      ready();
      await hold;
    });
    await locked;
    const patching = patchOrganisationProfile({
      id,
      body: {
        expectedProfileEtag,
        projectDefaults: [
          {
            workspaceId: w.foreignWorkspaceId,
            serviceCalendarId: calendar.id,
            slaPolicyId: null,
          },
        ],
      },
      actor: {
        kind: "admin",
        userId: w.admin.id,
        actorType: "person",
        apiKeyId: null,
      },
      actorId: w.admin.id,
      traceId: "lock-order-test",
    });
    await until(1);
    const publishing = updateRequestType(
      type.id,
      { customerVisible: true },
      1,
      "test-actor",
    );
    await until(2);
    release();
    await blocker;
    const [patched, published] = await Promise.allSettled([
      patching,
      publishing,
    ]);
    const code = (r: PromiseSettledResult<unknown>) =>
      r.status === "rejected"
        ? ((r.reason as { code?: string; cause?: { code?: string } }).code ??
          (r.reason as { cause?: { code?: string } }).cause?.code ??
          String(r.reason))
        : "ok";
    expect([code(patched), code(published)]).toEqual(["ok", "ok"]);
    expect(
      (patched as PromiseFulfilledResult<{ kind: string }>).value.kind,
    ).toBe("updated");
  });
});

describe("creator reach for a custom role", () => {
  it("lets a role with organisation:manage and member:invite but no workspace-wide or project reach list and find its own organisation", async () => {
    const custom = await addMember(w.workspaceId, "member");
    await assignCustomRole(custom.user.id, w.workspaceId, [
      "workspace:read",
      "organisation:manage",
      "member:invite",
    ]);
    const { id } = await w.created(custom.user, orgBody({ key: "custom-own" }));
    const identity = await resolveIdentity({
      userId: custom.user.id,
      credential: "session",
    });
    if (!identity) throw new Error("identity");
    expect(identity.reach.kind).not.toBe("all");
    expect(
      (await listInvitableOrganisations(w.workspaceId, identity)).map(
        (r) => r.id,
      ),
    ).toContain(id);
    expect(
      await findInvitableOrganisation(db, w.workspaceId, id, identity),
    ).toMatchObject({ id });
    // Another workspace's custom-role holder never reaches it.
    expect(
      await findInvitableOrganisation(db, w.foreignWorkspaceId, id, identity),
    ).toBeUndefined();
    const listed = await w.call(custom.user, w.base());
    expect(
      (
        (await listed.json()) as { organisations: { id: string }[] }
      ).organisations.map((r) => r.id),
    ).toContain(id);
  });
});

describe("every sharing relationship refuses patch, suspend and unsuspend and persists nothing", () => {
  const relations: [string, (id: string) => Promise<void>][] = [
    [
      "a live project",
      async (id) => void (await serveOrganisation(w.foreignWorkspaceId, id)),
    ],
    [
      "a recoverable project",
      async (id) => {
        const project = await serveOrganisation(w.foreignWorkspaceId, id);
        await db
          .update(schema.projectTable)
          .set({
            deletedAt: new Date(),
            purgeAfter: new Date(Date.now() + 86_400_000),
          })
          .where(eq(schema.projectTable.id, project.id));
      },
    ],
    [
      "a catalogue assignment",
      async (id) => void (await assignCatalogue(w.foreignWorkspaceId, id)),
    ],
  ];

  it.each(relations)("%s of another workspace", async (_name, share) => {
    const { id, profileEtag } = await w.created(w.manager);
    // Suspend while still unshared so unsuspend has something to refuse.
    const suspended = await w.call(w.manager, `${w.base()}/${id}/suspend`, {
      method: "POST",
      body: { expectedProfileEtag: profileEtag },
    });
    expect(suspended.status).toBe(200);
    await share(id);
    const before = await rowOf(id);
    const etag = await etagOf(id);
    for (const [method, suffix, body] of [
      ["PATCH", "", { name: "Taken" }],
      ["POST", "/suspend", {}],
      ["POST", "/unsuspend", {}],
    ] as const) {
      const response = await w.call(w.manager, `${w.base()}/${id}${suffix}`, {
        method,
        body: { ...body, expectedProfileEtag: etag },
      });
      expect(response.status, suffix).toBe(403);
      expect(await response.text()).toBe("managed_by_instance_admin");
    }
    const after = await rowOf(id);
    expect(after.name).toBe(before.name);
    expect(after.active).toBe(false);
    expect(after.updatedAt).toEqual(before.updatedAt);
  });
});

describe("management customer counts", () => {
  it("counts distinct active customers over this workspace's projects only", async () => {
    const { id } = await w.created(w.manager);
    const mineA = await serveOrganisation(w.workspaceId, id);
    const mineB = await serveOrganisation(w.workspaceId, id);
    const theirs = await serveOrganisation(w.foreignWorkspaceId, id);
    const both = await createCustomerPrincipal();
    const onlyMine = await createCustomerPrincipal();
    const onlyTheirs = await createCustomerPrincipal();
    const inactive = await createCustomerPrincipal();
    await db
      .update(schema.personTable)
      .set({ active: false })
      .where(eq(schema.personTable.id, inactive.person.id));
    await db.insert(schema.customerProjectAccessTable).values([
      { personId: both.person.id, projectId: mineA.id },
      { personId: both.person.id, projectId: mineB.id },
      { personId: onlyMine.person.id, projectId: mineB.id },
      { personId: onlyTheirs.person.id, projectId: theirs.id },
      { personId: inactive.person.id, projectId: mineA.id },
    ]);
    const row = (await w.managed(w.manager)).find((r) => r.id === id);
    expect(row).toMatchObject({ projectCount: 2, customerCount: 2 });
    const foreign = (
      await w.managed(w.foreignManager, w.foreignWorkspaceId)
    ).find((r) => r.id === id);
    expect(foreign).toMatchObject({ projectCount: 1, customerCount: 1 });
  });
});
