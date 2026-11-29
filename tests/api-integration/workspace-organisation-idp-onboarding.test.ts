/**
 * What an IdP can and cannot do with `organisation:manage`, and the onboarding handoff: a
 * workspace-created organisation starts with the portal off, so an accepted invitation signs in
 * only after an admin enables portal access.
 */
import { BUILT_IN_ROLES, can, type RoleGrant } from "@taskdesk/permissions";
import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { runCustomerInvitationDeliveryJob } from "../../apps/api/src/customer-invitation/delivery/worker";
import db, { schema } from "../../apps/api/src/database";
import { projectMembershipKeys } from "../../apps/api/src/identity/membership-projection";
import {
  hasSafeIdpRoleCapabilities,
  validateIdpMappingRole,
} from "../../apps/api/src/identity/repository";
import { resolveIdentity } from "../../apps/api/src/permissions/resolve-identity";
import { ensureStaffPersonForUser } from "../../apps/api/src/utils/seed-internal-organisation";
import { grantCustomerOrganisationMembership } from "./helpers/approval-fixtures";
import { mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  createCustomerUser,
  credentialFor,
  ensureCustomerRole,
  PORTAL_HOST,
} from "./helpers/p5-invite";
import {
  assignCatalogue,
  assignCustomRole,
  type OrganisationWorld,
  organisationWorld,
} from "./helpers/workspace-organisation-world";
import { emailMock, sentWorkspaceInvitationEmails } from "./mocks/email";

let w: OrganisationWorld;
beforeEach(async () => {
  await resetTestDatabase();
  w = await organisationWorld();
});

const roleRow = async (key: string) => {
  const [row] = await db
    .select()
    .from(schema.roleTable)
    .where(
      and(
        eq(schema.roleTable.workspaceId, w.workspaceId),
        eq(schema.roleTable.key, key),
      ),
    );
  if (!row) throw new Error(`role ${key} missing`);
  return row;
};

function mappable(roleId: string, maxRoleRank = 100) {
  return db.transaction((tx) =>
    validateIdpMappingRole(tx, {
      portalScope: "agent",
      organisationId: null,
      maxRoleRank,
      scope: "workspace",
      scopeId: w.workspaceId,
      roleId,
    }),
  );
}

describe("an IdP can only assign a role", () => {
  it("still accepts a mapping to the built-in manager, which now carries organisation:manage", async () => {
    const manager = await roleRow("manager");
    expect(manager.capabilities).toContain("organisation:manage");
    expect(await mappable(manager.id, 60)).toBe(true);
  });

  it("accepts a custom role that holds organisation:manage and keeps refusing the admin and owner keys", async () => {
    const key = await assignCustomRole(w.member.id, w.workspaceId, [
      "workspace:read",
      "organisation:manage",
    ]);
    expect(await mappable((await roleRow(key)).id, 60)).toBe(true);
    expect(await mappable((await roleRow("admin")).id)).toBe(false);
    expect(await mappable((await roleRow("owner")).id)).toBe(false);
  });

  it("refuses a role that carries instance authority and never lets a mapped person hold instance:admin", async () => {
    expect(
      hasSafeIdpRoleCapabilities("workspace", [
        "organisation:manage",
        "instance:admin",
      ]),
    ).toBe(false);
    expect(
      hasSafeIdpRoleCapabilities("workspace", ["organisation:manage"]),
    ).toBe(true);
    // The holder of the built-in manager grant holds the new capability and no instance one.
    const grant: RoleGrant = {
      roleKey: "manager",
      scope: "workspace",
      scopeId: w.workspaceId,
      rank: BUILT_IN_ROLES.manager.rank,
      capabilities: [...BUILT_IN_ROLES.manager.capabilities],
    };
    const identity = { authority: [grant] } as Parameters<typeof can>[0];
    expect(
      can(identity, "organisation:manage", "workspace", {
        workspaceId: w.workspaceId,
      }),
    ).toBe(true);
    expect(
      can(identity, "instance:admin", "workspace", {
        workspaceId: w.workspaceId,
        instance: true,
      }),
    ).toBe(false);
  });
});

