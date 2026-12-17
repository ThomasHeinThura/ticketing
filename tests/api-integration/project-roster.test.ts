/**
 * P1 PR-2..PR-4 project roster API (WRITTEN, NOT RUN by its author -- the coordinator runs DB
 * integration tests):
 *   GET/POST /api/projects/{id}/members, PATCH/DELETE /api/projects/{id}/members/{personId},
 *   GET /api/projects/{id}/members/candidates, GET /api/projects/{id}/ownership/preview.
 *
 * The write path reuses the direct `membership_grant` model of the project-creator lead and
 * `projectMembershipKeys`; inherited rows are computed at read time and never written.
 */
import { randomUUID } from "node:crypto";
import { BUILT_IN_ROLES } from "@taskdesk/permissions";
import { and, eq, isNull } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { setProjectParent } from "../../apps/api/src/project/hierarchy.repository";
import { resolveAssigneeEligibility } from "../../apps/api/src/work-item/assignee-eligibility";
import { mockAuthenticatedSession } from "./helpers/auth";
import { createCustomerPrincipal } from "./helpers/customer-principal";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
  grantProjectRole,
  prepareAuthenticatedApiFixture,
  requireRow,
} from "./helpers/fixtures";
import { mockSessionsByHeader } from "./helpers/intake-http";
import {
  backendPid,
  openPostgresClient,
  settlePromise,
  waitForBackendBlockedBy,
} from "./helpers/postgres-lock-wait";
import { projectKey } from "./helpers/project-key";
import { addMember, json } from "./helpers/reach-world";

type RosterEntry = {
  personId: string;
  roleKey: string;
  source: "direct" | "inherited";
  inheritedFrom: { projectId: string; projectName: string } | null;
  overridesInherited: { roleKey: string } | null;
  removable: boolean;
};

/**
 * A workspace admin has no project reach on its own (reach is a project membership or a
 * workspace sees_all grant), so the acting admin is made a project lead on each project. The
 * fixture role is bumped to the built-in lead rank (50): the roster refuses to grant a role
 * above the caller's own rank, and `project-member` is rank 40.
 */
async function makeLead(userId: string, projectId: string) {
  // P4R1-M1: a grant needs every capability of the role being given, so the acting lead holds
  // the full built-in lead set (what `project-lead` carries).
  const role = await grantProjectRole(
    userId,
    projectId,
    BUILT_IN_ROLES.lead.capabilities,
  );
  await db
    .update(schema.roleTable)
    .set({ rank: 50 })
    .where(eq(schema.roleTable.id, role.id));
}

async function world() {
  const admin = await createWorkspaceMember({ role: "admin" });
  const workspaceId = admin.workspace.id;
  const make = async () =>
    (await createProjectFixture({ workspaceId, slug: projectKey() })).project;
  const parent = await make();
  const child = await make();
  const other = await make();
  await setProjectParent(db, child.id, parent.id);
  for (const project of [parent, child, other]) {
    await makeLead(admin.user.id, project.id);
  }
  const { app } = createApp();
  mockAuthenticatedSession(admin.user);
  return { admin, workspaceId, parent, child, other, app };
}

async function roster(
  app: ReturnType<typeof createApp>["app"],
  projectId: string,
) {
  const response = await json(app, "GET", `/api/projects/${projectId}/members`);
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as {
    members: RosterEntry[];
    roles: Array<{ roleKey: string }>;
    callerRank: number;
  };
}

