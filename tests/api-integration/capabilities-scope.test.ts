import { createHash, randomUUID } from "node:crypto";
import { BUILT_IN_ROLES, defaultRolePayloads } from "@taskdesk/permissions";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import {
  createPersonalApiKey,
  createServiceApiKey,
} from "../../apps/api/src/api-key/service";
import { CAPABILITY_CHECKS } from "../../apps/api/src/capabilities/capability-checks";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { mockAnonymousSession, mockAuthenticatedSession } from "./helpers/auth";
import { createCustomerPrincipal } from "./helpers/customer-principal";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createProjectLimitedWorkspaceMember,
  createWorkspaceMember,
  grantProjectRole,
} from "./helpers/fixtures";
import { enableRemoteMcp } from "./helpers/mcp-oauth";
import { upsertWorkspaceRoleRows } from "./helpers/workspace-role-rows";

// Pinned literally against the existing client permission keys and the two
// optional comment-choice response names. This prevents either side from
// silently renaming the API used by the single composer.
const EXPECTED_CAPABILITY_CHECKS: Record<string, Record<string, string[]>> = {
  manageProjects: { project: ["create", "update", "delete"] },
  createProjects: { project: ["create"] },
  updateProjects: { project: ["update"] },
  deleteProjects: { project: ["delete"] },
  updateTasks: { work_item: ["update"] },
  createTasks: { work_item: ["create"] },
  deleteTasks: { work_item: ["delete"] },
  assignTasks: { work_item: ["assign"] },
  createLabels: { label: ["create"] },
  updateLabels: { label: ["update"] },
  deleteLabels: { label: ["delete"] },
  manageWorkspace: { workspace: ["update", "manage_settings"] },
  deleteWorkspace: { workspace: ["delete"] },
  inviteUsers: { invitation: ["create"] },
  manageTeam: { member: ["update", "delete"] },
  removeMembers: { member: ["delete"] },
  createPublicComments: { comment: ["create"] },
  createInternalComments: { comment: ["create_internal"] },
};

// GET /api/capabilities -- one call replacing the client's legacy
// has-permission fan-out (retrofit plan, S2 row / matrix row 15, issue
// #6). Scope tests: it must never answer for a workspace other than the
// one asked about.

