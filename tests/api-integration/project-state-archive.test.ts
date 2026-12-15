import { randomUUID } from "node:crypto";
import { and, asc, eq, inArray, isNull } from "drizzle-orm";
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

/** Binds a fresh work item type to a published two-edge workflow — in-progress→done
 * open, in-progress→cancelled gated — and parks one item of that type in the
 * in-progress state, so archiving the done state removes the item's only offerable
 * exit for a non-change type. The spare exit is CAB-only by default; `riskGatedExit`
 * swaps `requiresCab` for a `change_risk_at_most` guard, which non-change items
 * equally cannot traverse (`changeRiskLevel` resolves null and fails closed). */
async function setupCabGatedExit(input: {
  workspaceId: string;
  projectId: string;
  isChange: boolean;
  riskGatedExit?: boolean;
}) {
  const template = async (key: string) =>
    requireRow(
      await db
        .select()
        .from(schema.stateTemplateTable)
        .where(
          and(
            eq(schema.stateTemplateTable.workspaceId, input.workspaceId),
            eq(schema.stateTemplateTable.key, key),
          ),
        ),
      `state template ${key}`,
    );
  const stateFor = async (templateId: string) =>
    requireRow(
      await db
        .select()
        .from(schema.stateTable)
        .where(
          and(
            eq(schema.stateTable.projectId, input.projectId),
            eq(schema.stateTable.stateTemplateId, templateId),
            isNull(schema.stateTable.archivedAt),
          ),
        ),
      `project state for template ${templateId}`,
    );

  const exitTemplate = await template("in-progress");
  const archivedTemplate = await template("done");
  const cabTemplate = await template("cancelled");
  const exitState = await stateFor(exitTemplate.id);
  const archivedState = await stateFor(archivedTemplate.id);
  const cabState = await stateFor(cabTemplate.id);

  const workflowId = `archive-cab-${randomUUID()}`;
  const versionId = `${workflowId}-v1`;
  await db.insert(schema.workflowTable).values({
    id: workflowId,
    workspaceId: input.workspaceId,
    key: workflowId,
    name: "Archive CAB fixture",
  });
  await db.insert(schema.workflowVersionTable).values({
    id: versionId,
    workflowId,
    number: 1,
    publishedAt: new Date(),
  });
  const spareExit = input.riskGatedExit
    ? {
        requiresCab: false,
        guards: [{ type: "change_risk_at_most", level: "low" }],
      }
    : { requiresCab: true };
  await db.insert(schema.workflowTransitionTable).values([
    {
      versionId,
      fromStateTemplateId: exitTemplate.id,
      toStateTemplateId: archivedTemplate.id,
      requiresCab: false,
    },
    {
      versionId,
      fromStateTemplateId: exitTemplate.id,
      toStateTemplateId: cabTemplate.id,
      ...spareExit,
    },
  ]);
  await db
    .update(schema.workflowTable)
    .set({ activeVersionId: versionId })
    .where(eq(schema.workflowTable.id, workflowId));

  const type = requireRow(
    await db
      .insert(schema.workItemTypeTable)
      .values({
        workspaceId: input.workspaceId,
        key: `archive-cab-${randomUUID()}`,
        name: "Archive CAB fixture type",
        category: "service",
        isChange: input.isChange,
        workflowId,
      })
      .returning(),
    "cab fixture type",
  );
  await db.insert(schema.workItemTable).values({
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    typeId: type.id,
    stateId: exitState.id,
    title: "Occupied state with a CAB-only spare exit",
    number: Math.floor(Math.random() * 1_000_000),
    key: `ACF-${randomUUID().slice(0, 8)}`,
  });
  return { exitState, archivedState, cabState };
}

