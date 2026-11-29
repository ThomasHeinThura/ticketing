import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

const audit = vi.hoisted(() => ({ failAction: null as string | null }));

vi.mock("../../apps/api/src/audit/audit-writer", async (importOriginal) => {
  const original =
    await importOriginal<
      typeof import("../../apps/api/src/audit/audit-writer")
    >();
  return {
    ...original,
    appendAuditLog: (...args: Parameters<typeof original.appendAuditLog>) => {
      if (audit.failAction && args[1].action === audit.failAction)
        throw new Error("injected audit failure");
      return original.appendAuditLog(...args);
    },
  };
});

import db, { schema } from "../../apps/api/src/database";
import { projectMembershipKeys } from "../../apps/api/src/identity/membership-projection";
import { createApp } from "../../apps/api/src/index";
import { ensureStaffPersonForUser } from "../../apps/api/src/utils/seed-internal-organisation";
import { withConfiguredAgentAuthority } from "./helpers/agent-authority";
import { ensureCanonicalCustomerRole } from "./helpers/approval-fixtures";
import { mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import { createWorkspaceMember, requireRow } from "./helpers/fixtures";

function request(
  app: ReturnType<typeof createApp>["app"],
  path: string,
  init?: RequestInit,
) {
  const r = withConfiguredAgentAuthority(path, {
    ...init,
    headers: { "content-type": "application/json", ...init?.headers },
  });
  return app.request(r.input, r.init);
}

async function seedAdmin() {
  const member = await createWorkspaceMember({ userName: "Suspend Admin" });
  await db
    .update(schema.userTable)
    .set({ role: "admin" })
    .where(eq(schema.userTable.id, member.user.id));
  await ensureStaffPersonForUser(member.user.id);
  mockAuthenticatedSession({ ...member.user, role: "admin" });
  return member;
}

async function createOrganisation(app: ReturnType<typeof createApp>["app"]) {
  const response = await request(app, "/api/instance/organisations", {
    method: "POST",
    body: JSON.stringify({
      name: "Suspend Customer",
      key: "suspend-customer",
      emailDomains: [],
      portalAccess: true,
      defaultCustomerVisibility: "organisation",
      quota: {
        maxProjects: 200,
        maxWorkItems: 500_000,
        maxStorageBytes: 21_474_836_480,
        maxPortalUsers: 500,
        maxApiRequestsPerMinute: 600,
        maxWebhooks: 10,
      },
      projectDefaults: [],
      requestTypeIds: [],
    }),
  });
  expect(response.status).toBe(201);
  return (await response.json()).data as {
    id: string;
    profileEtag: string;
    active: boolean;
  };
}

/** A customer person with one grant per external source kind plus a direct grant. */
async function seedCustomerGrants(organisationId: string, admin: string) {
  const [adminPerson] = await db
    .select({ id: schema.personTable.id })
    .from(schema.personTable)
    .where(eq(schema.personTable.userId, admin))
    .limit(1);
  if (!adminPerson) throw new Error("admin person missing");
  const user = requireRow(
    await db
      .insert(schema.userTable)
      .values({
        id: "suspend-grant-user",
        name: "Grant Customer",
        email: "grant-customer@example.test",
        emailVerified: true,
      })
      .returning(),
    "customer user",
  );
  const person = requireRow(
    await db
      .insert(schema.personTable)
      .values({
        userId: user.id,
        organisationId,
        side: "customer",
        displayName: "Grant Customer",
      })
      .returning(),
    "customer person",
  );
  await db.insert(schema.sessionTable).values({
    id: "suspend-grant-session",
    token: "suspend-grant-token",
    userId: user.id,
    portal: "customer",
    expiresAt: new Date(Date.now() + 3_600_000),
  });
  await db.insert(schema.identityConnectionTable).values({
    id: "suspend-grant-connection",
    providerType: "entra",
    portalScope: "customer",
    organisationId,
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
    createdBy: adminPerson.id,
    updatedBy: adminPerson.id,
  });
  const externalIdentity = requireRow(
    await db
      .insert(schema.externalIdentityTable)
      .values({
        identityConnectionId: "suspend-grant-connection",
        personId: person.id,
        userId: user.id,
        issuer: "https://login.microsoftonline.com/tenant/v2.0",
        subject: "suspend-grant-subject",
        userNameSnapshot: "grant-customer",
        emailSnapshot: user.email,
        active: true,
        provisionedVia: "jit",
      })
      .returning(),
    "external identity",
  );
  const role = (id: string, rank: number) =>
    db.insert(schema.roleTable).values({
      id,
      scope: "organisation",
      workspaceId: null,
      key: id,
      name: id,
      rank,
      capabilities: [],
    });
  await role("suspend-jit-role", 1);
  await role("suspend-oidc-role", 2);
  await role("suspend-direct-role", 3);
  await db.insert(schema.oidcGroupMappingTable).values({
    id: "suspend-oidc-mapping",
    identityConnectionId: "suspend-grant-connection",
    externalGroupId: "group-1",
    roleId: "suspend-oidc-role",
    scope: "organisation",
    scopeId: organisationId,
    enabled: true,
  });
  const base = {
    personId: person.id,
    externalIdentityId: externalIdentity.id,
    identityConnectionId: "suspend-grant-connection",
    scope: "organisation",
    seesAll: false,
  };
  await db.insert(schema.membershipGrantTable).values([
    {
      ...base,
      id: "suspend-jit-grant",
      scopeId: organisationId,
      roleId: "suspend-jit-role",
      sourceKind: "jit_default",
    },
    {
      ...base,
      id: "suspend-oidc-grant",
      scopeId: organisationId,
      roleId: "suspend-oidc-role",
      sourceKind: "oidc_group",
      oidcGroupMappingId: "suspend-oidc-mapping",
    },
    {
      id: "suspend-direct-grant",
      personId: person.id,
      scope: "organisation",
      scopeId: `${organisationId}-direct`,
      roleId: "suspend-direct-role",
      sourceKind: "direct",
      directOrigin: "admin",
      grantedByPersonId: adminPerson.id,
      seesAll: false,
    },
  ]);
  // The projected one-role membership the external grants currently win.
  await db.insert(schema.membershipTable).values({
    personId: person.id,
    scope: "organisation",
    scopeId: organisationId,
    roleId: "suspend-oidc-role",
    seesAll: false,
  });
  return { user, person };
}

/**
 * A second customer person on the same connection holding, on the real organisation key,
 * a scim_group grant (with its history row) and a direct grant, both on the canonical
 * Customer role, projected into one effective membership.
 */
async function seedScimAndDirectGrants(organisationId: string, admin: string) {
  const [adminPerson] = await db
    .select({ id: schema.personTable.id })
    .from(schema.personTable)
    .where(eq(schema.personTable.userId, admin))
    .limit(1);
  if (!adminPerson) throw new Error("admin person missing");
  const role = await ensureCanonicalCustomerRole();
  const user = requireRow(
    await db
      .insert(schema.userTable)
      .values({
        id: "suspend-scim-user",
        name: "Scim Customer",
        email: "scim-customer@example.test",
        emailVerified: true,
      })
      .returning(),
    "scim user",
  );
  const person = requireRow(
    await db
      .insert(schema.personTable)
      .values({
        userId: user.id,
        organisationId,
        side: "customer",
        displayName: "Scim Customer",
      })
      .returning(),
    "scim person",
  );
  await db.insert(schema.scimConnectionTable).values({
    identityConnectionId: "suspend-grant-connection",
    tokenHash: Buffer.alloc(32, 7),
    tokenPrefix: "test",
    allowedResources: ["users", "groups"],
    enabled: true,
  });
  await db.insert(schema.scimGroupTable).values({
    id: "suspend-scim-group",
    scimConnectionId: "suspend-grant-connection",
    externalId: "scim-external-group",
    displayName: "Scim group",
    active: true,
  });
  await db.insert(schema.scimGroupMappingTable).values({
    id: "suspend-scim-mapping",
    scimConnectionId: "suspend-grant-connection",
    externalGroupId: "scim-external-group",
    roleId: role.id,
    scope: "organisation",
    scopeId: organisationId,
    enabled: true,
  });
  const externalIdentity = requireRow(
    await db
      .insert(schema.externalIdentityTable)
      .values({
        identityConnectionId: "suspend-grant-connection",
        personId: person.id,
        userId: user.id,
        issuer: "https://login.microsoftonline.com/tenant/v2.0",
        subject: "suspend-scim-subject",
        userNameSnapshot: "scim-customer",
        emailSnapshot: user.email,
        active: true,
        provisionedVia: "scim",
      })
      .returning(),
    "scim external identity",
  );
  await db.insert(schema.membershipGrantTable).values([
    {
      id: "suspend-scim-grant",
      personId: person.id,
      scope: "organisation",
      scopeId: organisationId,
      roleId: role.id,
      sourceKind: "scim_group",
      externalIdentityId: externalIdentity.id,
      identityConnectionId: "suspend-grant-connection",
      scimGroupMappingId: "suspend-scim-mapping",
      seesAll: false,
    },
    {
      id: "suspend-scim-direct-grant",
      personId: person.id,
      scope: "organisation",
      scopeId: organisationId,
      roleId: role.id,
      sourceKind: "direct",
      directOrigin: "admin",
      grantedByPersonId: adminPerson.id,
      seesAll: false,
    },
  ]);
  await db.transaction((tx) =>
    projectMembershipKeys(tx, [
      { personId: person.id, scope: "organisation", scopeId: organisationId },
    ]),
  );
  const membership = requireRow(
    await db
      .select({ id: schema.membershipTable.id })
      .from(schema.membershipTable)
      .where(eq(schema.membershipTable.personId, person.id)),
    "scim membership",
  );
  await db.insert(schema.scimGroupMemberTable).values({
    id: "suspend-scim-member",
    scimGroupMappingId: "suspend-scim-mapping",
    externalIdentityId: externalIdentity.id,
    membershipId: membership.id,
    membershipGrantId: "suspend-scim-grant",
  });
  return { person, membershipId: membership.id };
}

async function scimMember() {
  return requireRow(
    await db
      .select({
        revokedAt: schema.scimGroupMemberTable.revokedAt,
        membershipId: schema.scimGroupMemberTable.membershipId,
      })
      .from(schema.scimGroupMemberTable)
      .where(eq(schema.scimGroupMemberTable.id, "suspend-scim-member")),
    "scim member",
  );
}

async function grantRows() {
  return db
    .select({
      id: schema.membershipGrantTable.id,
      revokedAt: schema.membershipGrantTable.revokedAt,
      revocationReason: schema.membershipGrantTable.revocationReason,
    })
    .from(schema.membershipGrantTable);
}

async function memberships(personId: string) {
  return db
    .select({ id: schema.membershipTable.id })
    .from(schema.membershipTable)
    .where(eq(schema.membershipTable.personId, personId));
}

function post(
  app: ReturnType<typeof createApp>["app"],
  id: string,
  action: "suspend" | "unsuspend",
  etag: string,
) {
  return request(app, `/api/instance/organisations/${id}/${action}`, {
    method: "POST",
    body: JSON.stringify({ expectedProfileEtag: etag }),
  });
}

async function auditCount(action: string) {
  return (
    await db
      .select({ id: schema.auditLogTable.id })
      .from(schema.auditLogTable)
      .where(and(eq(schema.auditLogTable.action, action)))
  ).length;
}

beforeEach(async () => {
  audit.failAction = null;
  await resetTestDatabase();
});

describe("organisation suspension meets IP-22", () => {
  it("retires jit_default and oidc_group grants with mapping_changed and reprojects so no customer membership survives", async () => {
    const admin = await seedAdmin();
    const { app } = createApp();
    const org = await createOrganisation(app);
    const { person } = await seedCustomerGrants(org.id, admin.user.id);

    const response = await post(app, org.id, "suspend", org.profileEtag);
    expect(response.status).toBe(200);

    const rows = await grantRows();
    for (const id of ["suspend-jit-grant", "suspend-oidc-grant"]) {
      const row = rows.find((r) => r.id === id);
      expect(row?.revokedAt).not.toBeNull();
      expect(row?.revocationReason).toBe("mapping_changed");
    }
    expect(await memberships(person.id)).toHaveLength(0);
  });

  it("keeps direct grant provenance", async () => {
    const admin = await seedAdmin();
    const { app } = createApp();
    const org = await createOrganisation(app);
    await seedCustomerGrants(org.id, admin.user.id);
    await post(app, org.id, "suspend", org.profileEtag);
    const direct = (await grantRows()).find(
      (r) => r.id === "suspend-direct-grant",
    );
    expect(direct?.revokedAt).toBeNull();
  });

  it("does not revive retired grants on unsuspend", async () => {
    const admin = await seedAdmin();
    const { app } = createApp();
    const org = await createOrganisation(app);
    const { person } = await seedCustomerGrants(org.id, admin.user.id);
    const suspended = (await (
      await post(app, org.id, "suspend", org.profileEtag)
    ).json()) as { data: { profileEtag: string } };
    const restored = await post(
      app,
      org.id,
      "unsuspend",
      suspended.data.profileEtag,
    );
    expect(restored.status).toBe(200);
    const rows = await grantRows();
    expect(
      rows.find((r) => r.id === "suspend-jit-grant")?.revokedAt,
    ).not.toBeNull();
    expect(
      rows.find((r) => r.id === "suspend-oidc-grant")?.revokedAt,
    ).not.toBeNull();
    expect(await memberships(person.id)).toHaveLength(0);
  });

  it("rolls suspension and retirement back together when the audit append fails", async () => {
    const admin = await seedAdmin();
    const { app } = createApp();
    const org = await createOrganisation(app);
    const { user } = await seedCustomerGrants(org.id, admin.user.id);
    audit.failAction = "organisation.suspended";

    const response = await post(app, org.id, "suspend", org.profileEtag);
    expect(response.status).toBeGreaterThanOrEqual(500);

    const [row] = await db
      .select({ active: schema.organisationTable.active })
      .from(schema.organisationTable)
      .where(eq(schema.organisationTable.id, org.id));
    expect(row?.active).toBe(true);
    const rows = await grantRows();
    expect(rows.every((r) => r.revokedAt === null)).toBe(true);
    expect(
      await db
        .select({ id: schema.sessionTable.id })
        .from(schema.sessionTable)
        .where(eq(schema.sessionTable.userId, user.id)),
    ).toHaveLength(1);
  });

  it("changes active and sessions only when the organisation has no identity grants", async () => {
    await seedAdmin();
    const { app } = createApp();
    const org = await createOrganisation(app);
    const response = await post(app, org.id, "suspend", org.profileEtag);
    expect(response.status).toBe(200);
    expect((await response.json()).data.active).toBe(false);
    expect(await grantRows()).toEqual([]);
  });

  it("writes no second audit row for a repeated suspend", async () => {
    await seedAdmin();
    const { app } = createApp();
    const org = await createOrganisation(app);
    const first = (await (
      await post(app, org.id, "suspend", org.profileEtag)
    ).json()) as { data: { profileEtag: string } };
    const second = await post(app, org.id, "suspend", first.data.profileEtag);
    expect(second.status).toBe(200);
    expect(await auditCount("organisation.suspended")).toBe(1);
  });

  it("retires scim_group grants and their history, keeps the retirement across unsuspend, and keeps the direct grant on the same key", async () => {
    const admin = await seedAdmin();
    const { app } = createApp();
    const org = await createOrganisation(app);
    await seedCustomerGrants(org.id, admin.user.id);
    const { person, membershipId } = await seedScimAndDirectGrants(
      org.id,
      admin.user.id,
    );
    expect(await scimMember()).toMatchObject({ membershipId });

    const suspended = (await (
      await post(app, org.id, "suspend", org.profileEtag)
    ).json()) as { data: { profileEtag: string } };

    let rows = await grantRows();
    const scim = rows.find((r) => r.id === "suspend-scim-grant");
    expect(scim?.revokedAt).not.toBeNull();
    expect(scim?.revocationReason).toBe("mapping_changed");
    expect(
      rows.find((r) => r.id === "suspend-scim-direct-grant")?.revokedAt,
    ).toBeNull();
    const member = await scimMember();
    expect(member.revokedAt).not.toBeNull();
    expect(member.membershipId).toBeNull();
    // The direct grant on the same organisation key keeps the effective membership.
    expect(await memberships(person.id)).toHaveLength(1);

    await post(app, org.id, "unsuspend", suspended.data.profileEtag);
    rows = await grantRows();
    expect(
      rows.find((r) => r.id === "suspend-scim-grant")?.revokedAt,
    ).not.toBeNull();
    expect((await scimMember()).revokedAt).not.toBeNull();
    expect(await memberships(person.id)).toHaveLength(1);
  });

  it("rolls scim retirement back with the suspension when the audit append fails", async () => {
    const admin = await seedAdmin();
    const { app } = createApp();
    const org = await createOrganisation(app);
    await seedCustomerGrants(org.id, admin.user.id);
    const { membershipId } = await seedScimAndDirectGrants(
      org.id,
      admin.user.id,
    );
    audit.failAction = "organisation.suspended";
    const response = await post(app, org.id, "suspend", org.profileEtag);
    expect(response.status).toBeGreaterThanOrEqual(500);
    const member = await scimMember();
    expect(member.revokedAt).toBeNull();
    expect(member.membershipId).toBe(membershipId);
    expect(
      (await grantRows()).find((r) => r.id === "suspend-scim-grant")?.revokedAt,
    ).toBeNull();
  });

  async function legacySuspended() {
    const admin = await seedAdmin();
    const { app } = createApp();
    const org = await createOrganisation(app);
    // Suspend first (nothing to retire yet), then add grants: the state the previous
    // suspend left behind is inactive with external grants and membership intact.
    const suspended = (await (
      await post(app, org.id, "suspend", org.profileEtag)
    ).json()) as { data: { profileEtag: string } };
    const seeded = await seedCustomerGrants(org.id, admin.user.id);
    const etag = suspended.data.profileEtag;
    return { app, org, etag, person: seeded.person };
  }

  it("retires grants an organisation suspended by the earlier implementation still holds when it is unsuspended", async () => {
    const { app, org, etag, person } = await legacySuspended();
    const restored = await post(app, org.id, "unsuspend", etag);
    expect(restored.status).toBe(200);
    const rows = await grantRows();
    for (const id of ["suspend-jit-grant", "suspend-oidc-grant"])
      expect(rows.find((r) => r.id === id)?.revocationReason).toBe(
        "mapping_changed",
      );
    expect(await memberships(person.id)).toHaveLength(0);
  });

  it("retires those grants on a repeat suspend too", async () => {
    const { app, org, etag, person } = await legacySuspended();
    const repeat = await post(app, org.id, "suspend", etag);
    expect(repeat.status).toBe(200);
    expect(
      (await grantRows()).find((r) => r.id === "suspend-oidc-grant")
        ?.revocationReason,
    ).toBe("mapping_changed");
    expect(await memberships(person.id)).toHaveLength(0);
  });
});