async function addMembership(
  userId: string,
  workspaceId: string,
  role: string,
) {
  await db.insert(schema.workspaceUserTable).values({
    userId,
    workspaceId,
    role,
    joinedAt: new Date(),
  });
  if (Object.hasOwn(defaultRolePayloads, role)) {
    await db.insert(schema.workspaceRoleTable).values({
      workspaceId,
      role,
      permission: JSON.stringify(
        defaultRolePayloads[role as keyof typeof defaultRolePayloads],
      ),
      isSystem: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
  }
}

beforeEach(async () => {
  await resetTestDatabase();
});

describe("the capability vocabulary matches the client helpers exactly (A1-P5)", () => {
  it("keeps legacy and comment choice keys aligned with server checks", () => {
    expect(CAPABILITY_CHECKS).toEqual(EXPECTED_CAPABILITY_CHECKS);
  });
});

describe("GET /api/capabilities", () => {
  it("reports public and internal comment choices from the caller's exact built-in role", async () => {
    const member = await createWorkspaceMember({
      role: "member",
    });
    const admin = await createWorkspaceMember({ role: "admin" });
    mockAuthenticatedSession(member.user);
    const { app } = createApp();

    const memberResponse = await app.request(
      `/api/capabilities?workspaceId=${member.workspace.id}`,
    );
    const memberCaps = (await memberResponse.json()) as Record<string, boolean>;
    expect(memberResponse.status).toBe(200);
    expect(memberCaps.createPublicComments).toBe(true);
    expect(memberCaps.createInternalComments).toBe(true);

    mockAuthenticatedSession(admin.user);
    const adminResponse = await app.request(
      `/api/capabilities?workspaceId=${admin.workspace.id}`,
    );
    const adminCaps = (await adminResponse.json()) as Record<string, boolean>;
    expect(adminResponse.status).toBe(200);
    expect(adminCaps.createPublicComments).toBe(true);
    expect(adminCaps.createInternalComments).toBe(true);
  });

  it("returns false for malformed role membership and denies duplicate membership rows", async () => {
    const malformed = await createWorkspaceMember({
      role: "not-a-built-in",
    });
    mockAuthenticatedSession(malformed.user);
    const { app } = createApp();
    const malformedResponse = await app.request(
      `/api/capabilities?workspaceId=${malformed.workspace.id}`,
    );
    const malformedCaps = (await malformedResponse.json()) as Record<
      string,
      boolean
    >;
    expect(malformedResponse.status).toBe(200);
    expect(malformedCaps.createPublicComments).toBe(false);
    expect(malformedCaps.createInternalComments).toBe(false);

    await addMembership(malformed.user.id, malformed.workspace.id, "member");
    const duplicateResponse = await app.request(
      `/api/capabilities?workspaceId=${malformed.workspace.id}`,
    );
    expect(duplicateResponse.status).toBe(403);
  });

  it("does not let instance-admin reach replace workspace membership", async () => {
    const { workspace } = await createWorkspaceMember();
    const outsider = await createWorkspaceMember();
    mockAuthenticatedSession({ ...outsider.user, role: "admin" });
    const { app } = createApp();

    const response = await app.request(
      `/api/capabilities?workspaceId=${workspace.id}`,
    );
    expect(response.status).toBe(403);
  });

  // The four flags below are computed from the STRICT canonical capabilities
  // (`work_item:transition`, `work_item:rank`, `project:manage_settings`, `project:archive`
  // (A8-2: a lead holds project:update but not project:archive)), never from the
  // legacy better-auth statement map (#708: the legacy gate grants more than the matrix).
  // The expectations are written out by hand from rbac.md, not derived from BUILT_IN_ROLES,
  // so a drift in either side fails here.
  const STRICT_FLAGS: Array<
    [
      role: string,
      expected: {
        transitionTasks: boolean;
        rankTasks: boolean;
        manageProjectSettings: boolean;
        archiveProjects: boolean;
      },
    ]
  > = [
    [
      "owner",
      {
        transitionTasks: true,
        rankTasks: true,
        manageProjectSettings: true,
        archiveProjects: true,
      },
    ],
    [
      "admin",
      {
        transitionTasks: true,
        rankTasks: true,
        manageProjectSettings: true,
        archiveProjects: true,
      },
    ],
    [
      "manager",
      {
        transitionTasks: true,
        rankTasks: true,
        manageProjectSettings: true,
        archiveProjects: true,
      },
    ],
    [
      "lead",
      {
        transitionTasks: true,
        rankTasks: true,
        manageProjectSettings: false,
        archiveProjects: false,
      },
    ],
    [
      "member",
      {
        transitionTasks: true,
        rankTasks: true,
        manageProjectSettings: false,
        archiveProjects: false,
      },
    ],
    [
      "viewer",
      {
        transitionTasks: false,
        rankTasks: false,
        manageProjectSettings: false,
        archiveProjects: false,
      },
    ],
  ];

  it.each(STRICT_FLAGS)(
    "reports transitionTasks, rankTasks, manageProjectSettings and archiveProjects strictly for the %s role",
    async (role, expected) => {
      const actor = await createWorkspaceMember({ role });
      // `createWorkspaceMember` only seeds the viewer/member/admin role rows; the
      // owner needs none, manager and lead need a genuine system row.
      if (role === "manager" || role === "lead") {
        const now = new Date();
        await db.insert(schema.workspaceRoleTable).values({
          workspaceId: actor.workspace.id,
          role,
          permission: JSON.stringify({}),
          isSystem: true,
          createdAt: now,
          updatedAt: now,
        });
      }
      mockAuthenticatedSession(actor.user);
      const { app } = createApp();

      const response = await app.request(
        `/api/capabilities?workspaceId=${actor.workspace.id}`,
      );
      expect(response.status).toBe(200);
      const caps = (await response.json()) as Record<string, unknown>;
      expect({
        transitionTasks: caps.transitionTasks,
        rankTasks: caps.rankTasks,
        manageProjectSettings: caps.manageProjectSettings,
        archiveProjects: caps.archiveProjects,
      }).toEqual(expected);
    },
  );

  it("reports false for the customer role's rank and public-comment flags, as the agent routes refuse customers", async () => {
    // The built-in `customer` role holds `work_item:rank` and `comment:create`, but the agent
    // API answers customers 403 on item-scoped routes (permission matrix; rbac.md), so the
    // flags derive from the same predicate those routes use and the UI is not told it may.
    const customer = await createWorkspaceMember({
      role: "customer",
    });
    const now = new Date();
    await db.insert(schema.workspaceRoleTable).values({
      workspaceId: customer.workspace.id,
      role: "customer",
      permission: JSON.stringify({}),
      isSystem: true,
      createdAt: now,
      updatedAt: now,
    });
    mockAuthenticatedSession(customer.user);
    const { app } = createApp();

    const response = await app.request(
      `/api/capabilities?workspaceId=${customer.workspace.id}`,
    );
    expect(response.status).toBe(200);
    const caps = (await response.json()) as Record<string, unknown>;
    expect({
      transitionTasks: caps.transitionTasks,
      rankTasks: caps.rankTasks,
      manageProjectSettings: caps.manageProjectSettings,
    }).toEqual({
      transitionTasks: false,
      rankTasks: false,
      manageProjectSettings: false,
    });
    expect(caps.createPublicComments).toBe(false);
  });

  it("never derives the strict flags from a legacy permission map that claims more (#708)", async () => {
    // A viewer whose stored legacy statements claim transition/rank/manage_settings.
    // The canonical built-in `viewer` role holds none of the three, so all stay false.
    const viewer = await createWorkspaceMember({
      role: "viewer",
    });
    await db
      .update(schema.workspaceRoleTable)
      .set({
        permission: JSON.stringify({
          work_item: ["read", "update", "transition", "rank"],
          project: ["read", "update", "manage_settings"],
        }),
      })
      .where(eq(schema.workspaceRoleTable.workspaceId, viewer.workspace.id));
    mockAuthenticatedSession(viewer.user);
    const { app } = createApp();

    const response = await app.request(
      `/api/capabilities?workspaceId=${viewer.workspace.id}`,
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      transitionTasks: false,
      rankTasks: false,
      manageProjectSettings: false,
    });
  });

  it("returns false for all three strict flags to a malformed (non built-in) role", async () => {
    const custom = await createWorkspaceMember({
      role: "not-a-built-in",
    });
    mockAuthenticatedSession(custom.user);
    const { app } = createApp();

    const response = await app.request(
      `/api/capabilities?workspaceId=${custom.workspace.id}`,
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      transitionTasks: false,
      rankTasks: false,
      manageProjectSettings: false,
    });
  });

  it("is session-only: an API key, even a fully scoped owner key, cannot read the capability map", async () => {
    const owner = await createWorkspaceMember({ role: "owner" });
    const rawKey = `taskdesk_test_${randomUUID()}`;
    const now = new Date();
    await db.insert(schema.apikeyTable).values({
      referenceId: owner.user.id,
      userId: owner.user.id,
      key: createHash("sha256")
        .update(rawKey)
        .digest()
        .toString("base64")
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, ""),
      name: "capabilities scope test",
      start: rawKey.slice(0, 12),
      prefix: "taskdesk",
      permissions: JSON.stringify({
        work_item: ["transition", "rank"],
        project: ["manage_settings"],
      }),
      createdAt: now,
      updatedAt: now,
    });
    const { app } = createApp();

    const response = await app.request(
      `/api/capabilities?workspaceId=${owner.workspace.id}`,
      { headers: { "x-api-key": rawKey } },
    );
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.status).toBeLessThan(500);
  });

  it("reports bindProjectOrganisation from the strict project:create capability, not the legacy createProjects", async () => {
    const member = await createWorkspaceMember({
      role: "member",
    });
    const admin = await createWorkspaceMember({ role: "admin" });
    const { app } = createApp();

    mockAuthenticatedSession(member.user);
    const memberCaps = (await (
      await app.request(`/api/capabilities?workspaceId=${member.workspace.id}`)
    ).json()) as Record<string, boolean>;
    // A-06: createProjects now follows the strict project:create the create route enforces.
    expect(memberCaps.createProjects).toBe(false);
    expect(memberCaps.bindProjectOrganisation).toBe(false);

    mockAuthenticatedSession(admin.user);
    const adminCaps = (await (
      await app.request(`/api/capabilities?workspaceId=${admin.workspace.id}`)
    ).json()) as Record<string, boolean>;
    expect(adminCaps.bindProjectOrganisation).toBe(true);
  });

  it("reports project and label flags that match what the routes accept (A-06)", async () => {
    const { app } = createApp();
    // `labels` is only stated for roles whose label-route status this fixture can observe
    // (owner/admin/member/viewer). Manager and lead hold workspace reach through canonical
    // memberships this fixture does not seed.
    const expected: Record<string, { projects: boolean; labels?: boolean }> = {
      owner: { projects: true, labels: true },
      admin: { projects: true, labels: true },
      manager: { projects: true },
      lead: { projects: false },
      member: { projects: false, labels: true },
      viewer: { projects: false, labels: false },
    };
    for (const [role, want] of Object.entries(expected)) {
      const person = await createWorkspaceMember({ role });
      mockAuthenticatedSession(person.user);
      const response = await app.request(
        `/api/capabilities?workspaceId=${person.workspace.id}`,
      );
      expect(response.status, role).toBe(200);
      const caps = (await response.json()) as Record<string, boolean>;
      expect(
        {
          createProjects: caps.createProjects,
          bindProjectOrganisation: caps.bindProjectOrganisation,
        },
        role,
      ).toEqual({
        createProjects: want.projects,
        bindProjectOrganisation: want.projects,
      });

      // The flag agrees with the route: a refused role meets 403 on POST /api/project.
      const created = await app.request("/api/project", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: `A06 ${role}`,
          workspaceId: person.workspace.id,
          icon: "Layout",
          slug: `A6${role.slice(0, 2).toUpperCase()}`,
        }),
      });
      if (want.projects) expect(created.status, role).not.toBe(403);
      else expect(created.status, role).toBe(403);

      // The label flags follow the legacy `label:*` statements the label routes gate on, so a
      // built-in member keeps creating and editing labels (flag true, route 200) and a viewer is
      // refused on both.
      if (want.labels !== undefined) {
        expect(
          {
            createLabels: caps.createLabels,
            updateLabels: caps.updateLabels,
            deleteLabels: caps.deleteLabels,
          },
          role,
        ).toEqual({
          createLabels: want.labels,
          updateLabels: want.labels,
          deleteLabels: want.labels,
        });

        const createdLabel = await app.request("/api/label", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            name: `A06 new ${role}`,
            color: "#3b82f6",
            workspaceId: person.workspace.id,
          }),
        });
        expect(createdLabel.status, role).toBe(want.labels ? 200 : 403);

        const [label] = await db
          .insert(schema.labelTable)
          .values({
            name: `A06 ${role}`,
            color: "#ef4444",
            workspaceId: person.workspace.id,
            taskId: null,
          })
          .returning();
        const updated = await app.request(`/api/label/${label?.id}`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            name: `A06 ${role} renamed`,
            color: "#22c55e",
          }),
        });
        expect(updated.status, role).toBe(want.labels ? 200 : 403);
      }
    }
  });

  it("reports exact service-calendar management for an admin", async () => {
    const admin = await createWorkspaceMember({ role: "admin" });
    mockAuthenticatedSession(admin.user);
    const { app } = createApp();

    const response = await app.request(
      `/api/capabilities?workspaceId=${admin.workspace.id}`,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      manageServiceCalendars: true,
      manageSlaPolicies: true,
    });
  });

  it("denies service-calendar management to a viewer", async () => {
    const viewer = await createWorkspaceMember({
      role: "viewer",
    });
    mockAuthenticatedSession(viewer.user);
    const { app } = createApp();

    const response = await app.request(
      `/api/capabilities?workspaceId=${viewer.workspace.id}`,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      manageServiceCalendars: false,
      manageSlaPolicies: false,
    });
  });

  it("reports request type authoring separately from read access for each built-in role", async () => {
    const { app } = createApp();
    for (const [role, allowed] of [
      ["owner", true],
      ["admin", true],
      ["manager", true],
      ["lead", false],
      ["member", false],
      ["viewer", false],
    ] as const) {
      const member = await createWorkspaceMember({ role });
      mockAuthenticatedSession(member.user);
      const response = await app.request(
        `/api/capabilities?workspaceId=${member.workspace.id}`,
      );
      expect(response.status, role).toBe(200);
      expect((await response.json()).manageRequestTypes, role).toBe(allowed);
    }
  });

  it("reports the canonical saved-view audience capabilities", async () => {
    const owner = await createWorkspaceMember({ role: "owner" });
    mockAuthenticatedSession(owner.user);
    const { app } = createApp();
    const ownerResponse = await app.request(
      `/api/capabilities?workspaceId=${owner.workspace.id}`,
    );
    const ownerCapabilities = await ownerResponse.json();
    expect(ownerCapabilities.shareSavedViews).toBe(true);
    expect(ownerCapabilities.manageWorkspaceSettings).toBe(true);

    const viewer = await createWorkspaceMember({
      role: "viewer",
    });
    mockAuthenticatedSession(viewer.user);
    const viewerResponse = await app.request(
      `/api/capabilities?workspaceId=${viewer.workspace.id}`,
    );
    const viewerCapabilities = await viewerResponse.json();
    expect(viewerCapabilities.shareSavedViews).toBe(false);
    expect(viewerCapabilities.manageWorkspaceSettings).toBe(false);
  });

  it("exposes the per-area settings capabilities the APIs enforce (M9)", async () => {
    const { app } = createApp();
    const read = async (role: "owner" | "manager" | "viewer") => {
      const member = await createWorkspaceMember({ role });
      mockAuthenticatedSession(member.user);
      const response = await app.request(
        `/api/capabilities?workspaceId=${member.workspace.id}`,
      );
      return response.json();
    };
    const owner = await read("owner");
    expect([
      owner.manageRoles,
      owner.manageWebhooks,
      owner.manageApiKeys,
      owner.manageCustomFields,
    ]).toEqual([true, true, true, true]);
    // A manager manages webhooks and custom fields, but not role definitions or service API keys.
    const manager = await read("manager");
    expect([
      manager.manageRoles,
      manager.manageWebhooks,
      manager.manageApiKeys,
      manager.manageCustomFields,
    ]).toEqual([false, true, false, true]);
    const viewer = await read("viewer");
    expect([
      viewer.manageRoles,
      viewer.manageWebhooks,
      viewer.manageApiKeys,
      viewer.manageCustomFields,
    ]).toEqual([false, false, false, false]);
    // organisation:manage gates the Customer organisations settings entry: managers hold it.
    expect([
      owner.manageOrganisations,
      manager.manageOrganisations,
      viewer.manageOrganisations,
    ]).toEqual([true, true, false]);
    // P5 entries follow their own API capability: manage_rates (finance/admin), workflow:manage
    // and budget:read (a viewer reads budgets, but never manages rates or workflows).
    expect([
      owner.manageRates,
      owner.manageWorkflows,
      owner.readBudgets,
    ]).toEqual([true, true, true]);
    expect([
      viewer.manageRates,
      viewer.manageWorkflows,
      typeof viewer.readBudgets,
    ]).toEqual([false, false, "boolean"]);
  });

  it("scopes to the requested workspace -- same user, different roles in two workspaces, different answers (A1-P4)", async () => {
    const owner = await createWorkspaceMember({
      workspaceName: "Workspace Owner-side",
      role: "owner",
    });
    const { user } = owner;
    const viewerSide = await createWorkspaceMember({
      workspaceName: "Workspace Viewer-side",
      role: "owner",
    });
    // Same user, ALSO a viewer in the second workspace.
    await addMembership(user.id, viewerSide.workspace.id, "viewer");

    mockAuthenticatedSession(user);
    const { app } = createApp();

    const asOwner = await app.request(
      `/api/capabilities?workspaceId=${owner.workspace.id}`,
    );
    const asViewer = await app.request(
      `/api/capabilities?workspaceId=${viewerSide.workspace.id}`,
    );
    expect(asOwner.status).toBe(200);
    expect(asViewer.status).toBe(200);

    const ownerCaps = (await asOwner.json()) as Record<string, boolean>;
    const viewerCaps = (await asViewer.json()) as Record<string, boolean>;

    expect(ownerCaps.deleteWorkspace).toBe(true);
    expect(viewerCaps.deleteWorkspace).toBe(false);
    expect(ownerCaps).not.toEqual(viewerCaps);
  });

  it("refuses a caller who is not a member of the requested workspace", async () => {
    const { workspace } = await createWorkspaceMember();
    const outsider = await createWorkspaceMember();

    mockAuthenticatedSession(outsider.user);
    const { app } = createApp();

    const response = await app.request(
      `/api/capabilities?workspaceId=${workspace.id}`,
    );
    expect(response.status).toBe(403);
  });

  it("400s when no workspace is specified", async () => {
    const { user } = await createWorkspaceMember();
    mockAuthenticatedSession(user);
    const { app } = createApp();

    const response = await app.request("/api/capabilities");
    expect(response.status).toBe(400);
  });

  it("has no residual randomness -- a random unrelated workspace id string never resolves", async () => {
    const { user } = await createWorkspaceMember();
    mockAuthenticatedSession(user);
    const { app } = createApp();

    const response = await app.request(
      `/api/capabilities?workspaceId=${randomUUID()}`,
    );
    expect(response.status).toBe(403);
  });
});

