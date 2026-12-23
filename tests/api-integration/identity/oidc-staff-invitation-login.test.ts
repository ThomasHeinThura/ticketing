import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import * as auditWriter from "../../../apps/api/src/audit/audit-writer";
import { refreshStaffRegistration } from "../../../apps/api/src/auth/staff-registration";
import db, { schema } from "../../../apps/api/src/database";
import * as auditSavepoint from "../../../apps/api/src/events/audit-savepoint";
import { encryptIdentityClientSecret } from "../../../apps/api/src/identity/client-secret";
import { validateEntraIdToken } from "../../../apps/api/src/identity/oidc-token";
import { createApp } from "../../../apps/api/src/index";
import * as auditFailureNotifier from "../../../apps/api/src/instance/observability/audit-failure-notifier";
import * as invitationRepo from "../../../apps/api/src/invitation/repository";
import {
  seedCanonicalWorkspaceRoles,
  seedDefaultWorkspaceRoles,
} from "../../../apps/api/src/utils/seed-default-workspace-roles";
import { ensureInternalOrganisation } from "../../../apps/api/src/utils/seed-internal-organisation";
import inviteWorkspaceMember from "../../../apps/api/src/workspace/controllers/invite-workspace-member";
import { resetTestDatabase } from "../helpers/database";

vi.mock("../../../apps/api/src/identity/oidc-provider", async (original) => {
  const actual =
    await original<
      typeof import("../../../apps/api/src/identity/oidc-provider")
    >();
  return {
    ...actual,
    loadEntraDiscovery: vi.fn(async (tenantId: string) => ({
      issuer: `https://login.microsoftonline.com/${tenantId}/v2.0`,
      authorizationEndpoint:
        "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
      tokenEndpoint:
        "https://login.microsoftonline.com/common/oauth2/v2.0/token",
      jwksUri: "https://login.microsoftonline.com/common/discovery/v2.0/keys",
    })),
    exchangeEntraCode: vi.fn(async () => ({ idToken: "opaque-test-id-token" })),
    loadEntraJwks: vi.fn(async () => ({ keys: [] })),
  };
});

vi.mock("../../../apps/api/src/identity/oidc-token", async (original) => {
  const actual =
    await original<
      typeof import("../../../apps/api/src/identity/oidc-token")
    >();
  return {
    ...actual,
    validateEntraIdToken: vi.fn(
      (
        _token: string,
        _jwks: unknown,
        expectation: { issuer: string; tenantId: string },
      ) => ({
        ok: true as const,
        claims: {
          iss: expectation.issuer,
          tid: expectation.tenantId,
          oid: "invite-login-subject",
          email: "invited-staff@example.test",
          name: "Invited Staff",
          acct: 0,
          roles: ["TaskDesk.User"],
        },
      }),
    ),
  };
});

const ENCRYPTION_KEY = "e5".repeat(32);
const TENANT_ID = "12345678-1234-4234-8234-123456789012";
const ISSUER = `https://login.microsoftonline.com/${TENANT_ID}/v2.0`;
const SUBJECT = "invite-login-subject";
const WORKSPACE_ID = "invite-login-workspace";
const INVITER_USER_ID = "invite-login-admin";
const INVITEE_EMAIL = "invited-staff@example.test";

function mockClaims(overrides: Record<string, unknown> = {}) {
  vi.mocked(validateEntraIdToken).mockImplementation(
    (_token, _jwks, expectation) => ({
      ok: true,
      claims: {
        iss: expectation.issuer,
        tid: expectation.tenantId,
        oid: SUBJECT,
        email: INVITEE_EMAIL,
        name: "Invited Staff",
        acct: 0,
        roles: ["TaskDesk.User"],
        ...overrides,
      },
    }),
  );
}

beforeEach(async () => {
  vi.clearAllMocks();
  mockClaims();
  await resetTestDatabase();
  await db.insert(schema.instanceSettingTable).values({
    id: "singleton",
    setupCompletedAt: new Date(),
    staffSelfRegistrationEnabled: false,
  });
  await refreshStaffRegistration();
  process.env.TASKDESK_ENCRYPTION_KEY = ENCRYPTION_KEY;
  delete process.env.TASKDESK_ENCRYPTION_KEY_PREVIOUS;
});

