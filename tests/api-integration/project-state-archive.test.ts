import { and, eq, isNull } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { seedProjectStates } from "../../apps/api/src/utils/seed-project-states";
import { seedWorkspaceDefaults } from "../../apps/api/src/utils/seed-workspace-defaults";
import { createWorkItem } from "../../apps/api/src/work-item/controllers/create-work-item";
import { mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
  grantProjectRole,
  requireRow,
} from "./helpers/fixtures";
import { addMember } from "./helpers/reach-world";

beforeEach(resetTestDatabase);
afterEach(() => {
  vi.restoreAllMocks();
});

async function setupTwoProjects() {
  const owner = await createWorkspaceMember({ role: "owner" });
  await seedWorkspaceDefaults(owner.workspace.id);
  const { project: projectA } = await createProjectFixture({
    workspaceId: owner.workspace.id,
  });
  const { project: projectB } = await createProjectFixture({
    workspaceId: owner.workspace.id,
  });
  await grantProjectRole(owner.user.id, projectA.id, [
    "project:read",
    "project:manage_settings",
  ]);
  await grantProjectRole(owner.user.id, projectB.id, [
    "project:read",
    "project:manage_settings",
  ]);
  await seedProjectStates(projectA.id, owner.workspace.id);
  await seedProjectStates(projectB.id, owner.workspace.id);
  return { owner, projectA, projectB };
}