describe("project-scoped work capability introspection", () => {
  it.each(["owner", "admin", "manager", "custom"] as const)(
    "project overrides preserve workspace rights for %s and limit custom roles",
    async (role) => {
      const actor =
        role === "custom"
          ? await createProjectLimitedWorkspaceMember({ role: "owner" })
          : await createWorkspaceMember({ role });
      const first = await createProjectFixture({
        workspaceId: actor.workspace.id,
      });
      const second = await createProjectFixture({
        workspaceId: actor.workspace.id,
      });
      const person = await db.query.personTable.findFirst({
        where: eq(schema.personTable.userId, actor.user.id),
      });
      expect(person).toBeDefined();
      for (const [project, caps] of [
        [first.project, ["project:read", "work_item:read", "comment:create"]],
        [
          second.project,
          ["project:read", "work_item:read", "work_item:update"],
        ],
      ] as const) {
        const roleId = randomUUID();
        await db.insert(schema.roleTable).values({
          id: roleId,
          key: roleId,
          name: "Scoped test",
          rank: 1,
          scope: "project",
          workspaceId: actor.workspace.id,
          capabilities: [...caps],
        });
        await db.insert(schema.membershipTable).values({
          id: randomUUID(),
          personId: person?.id ?? "missing-person",
          scope: "project",
          scopeId: project.id,
          roleId,
        });
      }
      mockAuthenticatedSession(actor.user);
      const { app } = createApp();
      const workspace = await app.request(
        `/api/capabilities?workspaceId=${actor.workspace.id}`,
      );
      expect(workspace.status).toBe(200);
      expect((await workspace.json()).updateTasks).toBe(true);
      const readOnly = await app.request(
        `/api/capabilities?workspaceId=${actor.workspace.id}&projectId=${first.project.id}`,
      );
      expect(readOnly.status).toBe(200);
      expect(await readOnly.json()).toMatchObject({
        updateTasks: role !== "custom",
        assignTasks: role !== "custom",
        setPriorityTasks: role !== "custom",
        createPublicComments: true,
      });
      const editable = await app.request(
        `/api/capabilities?workspaceId=${actor.workspace.id}&projectId=${second.project.id}`,
      );
      expect(editable.status).toBe(200);
      expect(await editable.json()).toMatchObject({
        updateTasks: true,
        assignTasks: role !== "custom",
        setPriorityTasks: role !== "custom",
      });
    },
  );

  it("a custom workspace role's capabilities (the canonical role row) are the strict authority, and a project role still decides inside its project", async () => {
    const actor = await createWorkspaceMember({
      role: "custom-editor",
    });
    // Owner decision, 23 Oct: a custom role's capabilities live in the canonical `role` row.
    await upsertWorkspaceRoleRows(actor.workspace.id, "custom-editor", {
      work_item: ["read", "update"],
    });
    const { project } = await createProjectFixture({
      workspaceId: actor.workspace.id,
    });
    const person = await db.query.personTable.findFirst({
      where: eq(schema.personTable.userId, actor.user.id),
    });
    expect(person).toBeDefined();
    const roleId = randomUUID();
    await db.insert(schema.roleTable).values({
      id: roleId,
      key: roleId,
      name: "Project editor",
      rank: 1,
      scope: "project",
      workspaceId: actor.workspace.id,
      capabilities: ["project:read", "work_item:read", "work_item:update"],
    });
    await db.insert(schema.membershipTable).values({
      id: randomUUID(),
      personId: person?.id ?? "missing-person",
      scope: "project",
      scopeId: project.id,
      roleId,
    });
    mockAuthenticatedSession(actor.user);
    const { app } = createApp();
    const legacy = await app.request(
      `/api/capabilities?workspaceId=${actor.workspace.id}`,
    );
    expect((await legacy.json()).updateTasks).toBe(true);
    const scoped = await app.request(
      `/api/capabilities?workspaceId=${actor.workspace.id}&projectId=${project.id}`,
    );
    expect(scoped.status).toBe(200);
    expect((await scoped.json()).updateTasks).toBe(true);
  });

  it("makes missing, deleted and other-workspace projects indistinguishable", async () => {
    const actor = await createWorkspaceMember({ role: "owner" });
    const other = await createWorkspaceMember({ role: "owner" });
    const cross = await createProjectFixture({
      workspaceId: other.workspace.id,
    });
    const deleted = await createProjectFixture({
      workspaceId: actor.workspace.id,
    });
    await db
      .update(schema.projectTable)
      .set({ deletedAt: new Date() })
      .where(eq(schema.projectTable.id, deleted.project.id));
    mockAuthenticatedSession(actor.user);
    const { app } = createApp();
    for (const id of [
      "missing-project",
      cross.project.id,
      deleted.project.id,
    ]) {
      const response = await app.request(
        `/api/capabilities?workspaceId=${actor.workspace.id}&projectId=${id}`,
      );
      expect(response.status).toBe(404);
      expect(await response.text()).toBe("Project not found");
    }
  });
});