async function seedConnectionAndWorkspace(connectionId: string) {
  const internal = await ensureInternalOrganisation();
  await db.insert(schema.workspaceTable).values({
    id: WORKSPACE_ID,
    organisationId: internal.id,
    name: "Invite Workspace",
    slug: "invite-login-workspace",
    createdAt: new Date(),
  });
  await seedDefaultWorkspaceRoles();
  await seedCanonicalWorkspaceRoles();

  await db.insert(schema.userTable).values({
    id: INVITER_USER_ID,
    name: "Workspace Owner",
    email: "owner@example.test",
  });
  const [inviterPerson] = await db
    .insert(schema.personTable)
    .values({
      userId: INVITER_USER_ID,
      organisationId: internal.id,
      side: "staff",
    })
    .returning();
  if (!inviterPerson) throw new Error("inviter person missing");
  await db.insert(schema.workspaceUserTable).values({
    workspaceId: WORKSPACE_ID,
    userId: INVITER_USER_ID,
    role: "owner",
    joinedAt: new Date(),
  });

  await db.insert(schema.identityConnectionTable).values({
    id: connectionId,
    providerType: "entra",
    portalScope: "agent",
    organisationId: null,
    defaultWorkspaceId: null,
    displayName: "Entra Login Only",
    issuer: ISSUER,
    tenantId: TENANT_ID,
    clientId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    clientSecret: encryptIdentityClientSecret(connectionId, "stored-secret"),
    redirectUri: `http://localhost:1337/api/auth/identity/${connectionId}/callback`,
    scopes: ["openid", "profile", "email"],
    claimMapping: { version: 1, displayName: "name" },
    domainBindings: [],
    jitPolicy: {
      enabled: false,
      default_role_id: null,
      required_entra_app_role: "TaskDesk.User",
    },
    maxRoleRank: 0,
    enabled: true,
    createdBy: inviterPerson.id,
    updatedBy: inviterPerson.id,
  });

  return { internal, inviterPerson };
}

async function signIn(connectionId: string, invitationId?: string) {
  const app = createApp().app;
  const query = invitationId
    ? `?invitationId=${encodeURIComponent(invitationId)}`
    : "";
  const start = await app.request(
    `/api/auth/identity/${connectionId}/start${query}`,
    { method: "GET", redirect: "manual" },
  );
  expect(start.status).toBe(302);
  const location = start.headers.get("location");
  const stateCookie = start.headers
    .get("set-cookie")
    ?.match(/(?:^|;\s*)tdk_oidc_state=([^;]+)/u)?.[1];
  const state = new URL(location ?? "").searchParams.get("state");
  expect(state).toBeTruthy();
  expect(stateCookie).toBeTruthy();
  return app.request(
    `/api/auth/identity/${connectionId}/callback?code=single-use-test-code&state=${encodeURIComponent(state ?? "")}`,
    {
      method: "GET",
      headers: { cookie: `tdk_oidc_state=${stateCookie}` },
      redirect: "manual",
    },
  );
}