describe("PUT /api/projects/{projectId}/states/{stateId}/archive (#1459)", () => {
  it("archives a non-default unused state for one project only, compacts positions, audits archive + restore, and exposes archived states only with includeArchived=true", async () => {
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
      )
      .orderBy(asc(schema.stateTable.position), asc(schema.stateTable.id));
    const statesBBefore = await db
      .select()
      .from(schema.stateTable)
      .where(
        and(
          eq(schema.stateTable.projectId, projectB.id),
          isNull(schema.stateTable.archivedAt),
        ),
      )
      .orderBy(asc(schema.stateTable.position), asc(schema.stateTable.id));
    const target = requireRow(
      statesBefore.filter((s) => !s.isDefault),
      "non-default state",
    );

    const res = await app.request(
      `/api/projects/${projectA.id}/states/${target.id}/archive`,
      { method: "PUT" },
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

    // Other project in the same workspace is completely untouched (row-by-row).
    const statesBAfter = await db
      .select()
      .from(schema.stateTable)
      .where(
        and(
          eq(schema.stateTable.projectId, projectB.id),
          isNull(schema.stateTable.archivedAt),
        ),
      )
      .orderBy(asc(schema.stateTable.position), asc(schema.stateTable.id));
    expect(statesBAfter).toEqual(statesBBefore);

    // Active GET hides archived state; includeArchived=true exposes it for audit history.
    const activeGet = await app.request(`/api/projects/${projectA.id}/states`);
    expect(activeGet.status).toBe(200);
    const activeIds = ((await activeGet.json()) as Array<{ id: string }>).map(
      (s) => s.id,
    );
    expect(activeIds).not.toContain(target.id);

    const allGet = await app.request(
      `/api/projects/${projectA.id}/states?includeArchived=true`,
    );
    expect(allGet.status).toBe(200);
    const allIds = ((await allGet.json()) as Array<{ id: string }>).map(
      (s) => s.id,
    );
    expect(allIds).toContain(target.id);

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
      )
      .orderBy(asc(schema.auditLogTable.seq));
    expect(auditRows.length).toBeGreaterThan(0);
    const latestAudit = auditRows[auditRows.length - 1];
    expect(
      (latestAudit?.after as { changedFields?: string[] } | null)
        ?.changedFields,
    ).toContain("archivedAt");

    // Archiving again returns 404.
    const secondArchive = await app.request(
      `/api/projects/${projectA.id}/states/${target.id}/archive`,
      { method: "PUT" },
    );
    expect(secondArchive.status).toBe(404);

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

    // Re-adding unarchives the existing row without duplicating it and records archivedAt in audit.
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

    const auditAfterRestore = await db
      .select()
      .from(schema.auditLogTable)
      .where(
        and(
          eq(schema.auditLogTable.projectId, projectA.id),
          eq(schema.auditLogTable.action, "project.states_updated"),
        ),
      )
      .orderBy(asc(schema.auditLogTable.seq));
    expect(auditAfterRestore).toHaveLength(auditRows.length + 1);
    const restoreAudit = auditAfterRestore[auditAfterRestore.length - 1];
    expect(restoreAudit?.seq ?? 0n).toBeGreaterThan(latestAudit?.seq ?? 0n);
    expect(
      (
        restoreAudit?.after as {
          changedFields?: string[];
          stateId?: string;
        } | null
      )?.stateId,
    ).toBe(target.id);
    expect(
      (restoreAudit?.after as { changedFields?: string[] } | null)
        ?.changedFields,
    ).toContain("archivedAt");
  });

  it("refuses 409 for default, in-use, pending scheduled transition, workflow-required exit, and last active state", async () => {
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
      `/api/projects/${projectA.id}/states/${defaultState.id}/archive`,
      { method: "PUT" },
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
      `/api/projects/${projectA.id}/states/${inUseState.id}/archive`,
      { method: "PUT" },
    );
    expect(inUseRes.status).toBe(409);
    expect(await inUseRes.text()).toContain("project_state_in_use");

    // 3. Pending scheduled transition targeting the state -> 409 project_state_scheduled_transition
    await db
      .update(schema.workItemTable)
      .set({ stateId: defaultState.id })
      .where(eq(schema.workItemTable.id, item.id));
    const [anyTransition] = await db
      .select({ id: schema.workflowTransitionTable.id })
      .from(schema.workflowTransitionTable)
      .limit(1);
    const [scheduled] = await db
      .insert(schema.scheduledTransitionTable)
      .values({
        projectId: projectA.id,
        workItemId: item.id,
        transitionId: requireRow(
          anyTransition ? [anyTransition] : [],
          "workflow transition",
        ).id,
        fromStateId: defaultState.id,
        toStateId: inUseState.id,
        dueAt: new Date(Date.now() + 60_000),
        state: "pending",
      })
      .returning({ id: schema.scheduledTransitionTable.id });

    const scheduledRes = await app.request(
      `/api/projects/${projectA.id}/states/${inUseState.id}/archive`,
      { method: "PUT" },
    );
    expect(scheduledRes.status).toBe(409);
    expect(await scheduledRes.text()).toContain(
      "project_state_scheduled_transition",
    );
    await db
      .update(schema.scheduledTransitionTable)
      .set({ state: "cancelled" })
      .where(
        eq(
          schema.scheduledTransitionTable.id,
          requireRow(scheduled ? [scheduled] : [], "scheduled").id,
        ),
      );

    // 4. Removing the last remaining workflow exit from the default state -> 409 project_state_workflow_required
    let workflowBlocked = false;
    for (const s of nonDefaults) {
      const r = await app.request(
        `/api/projects/${projectA.id}/states/${s.id}/archive`,
        { method: "PUT" },
      );
      if (r.status === 409) {
        expect(await r.text()).toContain("project_state_workflow_required");
        workflowBlocked = true;
      } else {
        expect(r.status).toBe(200);
      }
    }
    expect(workflowBlocked).toBe(true);

    // 5. Last active state in a single-state project -> 409 project_state_last_active
    const { project: soloProject } = await createProjectFixture({
      workspaceId: owner.workspace.id,
    });
    await grantProjectRole(owner.user.id, soloProject.id, [
      "project:read",
      "project:manage_settings",
    ]);
    const [soloState] = await db
      .insert(schema.stateTable)
      .values({
        projectId: soloProject.id,
        stateTemplateId: defaultState.stateTemplateId,
        position: 0,
        isDefault: true,
      })
      .returning({ id: schema.stateTable.id });
    const lastRes = await app.request(
      `/api/projects/${soloProject.id}/states/${requireRow(soloState ? [soloState] : [], "soloState").id}/archive`,
      { method: "PUT" },
    );
    expect(lastRes.status).toBe(409);
    expect(await lastRes.text()).toContain("project_state_last_active");
  });

  it("denies members (403), cross-workspace callers (404), and mismatched state IDs from sibling/foreign projects (404)", async () => {
    const { owner, projectA, projectB } = await setupTwoProjects();
    const member = await addMember(owner.workspace.id, "member");
    await grantProjectRole(member.user.id, projectA.id, ["project:read"]);
    const outsider = await createWorkspaceMember({ role: "owner" });
    await seedWorkspaceDefaults(outsider.workspace.id);
    const { project: foreignProject } = await createProjectFixture({
      workspaceId: outsider.workspace.id,
    });
    await seedProjectStates(foreignProject.id, outsider.workspace.id);

    const statesA = await db
      .select()
      .from(schema.stateTable)
      .where(
        and(
          eq(schema.stateTable.projectId, projectA.id),
          isNull(schema.stateTable.archivedAt),
        ),
      );
    const statesB = await db
      .select()
      .from(schema.stateTable)
      .where(
        and(
          eq(schema.stateTable.projectId, projectB.id),
          isNull(schema.stateTable.archivedAt),
        ),
      );
    const foreignStates = await db
      .select()
      .from(schema.stateTable)
      .where(
        and(
          eq(schema.stateTable.projectId, foreignProject.id),
          isNull(schema.stateTable.archivedAt),
        ),
      );
    const targetA = requireRow(
      statesA.filter((s) => !s.isDefault),
      "non-default state A",
    );
    const targetB = requireRow(
      statesB.filter((s) => !s.isDefault),
      "non-default state B",
    );
    const foreignState = requireRow(
      foreignStates.filter((s) => !s.isDefault),
      "foreign state",
    );

    const { app } = createApp();
    mockAuthenticatedSession(member.user);
    const memberRes = await app.request(
      `/api/projects/${projectA.id}/states/${targetA.id}/archive`,
      { method: "PUT" },
    );
    expect(memberRes.status).toBe(403);

    mockAuthenticatedSession(outsider.user);
    const outsiderRes = await app.request(
      `/api/projects/${projectA.id}/states/${targetA.id}/archive`,
      { method: "PUT" },
    );
    expect(outsiderRes.status).toBe(404);

    // Authorized owner on projectA supplying a sibling project's stateId -> 404
    mockAuthenticatedSession(owner.user);
    const siblingMismatch = await app.request(
      `/api/projects/${projectA.id}/states/${targetB.id}/archive`,
      { method: "PUT" },
    );
    expect(siblingMismatch.status).toBe(404);

    // Authorized owner on projectA supplying another workspace's stateId -> 404
    const foreignMismatch = await app.request(
      `/api/projects/${projectA.id}/states/${foreignState.id}/archive`,
      { method: "PUT" },
    );
    expect(foreignMismatch.status).toBe(404);

    // Non-existent random UUID -> 404
    const missingRes = await app.request(
      `/api/projects/${projectA.id}/states/${randomUUID()}/archive`,
      { method: "PUT" },
    );
    expect(missingRes.status).toBe(404);
  });

  it("refuses 409 when archiving would leave an occupied state with only a CAB-gated exit for a non-change type", async () => {
    const { owner, projectA } = await setupTwoProjects();
    const { archivedState } = await setupCabGatedExit({
      workspaceId: owner.workspace.id,
      projectId: projectA.id,
      isChange: false,
    });
    const { app } = createApp();
    mockAuthenticatedSession(owner.user);

    const res = await app.request(
      `/api/projects/${projectA.id}/states/${archivedState.id}/archive`,
      { method: "PUT" },
    );
    expect(res.status).toBe(409);
    expect(await res.text()).toContain("project_state_workflow_required");

    const [row] = await db
      .select({ archivedAt: schema.stateTable.archivedAt })
      .from(schema.stateTable)
      .where(eq(schema.stateTable.id, archivedState.id));
    expect(row?.archivedAt).toBeNull();
  });

  it("refuses 409 when archiving would leave an occupied state with only a change-risk-gated exit for a non-change type", async () => {
    const { owner, projectA } = await setupTwoProjects();
    const { archivedState } = await setupCabGatedExit({
      workspaceId: owner.workspace.id,
      projectId: projectA.id,
      isChange: false,
      riskGatedExit: true,
    });
    const { app } = createApp();
    mockAuthenticatedSession(owner.user);

    const res = await app.request(
      `/api/projects/${projectA.id}/states/${archivedState.id}/archive`,
      { method: "PUT" },
    );
    expect(res.status).toBe(409);
    expect(await res.text()).toContain("project_state_workflow_required");

    const [row] = await db
      .select({ archivedAt: schema.stateTable.archivedAt })
      .from(schema.stateTable)
      .where(eq(schema.stateTable.id, archivedState.id));
    expect(row?.archivedAt).toBeNull();
  });

  it("archives the same exit for a change type, whose CAB edge remains offerable", async () => {
    const { owner, projectA } = await setupTwoProjects();
    const { archivedState, cabState } = await setupCabGatedExit({
      workspaceId: owner.workspace.id,
      projectId: projectA.id,
      isChange: true,
    });
    const { app } = createApp();
    mockAuthenticatedSession(owner.user);

    const res = await app.request(
      `/api/projects/${projectA.id}/states/${archivedState.id}/archive`,
      { method: "PUT" },
    );
    expect(res.status, await res.clone().text()).toBe(200);

    const rows = await db
      .select({
        id: schema.stateTable.id,
        archivedAt: schema.stateTable.archivedAt,
      })
      .from(schema.stateTable)
      .where(
        and(
          eq(schema.stateTable.projectId, projectA.id),
          inArray(schema.stateTable.id, [archivedState.id, cabState.id]),
        ),
      );
    const byId = new Map(rows.map((row) => [row.id, row.archivedAt]));
    expect(byId.get(archivedState.id)).not.toBeNull();
    expect(byId.get(cabState.id)).toBeNull();
  });
});