describe("DELETE /api/projects/{projectId}/states/{stateId} (#1459)", () => {
  it("archives a non-default unused state for one project only, compacts positions, audits, and allows re-adding", async () => {
    const { owner, projectA, projectB } = await setupTwoProjects();
    const { app } = createApp();
    mockAuthenticatedSession(owner.user);

    const statesBefore = await db
      .select()
      .from(schema.stateTable)
      .where(
        and(
          eq(schema.stateTable.projectId, projectA.id),
          isNull(schema.stateTable.archivedAt),
        ),
      );
    const statesBBefore = await db
      .select()
      .from(schema.stateTable)
      .where(
        and(
          eq(schema.stateTable.projectId, projectB.id),
          isNull(schema.stateTable.archivedAt),
        ),
      );
    const target = requireRow(
      statesBefore.filter((s) => !s.isDefault),
      "non-default state",
    );

    const res = await app.request(
      `/api/projects/${projectA.id}/states/${target.id}`,
      { method: "DELETE" },
    );
    expect(res.status).toBe(200);
    const remaining = (await res.json()) as Array<{
      id: string;
      position: number;
    }>;
    expect(remaining).toHaveLength(statesBefore.length - 1);
    expect(remaining.some((s) => s.id === target.id)).toBe(false);
    expect(remaining.map((s) => s.position)).toEqual(
      remaining.map((_, i) => i),
    );

    // Other project in the same workspace is untouched.
    const statesBAfter = await db
      .select()
      .from(schema.stateTable)
      .where(
        and(
          eq(schema.stateTable.projectId, projectB.id),
          isNull(schema.stateTable.archivedAt),
        ),
      );
    expect(statesBAfter).toHaveLength(statesBBefore.length);

    // Project stateSetMode is now override.
    const [projRow] = await db
      .select({ stateSetMode: schema.projectTable.stateSetMode })
      .from(schema.projectTable)
      .where(eq(schema.projectTable.id, projectA.id));
    expect(projRow?.stateSetMode).toBe("override");

    // Audit row recorded with archivedAt.
    const auditRows = await db
      .select()
      .from(schema.auditLogTable)
      .where(
        and(
          eq(schema.auditLogTable.projectId, projectA.id),
          eq(schema.auditLogTable.action, "project.states_updated"),
        ),
      );
    expect(auditRows.length).toBeGreaterThan(0);
    const latestAudit = auditRows[auditRows.length - 1];
    expect(
      (latestAudit?.after as { changedFields?: string[] } | null)
        ?.changedFields,
    ).toContain("archivedAt");

    // Archiving again returns 404.
    const secondDelete = await app.request(
      `/api/projects/${projectA.id}/states/${target.id}`,
      { method: "DELETE" },
    );
    expect(secondDelete.status).toBe(404);

    // Template is now available to add back.
    const tplRes = await app.request(
      `/api/projects/${projectA.id}/state-templates`,
    );
    expect(tplRes.status).toBe(200);
    const templates = (await tplRes.json()) as Array<{
      id: string;
      inUse: boolean;
    }>;
    const archivedTpl = templates.find((t) => t.id === target.stateTemplateId);
    expect(archivedTpl?.inUse).toBe(false);

    // Re-adding unarchives the existing row without duplicating it.
    const readdRes = await app.request(`/api/projects/${projectA.id}/states`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ stateTemplateId: target.stateTemplateId }),
    });
    expect(readdRes.status).toBe(200);
    const rowsForTemplate = await db
      .select()
      .from(schema.stateTable)
      .where(
        and(
          eq(schema.stateTable.projectId, projectA.id),
          eq(schema.stateTable.stateTemplateId, target.stateTemplateId),
        ),
      );
    expect(rowsForTemplate).toHaveLength(1);
    expect(rowsForTemplate[0]?.archivedAt).toBeNull();
  });

  it("refuses 409 for default state, in-use state, and last active state", async () => {
    const { owner, projectA } = await setupTwoProjects();
    const { app } = createApp();
    mockAuthenticatedSession(owner.user);

    const states = await db
      .select()
      .from(schema.stateTable)
      .where(
        and(
          eq(schema.stateTable.projectId, projectA.id),
          isNull(schema.stateTable.archivedAt),
        ),
      );
    const defaultState = requireRow(
      states.filter((s) => s.isDefault),
      "default state",
    );
    const nonDefaults = states.filter((s) => !s.isDefault);
    const inUseState = requireRow(nonDefaults, "in-use state");

    // 1. Default state -> 409 project_state_is_default
    const defaultRes = await app.request(
      `/api/projects/${projectA.id}/states/${defaultState.id}`,
      { method: "DELETE" },
    );
    expect(defaultRes.status).toBe(409);
    expect(await defaultRes.text()).toContain("project_state_is_default");

    // 2. State with a work item -> 409 project_state_in_use
    const type = requireRow(
      await db
        .select()
        .from(schema.workItemTypeTable)
        .where(
          and(
            eq(schema.workItemTypeTable.workspaceId, owner.workspace.id),
            eq(schema.workItemTypeTable.key, "task"),
          ),
        ),
      "task type",
    );
    const item = await createWorkItem({
      projectId: projectA.id,
      workspaceId: owner.workspace.id,
      typeId: type.id,
      title: "Blocks state removal",
      actorId: owner.user.id,
      actorType: "person",
    });
    await db
      .update(schema.workItemTable)
      .set({ stateId: inUseState.id })
      .where(eq(schema.workItemTable.id, item.id));

    const inUseRes = await app.request(
      `/api/projects/${projectA.id}/states/${inUseState.id}`,
      { method: "DELETE" },
    );
    expect(inUseRes.status).toBe(409);
    expect(await inUseRes.text()).toContain("project_state_in_use");

    // Move item back to default, then archive every non-default state to test last_active.
    await db
      .update(schema.workItemTable)
      .set({ stateId: defaultState.id })
      .where(eq(schema.workItemTable.id, item.id));
    for (const s of nonDefaults) {
      const r = await app.request(
        `/api/projects/${projectA.id}/states/${s.id}`,
        { method: "DELETE" },
      );
      expect(r.status).toBe(200);
    }
    const lastRes = await app.request(
      `/api/projects/${projectA.id}/states/${defaultState.id}`,
      { method: "DELETE" },
    );
    expect(lastRes.status).toBe(409);
    expect(await lastRes.text()).toContain("project_state_last_active");
  });

  it("denies members (403) and cross-workspace callers (404)", async () => {
    const { owner, projectA } = await setupTwoProjects();
    const member = await addMember(owner.workspace.id, "member");
    await grantProjectRole(member.user.id, projectA.id, ["project:read"]);
    const outsider = await createWorkspaceMember({ role: "owner" });

    const states = await db
      .select()
      .from(schema.stateTable)
      .where(
        and(
          eq(schema.stateTable.projectId, projectA.id),
          isNull(schema.stateTable.archivedAt),
        ),
      );
    const target = requireRow(
      states.filter((s) => !s.isDefault),
      "non-default state",
    );

    const { app } = createApp();
    mockAuthenticatedSession(member.user);
    const memberRes = await app.request(
      `/api/projects/${projectA.id}/states/${target.id}`,
      { method: "DELETE" },
    );
    expect(memberRes.status).toBe(403);

    mockAuthenticatedSession(outsider.user);
    const outsiderRes = await app.request(
      `/api/projects/${projectA.id}/states/${target.id}`,
      { method: "DELETE" },
    );
    expect(outsiderRes.status).toBe(404);
  });
});