describe("OIDC staff first-time login via pending workspace invitation (JIT off)", () => {
  it("admits an invited staff user, consumes the invitation, applies the invited role, and keeps it on repeat login", async () => {
    const connectionId = "staff-invite-accept";
    await seedConnectionAndWorkspace(connectionId);
    const [invitation] = await db
      .insert(schema.invitationTable)
      .values({
        workspaceId: WORKSPACE_ID,
        inviterId: INVITER_USER_ID,
        email: INVITEE_EMAIL,
        role: "admin",
        scope: "staff",
        status: "pending",
        expiresAt: new Date(Date.now() + 86_400_000),
      })
      .returning();

    const first = await signIn(connectionId);
    expect(first.status).toBe(302);
    expect(first.headers.get("location")).toBe("/agent");

    const [identity] = await db
      .select()
      .from(schema.externalIdentityTable)
      .where(
        eq(schema.externalIdentityTable.identityConnectionId, connectionId),
      );
    expect(identity).toMatchObject({
      issuer: ISSUER,
      subject: SUBJECT,
      provisionedVia: "invite",
      active: true,
    });

    const firstSessions = await db
      .select({
        activeOrganizationId: schema.sessionTable.activeOrganizationId,
      })
      .from(schema.sessionTable)
      .where(eq(schema.sessionTable.userId, identity?.userId ?? ""));
    expect(firstSessions).toHaveLength(1);
    expect(firstSessions[0]?.activeOrganizationId).toBe(WORKSPACE_ID);

    const [acceptedInvitation] = await db
      .select()
      .from(schema.invitationTable)
      .where(eq(schema.invitationTable.id, invitation?.id ?? ""));
    expect(acceptedInvitation?.status).toBe("accepted");

    const [member] = await db
      .select()
      .from(schema.workspaceUserTable)
      .where(
        and(
          eq(schema.workspaceUserTable.workspaceId, WORKSPACE_ID),
          eq(schema.workspaceUserTable.userId, identity?.userId ?? ""),
        ),
      );
    expect(member?.role).toBe("admin");

    const [directGrant] = await db
      .select()
      .from(schema.membershipGrantTable)
      .where(
        and(
          eq(schema.membershipGrantTable.personId, identity?.personId ?? ""),
          eq(schema.membershipGrantTable.sourceKind, "direct"),
        ),
      );
    expect(directGrant).toMatchObject({
      scope: "workspace",
      scopeId: WORKSPACE_ID,
      seesAll: true,
      revokedAt: null,
    });

    const redeemedAudits = await db
      .select()
      .from(schema.auditLogTable)
      .where(eq(schema.auditLogTable.action, "invitation.redeemed"));
    expect(redeemedAudits).toHaveLength(1);
    expect(redeemedAudits[0]).toMatchObject({
      entityId: invitation?.id,
      workspaceId: WORKSPACE_ID,
      actorId: identity?.userId,
    });

    // Finding 4: unbound provisioning events stay instance-scoped (never routed to workspace webhooks).
    const outboxEvents = await db
      .select({ payload: schema.outboxTable.payload })
      .from(schema.outboxTable)
      .where(eq(schema.outboxTable.kind, "identity.provisioned"));
    expect(outboxEvents).toHaveLength(1);
    expect(outboxEvents[0]?.payload).toMatchObject({
      kind: "identity.provisioned",
      scope: {},
    });

    // Repeat sign-in succeeds and preserves the TaskDesk-assigned role.
    const second = await signIn(connectionId);
    expect(second.status).toBe(302);
    expect(second.headers.get("location")).toBe("/agent");
    const repeatSessions = await db
      .select({
        activeOrganizationId: schema.sessionTable.activeOrganizationId,
      })
      .from(schema.sessionTable)
      .where(eq(schema.sessionTable.userId, identity?.userId ?? ""));
    expect(repeatSessions).toHaveLength(2);
    expect(
      repeatSessions.every(
        (session) => session.activeOrganizationId === WORKSPACE_ID,
      ),
    ).toBe(true);
    const [memberAfter] = await db
      .select()
      .from(schema.workspaceUserTable)
      .where(
        and(
          eq(schema.workspaceUserTable.workspaceId, WORKSPACE_ID),
          eq(schema.workspaceUserTable.userId, identity?.userId ?? ""),
        ),
      );
    expect(memberAfter?.role).toBe("admin");
  });

  it("refuses uninvited, expired, or lost-authority invitations when JIT is off", async () => {
    const connectionId = "staff-invite-refuse";
    await seedConnectionAndWorkspace(connectionId);

    // 1. No invitation at all.
    const uninvited = await signIn(connectionId);
    expect(uninvited.headers.get("location")).toContain(
      "/auth/sign-in?identity_error=sign_in_failed",
    );

    // 2. Expired invitation.
    const [expired] = await db
      .insert(schema.invitationTable)
      .values({
        workspaceId: WORKSPACE_ID,
        inviterId: INVITER_USER_ID,
        email: INVITEE_EMAIL,
        role: "member",
        scope: "staff",
        status: "pending",
        expiresAt: new Date(Date.now() - 60_000),
      })
      .returning();
    const expiredResp = await signIn(connectionId);
    expect(expiredResp.headers.get("location")).toContain(
      "/auth/sign-in?identity_error=sign_in_failed",
    );
    await db
      .delete(schema.invitationTable)
      .where(eq(schema.invitationTable.id, expired?.id ?? ""));

    // 3. Inviter lost workspace authority (demoted to viewer, cannot grant admin).
    await db
      .update(schema.workspaceUserTable)
      .set({ role: "viewer" })
      .where(
        and(
          eq(schema.workspaceUserTable.workspaceId, WORKSPACE_ID),
          eq(schema.workspaceUserTable.userId, INVITER_USER_ID),
        ),
      );
    await db.insert(schema.invitationTable).values({
      workspaceId: WORKSPACE_ID,
      inviterId: INVITER_USER_ID,
      email: INVITEE_EMAIL,
      role: "admin",
      scope: "staff",
      status: "pending",
      expiresAt: new Date(Date.now() + 86_400_000),
    });
    const lostAuthorityResp = await signIn(connectionId);
    expect(lostAuthorityResp.headers.get("location")).toContain(
      "/auth/sign-in?identity_error=sign_in_failed",
    );
    expect(
      await db
        .select()
        .from(schema.userTable)
        .where(eq(schema.userTable.email, INVITEE_EMAIL)),
    ).toHaveLength(0);
  });

  it("preserves IP-18 no-auto-link when a local user already owns the invited email", async () => {
    const connectionId = "staff-invite-no-autolink";
    await seedConnectionAndWorkspace(connectionId);
    await db.insert(schema.userTable).values({
      id: "existing-local-user",
      name: "Existing Local",
      email: INVITEE_EMAIL,
    });
    const [invitation] = await db
      .insert(schema.invitationTable)
      .values({
        workspaceId: WORKSPACE_ID,
        inviterId: INVITER_USER_ID,
        email: INVITEE_EMAIL,
        role: "member",
        scope: "staff",
        status: "pending",
        expiresAt: new Date(Date.now() + 86_400_000),
      })
      .returning();

    const response = await signIn(connectionId);
    expect(response.headers.get("location")).toContain(
      "/auth/sign-in?identity_error=sign_in_failed",
    );
    const [stillPending] = await db
      .select()
      .from(schema.invitationTable)
      .where(eq(schema.invitationTable.id, invitation?.id ?? ""));
    expect(stillPending?.status).toBe("pending");
    expect(
      await db
        .select()
        .from(schema.externalIdentityTable)
        .where(
          eq(schema.externalIdentityTable.identityConnectionId, connectionId),
        ),
    ).toHaveLength(0);
  });

  it("preserves IP-27 Entra admission (guest or missing app role is refused even with a pending invitation)", async () => {
    const connectionId = "staff-invite-ip27";
    await seedConnectionAndWorkspace(connectionId);
    await db.insert(schema.invitationTable).values({
      workspaceId: WORKSPACE_ID,
      inviterId: INVITER_USER_ID,
      email: INVITEE_EMAIL,
      role: "member",
      scope: "staff",
      status: "pending",
      expiresAt: new Date(Date.now() + 86_400_000),
    });

    mockClaims({ acct: 1 });
    const guestResp = await signIn(connectionId);
    expect(guestResp.headers.get("location")).toContain(
      "/auth/sign-in?identity_error=sign_in_failed",
    );

    mockClaims({ acct: 0, roles: [] });
    const missingRoleResp = await signIn(connectionId);
    expect(missingRoleResp.headers.get("location")).toContain(
      "/auth/sign-in?identity_error=sign_in_failed",
    );
    expect(
      await db
        .select()
        .from(schema.userTable)
        .where(eq(schema.userTable.email, INVITEE_EMAIL)),
    ).toHaveLength(0);
  });

  it("honors explicit invitationId on /start and refuses a mismatched one", async () => {
    const connectionId = "staff-invite-explicit-id";
    await seedConnectionAndWorkspace(connectionId);
    const [invitation] = await db
      .insert(schema.invitationTable)
      .values({
        workspaceId: WORKSPACE_ID,
        inviterId: INVITER_USER_ID,
        email: INVITEE_EMAIL,
        role: "member",
        scope: "staff",
        status: "pending",
        expiresAt: new Date(Date.now() + 86_400_000),
      })
      .returning();

    const mismatched = await signIn(connectionId, "wrong-invitation-id");
    expect(mismatched.headers.get("location")).toContain(
      "/auth/sign-in?identity_error=sign_in_failed",
    );

    const matched = await signIn(connectionId, invitation?.id);
    expect(matched.status).toBe(302);
    expect(matched.headers.get("location")).toBe("/agent");
    const [accepted] = await db
      .select()
      .from(schema.invitationTable)
      .where(eq(schema.invitationTable.id, invitation?.id ?? ""));
    expect(accepted?.status).toBe("accepted");
  });

  it("redirects existing Entra staff signing in with invitationId to /invitation/accept/:id", async () => {
    const connectionId = "staff-invite-existing-user";
    await seedConnectionAndWorkspace(connectionId);
    await db.insert(schema.invitationTable).values({
      workspaceId: WORKSPACE_ID,
      inviterId: INVITER_USER_ID,
      email: INVITEE_EMAIL,
      role: "member",
      scope: "staff",
      status: "pending",
      expiresAt: new Date(Date.now() + 86_400_000),
    });

    const firstSignIn = await signIn(connectionId);
    expect(firstSignIn.status).toBe(302);
    expect(firstSignIn.headers.get("location")).toBe("/agent");

    const internal = await ensureInternalOrganisation();
    await db.insert(schema.workspaceTable).values({
      id: "ws-invite-second",
      organisationId: internal.id,
      name: "Second Workspace",
      slug: "second-invite-workspace",
      createdAt: new Date(),
    });
    const [secondInvite] = await db
      .insert(schema.invitationTable)
      .values({
        workspaceId: "ws-invite-second",
        inviterId: INVITER_USER_ID,
        email: INVITEE_EMAIL,
        role: "member",
        scope: "staff",
        status: "pending",
        expiresAt: new Date(Date.now() + 86_400_000),
      })
      .returning();

    const secondSignIn = await signIn(connectionId, secondInvite?.id);
    expect(secondSignIn.status).toBe(302);
    expect(secondSignIn.headers.get("location")).toBe(
      `/invitation/accept/${encodeURIComponent(secondInvite?.id ?? "")}`,
    );

    await db
      .update(schema.userTable)
      .set({ twoFactorEnabled: true })
      .where(eq(schema.userTable.email, INVITEE_EMAIL));

    const mfaSignIn = await signIn(connectionId, secondInvite?.id);
    expect(mfaSignIn.status).toBe(302);
    expect(mfaSignIn.headers.get("location")).toBe(
      `/auth/two-factor?redirect=${encodeURIComponent(`/invitation/accept/${encodeURIComponent(secondInvite?.id ?? "")}`)}`,
    );
  });

  it("admits login-only Entra (required_entra_app_role: null, no roles claim) for an invited user while still refusing guests", async () => {
    const connectionId = "staff-invite-no-app-role";
    await seedConnectionAndWorkspace(connectionId);
    await db
      .update(schema.identityConnectionTable)
      .set({
        jitPolicy: {
          enabled: false,
          default_role_id: null,
          required_entra_app_role: null,
        },
      })
      .where(eq(schema.identityConnectionTable.id, connectionId));
    const [invitation] = await db
      .insert(schema.invitationTable)
      .values({
        workspaceId: WORKSPACE_ID,
        inviterId: INVITER_USER_ID,
        email: INVITEE_EMAIL,
        role: "member",
        scope: "staff",
        status: "pending",
        expiresAt: new Date(Date.now() + 86_400_000),
      })
      .returning();

    mockClaims({ acct: 1, roles: undefined });
    const guestResp = await signIn(connectionId);
    expect(guestResp.headers.get("location")).toContain(
      "/auth/sign-in?identity_error=sign_in_failed",
    );

    mockClaims({ acct: 0, roles: undefined });
    const admitted = await signIn(connectionId);
    expect(admitted.status).toBe(302);
    expect(admitted.headers.get("location")).toBe("/agent");

    const [accepted] = await db
      .select()
      .from(schema.invitationTable)
      .where(eq(schema.invitationTable.id, invitation?.id ?? ""));
    expect(accepted?.status).toBe("accepted");
  });

  it("retries when the pending-invitation workspace set expands after pre-lock and refuses stale-role acceptance", async () => {
    const connectionId = "staff-invite-closure-retry";
    const { internal } = await seedConnectionAndWorkspace(connectionId);
    const secondWorkspaceId = "invite-login-workspace-2";
    await db.insert(schema.workspaceTable).values({
      id: secondWorkspaceId,
      organisationId: internal.id,
      name: "Second Invite Workspace",
      slug: "invite-login-workspace-2",
      createdAt: new Date(),
    });
    await seedDefaultWorkspaceRoles();
    await seedCanonicalWorkspaceRoles();
    await db.insert(schema.workspaceUserTable).values({
      workspaceId: secondWorkspaceId,
      userId: INVITER_USER_ID,
      role: "owner",
      joinedAt: new Date(),
    });

    const [invA] = await db
      .insert(schema.invitationTable)
      .values({
        workspaceId: WORKSPACE_ID,
        inviterId: INVITER_USER_ID,
        email: INVITEE_EMAIL,
        role: "member",
        scope: "staff",
        status: "pending",
        expiresAt: new Date(Date.now() + 86_400_000),
      })
      .returning();
    const [invB] = await db
      .insert(schema.invitationTable)
      .values({
        workspaceId: secondWorkspaceId,
        inviterId: INVITER_USER_ID,
        email: INVITEE_EMAIL,
        role: "member",
        scope: "staff",
        status: "pending",
        expiresAt: new Date(Date.now() + 86_400_000),
      })
      .returning();

    // Simulate workspace B committing after the first pre-lock read and before the post-lock read.
    const realList = invitationRepo.listPendingStaffInvitationsForEmail;
    let calls = 0;
    const listSpy = vi
      .spyOn(invitationRepo, "listPendingStaffInvitationsForEmail")
      .mockImplementation(async (executor, email, now) => {
        calls += 1;
        const rows = await realList(executor, email, now);
        if (calls === 1) {
          return rows.filter((row) => row.workspaceId === WORKSPACE_ID);
        }
        return rows;
      });

    const resp = await signIn(connectionId);
    expect(resp.status).toBe(302);
    expect(resp.headers.get("location")).toBe("/agent");
    expect(calls).toBeGreaterThanOrEqual(4);
    listSpy.mockRestore();

    const [acceptedA] = await db
      .select()
      .from(schema.invitationTable)
      .where(eq(schema.invitationTable.id, invA?.id ?? ""));
    const [acceptedB] = await db
      .select()
      .from(schema.invitationTable)
      .where(eq(schema.invitationTable.id, invB?.id ?? ""));
    expect(acceptedA?.status).toBe("accepted");
    expect(acceptedB?.status).toBe("accepted");

    // Defense-in-depth: markStaffInvitationAcceptedByEmail refuses if the role changed concurrently.
    const [invStale] = await db
      .insert(schema.invitationTable)
      .values({
        workspaceId: WORKSPACE_ID,
        inviterId: INVITER_USER_ID,
        email: "stale-role@example.test",
        role: "member",
        scope: "staff",
        status: "pending",
        expiresAt: new Date(Date.now() + 86_400_000),
      })
      .returning();
    const staleAttempt =
      await invitationRepo.markStaffInvitationAcceptedByEmail(
        db,
        invStale?.id ?? "",
        "stale-role@example.test",
        { role: "admin", inviterId: INVITER_USER_ID },
        new Date(),
      );
    expect(staleAttempt).toBeUndefined();
  });

  it("avoids deadlocks when running concurrently with native inviteWorkspaceMember on a shared defaultWorkspaceId", async () => {
    const connectionId = "staff-invite-concurrent-lock";
    await seedConnectionAndWorkspace(connectionId);
    await db
      .update(schema.identityConnectionTable)
      .set({ defaultWorkspaceId: WORKSPACE_ID })
      .where(eq(schema.identityConnectionTable.id, connectionId));

    await db.insert(schema.invitationTable).values({
      workspaceId: WORKSPACE_ID,
      inviterId: INVITER_USER_ID,
      email: INVITEE_EMAIL,
      role: "member",
      scope: "staff",
      status: "pending",
      expiresAt: new Date(Date.now() + 86_400_000),
    });

    const [oidcResp, nativeInvite] = await Promise.all([
      signIn(connectionId),
      inviteWorkspaceMember({
        workspaceId: WORKSPACE_ID,
        email: "other-invitee@example.test",
        role: "member",
        inviterId: INVITER_USER_ID,
        actorType: "person",
        apiKeyId: null,
        traceId: "invitation-concurrency-test",
      }),
    ]);

    expect(oidcResp.status).toBe(302);
    expect(oidcResp.headers.get("location")).toBe("/agent");
    expect(nativeInvite.email).toBe("other-invitee@example.test");
  });

  it("preserves onboarding and notifies instance admins when invitation.redeemed audit fails (AU-14)", async () => {
    const connectionId = "staff-invite-au14";
    await seedConnectionAndWorkspace(connectionId);
    const [invitation] = await db
      .insert(schema.invitationTable)
      .values({
        workspaceId: WORKSPACE_ID,
        inviterId: INVITER_USER_ID,
        email: INVITEE_EMAIL,
        role: "member",
        scope: "staff",
        status: "pending",
        expiresAt: new Date(Date.now() + 86_400_000),
      })
      .returning();

    const savepointSpy = vi
      .spyOn(auditSavepoint, "appendAuditSavepoint")
      .mockResolvedValue(true);
    const notifySpy = vi
      .spyOn(auditFailureNotifier, "notifyCurrentInstanceAdminsOfAuditFailure")
      .mockResolvedValue(undefined);

    const resp = await signIn(connectionId);
    expect(resp.status).toBe(302);
    expect(resp.headers.get("location")).toBe("/agent");
    expect(savepointSpy).toHaveBeenCalledTimes(1);
    expect(notifySpy).toHaveBeenCalledWith("mutation");

    const [accepted] = await db
      .select()
      .from(schema.invitationTable)
      .where(eq(schema.invitationTable.id, invitation?.id ?? ""));
    expect(accepted?.status).toBe("accepted");
    savepointSpy.mockRestore();
    notifySpy.mockRestore();
  });

  it("preserves admin onboarding, sees_all reach, and notifies instance admins when reach audit fails (AU-14)", async () => {
    const connectionId = "staff-invite-admin-au14";
    await seedConnectionAndWorkspace(connectionId);
    const [invitation] = await db
      .insert(schema.invitationTable)
      .values({
        workspaceId: WORKSPACE_ID,
        inviterId: INVITER_USER_ID,
        email: INVITEE_EMAIL,
        role: "admin",
        scope: "staff",
        status: "pending",
        expiresAt: new Date(Date.now() + 86_400_000),
      })
      .returning();

    const realAppendAuditLog = auditWriter.appendAuditLog;
    const appendSpy = vi
      .spyOn(auditWriter, "appendAuditLog")
      .mockImplementation(async (tx, input) => {
        if (input.action === "membership.sees_all_granted") {
          throw new Error("simulated reach audit outage");
        }
        return realAppendAuditLog(tx, input);
      });
    const notifySpy = vi
      .spyOn(auditFailureNotifier, "notifyCurrentInstanceAdminsOfAuditFailure")
      .mockResolvedValue(undefined);

    try {
      const resp = await signIn(connectionId);
      expect(resp.status).toBe(302);
      expect(resp.headers.get("location")).toBe("/agent");
      expect(notifySpy).toHaveBeenCalledWith("mutation");

      const [accepted] = await db
        .select()
        .from(schema.invitationTable)
        .where(eq(schema.invitationTable.id, invitation?.id ?? ""));
      expect(accepted?.status).toBe("accepted");

      const [user] = await db
        .select()
        .from(schema.userTable)
        .where(eq(schema.userTable.email, INVITEE_EMAIL));
      expect(user).toBeDefined();

      const [member] = await db
        .select()
        .from(schema.workspaceUserTable)
        .where(
          and(
            eq(schema.workspaceUserTable.workspaceId, WORKSPACE_ID),
            eq(schema.workspaceUserTable.userId, user?.id ?? ""),
          ),
        );
      expect(member?.role).toBe("admin");

      const [person] = await db
        .select()
        .from(schema.personTable)
        .where(eq(schema.personTable.userId, user?.id ?? ""));
      expect(person).toBeDefined();

      const [membership] = await db
        .select()
        .from(schema.membershipTable)
        .where(
          and(
            eq(schema.membershipTable.personId, person?.id ?? ""),
            eq(schema.membershipTable.scope, "workspace"),
            eq(schema.membershipTable.scopeId, WORKSPACE_ID),
          ),
        );
      expect(membership?.seesAll).toBe(true);

      const redeemedAudits = await db
        .select({ action: schema.auditLogTable.action })
        .from(schema.auditLogTable)
        .where(
          and(
            eq(schema.auditLogTable.entityType, "invitation"),
            eq(schema.auditLogTable.entityId, invitation?.id ?? ""),
            eq(schema.auditLogTable.action, "invitation.redeemed"),
          ),
        );
      expect(redeemedAudits).toHaveLength(1);
    } finally {
      appendSpy.mockRestore();
      notifySpy.mockRestore();
    }
  });
});