describe("API integration: project roster (PR-2..PR-4)", () => {
  beforeEach(async () => resetTestDatabase());

  // UNRUN (DB integration): the roster carries the caller's rank for the role Select filter.
  it("returns the caller's project rank (the write ceiling) on the roster", async () => {
    const w = await world();
    const { callerRank, roles } = await roster(w.app, w.parent.id);
    expect(callerRank).toBeGreaterThan(0);
    expect(Number.isInteger(callerRank)).toBe(true);
    expect(roles.length).toBeGreaterThan(0);
  });

  it("adds a workspace person with a project role; they become assignable (AS-5) and audited", async () => {
    const w = await world();
    const person = await addMember(w.workspaceId, "member");

    const response = await json(
      w.app,
      "POST",
      `/api/projects/${w.parent.id}/members`,
      { personId: person.personId, roleKey: "project-member" },
    );
    expect(response.status, await response.clone().text()).toBe(200);

    const { members } = await roster(w.app, w.parent.id);
    expect(members.find((m) => m.personId === person.personId)).toMatchObject({
      roleKey: "project-member",
      source: "direct",
      removable: true,
    });
    expect(
      (await resolveAssigneeEligibility(db, w.parent.id, person.personId))
        .eligible,
    ).toBe(true);
    const grant = await db
      .select()
      .from(schema.membershipGrantTable)
      .where(
        and(
          eq(schema.membershipGrantTable.personId, person.personId),
          eq(schema.membershipGrantTable.scopeId, w.parent.id),
          isNull(schema.membershipGrantTable.revokedAt),
        ),
      );
    expect(grant).toHaveLength(1);
    expect(grant[0]).toMatchObject({
      sourceKind: "direct",
      directOrigin: "admin",
    });
    const audit = await db
      .select()
      .from(schema.auditLogTable)
      .where(eq(schema.auditLogTable.entityId, person.personId));
    expect(audit.some((row) => row.action === "membership.changed")).toBe(true);

    // A second add is a conflict, not a silent role change.
    const again = await json(
      w.app,
      "POST",
      `/api/projects/${w.parent.id}/members`,
      { personId: person.personId, roleKey: "project-viewer" },
    );
    expect(again.status).toBe(409);
  });

  it("refuses someone who is not an active staff member of the workspace (422)", async () => {
    const w = await world();
    const stranger = await createWorkspaceMember({ role: "member" });
    const [strangerPerson] = await db
      .select({ id: schema.personTable.id })
      .from(schema.personTable)
      .where(eq(schema.personTable.userId, stranger.user.id));
    const response = await json(
      w.app,
      "POST",
      `/api/projects/${w.parent.id}/members`,
      { personId: strangerPerson?.id, roleKey: "project-member" },
    );
    expect(response.status).toBe(422);
    expect(await response.text()).toContain("person_not_eligible");
  });

  it("serializes concurrent suspension before roster admission and leaves no grant", async () => {
    const w = await world();
    const target = await addMember(w.workspaceId, "member");
    const instanceAdmin = requireRow(
      await db
        .insert(schema.userTable)
        .values({
          id: `instance-admin-${randomUUID()}`,
          email: `instance-admin-${randomUUID()}@example.test`,
          emailVerified: true,
          name: "Instance Admin",
          role: "admin",
        })
        .returning(),
      "instance admin",
    );
    await prepareAuthenticatedApiFixture(instanceAdmin.id);
    const targetSession = requireRow(
      await db
        .insert(schema.sessionTable)
        .values({
          id: `suspension-lock-${randomUUID()}`,
          token: `suspension-lock-${randomUUID()}`,
          userId: target.user.id,
          expiresAt: new Date(Date.now() + 60_000),
          portal: "agent",
        })
        .returning(),
      "target session",
    );
    mockSessionsByHeader([{ user: w.admin.user }, { user: instanceAdmin }]);
    const asUser = (
      user: typeof w.admin.user,
      path: string,
      init: { method?: string; body?: unknown } = {},
    ) =>
      w.app.request(path, {
        method: init.method ?? "GET",
        headers: {
          "content-type": "application/json",
          "x-test-user": user.id,
        },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      });
    const sessionClient = await openPostgresClient();
    const observer = await openPostgresClient();
    const sessionPid = await backendPid(sessionClient);
    let suspensionPromise:
      | Promise<
          | { status: "fulfilled"; value: Response }
          | { status: "rejected"; reason: unknown }
        >
      | undefined;
    let rosterPromise:
      | Promise<
          | { status: "fulfilled"; value: Response }
          | { status: "rejected"; reason: unknown }
        >
      | undefined;
    try {
      await sessionClient.query("BEGIN");
      await sessionClient.query(
        "SELECT id FROM session WHERE id = $1 FOR UPDATE",
        [targetSession.id],
      );
      suspensionPromise = settlePromise(
        asUser(instanceAdmin, `/api/instance/users/${target.user.id}/suspend`, {
          method: "POST",
          body: {},
        }),
      );
      const suspensionPid = await waitForBackendBlockedBy(observer, sessionPid);
      rosterPromise = settlePromise(
        asUser(w.admin.user, `/api/projects/${w.parent.id}/members`, {
          method: "POST",
          body: { personId: target.personId, roleKey: "project-member" },
        }),
      );
      await waitForBackendBlockedBy(observer, suspensionPid);

      await sessionClient.query("COMMIT");
      if (!suspensionPromise || !rosterPromise)
        throw new Error("suspension roster race did not start");
      const suspensionResult = await suspensionPromise;
      const rosterResult = await rosterPromise;
      if (suspensionResult.status === "rejected") {
        expect(String(suspensionResult.reason)).not.toContain("40P01");
        throw suspensionResult.reason;
      }
      if (rosterResult.status === "rejected") {
        expect(String(rosterResult.reason)).not.toContain("40P01");
        throw rosterResult.reason;
      }
      const suspensionText = await suspensionResult.value.text();
      const rosterText = await rosterResult.value.text();
      expect(suspensionText).not.toContain("40P01");
      expect(rosterText).not.toContain("40P01");
      expect(suspensionResult.value.status, suspensionText).toBe(200);
      expect(rosterResult.value.status, rosterText).toBe(422);
      expect(rosterText).toContain("person_not_eligible");
      expect(
        await db
          .select({ id: schema.membershipGrantTable.id })
          .from(schema.membershipGrantTable)
          .where(
            and(
              eq(schema.membershipGrantTable.personId, target.personId),
              eq(schema.membershipGrantTable.scope, "project"),
              eq(schema.membershipGrantTable.scopeId, w.parent.id),
            ),
          ),
      ).toEqual([]);
    } finally {
      await sessionClient.query("ROLLBACK").catch(() => {});
      if (suspensionPromise) await suspensionPromise.catch(() => {});
      if (rosterPromise) await rosterPromise.catch(() => {});
      await sessionClient.end();
      await observer.end();
    }
  }, 10_000);

  it("shows ancestor members as inherited rows naming the parent; removal on the child is 409 inherited_membership with the parent id (PR-4)", async () => {
    const w = await world();
    const person = await addMember(w.workspaceId, "member");
    await json(w.app, "POST", `/api/projects/${w.parent.id}/members`, {
      personId: person.personId,
      roleKey: "project-member",
    });

    const { members } = await roster(w.app, w.child.id);
    expect(members.find((m) => m.personId === person.personId)).toMatchObject({
      source: "inherited",
      removable: false,
      inheritedFrom: { projectId: w.parent.id },
    });

    const removal = await json(
      w.app,
      "DELETE",
      `/api/projects/${w.child.id}/members/${person.personId}`,
    );
    expect(removal.status).toBe(409);
    const text = await removal.text();
    expect(text).toContain("inherited_membership");
    expect(text).toContain(w.parent.id);
    // Removing at the parent works and takes the inherited row away from the child too.
    const atParent = await json(
      w.app,
      "DELETE",
      `/api/projects/${w.parent.id}/members/${person.personId}`,
    );
    expect(atParent.status, await atParent.clone().text()).toBe(200);
    expect(
      (await roster(w.app, w.child.id)).members.some(
        (m) => m.personId === person.personId,
      ),
    ).toBe(false);
  });

  it("a role change on an inherited member writes the explicit child override (PR-3); removing it restores the inherited role", async () => {
    const w = await world();
    const person = await addMember(w.workspaceId, "member");
    await json(w.app, "POST", `/api/projects/${w.parent.id}/members`, {
      personId: person.personId,
      roleKey: "project-viewer",
    });

    const patch = await json(
      w.app,
      "PATCH",
      `/api/projects/${w.child.id}/members/${person.personId}`,
      { roleKey: "project-member" },
    );
    expect(patch.status, await patch.clone().text()).toBe(200);
    const overridden = (await roster(w.app, w.child.id)).members.find(
      (m) => m.personId === person.personId,
    );
    expect(overridden).toMatchObject({
      source: "direct",
      roleKey: "project-member",
      inheritedFrom: { projectId: w.parent.id },
      overridesInherited: { roleKey: "project-viewer" },
    });
    // The parent row is untouched.
    expect(
      (await roster(w.app, w.parent.id)).members.find(
        (m) => m.personId === person.personId,
      )?.roleKey,
    ).toBe("project-viewer");

    const removeOverride = await json(
      w.app,
      "DELETE",
      `/api/projects/${w.child.id}/members/${person.personId}`,
    );
    expect(removeOverride.status, await removeOverride.clone().text()).toBe(
      200,
    );
    expect(
      (await roster(w.app, w.child.id)).members.find(
        (m) => m.personId === person.personId,
      ),
    ).toMatchObject({ source: "inherited", roleKey: "project-viewer" });
  });

  it("a caller cannot grant a role above their own rank (403), and an outsider gets 404", async () => {
    const w = await world();
    const caller = await addMember(w.workspaceId, "member");
    // Fixture role: rank 1, but it holds project:manage_members and project:read.
    await grantProjectRole(caller.user.id, w.parent.id, [
      "project:read",
      "project:manage_members",
    ]);
    const target = await addMember(w.workspaceId, "member");
    mockAuthenticatedSession(caller.user);
    const response = await json(
      w.app,
      "POST",
      `/api/projects/${w.parent.id}/members`,
      { personId: target.personId, roleKey: "project-lead" },
    );
    expect(response.status, await response.clone().text()).toBe(403);
    expect(await response.text()).toContain("role_exceeds_caller_authority");

    const outsider = await addMember(w.workspaceId, "member");
    mockAuthenticatedSession(outsider.user);
    expect(
      (await json(w.app, "GET", `/api/projects/${w.parent.id}/members`)).status,
    ).toBe(404);
  });

  it("lists the workspace people who can still be added", async () => {
    const w = await world();
    const person = await addMember(w.workspaceId, "member");
    const before = await json(
      w.app,
      "GET",
      `/api/projects/${w.parent.id}/members/candidates`,
    );
    expect(before.status).toBe(200);
    const candidates = (await before.json()) as Array<{ personId: string }>;
    expect(candidates.some((c) => c.personId === person.personId)).toBe(true);

    await json(w.app, "POST", `/api/projects/${w.parent.id}/members`, {
      personId: person.personId,
      roleKey: "project-member",
    });
    const after = (await (
      await json(
        w.app,
        "GET",
        `/api/projects/${w.parent.id}/members/candidates`,
      )
    ).json()) as Array<{ personId: string }>;
    expect(after.some((c) => c.personId === person.personId)).toBe(false);
  });

  it("previews who gains and loses access if the project is re-parented, writing nothing", async () => {
    const w = await world();
    const parentMember = await addMember(w.workspaceId, "member");
    const otherMember = await addMember(w.workspaceId, "member");
    await json(w.app, "POST", `/api/projects/${w.parent.id}/members`, {
      personId: parentMember.personId,
      roleKey: "project-member",
    });
    await json(w.app, "POST", `/api/projects/${w.other.id}/members`, {
      personId: otherMember.personId,
      roleKey: "project-member",
    });

    const response = await json(
      w.app,
      "GET",
      `/api/projects/${w.child.id}/ownership/preview?parentId=${w.other.id}`,
    );
    expect(response.status, await response.clone().text()).toBe(200);
    const preview = (await response.json()) as {
      refusal: string | null;
      gains: Array<{ personId: string; via: { projectId: string } }>;
      losses: Array<{ personId: string }>;
    };
    expect(preview.refusal).toBeNull();
    expect(preview.gains.map((g) => g.personId)).toContain(
      otherMember.personId,
    );
    expect(preview.losses.map((l) => l.personId)).toContain(
      parentMember.personId,
    );

    const [still] = await db
      .select({ parentId: schema.projectTable.parentId })
      .from(schema.projectTable)
      .where(eq(schema.projectTable.id, w.child.id));
    expect(still?.parentId).toBe(w.parent.id);
  });
});

