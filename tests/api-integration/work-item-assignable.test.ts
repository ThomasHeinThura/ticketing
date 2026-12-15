/**
 * `GET /api/projects/{projectId}/assignable` (`docs/03-features/assignment.md` § API) --
 * the person-picker feed: the roster with open-work counts, filtered to the people the
 * ACTOR may actually assign to.
 *
 * The three caller tiers are the point of the suite (AS-1/AS-2/the screens section): a
 * lead sees the active roster, a member sees exactly themselves, a viewer sees nothing.
 * If the actor-dependent filter regressed to "everyone sees everyone", only these cases
 * would catch it.
 */
import { randomUUID } from "node:crypto";
import { BUILT_IN_ROLES } from "@taskdesk/permissions";
import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { ensureProjectLeadRole } from "../../apps/api/src/project/project-creator-grant";
import { ensureInternalOrganisation } from "../../apps/api/src/utils/seed-internal-organisation";
import { mockAnonymousSession, mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createProjectLimitedWorkspaceMember,
  createWorkspaceMember,
  grantProjectRole,
  prepareAuthenticatedApiFixture,
  requireRow,
} from "./helpers/fixtures";
import { makeApiKey } from "./helpers/reach-world";

async function makeWorkItemType(workspaceId: string) {
  const now = new Date();
  return requireRow(
    await db
      .insert(schema.workItemTypeTable)
      .values({
        workspaceId,
        key: `type-${randomUUID()}`,
        name: "Task",
        category: "delivery",
        createdAt: now,
        updatedAt: now,
      })
      .returning(),
    "makeWorkItemType",
  );
}

/** A state (and its template) with the given lifecycle group. */
async function makeState(
  workspaceId: string,
  projectId: string,
  group: string,
  isDefault = false,
) {
  const now = new Date();
  const stateTemplate = requireRow(
    await db
      .insert(schema.stateTemplateTable)
      .values({
        workspaceId,
        key: `state-${randomUUID()}`,
        name: `State ${group}`,
        group,
        createdAt: now,
        updatedAt: now,
      })
      .returning(),
    "makeState: state_template",
  );
  return requireRow(
    await db
      .insert(schema.stateTable)
      .values({
        projectId,
        stateTemplateId: stateTemplate.id,
        isDefault,
        createdAt: now,
        updatedAt: now,
      })
      .returning(),
    "makeState: state",
  );
}

async function addWorkspaceMember(
  workspaceId: string,
  role: string,
  seesAll = true,
) {
  const userId = `user-${randomUUID()}`;
  const user = requireRow(
    await db
      .insert(schema.userTable)
      .values({
        id: userId,
        email: `${userId}@example.com`,
        emailVerified: true,
        name: "Integration Test User",
      })
      .returning(),
    "addWorkspaceMember: user",
  );

  await prepareAuthenticatedApiFixture(user.id);

  await db.insert(schema.workspaceUserTable).values({
    workspaceId,
    userId: user.id,
    role: role === "owner" ? "member" : role,
    joinedAt: new Date(),
  });

  if (role !== "owner") {
    const now = new Date();
    await db.insert(schema.workspaceRoleTable).values({
      workspaceId,
      role,
      permission: JSON.stringify(
        role === "lead"
          ? { work_item: ["read", "update", "assign"] }
          : role === "member"
            ? { work_item: ["read", "update"] }
            : { work_item: ["read"] },
      ),
      isSystem: true,
      createdAt: now,
      updatedAt: now,
    });
  }

  const person = requireRow(
    await db
      .select({ id: schema.personTable.id })
      .from(schema.personTable)
      .where(eq(schema.personTable.userId, user.id))
      .limit(1),
    "addWorkspaceMember: person",
  );
  const authorityRole = requireRow(
    await db
      .insert(schema.roleTable)
      .values({
        scope: "workspace",
        workspaceId,
        key: `assignable-reader-${randomUUID()}`,
        name: "Assignable project reader",
        rank: 1,
        capabilities: [
          "project:read",
          "work_item:read",
          ...(role === "lead" || role === "owner"
            ? ["work_item:assign", "work_item:update"]
            : role === "member"
              ? ["work_item:update"]
              : []),
        ],
      })
      .returning(),
    "addWorkspaceMember: canonical authority role",
  );
  if (role === "owner")
    await db
      .update(schema.workspaceUserTable)
      .set({ role: authorityRole.key })
      .where(
        and(
          eq(schema.workspaceUserTable.workspaceId, workspaceId),
          eq(schema.workspaceUserTable.userId, user.id),
        ),
      );
  await db.insert(schema.membershipTable).values({
    personId: person.id,
    scope: "workspace",
    scopeId: workspaceId,
    roleId: authorityRole.id,
    seesAll,
  });
  return user;
}