describe("an existing IdP mapping to manager", () => {
  it("keeps its grant through reprojection and resolves to a person who holds organisation:manage", async () => {
    // A staff person whose only authority is an IdP grant on the workspace's manager role row.
    const [user] = await db
      .insert(schema.userTable)
      .values({
        id: "idp-manager-user",
        name: "IdP Manager",
        email: "idp-manager@example.test",
        emailVerified: true,
      })
      .returning();
    if (!user) throw new Error("user fixture");
    await ensureStaffPersonForUser(user.id);
    const [person] = await db
      .select({ id: schema.personTable.id })
      .from(schema.personTable)
      .where(eq(schema.personTable.userId, user.id));
    const [ownerPerson] = await db
      .select({ id: schema.personTable.id })
      .from(schema.personTable)
      .where(eq(schema.personTable.userId, w.owner.user.id));
    if (!person || !ownerPerson) throw new Error("person fixture");
    const manager = await roleRow("manager");
    await db.insert(schema.identityConnectionTable).values({
      id: "idp-manager-connection",
      providerType: "entra",
      portalScope: "agent",
      organisationId: null,
      defaultWorkspaceId: w.workspaceId,
      displayName: "Agent Entra",
      issuer: "https://login.microsoftonline.com/tenant/v2.0",
      tenantId: "12345678-1234-4234-8234-123456789012",
      clientId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      clientSecret: Buffer.from("fixture-secret"),
      redirectUri: "http://localhost:1337/api/auth/identity/cb",
      scopes: ["openid"],
      claimMapping: { version: 1, displayName: "name" },
      domainBindings: [],
      jitPolicy: { enabled: true, default_role_id: manager.id },
      maxRoleRank: 60,
      enabled: true,
      createdBy: ownerPerson.id,
      updatedBy: ownerPerson.id,
    });
    const [externalIdentity] = await db
      .insert(schema.externalIdentityTable)
      .values({
        identityConnectionId: "idp-manager-connection",
        personId: person.id,
        userId: user.id,
        issuer: "https://login.microsoftonline.com/tenant/v2.0",
        subject: "idp-manager-subject",
        userNameSnapshot: "idp-manager",
        emailSnapshot: user.email,
        active: true,
        provisionedVia: "jit",
      })
      .returning();
    await db.insert(schema.membershipGrantTable).values({
      id: "idp-manager-grant",
      personId: person.id,
      externalIdentityId: externalIdentity?.id,
      identityConnectionId: "idp-manager-connection",
      scope: "workspace",
      scopeId: w.workspaceId,
      roleId: manager.id,
      sourceKind: "jit_default",
      seesAll: false,
    });
    const key = {
      personId: person.id,
      scope: "workspace" as const,
      scopeId: w.workspaceId,
    };
    const grantState = async () =>
      (
        await db
          .select({
            revokedAt: schema.membershipGrantTable.revokedAt,
            roleId: schema.membershipGrantTable.roleId,
          })
          .from(schema.membershipGrantTable)
          .where(eq(schema.membershipGrantTable.id, "idp-manager-grant"))
      )[0];

    await db.transaction((tx) => projectMembershipKeys(tx, [key]));
    const identity = await resolveIdentity({
      userId: user.id,
      credential: "session",
    });
    expect(identity?.side).toBe("staff");
    const resolved = identity as NonNullable<typeof identity>;
    expect(
      can(resolved, "organisation:manage", "workspace", {
        workspaceId: w.workspaceId,
      }),
    ).toBe(true);
    expect(
      can(resolved, "instance:admin", "workspace", {
        workspaceId: w.workspaceId,
        instance: true,
      }),
    ).toBe(false);

    // Reprojection leaves the existing grant exactly as it was.
    const before = await grantState();
    await db.transaction((tx) => projectMembershipKeys(tx, [key]));
    expect(await grantState()).toEqual(before);
    expect(before?.revokedAt).toBeNull();
    expect(before?.roleId).toBe(manager.id);
  });
});