describe("time and budget capabilities (R6-02, R6-08)", () => {
  it("reports logTime from time_entry:create: the built-in viewer lacks it, a member holds it", async () => {
    const viewer = await createWorkspaceMember({
      role: "viewer",
    });
    const member = await createWorkspaceMember({
      role: "member",
    });
    const { app } = createApp();
    const read = async (user: typeof viewer.user, workspaceId: string) => {
      mockAuthenticatedSession(user);
      const response = await app.request(
        `/api/capabilities?workspaceId=${workspaceId}`,
      );
      expect(response.status).toBe(200);
      return (await response.json()) as Record<string, boolean>;
    };
    expect((await read(viewer.user, viewer.workspace.id)).logTime).toBe(false);
    expect((await read(member.user, member.workspace.id)).logTime).toBe(true);
  });

  it("resolves readBudgets for the selected project when projectId is given", async () => {
    const member = await createWorkspaceMember({
      role: "member",
    });
    const viewer = await createWorkspaceMember({
      role: "viewer",
    });
    const memberProject = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    const viewerProject = await createProjectFixture({
      workspaceId: viewer.workspace.id,
    });
    await grantProjectRole(member.user.id, memberProject.project.id, [
      "project:read",
      "budget:read",
    ]);
    await grantProjectRole(viewer.user.id, viewerProject.project.id, [
      "project:read",
    ]);
    const { app } = createApp();
    mockAuthenticatedSession(member.user);
    const allowed = await app.request(
      `/api/capabilities?workspaceId=${member.workspace.id}&projectId=${memberProject.project.id}`,
    );
    expect(allowed.status).toBe(200);
    expect(
      ((await allowed.json()) as { readBudgets: boolean }).readBudgets,
    ).toBe(true);
    mockAuthenticatedSession(viewer.user);
    const denied = await app.request(
      `/api/capabilities?workspaceId=${viewer.workspace.id}&projectId=${viewerProject.project.id}`,
    );
    expect(denied.status).toBe(200);
    expect(
      ((await denied.json()) as { readBudgets: boolean }).readBudgets,
    ).toBe(false);
  });
});