/** A named, user-linked person on the project roster (so the feed can show a name). */
async function addNamedPersonOnRoster({
  name,
  projectId,
  roleName = "Project Member",
  roleRank = 10,
  linkedUserId,
  capabilities = ["project:read", "work_item:read", "work_item:update"],
}: {
  name: string;
  projectId: string;
  roleName?: string;
  roleRank?: number;
  linkedUserId?: string;
  capabilities?: string[];
}) {
  const organisation = await ensureInternalOrganisation();
  const now = new Date();
  let userId = linkedUserId;
  let person: typeof schema.personTable.$inferSelect;
  if (linkedUserId) {
    userId = linkedUserId;
    await db
      .update(schema.userTable)
      .set({ name })
      .where(eq(schema.userTable.id, linkedUserId));
    person = requireRow(
      await db
        .select()
        .from(schema.personTable)
        .where(eq(schema.personTable.userId, linkedUserId))
        .limit(1),
      "addNamedPersonOnRoster: linked person",
    );
  } else {
    userId = `user-${randomUUID()}`;
    await db.insert(schema.userTable).values({
      id: userId,
      email: `${userId}@example.com`,
      emailVerified: true,
      name,
    });
    person = requireRow(
      await db
        .insert(schema.personTable)
        .values({
          userId,
          organisationId: organisation.id,
          side: "staff",
          createdAt: now,
          updatedAt: now,
        })
        .returning(),
      "addNamedPersonOnRoster: person",
    );
  }
  const project = requireRow(
    await db
      .select({ workspaceId: schema.projectTable.workspaceId })
      .from(schema.projectTable)
      .where(eq(schema.projectTable.id, projectId)),
    "roster project",
  );
  const role = requireRow(
    await db
      .insert(schema.roleTable)
      .values({
        scope: "project",
        workspaceId: project.workspaceId,
        key: `role-${randomUUID()}`,
        name: roleName,
        rank: roleRank,
        capabilities,
        createdAt: now,
        updatedAt: now,
      })
      .returning(),
    "addNamedPersonOnRoster: role",
  );
  await db.insert(schema.membershipTable).values({
    personId: person.id,
    scope: "project",
    scopeId: projectId,
    roleId: role.id,
    createdAt: now,
    updatedAt: now,
  });
  return { person, userId };
}

async function assignItemTo(
  workspaceId: string,
  projectId: string,
  typeId: string,
  stateId: string,
  assigneeId: string,
) {
  const now = new Date();
  await db.insert(schema.workItemTable).values({
    workspaceId,
    projectId,
    typeId,
    stateId,
    number: Math.floor(Math.random() * 1_000_000) + 1,
    key: `TST-${randomUUID().slice(0, 8)}`,
    title: "Assigned item",
    assigneeId,
    createdAt: now,
    updatedAt: now,
  });
}

async function setup(projectLimited = false) {
  const { user: creator, workspace } = await (projectLimited
    ? createProjectLimitedWorkspaceMember
    : createWorkspaceMember)({
    role: "admin",
  });
  const { project } = await createProjectFixture({ workspaceId: workspace.id });
  const type = await makeWorkItemType(workspace.id);
  const backlog = await makeState(workspace.id, project.id, "backlog", true);
  return { creator, workspace, project, type, backlog };
}

function assignableRequest(
  app: ReturnType<typeof createApp>["app"],
  projectId: string,
  headers: Record<string, string> = {},
) {
  return app.request(`/api/projects/${projectId}/assignable`, { headers });
}