describe("onboarding: the admin activation handoff", () => {
  it("a created organisation has portal access off and no catalogue; an accepted invitation signs in only after an admin enables the portal", async () => {
    await ensureCustomerRole();
    emailMock.configured = true;
    sentWorkspaceInvitationEmails.length = 0;
    const { id } = await w.created(w.manager);
    const [row] = await db
      .select()
      .from(schema.organisationTable)
      .where(eq(schema.organisationTable.id, id));
    expect(row?.portalAccess).toBe(false);
    expect(
      await db
        .select()
        .from(schema.organisationRequestTypeTable)
        .where(eq(schema.organisationRequestTypeTable.organisationId, id)),
    ).toHaveLength(0);

    // The manager holds member:invite, so an invitation into the new organisation is accepted.
    const email = "first.customer@example.test";
    const invited = await w.call(
      w.manager,
      `/api/workspace/${w.workspaceId}/organisations/${id}/invitations`,
      { method: "POST", body: { email } },
    );
    expect(invited.status, await invited.clone().text()).toBe(201);
    const invitation = (await invited.json()) as { id: string };
    await runCustomerInvitationDeliveryJob();
    const credential = credentialFor(email, invitation.id);

    const customer = await createCustomerUser({
      organisationId: id,
      email,
      person: true,
    });
    await grantCustomerOrganisationMembership(id, customer.personId as string);
    const accept = () => {
      mockAuthenticatedSession(customer.user, { portal: "customer" });
      return w.app.request(
        `http://${PORTAL_HOST}/api/portal/invitations/${invitation.id}/accept`,
        {
          method: "POST",
          headers: { host: PORTAL_HOST, "content-type": "application/json" },
          body: JSON.stringify({ credential }),
        },
      );
    };
    // Verified behaviour. The accept service checks only that the organisation is active,
    // non-internal and not deleted, but the portal route needs an admitted customer session and
    // resolve-identity refuses a customer of a portal-off organisation. So while the portal is
    // off the portal accept route answers 401 and nobody signs in.
    expect((await accept()).status).toBe(401);
    expect(
      await resolveIdentity({
        userId: customer.user.id,
        credential: "session",
      }),
    ).toBeNull();

    // An admin enables portal access (an admin-only field) and assigns a catalogue type.
    const profile = (await w.managed(w.manager)).find((r) => r.id === id) as {
      profileEtag: string;
    };
    const enable = await w.call(w.admin, `/api/instance/organisations/${id}`, {
      method: "PATCH",
      body: {
        name: row?.name,
        key: row?.key,
        emailDomains: [],
        portalAccess: true,
        defaultCustomerVisibility: row?.defaultCustomerVisibility,
        quota: await quotaOf(id),
        projectDefaults: [],
        expectedProfileEtag: profile.profileEtag,
      },
    });
    expect(enable.status, await enable.clone().text()).toBe(200);
    await assignCatalogue(w.workspaceId, id);
    const accepted = await accept();
    expect(accepted.status, await accepted.clone().text()).toBe(200);
    const identity = await resolveIdentity({
      userId: customer.user.id,
      credential: "session",
    });
    expect(identity?.side).toBe("customer");
  });
});

async function quotaOf(organisationId: string) {
  const [quota] = await db
    .select()
    .from(schema.organisationQuotaTable)
    .where(eq(schema.organisationQuotaTable.organisationId, organisationId));
  if (!quota) throw new Error("quota missing");
  return {
    maxProjects: quota.maxProjects,
    maxWorkItems: quota.maxWorkItems,
    maxStorageBytes: quota.maxStorageBytes,
    maxPortalUsers: quota.maxPortalUsers,
    maxApiRequestsPerMinute: quota.maxApiRequestsPerMinute,
    maxWebhooks: quota.maxWebhooks,
  };
}