describe("API integration: roster grants need the capabilities too (P4R1-M1)", () => {
  beforeEach(async () => resetTestDatabase());

  /** A project manager who may manage members but holds only `narrow` capabilities. */
  async function narrowCaller(
    w: Awaited<ReturnType<typeof world>>,
    projectId: string,
    rank: number,
    capabilities: readonly string[],
  ) {
    const caller = await addMember(w.workspaceId, "member");
    const role = await grantProjectRole(caller.user.id, projectId, [
      "project:read",
      "project:manage_members",
      ...capabilities,
    ]);
    await db
      .update(schema.roleTable)
      .set({ rank })
      .where(eq(schema.roleTable.id, role.id));
    return caller;
  }

  it("refuses a narrowed lead adding themselves or promoting themselves to project-lead", async () => {
    const w = await world();
    const caller = await narrowCaller(w, w.parent.id, 50, []);
    mockAuthenticatedSession(caller.user);

    const selfAdd = await json(
      w.app,
      "POST",
      `/api/projects/${w.parent.id}/members`,
      { personId: caller.personId, roleKey: "project-lead" },
    );
    expect(selfAdd.status).toBe(403);
    expect(await selfAdd.text()).toMatch(/cannot_grant_to_self/u);

    const selfPromote = await json(
      w.app,
      "PATCH",
      `/api/projects/${w.parent.id}/members/${caller.personId}`,
      { roleKey: "project-lead" },
    );
    expect(selfPromote.status).toBe(403);

    // Rank alone is not authority: they cannot mint project-lead for someone else either.
    const other = await addMember(w.workspaceId, "member");
    const mint = await json(
      w.app,
      "POST",
      `/api/projects/${w.parent.id}/members`,
      { personId: other.personId, roleKey: "project-lead" },
    );
    expect(mint.status).toBe(403);
    expect(await mint.text()).toMatch(/role_exceeds_caller_authority/u);
    const grants = await db
      .select()
      .from(schema.membershipGrantTable)
      .where(
        and(
          eq(schema.membershipGrantTable.personId, other.personId),
          eq(schema.membershipGrantTable.scopeId, w.parent.id),
        ),
      );
    expect(grants).toHaveLength(0);
  });

  it("refuses a rank-55 custom role holding only manage_members granting project-lead, but a full lead may", async () => {
    const w = await world();
    const caller = await narrowCaller(w, w.other.id, 55, []);
    const target = await addMember(w.workspaceId, "member");

    mockAuthenticatedSession(caller.user);
    const refused = await json(
      w.app,
      "POST",
      `/api/projects/${w.other.id}/members`,
      { personId: target.personId, roleKey: "project-lead" },
    );
    expect(refused.status, await refused.clone().text()).toBe(403);
    expect(await refused.text()).toMatch(/role_exceeds_caller_authority/u);

    // The same grant from a caller that holds every lead capability still works.
    mockAuthenticatedSession(w.admin.user);
    const allowed = await json(
      w.app,
      "POST",
      `/api/projects/${w.other.id}/members`,
      { personId: target.personId, roleKey: "project-lead" },
    );
    expect(allowed.status, await allowed.clone().text()).toBe(200);
  });

  it("refuses a full lead changing their own role", async () => {
    const w = await world();
    const response = await json(
      w.app,
      "PATCH",
      `/api/projects/${w.parent.id}/members/${await personIdOf(w.admin.user.id)}`,
      { roleKey: "project-member" },
    );
    expect(response.status, await response.clone().text()).toBe(403);
    expect(await response.text()).toMatch(/cannot_grant_to_self/u);
  });

  it("PR-8: enforces organisation-only customer role scope via membership_role_scope_fk and refuses a customer person on a project roster", async () => {
    const w = await world();
    const customer = await createCustomerPrincipal();
    const staff = await addMember(w.workspaceId, "member");
    const [customerRole] = await db
      .select({ id: schema.roleTable.id, scope: schema.roleTable.scope })
      .from(schema.roleTable)
      .where(
        and(
          eq(schema.roleTable.key, "customer"),
          isNull(schema.roleTable.workspaceId),
        ),
      )
      .limit(1);
    if (!customerRole) throw new Error("built-in customer role missing");
    expect(customerRole.scope).toBe("organisation");

    let fkError: unknown;
    try {
      await db.insert(schema.membershipTable).values({
        personId: customer.person.id,
        scope: "project",
        scopeId: w.parent.id,
        roleId: customerRole.id,
      });
    } catch (error) {
      fkError = error;
    }
    const pgError = fkError as
      | {
          cause?: { code?: string; constraint?: string };
          code?: string;
          constraint?: string;
        }
      | undefined;
    const code = pgError?.code ?? pgError?.cause?.code;
    const constraint = pgError?.constraint ?? pgError?.cause?.constraint;
    expect(code).toBe("23503");
    expect(constraint).toBe("membership_role_scope_fk");

    const addCustomerRes = await json(
      w.app,
      "POST",
      `/api/projects/${w.parent.id}/members`,
      { personId: customer.person.id, roleKey: "project-member" },
    );
    expect(addCustomerRes.status).toBe(422);
    expect(await addCustomerRes.text()).toContain("person_not_eligible");

    const assignCustomerRoleRes = await json(
      w.app,
      "POST",
      `/api/projects/${w.parent.id}/members`,
      { personId: staff.personId, roleKey: "customer" },
    );
    expect([400, 404, 422]).toContain(assignCustomerRoleRes.status);
  });
});

async function personIdOf(userId: string) {
  const [person] = await db
    .select({ id: schema.personTable.id })
    .from(schema.personTable)
    .where(eq(schema.personTable.userId, userId))
    .limit(1);
  if (!person) throw new Error("person missing");
  return person.id;
}