describe("API integration: assignable people (#30, assignment.md)", () => {
  beforeEach(async () => {
    await resetTestDatabase();
  });

  it("AS-1: a lead sees the ACTIVE roster with names, roles and open-work counts", async () => {
    const { workspace, project, type, backlog } = await setup();
    const lead = await addWorkspaceMember(workspace.id, "lead");
    const ada = await addNamedPersonOnRoster({
      name: "Ada Lovelace",
      projectId: project.id,
    });
    const grace = await addNamedPersonOnRoster({
      name: "Grace Hopper",
      projectId: project.id,
      roleName: "Project Lead",
      roleRank: 5,
    });
    // Inactive and non-roster people must not appear.
    const inactive = await addNamedPersonOnRoster({
      name: "Departed Dana",
      projectId: project.id,
    });
    await db
      .update(schema.personTable)
      .set({ active: false })
      .where(eq(schema.personTable.id, inactive.person.id));

    // Load: Ada holds two open items; Grace one item in a COMPLETED group (counts zero).
    await assignItemTo(
      workspace.id,
      project.id,
      type.id,
      backlog.id,
      ada.person.id,
    );
    await assignItemTo(
      workspace.id,
      project.id,
      type.id,
      backlog.id,
      ada.person.id,
    );
    const completed = await makeState(workspace.id, project.id, "completed");
    await assignItemTo(
      workspace.id,
      project.id,
      type.id,
      completed.id,
      grace.person.id,
    );

    mockAuthenticatedSession(lead);
    const { app } = createApp();
    const response = await assignableRequest(app, project.id);

    expect(response.status).toBe(200);
    const people = (await response.json()) as Array<Record<string, unknown>>;
    expect(people.map((entry) => entry.name)).toEqual([
      "Ada Lovelace",
      "Grace Hopper",
    ]);
    expect(people[0]).toEqual({
      personId: ada.person.id,
      name: "Ada Lovelace",
      roleName: "Project Member",
      openWorkCount: 2,
      inherited: false,
    });
    expect(people[1]?.openWorkCount).toBe(0);
    expect(people[1]?.roleName).toBe("Project Lead");
    expect(people.some((entry) => entry.name === "Departed Dana")).toBe(false);
  });

  // AS-1 used to insert a second membership row for the same person and project to
  // prove the picker collapses duplicates to the most privileged role. Migration 0093
  // makes (person_id, scope, scope_id) UNIQUE, so that setup is now rejected by the
  // database and was removed. The collapse code in list-assignable-people.ts (sort by
  // rank, keep the first row per person) is not exercised by any test that creates
  // duplicates; it is defence in depth that can no longer fire on a database with the
  // unique index. No replacement coverage was added.
  it("AS-1: a workspace member on the project roster appears once with their project role", async () => {
    const { workspace, project } = await setup();
    const lead = await addWorkspaceMember(workspace.id, "lead");
    const adaUser = await addWorkspaceMember(workspace.id, "member");
    await addNamedPersonOnRoster({
      name: "Ada Lovelace",
      projectId: project.id,
      linkedUserId: adaUser.id,
      roleName: "Project Admin",
      roleRank: 30,
    });

    mockAuthenticatedSession(lead);
    const { app } = createApp();
    const people = (await (
      await assignableRequest(app, project.id)
    ).json()) as Array<Record<string, unknown>>;

    expect(people).toHaveLength(1);
    expect(people[0]?.roleName).toBe("Project Admin");
  });

  it("AS-2: a member sees only THEMSELVES — the single 'assign to me' candidate", async () => {
    const { workspace, project } = await setup();
    const memberUser = await addWorkspaceMember(workspace.id, "member");
    const memberPerson = await addNamedPersonOnRoster({
      name: "Mia Member",
      projectId: project.id,
      linkedUserId: memberUser.id,
    });
    await addNamedPersonOnRoster({
      name: "Someone Else",
      projectId: project.id,
    });

    mockAuthenticatedSession(memberUser);
    const { app } = createApp();
    const people = (await (
      await assignableRequest(app, project.id)
    ).json()) as Array<Record<string, unknown>>;

    expect(people).toHaveLength(1);
    expect(people[0]?.personId).toBe(memberPerson.person.id);
  });

  it.each(["owner", "lead"])(
    "a workspace %s with a project update-only override sees only self",
    async (role) => {
      const { workspace, project, type, backlog } = await setup();
      const actor = await addWorkspaceMember(workspace.id, role);
      const self = await addNamedPersonOnRoster({
        name: "Self",
        projectId: project.id,
        linkedUserId: actor.id,
      });
      const other = await addNamedPersonOnRoster({
        name: "Other",
        projectId: project.id,
      });
      // Both holder states use the same scoped feed: only self is ever a candidate.
      await assignItemTo(
        workspace.id,
        project.id,
        type.id,
        backlog.id,
        self.person.id,
      );
      await assignItemTo(
        workspace.id,
        project.id,
        type.id,
        backlog.id,
        other.person.id,
      );
      mockAuthenticatedSession(actor);
      const { app } = createApp();
      const response = await assignableRequest(app, project.id);
      expect(response.status).toBe(200);
      expect(
        (await response.json()).map(
          (entry: { personId: string }) => entry.personId,
        ),
      ).toEqual([self.person.id]);
      const capabilities = await app.request(
        `/api/capabilities?workspaceId=${workspace.id}&projectId=${project.id}`,
      );
      expect(await capabilities.json()).toMatchObject({
        updateTasks: true,
        assignTasks: false,
      });
    },
  );

  it("a viewer sees an EMPTY list, not a list of people it cannot use", async () => {
    const { workspace, project } = await setup();
    const viewer = await addWorkspaceMember(workspace.id, "viewer");
    await addNamedPersonOnRoster({
      name: "Ada Lovelace",
      projectId: project.id,
    });

    mockAuthenticatedSession(viewer);
    const { app } = createApp();
    const response = await assignableRequest(app, project.id);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([]);
  });

  it("a viewer who IS on the roster and linked to a user still sees NOTHING (F2: the filter is the capability, not the person row)", async () => {
    const { workspace, project } = await setup();
    const viewer = await addWorkspaceMember(workspace.id, "viewer");
    await addNamedPersonOnRoster({
      name: "Vera Viewer",
      projectId: project.id,
      linkedUserId: viewer.id,
      capabilities: ["project:read", "work_item:read"],
    });

    mockAuthenticatedSession(viewer);
    const { app } = createApp();
    const response = await assignableRequest(app, project.id);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([]);
  });

  it("a non-member of the workspace gets nothing (400/403), never the roster", async () => {
    const { project } = await setup();
    await addNamedPersonOnRoster({
      name: "Ada Lovelace",
      projectId: project.id,
    });
    const outsider = await createWorkspaceMember({
      role: "admin",
    });

    mockAuthenticatedSession(outsider.user);
    const { app } = createApp();
    const response = await assignableRequest(app, project.id);
    expect([400, 403, 404]).toContain(response.status);
  });

  it("an unknown project id is refused uniformly", async () => {
    const { creator } = await setup();
    mockAuthenticatedSession(creator);
    const { app } = createApp();
    const response = await assignableRequest(app, "project-does-not-exist");
    expect(response.status).toBe(404);
  });

  it("L1: the open-work count never includes another workspace's items", async () => {
    const { workspace, project, type, backlog } = await setup();
    const lead = await addWorkspaceMember(workspace.id, "lead");
    const ada = await addNamedPersonOnRoster({
      name: "Ada Lovelace",
      projectId: project.id,
    });

    // Ada is loaded here: two open items in THIS workspace.
    await assignItemTo(
      workspace.id,
      project.id,
      type.id,
      backlog.id,
      ada.person.id,
    );
    await assignItemTo(
      workspace.id,
      project.id,
      type.id,
      backlog.id,
      ada.person.id,
    );

    // ...and, as staff can be, loaded in a DIFFERENT workspace's project too. The
    // caller (a lead of this workspace) has no reach there; the count must not report
    // its activity (PR #362 review, L1).
    const other = await createWorkspaceMember({ role: "admin" });
    const { project: otherProject } = await createProjectFixture({
      workspaceId: other.workspace.id,
    });
    const otherType = await makeWorkItemType(other.workspace.id);
    const otherState = await makeState(
      other.workspace.id,
      otherProject.id,
      "backlog",
      true,
    );
    await assignItemTo(
      other.workspace.id,
      otherProject.id,
      otherType.id,
      otherState.id,
      ada.person.id,
    );
    await assignItemTo(
      other.workspace.id,
      otherProject.id,
      otherType.id,
      otherState.id,
      ada.person.id,
    );

    mockAuthenticatedSession(lead);
    const { app } = createApp();
    const people = (await (
      await assignableRequest(app, project.id)
    ).json()) as Array<Record<string, unknown>>;

    expect(people).toHaveLength(1);
    expect(people[0]?.openWorkCount).toBe(2);
  });

  it("L3: a customer-side or placeholder person with a membership row is not assignable and not listed", async () => {
    const { workspace, project } = await setup();
    const lead = await addWorkspaceMember(workspace.id, "lead");
    await addNamedPersonOnRoster({
      name: "Ada Lovelace",
      projectId: project.id,
    });

    // The two shapes `data-model.md` says can never be assignable, given the membership
    // row the database does not refuse (PR #362 review, L3).
    const organisation = await ensureInternalOrganisation();
    for (const shape of [
      { side: "customer", isPlaceholder: false },
      { side: "staff", isPlaceholder: true },
    ]) {
      const now = new Date();
      const person = requireRow(
        await db
          .insert(schema.personTable)
          .values({
            organisationId: organisation.id,
            side: shape.side,
            isPlaceholder: shape.isPlaceholder,
            createdAt: now,
            updatedAt: now,
          })
          .returning(),
        "L3 person",
      );
      const role = requireRow(
        await db
          .insert(schema.roleTable)
          .values({
            scope: "project",
            key: `role-${randomUUID()}`,
            name: "Project Member",
            rank: 10,
            createdAt: now,
            updatedAt: now,
          })
          .returning(),
        "L3 role",
      );
      await db.insert(schema.membershipTable).values({
        personId: person.id,
        scope: "project",
        scopeId: project.id,
        roleId: role.id,
        createdAt: now,
        updatedAt: now,
      });
    }

    mockAuthenticatedSession(lead);
    const { app } = createApp();
    const people = (await (
      await assignableRequest(app, project.id)
    ).json()) as Array<Record<string, unknown>>;

    expect(people.map((entry) => entry.name)).toEqual(["Ada Lovelace"]);
  });

  it("L4: a customer-side linked user cannot read the agent project roster", async () => {
    const { workspace, project } = await setup();
    const memberUser = await addWorkspaceMember(workspace.id, "member");

    // The review's L4 premise (two person rows behind one user) is not reachable:
    // `person_user_unique` (migration 0053) allows at most one row per user. The
    // reachable shape of the same concern is this one -- a customer-side person, which
    // no rule in the database forbids being linked to the login -- and the fixed
    // resolution plus the L3 predicates both refuse to treat it as a candidate.
    const organisation = await ensureInternalOrganisation();
    const now = new Date();
    const customerPerson = requireRow(
      await db
        .update(schema.personTable)
        .set({
          side: "customer",
          organisationId: organisation.id,
          updatedAt: now,
        })
        .where(eq(schema.personTable.userId, memberUser.id))
        .returning(),
      "L4 customer person",
    );
    const role = requireRow(
      await db
        .insert(schema.roleTable)
        .values({
          scope: "project",
          key: `role-${randomUUID()}`,
          name: "Project Member",
          rank: 10,
          createdAt: now,
          updatedAt: now,
        })
        .returning(),
      "L4 role",
    );
    await db.insert(schema.membershipTable).values({
      personId: customerPerson.id,
      scope: "project",
      scopeId: project.id,
      roleId: role.id,
      createdAt: now,
      updatedAt: now,
    });

    mockAuthenticatedSession(memberUser);
    const { app } = createApp();
    const response = await assignableRequest(app, project.id);
    const missingProject = await assignableRequest(
      app,
      "project-does-not-exist",
    );
    expect(response.status).toBe(404);
    expect(await response.text()).toBe(await missingProject.text());
  });

  it("the count question and the roster are answered from the SAME predicate as the write", async () => {
    // A person rostered only on ANOTHER project of this workspace must not appear.
    const { workspace, project } = await setup();
    const lead = await addWorkspaceMember(workspace.id, "lead");
    const { project: sibling } = await createProjectFixture({
      workspaceId: workspace.id,
    });
    const ada = await addNamedPersonOnRoster({
      name: "Ada Lovelace",
      projectId: sibling.id,
    });

    mockAuthenticatedSession(lead);
    const { app } = createApp();
    const people = (await (
      await assignableRequest(app, project.id)
    ).json()) as Array<Record<string, unknown>>;
    expect(people.some((entry) => entry.personId === ada.person.id)).toBe(
      false,
    );

    // The write-side cross-check (the assign route refusing the same person) lands with
    // #353's branch, which adds POST /assign; on main this test pins the feed's side of
    // the shared predicate, and #359 carries the extraction into one helper.
  });
  // UNRUN (DB integration): PR-2 -- a parent-project member is offered in the child's picker.
  it("lists a member of an ancestor project, marked inherited (PR-2, review Q2)", async () => {
    const { workspace, project: child } = await setup();
    const lead = await addWorkspaceMember(workspace.id, "lead");
    const { project: parent } = await createProjectFixture({
      workspaceId: workspace.id,
    });
    await db
      .update(schema.projectTable)
      .set({ parentId: parent.id })
      .where(eq(schema.projectTable.id, child.id));
    const ada = await addNamedPersonOnRoster({
      name: "Ada Lovelace",
      projectId: parent.id,
    });

    mockAuthenticatedSession(lead);
    const { app } = createApp();
    const people = (await (
      await assignableRequest(app, child.id)
    ).json()) as Array<Record<string, unknown>>;
    expect(
      people.find((entry) => entry.personId === ada.person.id),
    ).toMatchObject({ inherited: true });
  });

  it.each(["member", "viewer"] as const)(
    "honours project-lead assignment authority for a workspace %s on the project roster",
    async (workspaceRole) => {
      const { workspace, project } = await setup();
      const promoted = await addWorkspaceMember(workspace.id, workspaceRole);
      await grantProjectRole(promoted.id, project.id, [
        ...BUILT_IN_ROLES.lead.capabilities,
      ]);
      const ada = await addNamedPersonOnRoster({
        name: "Ada Lovelace",
        projectId: project.id,
      });
      const bob = await addNamedPersonOnRoster({
        name: "Bob Builder",
        projectId: project.id,
      });

      mockAuthenticatedSession(promoted);
      const { app } = createApp();
      const response = await assignableRequest(app, project.id);
      expect(response.status).toBe(200);
      const people = (await response.json()) as Array<{ personId: string }>;
      expect(people.map((entry) => entry.personId)).toEqual(
        expect.arrayContaining([ada.person.id, bob.person.id]),
      );
    },
  );

  it("inherits parent project-lead authority to child assignable list and narrows when child overrides to project-member", async () => {
    const { workspace, project: child } = await setup();
    const { project: parent } = await createProjectFixture({
      workspaceId: workspace.id,
    });
    await db
      .update(schema.projectTable)
      .set({ parentId: parent.id })
      .where(eq(schema.projectTable.id, child.id));

    const actor = await addWorkspaceMember(workspace.id, "member");
    const actorPerson = requireRow(
      await db
        .select({ id: schema.personTable.id })
        .from(schema.personTable)
        .where(eq(schema.personTable.userId, actor.id))
        .limit(1),
      "actor person",
    );
    await grantProjectRole(actor.id, parent.id, [
      ...BUILT_IN_ROLES.lead.capabilities,
    ]);
    const ada = await addNamedPersonOnRoster({
      name: "Ada Lovelace",
      projectId: parent.id,
    });
    const bob = await addNamedPersonOnRoster({
      name: "Bob Builder",
      projectId: child.id,
    });

    mockAuthenticatedSession(actor);
    const { app } = createApp();
    const inheritedResponse = await assignableRequest(app, child.id);
    expect(inheritedResponse.status).toBe(200);
    const inheritedPeople = (await inheritedResponse.json()) as Array<{
      personId: string;
    }>;
    expect(inheritedPeople.map((entry) => entry.personId)).toEqual(
      expect.arrayContaining([actorPerson.id, ada.person.id, bob.person.id]),
    );

    await grantProjectRole(actor.id, child.id, [
      ...BUILT_IN_ROLES.member.capabilities,
    ]);
    const narrowedResponse = await assignableRequest(app, child.id);
    expect(narrowedResponse.status).toBe(200);
    const narrowedPeople = (await narrowedResponse.json()) as Array<{
      personId: string;
    }>;
    expect(narrowedPeople.map((entry) => entry.personId)).toEqual([
      actorPerson.id,
    ]);
  });

  it("enforces API-key scope ceiling for a workspace member promoted to project-lead", async () => {
    const { workspace, project } = await setup();
    const actor = await addWorkspaceMember(workspace.id, "member");
    const actorPerson = requireRow(
      await db
        .select({ id: schema.personTable.id })
        .from(schema.personTable)
        .where(eq(schema.personTable.userId, actor.id))
        .limit(1),
      "actor person",
    );
    await grantProjectRole(actor.id, project.id, [
      ...BUILT_IN_ROLES.lead.capabilities,
    ]);
    const ada = await addNamedPersonOnRoster({
      name: "Ada Lovelace",
      projectId: project.id,
    });

    const assignKey = await makeApiKey(actor.id, {
      project: ["read"],
      work_item: ["read", "assign"],
    });
    const updateKey = await makeApiKey(actor.id, {
      project: ["read"],
      work_item: ["read", "update"],
    });
    const readKey = await makeApiKey(actor.id, {
      project: ["read"],
      work_item: ["read"],
    });

    mockAnonymousSession();
    const { app } = createApp();

    const fullResp = await assignableRequest(app, project.id, {
      "x-api-key": assignKey,
    });
    expect(fullResp.status).toBe(200);
    const fullPeople = (await fullResp.json()) as Array<{ personId: string }>;
    expect(fullPeople.map((entry) => entry.personId)).toEqual(
      expect.arrayContaining([actorPerson.id, ada.person.id]),
    );

    const selfResp = await assignableRequest(app, project.id, {
      "x-api-key": updateKey,
    });
    expect(selfResp.status).toBe(200);
    const selfPeople = (await selfResp.json()) as Array<{ personId: string }>;
    expect(selfPeople.map((entry) => entry.personId)).toEqual([actorPerson.id]);

    const readResp = await assignableRequest(app, project.id, {
      "x-api-key": readKey,
    });
    expect(readResp.status).toBe(200);
    expect(await readResp.json()).toEqual([]);
  });

  it("uses the seeded project-lead role row for a workspace member", async () => {
    const { workspace, project } = await setup();
    const member = await addWorkspaceMember(workspace.id, "member");
    const memberPerson = requireRow(
      await db
        .select({ id: schema.personTable.id })
        .from(schema.personTable)
        .where(eq(schema.personTable.userId, member.id))
        .limit(1),
      "member person",
    );
    const projectLeadRoleId = await db.transaction((tx) =>
      ensureProjectLeadRole(tx, workspace.id),
    );
    if (!projectLeadRoleId) throw new Error("seeded project-lead role missing");
    await db.insert(schema.membershipTable).values({
      personId: memberPerson.id,
      scope: "project",
      scopeId: project.id,
      roleId: projectLeadRoleId,
    });
    const ada = await addNamedPersonOnRoster({
      name: "Ada Lovelace",
      projectId: project.id,
    });

    mockAuthenticatedSession(member);
    const { app } = createApp();
    const response = await assignableRequest(app, project.id);
    expect(response.status).toBe(200);
    const people = (await response.json()) as Array<{ personId: string }>;
    expect(people.map((entry) => entry.personId)).toEqual(
      expect.arrayContaining([memberPerson.id, ada.person.id]),
    );
  });

  it("returns 404 for a soft-deleted project on the assignable picker", async () => {
    const { workspace, project } = await setup();
    const member = await addWorkspaceMember(workspace.id, "member");
    await grantProjectRole(member.id, project.id, [
      ...BUILT_IN_ROLES.lead.capabilities,
    ]);
    await db
      .update(schema.projectTable)
      .set({ deletedAt: new Date() })
      .where(eq(schema.projectTable.id, project.id));

    mockAuthenticatedSession(member);
    const { app } = createApp();
    const response = await assignableRequest(app, project.id);
    expect(response.status).toBe(404);
  });

  it("returns an empty list to a staff-side workspace customer role even with project-lead", async () => {
    const { workspace, project } = await setup();
    const userId = `user-${randomUUID()}`;
    const customerUser = requireRow(
      await db
        .insert(schema.userTable)
        .values({
          id: userId,
          email: `${userId}@example.com`,
          emailVerified: true,
          name: "Legacy Customer Role",
        })
        .returning(),
      "customerUser",
    );
    await prepareAuthenticatedApiFixture(customerUser.id);
    await db.insert(schema.workspaceUserTable).values({
      workspaceId: workspace.id,
      userId: customerUser.id,
      role: "customer",
      joinedAt: new Date(),
    });
    await grantProjectRole(customerUser.id, project.id, [
      ...BUILT_IN_ROLES.lead.capabilities,
    ]);
    await addNamedPersonOnRoster({
      name: "Ada Lovelace",
      projectId: project.id,
    });

    mockAuthenticatedSession(customerUser);
    const { app } = createApp();
    const response = await assignableRequest(app, project.id);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([]);
  });

  it("returns an empty list when workspace_member rows are duplicated even with project-lead", async () => {
    const { workspace, project } = await setup();
    const actor = await addWorkspaceMember(workspace.id, "member");
    await grantProjectRole(actor.id, project.id, [
      ...BUILT_IN_ROLES.lead.capabilities,
    ]);
    await db.insert(schema.workspaceUserTable).values({
      workspaceId: workspace.id,
      userId: actor.id,
      role: "member",
      joinedAt: new Date(),
    });
    await addNamedPersonOnRoster({
      name: "Ada Lovelace",
      projectId: project.id,
    });

    mockAuthenticatedSession(actor);
    const { app } = createApp();
    const response = await assignableRequest(app, project.id);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([]);
  });

  it("does not expand work_item:delete into self-assign on an API key without work_item:update", async () => {
    const { workspace, project } = await setup();
    const actor = await addWorkspaceMember(workspace.id, "member");
    await grantProjectRole(actor.id, project.id, [
      ...BUILT_IN_ROLES.lead.capabilities,
    ]);
    await addNamedPersonOnRoster({
      name: "Ada Lovelace",
      projectId: project.id,
    });

    const deleteKey = await makeApiKey(actor.id, {
      project: ["read"],
      work_item: ["read", "delete"],
    });
    mockAnonymousSession();
    const { app } = createApp();
    const response = await assignableRequest(app, project.id, {
      "x-api-key": deleteKey,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([]);
  });

  it("a workspace viewer promoted to project-member sees only themselves (AS-2 parity)", async () => {
    const { workspace, project } = await setup();
    const viewer = await addWorkspaceMember(workspace.id, "viewer");
    const self = await addNamedPersonOnRoster({
      name: "Vera Viewer",
      projectId: project.id,
      linkedUserId: viewer.id,
      capabilities: [...BUILT_IN_ROLES.member.capabilities],
    });
    await addNamedPersonOnRoster({
      name: "Colleague",
      projectId: project.id,
    });

    mockAuthenticatedSession(viewer);
    const { app } = createApp();
    const response = await assignableRequest(app, project.id);
    expect(response.status).toBe(200);
    // AS-2's "assign to me" candidate list: project-member supplies scoped
    // work_item:update, so the viewer sees themselves and nobody else.
    expect(
      (await response.json()).map(
        (entry: { personId: string }) => entry.personId,
      ),
    ).toEqual([self.person.id]);
  });

  it("returns an empty list for an archived project even for a project-lead", async () => {
    const { workspace, project } = await setup();
    const actor = await addWorkspaceMember(workspace.id, "member");
    await grantProjectRole(actor.id, project.id, [
      ...BUILT_IN_ROLES.lead.capabilities,
    ]);
    await addNamedPersonOnRoster({
      name: "Ada Lovelace",
      projectId: project.id,
    });
    await db
      .update(schema.projectTable)
      .set({ archivedAt: new Date() })
      .where(eq(schema.projectTable.id, project.id));

    mockAuthenticatedSession(actor);
    const { app } = createApp();
    const response = await assignableRequest(app, project.id);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([]);
  });

  it("excludes openWorkCount from same-workspace unreachable or unreadable projects for a project-lead", async () => {
    const { workspace, project, type, backlog } = await setup();
    const actor = await addWorkspaceMember(workspace.id, "member", false);
    await grantProjectRole(actor.id, project.id, [
      ...BUILT_IN_ROLES.lead.capabilities,
    ]);

    const { project: hiddenProject } = await createProjectFixture({
      workspaceId: workspace.id,
    });
    const hiddenType = await makeWorkItemType(workspace.id);
    const hiddenState = await makeState(
      workspace.id,
      hiddenProject.id,
      "backlog",
      true,
    );

    const { project: noReadProject } = await createProjectFixture({
      workspaceId: workspace.id,
    });
    const noReadType = await makeWorkItemType(workspace.id);
    const noReadState = await makeState(
      workspace.id,
      noReadProject.id,
      "backlog",
      true,
    );
    await grantProjectRole(actor.id, noReadProject.id, ["project:read"]);

    const ada = await addNamedPersonOnRoster({
      name: "Ada Lovelace",
      projectId: project.id,
    });

    await assignItemTo(
      workspace.id,
      project.id,
      type.id,
      backlog.id,
      ada.person.id,
    );
    await assignItemTo(
      workspace.id,
      hiddenProject.id,
      hiddenType.id,
      hiddenState.id,
      ada.person.id,
    );
    await assignItemTo(
      workspace.id,
      hiddenProject.id,
      hiddenType.id,
      hiddenState.id,
      ada.person.id,
    );
    await assignItemTo(
      workspace.id,
      noReadProject.id,
      noReadType.id,
      noReadState.id,
      ada.person.id,
    );

    mockAuthenticatedSession(actor);
    const { app } = createApp();
    const response = await assignableRequest(app, project.id);
    expect(response.status).toBe(200);
    const people = (await response.json()) as Array<{
      personId: string;
      openWorkCount: number;
    }>;
    const adaEntry = people.find((entry) => entry.personId === ada.person.id);
    expect(adaEntry).toMatchObject({
      personId: ada.person.id,
      openWorkCount: 1,
    });
  });
});
