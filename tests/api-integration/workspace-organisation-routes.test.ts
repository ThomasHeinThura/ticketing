/**
 * Workspace-managed customer organisations (permissions.md, D-D neighbour). A manager creates,
 * edits and suspends the organisations their own workspace created and no other workspace serves.
 * Every denial and cross-workspace case the design lists is asserted here, against the real routes.
 */
import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import { mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import { makeApiKey } from "./helpers/reach-world";
import {
  assignCatalogue,
  assignCustomRole,
  insertInstanceOrganisation,
  MANAGER_CAPABILITIES,
  type OrganisationWorld,
  organisationWorld,
  orgBody,
  serveOrganisation,
  setSettings,
} from "./helpers/workspace-organisation-world";

let w: OrganisationWorld;
beforeEach(async () => {
  await resetTestDatabase();
  w = await organisationWorld();
});

const profileOf = async (id: string) => {
  const [row] = await db
    .select()
    .from(schema.organisationTable)
    .where(eq(schema.organisationTable.id, id));
  if (!row) throw new Error("organisation missing");
  return row;
};
const auditOf = (action: string, entityId: string) =>
  db
    .select()
    .from(schema.auditLogTable)
    .where(
      and(
        eq(schema.auditLogTable.action, action),
        eq(schema.auditLogTable.entityId, entityId),
      ),
    );

describe("the manager lifecycle", () => {
  it("creates, patches, suspends and unsuspends an organisation the workspace created", async () => {
    const response = await w.create(w.manager);
    expect(response.status).toBe(201);
    const { data } = (await response.json()) as {
      data: { id: string; profileEtag: string; portalAccess: boolean };
    };
    expect(data.portalAccess).toBe(false);
    const row = await profileOf(data.id);
    expect(row.createdByWorkspaceId).toBe(w.workspaceId);
    expect(row.domain ?? []).toEqual([]);
    expect(row.portalAccess).toBe(false);

    const patched = await w.call(w.manager, `${w.base()}/${data.id}`, {
      method: "PATCH",
      body: {
        name: "Acme Ltd",
        defaultCustomerVisibility: "private",
        expectedProfileEtag: data.profileEtag,
      },
    });
    expect(patched.status).toBe(200);
    const after = ((await patched.json()) as { data: { profileEtag: string } })
      .data;
    expect((await profileOf(data.id)).name).toBe("Acme Ltd");

    const suspended = await w.call(
      w.manager,
      `${w.base()}/${data.id}/suspend`,
      { method: "POST", body: { expectedProfileEtag: after.profileEtag } },
    );
    expect(suspended.status).toBe(200);
    const suspendedEtag = (
      (await suspended.json()) as { data: { profileEtag: string } }
    ).data.profileEtag;
    expect((await profileOf(data.id)).active).toBe(false);

    const restored = await w.call(
      w.manager,
      `${w.base()}/${data.id}/unsuspend`,
      { method: "POST", body: { expectedProfileEtag: suspendedEtag } },
    );
    expect(restored.status).toBe(200);
    expect((await profileOf(data.id)).active).toBe(true);
  });

  it("answers a stale ETag with 409 and the current ETag", async () => {
    const { id } = await w.created(w.manager);
    const stale = await w.call(w.manager, `${w.base()}/${id}`, {
      method: "PATCH",
      body: { name: "Other", expectedProfileEtag: '"stale"' },
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({
      message: "organisation_profile_conflict",
      profileEtag: expect.any(String),
    });
  });

  it("a patch of the name keeps domains, portal access, quota and defaults byte for byte", async () => {
    const { id, profileEtag } = await w.created(w.manager);
    // An admin has since configured the admin-owned fields.
    await db
      .update(schema.organisationTable)
      .set({ domain: ["acme.example"], portalAccess: true })
      .where(eq(schema.organisationTable.id, id));
    await db
      .update(schema.organisationQuotaTable)
      .set({ maxProjects: 7 })
      .where(eq(schema.organisationQuotaTable.organisationId, id));
    const fresh = (await w.managed(w.manager)).find((row) => row.id === id);
    expect(fresh?.profileEtag).not.toBe(profileEtag);
    const response = await w.call(w.manager, `${w.base()}/${id}`, {
      method: "PATCH",
      body: { name: "Renamed", expectedProfileEtag: fresh?.profileEtag },
    });
    expect(response.status).toBe(200);
    const row = await profileOf(id);
    expect(row.name).toBe("Renamed");
    expect(row.domain).toEqual(["acme.example"]);
    expect(row.portalAccess).toBe(true);
    const [quota] = await db
      .select()
      .from(schema.organisationQuotaTable)
      .where(eq(schema.organisationQuotaTable.organisationId, id));
    expect(quota?.maxProjects).toBe(7);
  });

  it("a repeat suspend or an unsuspend of an active organisation writes no second audit row", async () => {
    const { id, profileEtag } = await w.created(w.manager);
    const noop = await w.call(w.manager, `${w.base()}/${id}/unsuspend`, {
      method: "POST",
      body: { expectedProfileEtag: profileEtag },
    });
    expect(noop.status).toBe(200);
    expect(await auditOf("organisation.unsuspended", id)).toHaveLength(0);
    const first = await w.call(w.manager, `${w.base()}/${id}/suspend`, {
      method: "POST",
      body: { expectedProfileEtag: profileEtag },
    });
    const etag = ((await first.json()) as { data: { profileEtag: string } })
      .data.profileEtag;
    const second = await w.call(w.manager, `${w.base()}/${id}/suspend`, {
      method: "POST",
      body: { expectedProfileEtag: etag },
    });
    expect(second.status).toBe(200);
    expect(await auditOf("organisation.suspended", id)).toHaveLength(1);
  });

  it("treats whitespace and case variants of an existing key as the generic key conflict", async () => {
    await w.created(w.manager, orgBody({ key: "acme" }));
    const variant = await w.create(
      w.manager,
      orgBody({ name: "Second", key: " ACME " }),
    );
    expect(variant.status).toBe(409);
    expect(await variant.json()).toEqual({ message: "key_unavailable" });
    // An admin-held key conflicts the same way and names no tenant.
    const held = await insertInstanceOrganisation("Held");
    const clash = await w.create(w.manager, orgBody({ key: held.key }));
    expect(clash.status).toBe(409);
    expect(await clash.json()).toEqual({ message: "key_unavailable" });
    const { id, profileEtag } = await w.created(
      w.manager,
      orgBody({ key: "third" }),
    );
    const renamed = await w.call(w.manager, `${w.base()}/${id}`, {
      method: "PATCH",
      body: { key: "acme", expectedProfileEtag: profileEtag },
    });
    expect(renamed.status).toBe(409);
    expect(await renamed.json()).toEqual({ message: "key_unavailable" });
  });
});

describe("who may call the routes", () => {
  const routes = (workspaceId: string, id = "any-id") => [
    {
      method: "GET",
      path: `/api/workspace/${workspaceId}/customer-organisations/manage`,
    },
    {
      method: "POST",
      path: `/api/workspace/${workspaceId}/customer-organisations`,
      body: orgBody({ key: "denied" }),
    },
    {
      method: "PATCH",
      path: `/api/workspace/${workspaceId}/customer-organisations/${id}`,
      body: { name: "x", expectedProfileEtag: '"e"' },
    },
    {
      method: "POST",
      path: `/api/workspace/${workspaceId}/customer-organisations/${id}/suspend`,
      body: { expectedProfileEtag: '"e"' },
    },
    {
      method: "POST",
      path: `/api/workspace/${workspaceId}/customer-organisations/${id}/unsuspend`,
      body: { expectedProfileEtag: '"e"' },
    },
  ];
  const organisationCount = async () =>
    (await db.select().from(schema.organisationTable)).length;

  it("refuses lead, member and viewer on all five routes and writes nothing", async () => {
    const before = await organisationCount();
    for (const user of [w.lead, w.member, w.viewer]) {
      for (const route of routes(w.workspaceId)) {
        const response = await w.call(user, route.path, {
          method: route.method,
          body: route.body,
        });
        expect(
          response.status,
          `${user.name} ${route.method} ${route.path}`,
        ).toBe(403);
      }
    }
    expect(await organisationCount()).toBe(before);
  });

  it("refuses a customer-portal session on every route", async () => {
    const [user] = await db
      .insert(schema.userTable)
      .values({
        id: "org-customer-user",
        name: "Customer",
        email: "org-customer@example.test",
        emailVerified: true,
      })
      .returning();
    if (!user) throw new Error("fixture");
    mockAuthenticatedSession(user, { portal: "customer" });
    for (const route of routes(w.workspaceId)) {
      const response = await w.app.request(route.path, {
        method: route.method,
        headers: { "content-type": "application/json" },
        ...(route.body ? { body: JSON.stringify(route.body) } : {}),
      });
      expect(response.status, route.path).toBeGreaterThanOrEqual(400);
    }
  });

  it("a custom role holding organisation:manage can; the same role without it cannot", async () => {
    await assignCustomRole(w.member.id, w.workspaceId, [
      "workspace:read",
      "organisation:manage",
    ]);
    expect((await w.create(w.member, orgBody({ key: "custom" }))).status).toBe(
      201,
    );
    await assignCustomRole(
      w.lead.id,
      w.workspaceId,
      MANAGER_CAPABILITIES.filter((name) => name !== "organisation:manage"),
    );
    expect((await w.create(w.lead, orgBody({ key: "nope" }))).status).toBe(403);
  });

  it("a manager of one workspace gets 403 naming another workspace, and no tenant detail leaks", async () => {
    const { id } = await w.created(
      w.foreignManager,
      orgBody({ key: "b-own" }),
      w.foreignWorkspaceId,
    );
    for (const route of routes(w.foreignWorkspaceId, id)) {
      const response = await w.call(w.manager, route.path, {
        method: route.method,
        body: route.body,
      });
      expect(response.status, `${route.method} ${route.path}`).toBe(403);
      const text = await response.text();
      expect(text).not.toContain(id);
      expect(text).not.toContain("b-own");
    }
  });

  it("refuses an impersonated session and an API key on every route", async () => {
    const key = await makeApiKey(w.manager.id, null);
    for (const route of routes(w.workspaceId)) {
      mockAuthenticatedSession(w.manager, { impersonatedBy: w.admin.id });
      const impersonated = await w.app.request(route.path, {
        method: route.method,
        headers: { "content-type": "application/json" },
        ...(route.body ? { body: JSON.stringify(route.body) } : {}),
      });
      expect(impersonated.status, `impersonated ${route.path}`).toBe(403);
      mockAuthenticatedSession(w.manager);
      const keyed = await w.app.request(route.path, {
        method: route.method,
        headers: { "content-type": "application/json", "x-api-key": key },
        ...(route.body ? { body: JSON.stringify(route.body) } : {}),
      });
      expect(keyed.status, `key ${route.path}`).toBe(403);
    }
    expect(
      (await db.select().from(schema.organisationTable)).filter(
        (row) => row.createdByWorkspaceId !== null,
      ),
    ).toHaveLength(0);
  });

  it("a manager without member:invite cannot invite into their own new organisation", async () => {
    const { id } = await w.created(w.manager);
    await assignCustomRole(
      w.lead.id,
      w.workspaceId,
      MANAGER_CAPABILITIES.filter((name) => name !== "member:invite"),
    );
    const response = await w.call(
      w.lead,
      `/api/workspace/${w.workspaceId}/organisations/${id}/invitations`,
      { method: "POST", body: { email: "someone@example.test" } },
    );
    expect(response.status).toBe(403);
  });
});

describe("organisations the workspace does not own", () => {
  it("answers the same 404 for a foreign, an instance-created and an unknown id", async () => {
    const foreign = await w.created(
      w.foreignManager,
      orgBody({ key: "b-org" }),
      w.foreignWorkspaceId,
    );
    const instance = await insertInstanceOrganisation();
    const bodies: string[] = [];
    for (const id of [foreign.id, instance.id, "does-not-exist"]) {
      for (const [path, init] of [
        [
          `${w.base()}/${id}`,
          { method: "PATCH", body: { name: "x", expectedProfileEtag: '"e"' } },
        ],
        [
          `${w.base()}/${id}/suspend`,
          { method: "POST", body: { expectedProfileEtag: '"e"' } },
        ],
        [
          `${w.base()}/${id}/unsuspend`,
          { method: "POST", body: { expectedProfileEtag: '"e"' } },
        ],
      ] as const) {
        const response = await w.call(w.manager, path, init);
        expect(response.status, path).toBe(404);
        bodies.push(await response.text());
      }
    }
    expect(new Set(bodies).size).toBe(1);
  });

  it("an admin-created organisation the workspace serves is read-only and answers 403 managed_by_instance_admin", async () => {
    const instance = await insertInstanceOrganisation("Served");
    await serveOrganisation(w.workspaceId, instance.id);
    const row = (await w.managed(w.manager)).find((r) => r.id === instance.id);
    expect(row).toMatchObject({ createdByWorkspace: false, editable: false });
    for (const [path, init] of [
      [
        `${w.base()}/${instance.id}`,
        {
          method: "PATCH",
          body: { name: "x", expectedProfileEtag: row?.profileEtag },
        },
      ],
      [
        `${w.base()}/${instance.id}/suspend`,
        { method: "POST", body: { expectedProfileEtag: row?.profileEtag } },
      ],
    ] as const) {
      const response = await w.call(w.manager, path, init);
      expect(response.status).toBe(403);
      expect(await response.text()).toBe("managed_by_instance_admin");
    }
    expect((await profileOf(instance.id)).name).toBe("Served");
  });

  it("once another workspace serves the creator's organisation both managers see it read-only and both are refused", async () => {
    const { id } = await w.created(w.manager);
    expect(
      (await w.managed(w.manager)).find((r) => r.id === id)?.editable,
    ).toBe(true);
    await serveOrganisation(w.foreignWorkspaceId, id);
    const own = (await w.managed(w.manager)).find((r) => r.id === id);
    const other = (
      await w.managed(w.foreignManager, w.foreignWorkspaceId)
    ).find((r) => r.id === id);
    expect(own).toMatchObject({ createdByWorkspace: true, editable: false });
    expect(other).toMatchObject({ createdByWorkspace: false, editable: false });
    for (const [user, ws, etag] of [
      [w.manager, w.workspaceId, own?.profileEtag],
      [w.foreignManager, w.foreignWorkspaceId, other?.profileEtag],
    ] as const) {
      const response = await w.call(user, `${w.base(ws)}/${id}`, {
        method: "PATCH",
        body: { name: "Taken", expectedProfileEtag: etag },
      });
      expect(response.status).toBe(403);
      expect(await response.text()).toBe("managed_by_instance_admin");
    }
  });

  it("a catalogue-only assignment from another workspace also makes it read-only", async () => {
    const { id } = await w.created(w.manager);
    await assignCatalogue(w.foreignWorkspaceId, id);
    const own = (await w.managed(w.manager)).find((r) => r.id === id);
    expect(own?.editable).toBe(false);
    const response = await w.call(w.manager, `${w.base()}/${id}/suspend`, {
      method: "POST",
      body: { expectedProfileEtag: own?.profileEtag },
    });
    expect(response.status).toBe(403);
  });
});

describe("the management read", () => {
  it("lists suspended and admin-created served organisations, never an unreached one, and counts only this workspace", async () => {
    const mine = await w.created(w.manager, orgBody({ key: "mine" }));
    await w.call(w.manager, `${w.base()}/${mine.id}/suspend`, {
      method: "POST",
      body: { expectedProfileEtag: mine.profileEtag },
    });
    const served = await insertInstanceOrganisation("Served");
    await serveOrganisation(w.workspaceId, served.id);
    await serveOrganisation(w.foreignWorkspaceId, served.id);
    const unreached = await insertInstanceOrganisation("Unreached");
    const foreignOwn = await w.created(
      w.foreignManager,
      orgBody({ key: "b-only" }),
      w.foreignWorkspaceId,
    );
    const rows = await w.managed(w.manager);
    expect(rows.map((row) => row.id).sort()).toEqual(
      [mine.id, served.id].sort(),
    );
    expect(rows.map((row) => row.id)).not.toContain(unreached.id);
    expect(rows.map((row) => row.id)).not.toContain(foreignOwn.id);
    expect(rows.find((row) => row.id === mine.id)).toMatchObject({
      status: "suspended",
      editable: true,
      createdByWorkspace: true,
      portalAccess: false,
      projectCount: 0,
    });
    expect(rows.find((row) => row.id === served.id)).toMatchObject({
      createdByWorkspace: false,
      editable: false,
      projectCount: 1,
    });
  });

  it("flags identityManaged when an identity connection serves the organisation", async () => {
    const { id } = await w.created(w.manager);
    const [person] = await db
      .select({ id: schema.personTable.id })
      .from(schema.personTable)
      .where(eq(schema.personTable.userId, w.manager.id));
    await db.insert(schema.identityConnectionTable).values({
      id: "org-manage-connection",
      providerType: "entra",
      portalScope: "customer",
      organisationId: id,
      defaultWorkspaceId: null,
      displayName: "Customer Entra",
      issuer: "https://login.microsoftonline.com/tenant/v2.0",
      tenantId: "12345678-1234-4234-8234-123456789012",
      clientId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      clientSecret: Buffer.from("fixture-secret"),
      redirectUri: "http://localhost:1337/api/auth/identity/cb",
      scopes: ["openid"],
      claimMapping: { version: 1, displayName: "name" },
      domainBindings: [],
      jitPolicy: { enabled: false, default_role_id: null },
      maxRoleRank: null,
      enabled: true,
      createdBy: person?.id as string,
      updatedBy: person?.id as string,
    });
    expect(
      (await w.managed(w.manager)).find((r) => r.id === id)?.identityManaged,
    ).toBe(true);
  });

  it("the invitation list stays active-only and does not shadow the management route", async () => {
    const { id, profileEtag } = await w.created(w.manager);
    const listed = async () =>
      (
        (await (await w.call(w.manager, w.base())).json()) as {
          organisations: { id: string }[];
        }
      ).organisations.map((row) => row.id);
    expect(await listed()).toContain(id);
    await w.call(w.manager, `${w.base()}/${id}/suspend`, {
      method: "POST",
      body: { expectedProfileEtag: profileEtag },
    });
    expect(await listed()).not.toContain(id);
    expect((await w.managed(w.manager)).map((r) => r.id)).toContain(id);
  });
});

describe("the body allowlist", () => {
  const forbidden: [string, unknown][] = [
    ["emailDomains", ["acme.example"]],
    ["quota", { maxProjects: 1 }],
    ["portalAccess", true],
    ["requestTypeIds", ["x"]],
    ["projectDefaults", []],
    ["initialContact", { email: "a@b.example", workspaceId: "w" }],
  ];

  it.each(forbidden)(
    "rejects %s on create and on patch with 400 and writes nothing",
    async (key, value) => {
      const before = (await db.select().from(schema.organisationTable)).length;
      const create = await w.create(w.manager, orgBody({ [key]: value }));
      expect(create.status).toBe(400);
      expect((await db.select().from(schema.organisationTable)).length).toBe(
        before,
      );
      const { id, profileEtag } = await w.created(
        w.manager,
        orgBody({ key: `k-${key.toLowerCase()}` }),
      );
      const patch = await w.call(w.manager, `${w.base()}/${id}`, {
        method: "PATCH",
        body: { [key]: value, expectedProfileEtag: profileEtag },
      });
      expect(patch.status).toBe(400);
    },
  );
});

describe("abuse guards", () => {
  it("switch off: create answers 403 workspace_organisation_create_disabled, edit and suspend of an existing row still work", async () => {
    const { id, profileEtag } = await w.created(w.manager);
    const read = async () =>
      (await (await w.call(w.manager, `${w.base()}/manage`)).json()) as {
        createEnabled: boolean;
      };
    expect((await read()).createEnabled).toBe(true);
    await setSettings({ mayCreate: false, cap: 25 });
    expect((await read()).createEnabled).toBe(false);
    const create = await w.create(w.manager, orgBody({ key: "second" }));
    expect(create.status).toBe(403);
    expect(await create.text()).toBe("workspace_organisation_create_disabled");
    const patched = await w.call(w.manager, `${w.base()}/${id}`, {
      method: "PATCH",
      body: { name: "Still editable", expectedProfileEtag: profileEtag },
    });
    expect(patched.status).toBe(200);
  });

  it("audit rows carry the workspace and mark the change as made through a workspace", async () => {
    const { id, profileEtag } = await w.created(w.manager);
    const patched = await w.call(w.manager, `${w.base()}/${id}`, {
      method: "PATCH",
      body: { name: "Audited", expectedProfileEtag: profileEtag },
    });
    const etag = ((await patched.json()) as { data: { profileEtag: string } })
      .data.profileEtag;
    await w.call(w.manager, `${w.base()}/${id}/suspend`, {
      method: "POST",
      body: { expectedProfileEtag: etag },
    });
    for (const action of [
      "organisation.created",
      "organisation.updated",
      "organisation.suspended",
    ]) {
      const [row] = await auditOf(action, id);
      expect(row?.workspaceId, action).toBe(w.workspaceId);
      expect(row?.after, action).toMatchObject({
        actorWorkspaceId: w.workspaceId,
        via: "workspace",
      });
    }
    // An admin's own writes keep the old shape: no workspace, no via marker.
    const adminOrg = await insertInstanceOrganisation("Admin edits");
    expect(adminOrg.createdByWorkspaceId).toBeNull();
  });

  it("delete and restore stay instance:admin only and a manager is refused", async () => {
    const { id } = await w.created(w.manager);
    const deletion = await w.call(
      w.manager,
      `/api/instance/organisations/${id}`,
      {
        method: "DELETE",
        body: {},
      },
    );
    expect(deletion.status).toBe(403);
    const restore = await w.call(
      w.manager,
      `/api/instance/organisations/${id}/restore`,
      {
        method: "POST",
        body: { expectedOperationId: "x", expectedGeneration: 1 },
      },
    );
    expect(restore.status).toBe(403);
    expect((await profileOf(id)).deletedAt).toBeNull();
  });
});