describe("project-scoped assignTasks capability", () => {
  it("reports assignTasks true for workspace member or viewer granted project-lead, and false on member-only or narrowed projects", async () => {
    const member = await createWorkspaceMember({ role: "member" });
    const viewer = await createWorkspaceMember({ role: "viewer" });
    const lead = await createWorkspaceMember({ role: "lead" });
    const leadNow = new Date();
    await db.insert(schema.workspaceRoleTable).values({
      workspaceId: lead.workspace.id,
      role: "lead",
      permission: JSON.stringify({}),
      isSystem: true,
      createdAt: leadNow,
      updatedAt: leadNow,
    });

    const memberLeadProject = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    const memberPlainProject = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    const viewerLeadProject = await createProjectFixture({
      workspaceId: viewer.workspace.id,
    });
    const leadNarrowedProject = await createProjectFixture({
      workspaceId: lead.workspace.id,
    });

    await grantProjectRole(member.user.id, memberLeadProject.project.id, [
      ...BUILT_IN_ROLES.lead.capabilities,
    ]);
    await grantProjectRole(member.user.id, memberPlainProject.project.id, [
      ...BUILT_IN_ROLES.member.capabilities,
    ]);
    await grantProjectRole(viewer.user.id, viewerLeadProject.project.id, [
      ...BUILT_IN_ROLES.lead.capabilities,
    ]);
    await grantProjectRole(lead.user.id, leadNarrowedProject.project.id, [
      ...BUILT_IN_ROLES.member.capabilities,
    ]);

    const { app } = createApp();

    mockAuthenticatedSession(member.user);
    const memberWorkspace = await app.request(
      `/api/capabilities?workspaceId=${member.workspace.id}`,
    );
    expect(memberWorkspace.status).toBe(200);
    expect(
      ((await memberWorkspace.json()) as { assignTasks: boolean }).assignTasks,
    ).toBe(false);

    const memberLead = await app.request(
      `/api/capabilities?workspaceId=${member.workspace.id}&projectId=${memberLeadProject.project.id}`,
    );
    expect(memberLead.status).toBe(200);
    expect(
      ((await memberLead.json()) as { assignTasks: boolean }).assignTasks,
    ).toBe(true);

    const memberPlain = await app.request(
      `/api/capabilities?workspaceId=${member.workspace.id}&projectId=${memberPlainProject.project.id}`,
    );
    expect(memberPlain.status).toBe(200);
    expect(
      ((await memberPlain.json()) as { assignTasks: boolean }).assignTasks,
    ).toBe(false);

    mockAuthenticatedSession(viewer.user);
    const viewerLead = await app.request(
      `/api/capabilities?workspaceId=${viewer.workspace.id}&projectId=${viewerLeadProject.project.id}`,
    );
    expect(viewerLead.status).toBe(200);
    expect(
      ((await viewerLead.json()) as { assignTasks: boolean }).assignTasks,
    ).toBe(true);

    mockAuthenticatedSession(lead.user);
    const leadNarrowed = await app.request(
      `/api/capabilities?workspaceId=${lead.workspace.id}&projectId=${leadNarrowedProject.project.id}`,
    );
    expect(leadNarrowed.status).toBe(200);
    expect(
      ((await leadNarrowed.json()) as { assignTasks: boolean }).assignTasks,
    ).toBe(false);
  });

  it("reports assignTasks false for a staff-side workspace customer role even with project-lead", async () => {
    const owner = await createWorkspaceMember({ role: "owner" });
    const { project } = await createProjectFixture({
      workspaceId: owner.workspace.id,
    });
    const customerUser = await createWorkspaceMember({ role: "member" });
    await db.insert(schema.workspaceUserTable).values({
      workspaceId: owner.workspace.id,
      userId: customerUser.user.id,
      role: "customer",
      joinedAt: new Date(),
    });
    await grantProjectRole(customerUser.user.id, project.id, [
      ...BUILT_IN_ROLES.lead.capabilities,
    ]);

    mockAuthenticatedSession(customerUser.user);
    const { app } = createApp();
    const response = await app.request(
      `/api/capabilities?workspaceId=${owner.workspace.id}&projectId=${project.id}`,
    );
    expect(response.status).toBe(200);
    expect(
      ((await response.json()) as { assignTasks: boolean }).assignTasks,
    ).toBe(false);
  });

  it("reports assignTasks false on an archived project even for a project-lead", async () => {
    const owner = await createWorkspaceMember({ role: "owner" });
    const { project } = await createProjectFixture({
      workspaceId: owner.workspace.id,
    });
    const leadUser = await createWorkspaceMember({ role: "member" });
    await db.insert(schema.workspaceUserTable).values({
      workspaceId: owner.workspace.id,
      userId: leadUser.user.id,
      role: "member",
      joinedAt: new Date(),
    });
    await db.insert(schema.workspaceRoleTable).values({
      workspaceId: owner.workspace.id,
      role: "member",
      permission: JSON.stringify({}),
      isSystem: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await grantProjectRole(leadUser.user.id, project.id, [
      ...BUILT_IN_ROLES.lead.capabilities,
    ]);
    await db
      .update(schema.projectTable)
      .set({ archivedAt: new Date() })
      .where(eq(schema.projectTable.id, project.id));

    mockAuthenticatedSession(leadUser.user);
    const { app } = createApp();
    const response = await app.request(
      `/api/capabilities?workspaceId=${owner.workspace.id}&projectId=${project.id}`,
    );
    expect(response.status).toBe(200);
    expect(
      ((await response.json()) as { assignTasks: boolean }).assignTasks,
    ).toBe(false);
  });
});

describe("GET /api/capabilities/effective", () => {
  it("answers 400, not 500, for a NUL-bearing projectId", async () => {
    await enableRemoteMcp();
    const member = await createWorkspaceMember({ role: "member" });
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    await grantProjectRole(member.user.id, project.id, ["project:read"]);
    const key = await createPersonalApiKey(
      { userId: member.user.id },
      {
        name: "MCP effective capabilities",
        capabilities: ["project:read"],
        isMcp: true,
      },
    );
    const { app } = createApp();
    const headers = { Authorization: `Bearer ${key.key}` };
    const control = await app.request(
      `/api/capabilities/effective?workspaceId=${member.workspace.id}&projectId=${project.id}`,
      { headers },
    );
    expect(control.status, await control.clone().text()).toBe(200);
    for (const projectId of ["%00", "%00x"]) {
      const response = await app.request(
        `/api/capabilities/effective?workspaceId=${member.workspace.id}&projectId=${projectId}`,
        { headers },
      );
      expect(response.status, projectId).toBe(400);
    }
  });

  it("excludes other credentials, filters instance-tier capabilities, and refuses a deleted project", async () => {
    await enableRemoteMcp();
    const member = await createWorkspaceMember({ role: "member" });
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    await grantProjectRole(member.user.id, project.id, ["project:read"]);
    mockAuthenticatedSession(member.user);
    const { app } = createApp();
    const path = `/api/capabilities/effective?workspaceId=${member.workspace.id}&projectId=${project.id}`;

    const session = await app.request(path);
    expect(session.status).toBe(403);
    const customer = await createCustomerPrincipal();
    await db.insert(schema.workspaceUserTable).values({
      workspaceId: member.workspace.id,
      userId: customer.user.id,
      role: "viewer",
      joinedAt: new Date(),
    });
    mockAuthenticatedSession(customer.user);
    const customerSession = await app.request(path);
    expect(customerSession.status).toBe(403);

    mockAnonymousSession();
    const serviceKeyOwner = await createWorkspaceMember({ role: "owner" });
    await db.insert(schema.workspaceUserTable).values({
      workspaceId: member.workspace.id,
      userId: serviceKeyOwner.user.id,
      role: "owner",
      joinedAt: new Date(),
    });
    const serviceKey = await createServiceApiKey(
      { userId: serviceKeyOwner.user.id },
      member.workspace.id,
      {
        name: "Workspace service effective capabilities",
        capabilities: ["workspace:read", "project:read"],
      },
    );
    const service = await app.request(path, {
      headers: { "x-api-key": serviceKey.key },
    });
    expect(service.status).toBe(403);

    const plainKey = await createPersonalApiKey(
      { userId: member.user.id },
      {
        name: "Plain effective capabilities key",
        capabilities: ["project:read"],
      },
    );
    const plain = await app.request(path, {
      headers: { Authorization: `Bearer ${plainKey.key}` },
    });
    expect(plain.status).toBe(403);

    const key = await createPersonalApiKey(
      { userId: member.user.id },
      {
        name: "MCP effective capabilities boundary",
        capabilities: ["project:read"],
        isMcp: true,
      },
    );
    const headers = { Authorization: `Bearer ${key.key}` };
    const control = await app.request(path, { headers });
    expect(control.status, await control.clone().text()).toBe(200);
    expect(await control.json()).toEqual({ capabilities: ["project:read"] });

    await db
      .update(schema.userTable)
      .set({ role: "admin" })
      .where(eq(schema.userTable.id, member.user.id));
    const instanceKey = await createPersonalApiKey(
      { userId: member.user.id },
      {
        name: "MCP effective capabilities instance filter",
        capabilities: ["instance:admin", "project:read"],
        isMcp: true,
      },
    );
    const instanceFiltered = await app.request(path, {
      headers: { Authorization: `Bearer ${instanceKey.key}` },
    });
    expect(instanceFiltered.status, await instanceFiltered.clone().text()).toBe(
      200,
    );
    expect(await instanceFiltered.json()).toEqual({
      capabilities: ["project:read"],
    });

    await db
      .update(schema.projectTable)
      .set({ deletedAt: new Date() })
      .where(eq(schema.projectTable.id, project.id));
    const deleted = await app.request(path, { headers });
    expect(deleted.status).toBe(404);
  });
});
