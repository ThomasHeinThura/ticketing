import { randomUUID } from "node:crypto";
import { BUILT_IN_ROLES } from "@taskdesk/permissions";
import { and, count, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import { invalidateFeatureFlagCache } from "../../apps/api/src/feature-flag/enforce";
import { createApp } from "../../apps/api/src/index";
import { mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
  grantProjectManageAccess,
  grantProjectRole,
  grantWorkItemProjectAccess,
  requireRow,
} from "./helpers/fixtures";
import { makeTeam } from "./helpers/p4-closeout";

/**
 * ST-3: exactly SLA policy, service calendar and the enabled state set inherit from the
 * workspace, and nothing else does. Disabling a workspace state that inheriting projects
 * still use is refused while work items use it (Thomas, 26 Oct).
 */

const json = (body: unknown, headers: Record<string, string> = {}) => ({
  method: "PATCH",
  headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify(body),
});

async function addWorkspaceUser(workspaceId: string, role: string) {
  const actor = await createWorkspaceMember({ role });
  await db.insert(schema.workspaceUserTable).values({
    workspaceId,
    userId: actor.user.id,
    role,
    joinedAt: new Date(),
  });
  return actor;
}

type Inheritance = {
  projectVersion: number;
  workspaceVersion: number;
  slaPolicy: Record<string, unknown>;
  serviceCalendar: Record<string, unknown>;
  states: { mode: string; activeTemplateIds: string[] };
};

async function world() {
  const owner = await createWorkspaceMember({ role: "admin" });
  const workspaceId = owner.workspace.id;
  const { project } = await createProjectFixture({ workspaceId });
  await grantProjectManageAccess(owner.user.id, project.id);
  await grantWorkItemProjectAccess(owner.user.id, project.id);
  mockAuthenticatedSession(owner.user);
  const { app } = createApp();
  const [policy, otherPolicy] = await db
    .insert(schema.slaPolicyTable)
    .values(
      ["Standard Support", "Premium Support"].map((name) => ({
        workspaceId,
        name,
      })),
    )
    .returning();
  const [calendar] = await db
    .insert(schema.serviceCalendarTable)
    .values({
      workspaceId,
      name: "Business hours",
      timezone: "UTC",
      windows: {},
      holidays: [],
    })
    .returning();
  if (!policy || !otherPolicy || !calendar) throw new Error("fixture missing");
  // A workspace default must have an active (published) version with a goal.
  const slaType = requireRow(
    await db
      .insert(schema.workItemTypeTable)
      .values({
        workspaceId,
        key: `sla-type-${randomUUID()}`,
        name: "Incident",
        category: "service",
      })
      .returning(),
    "sla work item type",
  );
  for (const row of [policy, otherPolicy]) {
    const version = requireRow(
      await db
        .insert(schema.slaPolicyVersionTable)
        .values({
          workspaceId,
          policyId: row.id,
          number: 1,
          calendarId: calendar.id,
          atRiskThresholdPct: 75,
        })
        .returning(),
      "sla policy version",
    );
    await db.insert(schema.slaGoalTable).values(
      (["first_response", "resolution"] as const).flatMap((metric) =>
        (["low", "medium", "high", "urgent"] as const).map((priority) => ({
          workspaceId,
          versionId: version.id,
          metric,
          workItemTypeId: slaType.id,
          priority,
          targetMinutes: 600,
        })),
      ),
    );
    await db
      .update(schema.slaPolicyVersionTable)
      .set({ effectiveFrom: new Date(Date.now() - 60_000) })
      .where(eq(schema.slaPolicyVersionTable.id, version.id));
    await db
      .update(schema.slaPolicyTable)
      .set({ activeVersionId: version.id })
      .where(eq(schema.slaPolicyTable.id, row.id));
  }
  const readInheritance = async () => {
    const response = await app.request(
      `/api/projects/${project.id}/settings/inheritance`,
    );
    expect(response.status, await response.clone().text()).toBe(200);
    return (await response.json()) as Inheritance;
  };
  const setWorkspaceDefaults = async (defaults: Record<string, string>) => {
    const read = await app.request(
      `/api/workspace/${workspaceId}/project-settings`,
    );
    expect(read.status, await read.clone().text()).toBe(200);
    const { version } = (await read.json()) as { version: number };
    const response = await app.request(
      `/api/workspace/${workspaceId}/project-settings`,
      json({ expectedVersion: version, ...defaults }),
    );
    expect(response.status, await response.clone().text()).toBe(200);
  };
  return {
    app,
    owner,
    workspaceId,
    project,
    policy,
    otherPolicy,
    calendar,
    readInheritance,
    setWorkspaceDefaults,
  };
}

beforeEach(async () => {
  await resetTestDatabase();
});

describe("project settings inheritance", () => {
  it("ST-3: only SLA policy, service calendar and the state set inherit from the workspace, and a project override stops inheriting", async () => {
    const w = await world();
    await w.setWorkspaceDefaults({
      defaultSlaPolicyId: w.policy.id,
      defaultServiceCalendarId: w.calendar.id,
    });

    const inherited = await w.readInheritance();
    // Exactly these three settings are inheritable; nothing else appears on the resource.
    expect(Object.keys(inherited).sort()).toEqual([
      "projectId",
      "projectVersion",
      "serviceCalendar",
      "slaPolicy",
      "states",
      "workspaceId",
      "workspaceVersion",
    ]);
    expect(inherited.slaPolicy).toMatchObject({
      mode: "inherit",
      source: "workspace",
      effectiveId: w.policy.id,
      effectiveName: "Standard Support",
    });
    expect(inherited.serviceCalendar).toMatchObject({
      mode: "inherit",
      source: "workspace",
      effectiveId: w.calendar.id,
      effectiveName: "Business hours",
    });
    expect(inherited.states.mode).toBe("inherit");

    // A workspace change reaches an inheriting project.
    await w.setWorkspaceDefaults({ defaultSlaPolicyId: w.otherPolicy.id });
    expect((await w.readInheritance()).slaPolicy).toMatchObject({
      source: "workspace",
      effectiveId: w.otherPolicy.id,
    });

    // An explicit project override wins and no longer follows the workspace.
    const current = await w.readInheritance();
    const overridden = await w.app.request(
      `/api/projects/${w.project.id}/settings/inheritance`,
      json({
        expectedProjectVersion: current.projectVersion,
        expectedWorkspaceVersion: current.workspaceVersion,
        slaPolicy: { mode: "override", id: w.policy.id },
      }),
    );
    expect(overridden.status, await overridden.clone().text()).toBe(200);
    await w.setWorkspaceDefaults({ defaultSlaPolicyId: w.otherPolicy.id });
    const afterOverride = await w.readInheritance();
    expect(afterOverride.slaPolicy).toMatchObject({
      mode: "override",
      source: "project",
      effectiveId: w.policy.id,
    });
    // The calendar was not overridden, so it still inherits.
    expect(afterOverride.serviceCalendar).toMatchObject({
      mode: "inherit",
      source: "workspace",
    });
  });

  it("ST-3: disabling a workspace state that inheriting projects still use is refused and lists the affected work items", async () => {
    const w = await world();
    const now = new Date();
    const templates = await db
      .insert(schema.stateTemplateTable)
      .values(
        [
          ["backlog", "Backlog"],
          ["started", "In progress"],
        ].map(([group, name]) => ({
          workspaceId: w.workspaceId,
          key: `${group}-${randomUUID()}`,
          name: name as string,
          group: group as string,
          createdAt: now,
          updatedAt: now,
        })),
      )
      .returning();
    const [backlog, started] = templates;
    if (!backlog || !started) throw new Error("state templates missing");
    const states = await db
      .insert(schema.stateTable)
      .values(
        templates.map((template, index) => ({
          projectId: w.project.id,
          stateTemplateId: template.id,
          isDefault: index === 0,
          createdAt: now,
          updatedAt: now,
        })),
      )
      .returning();
    const usedState = requireRow(
      states.filter((state) => state.stateTemplateId === started.id),
      "used state",
    );
    const type = requireRow(
      await db
        .insert(schema.workItemTypeTable)
        .values({
          workspaceId: w.workspaceId,
          key: `type-${randomUUID()}`,
          name: "Task",
          category: "delivery",
        })
        .returning(),
      "work item type",
    );
    const item = requireRow(
      await db
        .insert(schema.workItemTable)
        .values({
          workspaceId: w.workspaceId,
          projectId: w.project.id,
          typeId: type.id,
          stateId: usedState.id,
          number: 1,
          key: `ST3-${randomUUID().slice(0, 6)}`,
          title: "Still in progress",
        })
        .returning(),
      "work item",
    );

    const list = await w.app.request(
      `/api/workspace/${w.workspaceId}/state-templates`,
    );
    expect(list.status, await list.clone().text()).toBe(200);
    const { version } = (await list.json()) as { version: number };
    const refused = await w.app.request(
      `/api/workspace/${w.workspaceId}/state-templates/${started.id}`,
      json({ expectedVersion: version, enabled: false }),
    );
    expect(refused.status, await refused.clone().text()).toBe(409);
    const body = (await refused.json()) as {
      code: string;
      affectedItems: Array<{ key: string }>;
    };
    expect(body.code).toBe("state_in_use");
    expect(body.affectedItems.map((row) => row.key)).toEqual([item.key]);
    const [stillEnabled] = await db
      .select({ archivedAt: schema.stateTemplateTable.archivedAt })
      .from(schema.stateTemplateTable)
      .where(eq(schema.stateTemplateTable.id, started.id));
    expect(stillEnabled?.archivedAt).toBeNull();

    // Once no work item uses it, the same disable goes through.
    await db
      .update(schema.workItemTable)
      .set({
        stateId: requireRow(
          states.filter((state) => state.stateTemplateId === backlog.id),
          "backlog state",
        ).id,
      })
      .where(eq(schema.workItemTable.id, item.id));
    const allowed = await w.app.request(
      `/api/workspace/${w.workspaceId}/state-templates/${started.id}`,
      json({ expectedVersion: version, enabled: false }),
    );
    expect(allowed.status, await allowed.clone().text()).toBe(200);
  });

  it("honors a project manage_settings role on inheritance writes without workspace project update", async () => {
    const w = await world();
    const member = await addWorkspaceUser(w.workspaceId, "member");
    await grantProjectRole(member.user.id, w.project.id, [
      "project:manage_settings",
    ]);
    mockAuthenticatedSession(member.user);

    const current = await w.readInheritance();
    const updated = await w.app.request(
      `/api/projects/${w.project.id}/settings/inheritance`,
      json({
        expectedProjectVersion: current.projectVersion,
        expectedWorkspaceVersion: current.workspaceVersion,
        slaPolicy: { mode: "override", id: null },
      }),
    );
    expect(updated.status, await updated.clone().text()).toBe(200);
    const saved = (await updated.json()) as Inheritance;
    expect(saved.slaPolicy).toMatchObject({ mode: "override" });
    const inheritStates = await w.app.request(
      `/api/projects/${w.project.id}/state-set`,
      json({
        expectedProjectVersion: saved.projectVersion,
        expectedWorkspaceVersion: saved.workspaceVersion,
        mode: "inherit",
      }),
    );
    expect(inheritStates.status, await inheritStates.clone().text()).toBe(200);
  });

  it("narrows a workspace lead to the project role on inheritance writes", async () => {
    const w = await world();
    const lead = await addWorkspaceUser(w.workspaceId, "lead");
    // The editable lead role needs manage_settings in this workspace before the baseline can
    // prove what the later project-role override removes.
    await db
      .update(schema.roleTable)
      .set({
        capabilities: [
          ...BUILT_IN_ROLES.lead.capabilities,
          "project:manage_settings",
        ],
      })
      .where(
        and(
          eq(schema.roleTable.workspaceId, w.workspaceId),
          eq(schema.roleTable.scope, "workspace"),
          eq(schema.roleTable.key, "lead"),
        ),
      );
    // Owner-team membership supplies reach only; the workspace role supplies baseline authority.
    const ownerTeam = await makeTeam(w.workspaceId, [lead.user.id]);
    await db
      .update(schema.projectTable)
      .set({ ownerTeamId: ownerTeam.id })
      .where(eq(schema.projectTable.id, w.project.id));
    mockAuthenticatedSession(lead.user);
    const initial = await w.readInheritance();
    const baseline = await w.app.request(
      `/api/projects/${w.project.id}/settings/inheritance`,
      json({
        expectedProjectVersion: initial.projectVersion,
        expectedWorkspaceVersion: initial.workspaceVersion,
        slaPolicy: { mode: "override", id: null },
      }),
    );
    expect(baseline.status, await baseline.clone().text()).toBe(200);
    await grantProjectRole(lead.user.id, w.project.id, ["project:read"]);

    const current = await w.readInheritance();
    const inheritance = await w.app.request(
      `/api/projects/${w.project.id}/settings/inheritance`,
      json({
        expectedProjectVersion: current.projectVersion,
        expectedWorkspaceVersion: current.workspaceVersion,
        serviceCalendar: { mode: "override", id: null },
      }),
    );
    expect(inheritance.status, await inheritance.clone().text()).toBe(403);
    const stateSet = await w.app.request(
      `/api/projects/${w.project.id}/state-set`,
      json({
        expectedProjectVersion: current.projectVersion,
        expectedWorkspaceVersion: current.workspaceVersion,
        mode: "inherit",
      }),
    );
    expect(stateSet.status, await stateSet.clone().text()).toBe(403);
    const [row] = await db
      .select({
        serviceCalendarMode: schema.projectTable.serviceCalendarMode,
        stateSetMode: schema.projectTable.stateSetMode,
      })
      .from(schema.projectTable)
      .where(eq(schema.projectTable.id, w.project.id));
    expect(row).toMatchObject({
      serviceCalendarMode: "inherit",
      stateSetMode: "inherit",
    });
  });

  it("returns 409 on archived state-set adoption and leaves every persisted settings row unchanged", async () => {
    const w = await world();
    const now = new Date();
    const templates = await db
      .insert(schema.stateTemplateTable)
      .values(
        [
          ["backlog", "Custom backlog"],
          ["started", "Custom progress"],
        ].map(([group, name], index) => ({
          workspaceId: w.workspaceId,
          key: `archived-state-set-${index}-${randomUUID()}`,
          name: name as string,
          group: group as string,
          createdAt: now,
          updatedAt: now,
        })),
      )
      .returning();
    expect(templates).toHaveLength(2);
    const states = await db
      .insert(schema.stateTable)
      .values(
        templates.map((template, index) => ({
          projectId: w.project.id,
          stateTemplateId: template.id,
          position: index,
          isDefault: index === 0,
          createdAt: now,
          updatedAt: now,
        })),
      )
      .returning();
    expect(states).toHaveLength(2);
    await db
      .update(schema.projectTable)
      .set({ stateSetMode: "override" })
      .where(eq(schema.projectTable.id, w.project.id));
    const current = await w.readInheritance();
    const projectSnapshot = async () =>
      (
        await db
          .select({
            stateSetMode: schema.projectTable.stateSetMode,
            projectSettingsVersion: schema.projectTable.projectSettingsVersion,
          })
          .from(schema.projectTable)
          .where(eq(schema.projectTable.id, w.project.id))
      )[0];
    const stateSnapshot = async () =>
      (
        await db
          .select({
            id: schema.stateTable.id,
            stateTemplateId: schema.stateTable.stateTemplateId,
            position: schema.stateTable.position,
            isDefault: schema.stateTable.isDefault,
            archivedAt: schema.stateTable.archivedAt,
          })
          .from(schema.stateTable)
          .where(eq(schema.stateTable.projectId, w.project.id))
      ).sort((left, right) => left.id.localeCompare(right.id));
    const auditCount = async () =>
      (
        await db
          .select({ n: count() })
          .from(schema.auditLogTable)
          .where(
            and(
              eq(schema.auditLogTable.action, "project.settings_updated"),
              eq(schema.auditLogTable.entityId, w.project.id),
            ),
          )
      )[0]?.n;
    const beforeProject = await projectSnapshot();
    const beforeStates = await stateSnapshot();
    const beforeAuditCount = await auditCount();
    expect(beforeProject).toMatchObject({ stateSetMode: "override" });
    expect(beforeStates.some((state) => state.isDefault)).toBe(true);

    await db
      .update(schema.projectTable)
      .set({ archivedAt: new Date() })
      .where(eq(schema.projectTable.id, w.project.id));
    const response = await w.app.request(
      `/api/projects/${w.project.id}/state-set`,
      json({
        expectedProjectVersion: current.projectVersion,
        expectedWorkspaceVersion: current.workspaceVersion,
        mode: "inherit",
      }),
    );

    expect(response.status).toBe(409);
    expect(await response.text()).toContain("Project is archived");
    expect(await projectSnapshot()).toEqual(beforeProject);
    expect(await stateSnapshot()).toEqual(beforeStates);
    expect(await auditCount()).toBe(beforeAuditCount);
  });

  it("returns 409 on archived inheritance writes, 404 after deletion, and still replays a pre-archive key", async () => {
    const w = await world();
    const current = await w.readInheritance();
    const path = `/api/projects/${w.project.id}/settings/inheritance`;
    const body = {
      expectedProjectVersion: current.projectVersion,
      expectedWorkspaceVersion: current.workspaceVersion,
      slaPolicy: { mode: "override", id: null },
    };
    const first = await w.app.request(
      path,
      json(body, { "Idempotency-Key": "inheritance-before-archive" }),
    );
    expect(first.status, await first.clone().text()).toBe(200);

    await db
      .update(schema.projectTable)
      .set({ archivedAt: new Date() })
      .where(eq(schema.projectTable.id, w.project.id));
    const replay = await w.app.request(
      path,
      json(body, { "Idempotency-Key": "inheritance-before-archive" }),
    );
    expect(replay.status, await replay.clone().text()).toBe(200);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    const archived = await w.app.request(path, json(body));
    expect(archived.status).toBe(409);
    expect(await archived.text()).toContain("Project is archived");

    await db
      .update(schema.projectTable)
      .set({ deletedAt: new Date() })
      .where(eq(schema.projectTable.id, w.project.id));
    const deleted = await w.app.request(path, json(body));
    expect(deleted.status).toBe(404);
  });
});

describe("feature flag changes and persisted records", () => {
  it("ST-11: switching a feature off deletes no domain record and grants no permission", async () => {
    const w = await world();
    await w.setWorkspaceDefaults({
      defaultSlaPolicyId: w.policy.id,
      defaultServiceCalendarId: w.calendar.id,
    });
    const snapshot = async () => ({
      policies: (await db.select({ n: count() }).from(schema.slaPolicyTable))[0]
        ?.n,
      versions: (
        await db.select({ n: count() }).from(schema.slaPolicyVersionTable)
      )[0]?.n,
      goals: (await db.select({ n: count() }).from(schema.slaGoalTable))[0]?.n,
      calendars: (
        await db.select({ n: count() }).from(schema.serviceCalendarTable)
      )[0]?.n,
      // Full rows, so a role or membership widened in place is caught, not only an added one.
      roles: await db
        .select()
        .from(schema.workspaceRoleTable)
        .orderBy(schema.workspaceRoleTable.id),
      members: await db
        .select()
        .from(schema.workspaceUserTable)
        .orderBy(schema.workspaceUserTable.id),
      workspaceDefault: (
        await db
          .select({ id: schema.workspaceTable.defaultSlaPolicyId })
          .from(schema.workspaceTable)
          .where(eq(schema.workspaceTable.id, w.workspaceId))
      )[0]?.id,
    });
    const before = await snapshot();
    expect(before.policies).toBe(2);

    await db
      .insert(schema.instanceFeatureFlagTable)
      .values({ featureKey: "feature.sla", enabled: false })
      .onConflictDoUpdate({
        target: schema.instanceFeatureFlagTable.featureKey,
        set: { enabled: false },
      });
    invalidateFeatureFlagCache();

    // New use is gone ...
    const policies = await w.app.request(
      `/api/sla-policies?workspaceId=${w.workspaceId}`,
    );
    expect(policies.status).toBe(404);
    // ... but nothing persisted was deleted, and no role or membership was added or widened.
    expect(await snapshot()).toEqual(before);
    // The inherited default is still the stored, readable setting of the project.
    expect((await w.readInheritance()).slaPolicy).toMatchObject({
      source: "workspace",
      effectiveId: w.policy.id,
    });
  });
});
