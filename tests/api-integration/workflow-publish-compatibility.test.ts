/**
 * #1462 — workflow publication and project state compatibility. Strict `WF-9`
 * on bound publish (`workflow_version_strands_work_items`,
 * `workflow_version_scheduled_transition`, `workflow_state_template_deleted`),
 * the before/after delta refusals on every project/workspace state edit
 * (`project_state_*`/`workspace_state_*`), and the acyclic workspace-first lock
 * protocol that serializes publish against those edits in both directions.
 *
 * `seedProjectStates` marks the `unstarted`-group template (`to-do`) as the
 * project default, so every graph below gives `to-do` an exit edge.
 */
import { randomUUID } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { defaultWorkflowId } from "../../apps/api/src/utils/seed-default-workflow";
import { seedProjectStates } from "../../apps/api/src/utils/seed-project-states";
import { seedWorkspaceDefaults } from "../../apps/api/src/utils/seed-workspace-defaults";
import {
  executeSystemTransition,
  TransitionVersionConflictError,
} from "../../apps/api/src/work-item/controllers/transition-work-item";
import { mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
  grantProjectRole,
  grantWorkItemProjectAccess,
  requireRow,
} from "./helpers/fixtures";
import {
  captureBackendPid,
  createLockBarrier,
  waitForLockBlockedBy,
} from "./helpers/postgres-lock-wait";

beforeEach(resetTestDatabase);
afterEach(() => {
  vi.restoreAllMocks();
});

const json = (body: unknown): RequestInit => ({
  method: "PATCH",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

async function setupProject() {
  const owner = await createWorkspaceMember({ role: "owner" });
  await seedWorkspaceDefaults(owner.workspace.id);
  const { project } = await createProjectFixture({
    workspaceId: owner.workspace.id,
  });
  await grantProjectRole(owner.user.id, project.id, [
    "project:read",
    "project:manage_settings",
  ]);
  await seedProjectStates(project.id, owner.workspace.id);
  mockAuthenticatedSession(owner.user);
  return { owner, project };
}

async function templateFor(workspaceId: string, key: string) {
  return requireRow(
    await db
      .select()
      .from(schema.stateTemplateTable)
      .where(
        and(
          eq(schema.stateTemplateTable.workspaceId, workspaceId),
          eq(schema.stateTemplateTable.key, key),
        ),
      ),
    `template ${key}`,
  );
}

async function templatesFor<K extends string>(
  workspaceId: string,
  keys: K[],
): Promise<Record<K, string>> {
  const rows = await Promise.all(
    keys.map((key) => templateFor(workspaceId, key)),
  );
  return Object.fromEntries(
    rows.map((row, i) => {
      const key = keys.at(i);
      if (!key) throw new Error("template key/row mismatch");
      return [key, row.id];
    }),
  ) as Record<K, string>;
}

async function stateFor(projectId: string, stateTemplateId: string) {
  return requireRow(
    await db
      .select()
      .from(schema.stateTable)
      .where(
        and(
          eq(schema.stateTable.projectId, projectId),
          eq(schema.stateTable.stateTemplateId, stateTemplateId),
          isNull(schema.stateTable.archivedAt),
        ),
      ),
    `state for template ${stateTemplateId}`,
  );
}

type Edge = {
  from: string | null;
  to: string;
  requiresCab?: boolean;
  isReopen?: boolean;
  guards?: object[];
  effects?: object[];
};

/** Inserts a workflow, one version, its transitions, and a type bound to it. */
async function bindWorkflow(input: {
  workspaceId: string;
  edges: Edge[];
  isChange?: boolean;
  published?: boolean;
}) {
  const workflowId = `wfc-${randomUUID()}`;
  const versionId = `${workflowId}-v1`;
  await db.insert(schema.workflowTable).values({
    id: workflowId,
    workspaceId: input.workspaceId,
    key: workflowId,
    name: "#1462 compatibility fixture",
  });
  await db.insert(schema.workflowVersionTable).values({
    id: versionId,
    workflowId,
    number: 1,
    ...(input.published ? { publishedAt: new Date() } : {}),
  });
  await db.insert(schema.workflowTransitionTable).values(
    input.edges.map((edge) => ({
      versionId,
      fromStateTemplateId: edge.from,
      toStateTemplateId: edge.to,
      requiresCab: edge.requiresCab ?? false,
      isReopen: edge.isReopen ?? false,
      guards: edge.guards ?? [],
      effects: edge.effects ?? [],
    })),
  );
  if (input.published) {
    await db
      .update(schema.workflowTable)
      .set({ activeVersionId: versionId })
      .where(eq(schema.workflowTable.id, workflowId));
  }
  const type = requireRow(
    await db
      .insert(schema.workItemTypeTable)
      .values({
        workspaceId: input.workspaceId,
        key: `wfc-type-${randomUUID()}`,
        name: "#1462 fixture type",
        category: "service",
        isChange: input.isChange ?? false,
        workflowId,
      })
      .returning(),
    "fixture type",
  );
  return { workflowId, versionId, type };
}

async function addDraftVersion(
  workflowId: string,
  number: number,
  edges: Edge[],
) {
  const versionId = `${workflowId}-v${number}`;
  await db.insert(schema.workflowVersionTable).values({
    id: versionId,
    workflowId,
    number,
  });
  await db.insert(schema.workflowTransitionTable).values(
    edges.map((edge) => ({
      versionId,
      fromStateTemplateId: edge.from,
      toStateTemplateId: edge.to,
      requiresCab: edge.requiresCab ?? false,
      isReopen: edge.isReopen ?? false,
      guards: edge.guards ?? [],
      effects: edge.effects ?? [],
    })),
  );
  return versionId;
}

/** Parks one transition after its unlocked context prefetch, before any write lock. */
async function parkNextTransitionContext(workItemId: string) {
  const contextModule = await import(
    "../../apps/api/src/work-item/workflow-transition-context"
  );
  const originalLoad = contextModule.loadWorkflowTransitionContext;
  const barrier = createLockBarrier();
  let parkedOnce = false;
  const spy = vi
    .spyOn(contextModule, "loadWorkflowTransitionContext")
    .mockImplementation(async (id) => {
      const context = await originalLoad(id);
      if (!parkedOnce && id === workItemId) {
        parkedOnce = true;
        barrier.park();
        await barrier.releaseGate;
      }
      return context;
    });
  return { barrier, spy };
}

/** Parks one transition after its workspace fence, before its project lock. */
async function parkNextTransitionProjectLock(projectId: string) {
  const repository = await import("../../apps/api/src/work-item/repository");
  const originalLock = repository.lockProjectShareForTransition;
  const barrier = createLockBarrier();
  let parkedOnce = false;
  const spy = vi
    .spyOn(repository, "lockProjectShareForTransition")
    .mockImplementation(async (...args) => {
      if (!parkedOnce && args[1] === projectId) {
        parkedOnce = true;
        barrier.setBackendPid(await captureBackendPid(args[0]));
        barrier.park();
        await barrier.releaseGate;
      }
      return originalLock(...args);
    });
  return { barrier, spy };
}

async function publishVersion(workflowId: string, number: number) {
  const { app } = createApp();
  return app.request(
    `/api/workflows/${workflowId}/versions/${number}/publish`,
    {
      method: "POST",
    },
  );
}

async function archiveState(projectId: string, stateId: string) {
  const { app } = createApp();
  return app.request(`/api/projects/${projectId}/states/${stateId}/archive`, {
    method: "PUT",
  });
}

async function createState(projectId: string, stateTemplateId: string) {
  const { app } = createApp();
  return app.request(`/api/projects/${projectId}/states`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ stateTemplateId }),
  });
}

async function makeDefault(projectId: string, stateId: string) {
  const { app } = createApp();
  return app.request(`/api/projects/${projectId}/states/${stateId}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ isDefault: true }),
  });
}

async function toggleTemplate(
  workspaceId: string,
  templateId: string,
  enabled: boolean,
) {
  const { app } = createApp();
  const list = await app.request(
    `/api/workspace/${workspaceId}/state-templates`,
  );
  const { version } = (await list.json()) as { version: number };
  return app.request(
    `/api/workspace/${workspaceId}/state-templates/${templateId}`,
    json({ expectedVersion: version, enabled }),
  );
}

async function resetStateSet(projectId: string) {
  const [project] = await db
    .select({
      workspaceId: schema.projectTable.workspaceId,
      version: schema.projectTable.projectSettingsVersion,
    })
    .from(schema.projectTable)
    .where(eq(schema.projectTable.id, projectId));
  if (!project) throw new Error("project missing");
  const [workspace] = await db
    .select({ version: schema.workspaceTable.projectSettingsVersion })
    .from(schema.workspaceTable)
    .where(eq(schema.workspaceTable.id, project.workspaceId));
  const { app } = createApp();
  return app.request(`/api/projects/${projectId}/state-set`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      mode: "inherit",
      expectedProjectVersion: project.version,
      expectedWorkspaceVersion: workspace?.version ?? 0,
    }),
  });
}

async function expectPlainConflict(response: Response, code: string) {
  expect(response.status).toBe(409);
  expect(response.headers.get("content-type")).toContain("text/plain");
  expect(await response.text()).toBe(code);
}

async function insertWorkItem(input: {
  workspaceId: string;
  projectId: string;
  typeId: string;
  stateId: string;
  id?: string;
  parentId?: string;
}) {
  return requireRow(
    await db
      .insert(schema.workItemTable)
      .values({
        ...(input.id === undefined ? {} : { id: input.id }),
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        typeId: input.typeId,
        stateId: input.stateId,
        parentId: input.parentId ?? null,
        title: "Occupancy fixture",
        number: Math.floor(Math.random() * 1_000_000),
        key: `WFC-${randomUUID().slice(0, 8)}`,
      })
      .returning(),
    "work item",
  );
}

describe("#1462 publish: strict WF-9 refusals", () => {
  it("409 workflow_version_strands_work_items when the graph reaches a state with no exit", async () => {
    const { owner } = await setupProject();
    const t = await templatesFor(owner.workspace.id, [
      "to-do",
      "backlog",
      "in-progress",
    ]);
    const { workflowId } = await bindWorkflow({
      workspaceId: owner.workspace.id,
      // Default To Do reaches Backlog reaches In Progress, which has no exit.
      edges: [
        { from: t["to-do"], to: t.backlog },
        { from: t.backlog, to: t["in-progress"] },
      ],
    });
    const response = await publishVersion(workflowId, 1);
    expect(response.status).toBe(409);
    expect(await response.text()).toBe("workflow_version_strands_work_items");
  });

  it("409 workflow_version_scheduled_transition when a usable edge schedules into an archived state", async () => {
    const { owner, project } = await setupProject();
    const t = await templatesFor(owner.workspace.id, [
      "to-do",
      "backlog",
      "in-progress",
      "done",
      "cancelled",
    ]);
    // The project explicitly archives Cancelled — a schedule target, not an
    // optional target it never adopted.
    const cancelledState = await stateFor(project.id, t.cancelled);
    await db
      .update(schema.stateTable)
      .set({ archivedAt: new Date() })
      .where(eq(schema.stateTable.id, cancelledState.id));
    const { workflowId } = await bindWorkflow({
      workspaceId: owner.workspace.id,
      edges: [
        { from: t["to-do"], to: t.backlog },
        { from: t.backlog, to: t["in-progress"] },
        {
          from: t["in-progress"],
          to: t.done,
          effects: [
            {
              kind: "schedule_transition",
              toStateTemplateId: t.cancelled,
              afterMinutes: 60,
            },
          ],
        },
        { from: t.done, to: t["to-do"] },
      ],
    });
    const response = await publishVersion(workflowId, 1);
    expect(response.status).toBe(409);
    expect(await response.text()).toBe("workflow_version_scheduled_transition");
  });

  it("409 workflow_version_strands_work_items when a usable edge schedules into an otherwise unreachable active sink", async () => {
    const { owner } = await setupProject();
    const t = await templatesFor(owner.workspace.id, [
      "to-do",
      "backlog",
      "in-progress",
      "done",
    ]);
    const { workflowId } = await bindWorkflow({
      workspaceId: owner.workspace.id,
      edges: [
        { from: t["to-do"], to: t.backlog },
        { from: t.backlog, to: t["in-progress"] },
        {
          from: t["in-progress"],
          to: t["to-do"],
          effects: [
            {
              kind: "schedule_transition",
              toStateTemplateId: t.done,
              afterMinutes: 60,
            },
          ],
        },
      ],
    });
    const response = await publishVersion(workflowId, 1);
    expect(response.status).toBe(409);
    expect(await response.text()).toBe("workflow_version_strands_work_items");
  });

  it("409 workflow_version_strands_work_items when a live item holds a pending timer into a state whose exit v2 drops", async () => {
    const { owner, project } = await setupProject();
    const t = await templatesFor(owner.workspace.id, [
      "to-do",
      "in-progress",
      "done",
    ]);
    const bound = await bindWorkflow({
      workspaceId: owner.workspace.id,
      published: true,
      edges: [
        { from: t["to-do"], to: t["in-progress"] },
        { from: t["in-progress"], to: t["to-do"] },
        { from: t.done, to: t["to-do"] },
      ],
    });
    const inProgressState = await stateFor(project.id, t["in-progress"]);
    const doneState = await stateFor(project.id, t.done);
    const item = await insertWorkItem({
      workspaceId: owner.workspace.id,
      projectId: project.id,
      typeId: bound.type.id,
      stateId: inProgressState.id,
    });
    const [timerTransition] = await db
      .select({ id: schema.workflowTransitionTable.id })
      .from(schema.workflowTransitionTable)
      .where(
        and(
          eq(schema.workflowTransitionTable.versionId, bound.versionId),
          eq(schema.workflowTransitionTable.fromStateTemplateId, t.done),
        ),
      );
    if (!timerTransition) throw new Error("timer transition fixture missing");
    await db.insert(schema.scheduledTransitionTable).values({
      projectId: project.id,
      workItemId: item.id,
      transitionId: timerTransition.id,
      fromStateId: inProgressState.id,
      toStateId: doneState.id,
      dueAt: new Date(Date.now() + 60_000),
    });
    await db.insert(schema.workflowVersionTable).values({
      id: `${bound.workflowId}-v2`,
      workflowId: bound.workflowId,
      number: 2,
    });
    await db.insert(schema.workflowTransitionTable).values([
      {
        versionId: `${bound.workflowId}-v2`,
        fromStateTemplateId: t["to-do"],
        toStateTemplateId: t["in-progress"],
      },
      {
        versionId: `${bound.workflowId}-v2`,
        fromStateTemplateId: t["in-progress"],
        toStateTemplateId: t["to-do"],
      },
    ]);

    const response = await publishVersion(bound.workflowId, 2);
    expect(response.status).toBe(409);
    expect(await response.text()).toBe("workflow_version_strands_work_items");
  });

  it("409 workflow_state_template_deleted when a referenced template is deleted", async () => {
    const { owner } = await setupProject();
    const t = await templatesFor(owner.workspace.id, [
      "to-do",
      "backlog",
      "in-progress",
      "done",
    ]);
    const { workflowId } = await bindWorkflow({
      workspaceId: owner.workspace.id,
      edges: [
        { from: t["to-do"], to: t.backlog },
        { from: t.backlog, to: t["in-progress"] },
        { from: t["in-progress"], to: t.done },
        { from: t.done, to: t["to-do"] },
      ],
    });
    // `state_template_deleted_requires_archived`: a deleted template is always
    // archived first.
    await db
      .update(schema.stateTemplateTable)
      .set({ archivedAt: new Date(), deletedAt: new Date() })
      .where(eq(schema.stateTemplateTable.id, t.done));
    const response = await publishVersion(workflowId, 1);
    expect(response.status).toBe(409);
    expect(await response.text()).toBe("workflow_state_template_deleted");
  });

  it("publishes when every reachable adopted state has a distinct usable exit", async () => {
    const { owner } = await setupProject();
    const t = await templatesFor(owner.workspace.id, [
      "to-do",
      "backlog",
      "in-progress",
      "done",
    ]);
    const { workflowId } = await bindWorkflow({
      workspaceId: owner.workspace.id,
      edges: [
        { from: t["to-do"], to: t.backlog },
        { from: t.backlog, to: t["in-progress"] },
        { from: t["in-progress"], to: t.done },
        { from: t.done, to: t["to-do"] },
      ],
    });
    const response = await publishVersion(workflowId, 1);
    expect(response.status, await response.clone().text()).toBe(200);
  });
});

describe("#1462 project state edits: before/after delta refusals", () => {
  it("409 project_state_workflow_required archiving a reachable empty state whose exit strands its source (F1)", async () => {
    const { owner, project } = await setupProject();
    const t = await templatesFor(owner.workspace.id, [
      "to-do",
      "backlog",
      "in-progress",
      "done",
    ]);
    await bindWorkflow({
      workspaceId: owner.workspace.id,
      published: true,
      // To Do → Backlog → In Progress → Done → To Do: Done is reachable but
      // empty, so archiving it strands In Progress.
      edges: [
        { from: t["to-do"], to: t.backlog },
        { from: t.backlog, to: t["in-progress"] },
        { from: t["in-progress"], to: t.done },
        { from: t.done, to: t["to-do"] },
      ],
    });
    const doneState = await stateFor(project.id, t.done);
    const response = await archiveState(project.id, doneState.id);
    expect(response.status).toBe(409);
    expect(await response.text()).toContain("project_state_workflow_required");
  });

  it("allows archiving an unreachable empty state even when a dead end already exists", async () => {
    const { owner, project } = await setupProject();
    const t = await templatesFor(owner.workspace.id, [
      "to-do",
      "backlog",
      "in-progress",
      "done",
    ]);
    await bindWorkflow({
      workspaceId: owner.workspace.id,
      published: true,
      // In Progress is already a reachable dead end — a legacy violation the
      // delta must not re-block on. Done is unreachable and empty.
      edges: [
        { from: t["to-do"], to: t.backlog },
        { from: t.backlog, to: t["in-progress"] },
      ],
    });
    const doneState = await stateFor(project.id, t.done);
    const response = await archiveState(project.id, doneState.id);
    expect(response.status, await response.clone().text()).toBe(200);
  });

  it("409 project_state_workflow_required making a state default that cannot create", async () => {
    const { owner, project } = await setupProject();
    const t = await templatesFor(owner.workspace.id, [
      "to-do",
      "backlog",
      "in-progress",
      "cancelled",
    ]);
    await bindWorkflow({
      workspaceId: owner.workspace.id,
      published: true,
      // To Do can create (to-do → backlog); Cancelled has no exit at all.
      edges: [
        { from: t["to-do"], to: t.backlog },
        { from: t.backlog, to: t["in-progress"] },
        { from: t["in-progress"], to: t["to-do"] },
      ],
    });
    const cancelledState = await stateFor(project.id, t.cancelled);
    const response = await makeDefault(project.id, cancelledState.id);
    expect(response.status).toBe(409);
    expect(await response.text()).toContain("project_state_workflow_required");
  });

  it("409 project_state_scheduled_transition restoring a state whose re-enabled edge schedules into an archived target", async () => {
    const { owner, project } = await setupProject();
    const t = await templatesFor(owner.workspace.id, [
      "to-do",
      "backlog",
      "in-progress",
      "done",
      "cancelled",
    ]);
    // Archive Cancelled and In Progress BEFORE the workflow exists: once
    // bound, archiving Cancelled would already refuse (the In Progress → Done
    // edge is structurally usable, so its schedule target is checked).
    const cancelledState = await stateFor(project.id, t.cancelled);
    expect((await archiveState(project.id, cancelledState.id)).status).toBe(
      200,
    );
    const inProgressState = await stateFor(project.id, t["in-progress"]);
    expect((await archiveState(project.id, inProgressState.id)).status).toBe(
      200,
    );
    await bindWorkflow({
      workspaceId: owner.workspace.id,
      published: true,
      // In Progress → Done carries a timer into the archived Cancelled; while
      // In Progress stays archived the edge is unusable and dormant.
      edges: [
        { from: t["to-do"], to: t.backlog },
        { from: t.backlog, to: t.done },
        { from: t.done, to: t["to-do"] },
        {
          from: t["in-progress"],
          to: t.done,
          effects: [
            {
              kind: "schedule_transition",
              toStateTemplateId: t.cancelled,
              afterMinutes: 60,
            },
          ],
        },
      ],
    });
    const response = await createState(project.id, t["in-progress"]);
    expect(response.status).toBe(409);
    expect(await response.text()).toContain(
      "project_state_scheduled_transition",
    );
  });
});

describe("#1462 workspace state-template toggle", () => {
  it("409 workspace_state_workflow_required disabling a template whose retirement strands a reachable state", async () => {
    const { owner } = await setupProject();
    const t = await templatesFor(owner.workspace.id, [
      "to-do",
      "backlog",
      "in-progress",
      "done",
    ]);
    await bindWorkflow({
      workspaceId: owner.workspace.id,
      published: true,
      edges: [
        { from: t["to-do"], to: t.backlog },
        { from: t.backlog, to: t["in-progress"] },
        { from: t["in-progress"], to: t.done },
        { from: t.done, to: t["to-do"] },
      ],
    });
    const response = await toggleTemplate(owner.workspace.id, t.done, false);
    expect(response.status).toBe(409);
    expect(await response.text()).toContain(
      "workspace_state_workflow_required",
    );
  });

  it("409 workspace_state_scheduled_transition disabling a template a pending timer targets", async () => {
    const { owner, project } = await setupProject();
    const t = await templatesFor(owner.workspace.id, [
      "to-do",
      "backlog",
      "done",
    ]);
    const backlogState = await stateFor(project.id, t.backlog);
    const doneState = await stateFor(project.id, t.done);
    const { type } = await bindWorkflow({
      workspaceId: owner.workspace.id,
      published: true,
      edges: [
        { from: t["to-do"], to: t.backlog },
        { from: t.backlog, to: t.done },
        { from: t.done, to: t["to-do"] },
      ],
    });
    const item = await insertWorkItem({
      workspaceId: owner.workspace.id,
      projectId: project.id,
      typeId: type.id,
      stateId: backlogState.id,
    });
    const transition = requireRow(
      await db
        .select()
        .from(schema.workflowTransitionTable)
        .where(eq(schema.workflowTransitionTable.toStateTemplateId, t.done)),
      "transition into done",
    );
    await db.insert(schema.scheduledTransitionTable).values({
      projectId: project.id,
      workItemId: item.id,
      transitionId: transition.id,
      fromStateId: backlogState.id,
      toStateId: doneState.id,
      dueAt: new Date(Date.now() + 60_000),
    });
    const response = await toggleTemplate(owner.workspace.id, t.done, false);
    expect(response.status).toBe(409);
    expect(await response.text()).toContain(
      "workspace_state_scheduled_transition",
    );
  });
});

describe("#1462 seeded flexible default workflow exemption", () => {
  it("lets the seeded unrestricted default flexible mesh shrink an empty inheriting project to one state and re-enable cleanly", async () => {
    const { owner, project } = await setupProject();
    const t = await templatesFor(owner.workspace.id, [
      "backlog",
      "in-progress",
      "done",
      "cancelled",
    ]);
    for (const templateId of [
      t.done,
      t.cancelled,
      t.backlog,
      t["in-progress"],
    ]) {
      const response = await toggleTemplate(
        owner.workspace.id,
        templateId,
        false,
      );
      expect(response.status, await response.clone().text()).toBe(200);
    }
    const remainingTemplates = await db
      .select({ id: schema.stateTemplateTable.id })
      .from(schema.stateTemplateTable)
      .where(
        and(
          eq(schema.stateTemplateTable.workspaceId, owner.workspace.id),
          isNull(schema.stateTemplateTable.archivedAt),
        ),
      );
    expect(remainingTemplates).toHaveLength(1);
    const activeStates = await db
      .select({ id: schema.stateTable.id })
      .from(schema.stateTable)
      .where(
        and(
          eq(schema.stateTable.projectId, project.id),
          isNull(schema.stateTable.archivedAt),
        ),
      );
    expect(activeStates).toHaveLength(1);

    const reenabled = await toggleTemplate(owner.workspace.id, t.done, true);
    expect(reenabled.status, await reenabled.clone().text()).toBe(200);
  });

  it("keeps strict WF-9 on a customized version of the seeded default workflow", async () => {
    const { owner } = await setupProject();
    const t = await templatesFor(owner.workspace.id, [
      "to-do",
      "in-progress",
      "done",
    ]);
    const workflowId = defaultWorkflowId(owner.workspace.id);
    await db.insert(schema.workflowVersionTable).values({
      id: `${workflowId}-custom-v2`,
      workflowId,
      number: 2,
      publishedAt: new Date(),
    });
    await db.insert(schema.workflowTransitionTable).values([
      {
        versionId: `${workflowId}-custom-v2`,
        fromStateTemplateId: t["to-do"],
        toStateTemplateId: t.done,
      },
      {
        versionId: `${workflowId}-custom-v2`,
        fromStateTemplateId: t.done,
        toStateTemplateId: t["in-progress"],
      },
      {
        versionId: `${workflowId}-custom-v2`,
        fromStateTemplateId: t["in-progress"],
        toStateTemplateId: t["to-do"],
      },
    ]);
    await db
      .update(schema.workflowTable)
      .set({ activeVersionId: `${workflowId}-custom-v2` })
      .where(eq(schema.workflowTable.id, workflowId));

    const response = await toggleTemplate(
      owner.workspace.id,
      t["in-progress"],
      false,
    );
    await expectPlainConflict(response, "workspace_state_workflow_required");
  });
});

describe("#1462 state-set reset and workspace re-enable refusals", () => {
  it("PATCH /projects/{id}/state-set refuses as text/plain when reset newly strands a re-adopted state", async () => {
    const { owner, project } = await setupProject();
    const t = await templatesFor(owner.workspace.id, [
      "to-do",
      "in-progress",
      "done",
    ]);
    await bindWorkflow({
      workspaceId: owner.workspace.id,
      published: true,
      edges: [
        { from: t["to-do"], to: t["in-progress"] },
        { from: t["in-progress"], to: t["to-do"] },
        { from: t["in-progress"], to: t.done },
      ],
    });
    const doneState = await stateFor(project.id, t.done);
    await db
      .update(schema.stateTable)
      .set({ archivedAt: new Date(), isDefault: false })
      .where(eq(schema.stateTable.id, doneState.id));
    await db
      .update(schema.projectTable)
      .set({ stateSetMode: "override" })
      .where(eq(schema.projectTable.id, project.id));

    const response = await resetStateSet(project.id);
    await expectPlainConflict(response, "project_state_workflow_required");
    const [stillArchived] = await db
      .select({ archivedAt: schema.stateTable.archivedAt })
      .from(schema.stateTable)
      .where(eq(schema.stateTable.id, doneState.id));
    expect(stillArchived?.archivedAt).not.toBeNull();
  });

  it("PATCH /projects/{id}/state-set refuses as text/plain while a retiring state holds a pending timer", async () => {
    const { owner, project } = await setupProject();
    const t = await templatesFor(owner.workspace.id, [
      "to-do",
      "in-progress",
      "done",
    ]);
    const bound = await bindWorkflow({
      workspaceId: owner.workspace.id,
      published: true,
      edges: [
        { from: t["to-do"], to: t["in-progress"] },
        { from: t["in-progress"], to: t["to-do"] },
        { from: t.done, to: t["to-do"] },
      ],
    });
    const inProgressState = await stateFor(project.id, t["in-progress"]);
    const doneState = await stateFor(project.id, t.done);
    const item = await insertWorkItem({
      workspaceId: owner.workspace.id,
      projectId: project.id,
      typeId: bound.type.id,
      stateId: inProgressState.id,
    });
    const [timerTransition] = await db
      .select({ id: schema.workflowTransitionTable.id })
      .from(schema.workflowTransitionTable)
      .where(eq(schema.workflowTransitionTable.versionId, bound.versionId))
      .limit(1);
    if (!timerTransition) throw new Error("timer transition fixture missing");
    await db.insert(schema.scheduledTransitionTable).values({
      projectId: project.id,
      workItemId: item.id,
      transitionId: timerTransition.id,
      fromStateId: inProgressState.id,
      toStateId: doneState.id,
      dueAt: new Date(Date.now() + 60_000),
    });
    // The workspace template retired first; the override project's concrete row
    // is still active, so reset would now retire that concrete row.
    await db
      .update(schema.stateTemplateTable)
      .set({ archivedAt: new Date() })
      .where(eq(schema.stateTemplateTable.id, t.done));
    await db
      .update(schema.projectTable)
      .set({ stateSetMode: "override" })
      .where(eq(schema.projectTable.id, project.id));

    const response = await resetStateSet(project.id);
    await expectPlainConflict(response, "project_state_scheduled_transition");
  });

  it("workspace template re-enable refuses as text/plain when the restored state is a newly reachable dead end", async () => {
    const { owner, project } = await setupProject();
    const t = await templatesFor(owner.workspace.id, [
      "to-do",
      "in-progress",
      "done",
    ]);
    await bindWorkflow({
      workspaceId: owner.workspace.id,
      published: true,
      edges: [
        { from: t["to-do"], to: t["in-progress"] },
        { from: t["in-progress"], to: t["to-do"] },
        { from: t["in-progress"], to: t.done },
      ],
    });
    const doneState = await stateFor(project.id, t.done);
    await db
      .update(schema.stateTemplateTable)
      .set({ archivedAt: new Date() })
      .where(eq(schema.stateTemplateTable.id, t.done));
    await db
      .update(schema.stateTable)
      .set({ archivedAt: new Date(), isDefault: false })
      .where(eq(schema.stateTable.id, doneState.id));

    const response = await toggleTemplate(owner.workspace.id, t.done, true);
    await expectPlainConflict(response, "workspace_state_workflow_required");
    const [stillArchived] = await db
      .select({ archivedAt: schema.stateTable.archivedAt })
      .from(schema.stateTable)
      .where(eq(schema.stateTable.id, doneState.id));
    expect(stillArchived?.archivedAt).not.toBeNull();
  });

  it("workspace template re-enable succeeds without inventing a default on an archived row whose flag is false", async () => {
    const { owner, project } = await setupProject();
    const t = await templatesFor(owner.workspace.id, [
      "to-do",
      "in-progress",
      "done",
    ]);
    await bindWorkflow({
      workspaceId: owner.workspace.id,
      published: true,
      edges: [
        { from: t["to-do"], to: t["in-progress"] },
        { from: t["in-progress"], to: t["to-do"] },
        { from: t["in-progress"], to: t.done },
        { from: t.done, to: t["to-do"] },
      ],
    });
    const doneState = await stateFor(project.id, t.done);
    await db
      .update(schema.stateTemplateTable)
      .set({ archivedAt: new Date() })
      .where(eq(schema.stateTemplateTable.id, t.done));
    await db
      .update(schema.stateTable)
      .set({ archivedAt: new Date(), isDefault: false })
      .where(eq(schema.stateTable.id, doneState.id));
    // Legacy rows can be inconsistent. The projection must mirror the write:
    // an existing archived row keeps isDefault=false even when no active default remains.
    await db
      .update(schema.stateTable)
      .set({ isDefault: false })
      .where(eq(schema.stateTable.projectId, project.id));

    const response = await toggleTemplate(owner.workspace.id, t.done, true);
    expect(response.status, await response.clone().text()).toBe(200);
    const [reenabled] = await db
      .select()
      .from(schema.stateTable)
      .where(eq(schema.stateTable.id, doneState.id));
    expect(reenabled?.archivedAt).toBeNull();
    expect(reenabled?.isDefault).toBe(false);
    const defaults = await db
      .select({ id: schema.stateTable.id })
      .from(schema.stateTable)
      .where(
        and(
          eq(schema.stateTable.projectId, project.id),
          eq(schema.stateTable.isDefault, true),
        ),
      );
    expect(defaults).toHaveLength(0);
  });
});

describe("#1462 creation filtering for gated exits", () => {
  it("hides and refuses a non-change type whose default state's only exits are CAB or risk-gated", async () => {
    const { owner, project } = await setupProject();
    const t = await templatesFor(owner.workspace.id, ["to-do", "backlog"]);
    const cab = await bindWorkflow({
      workspaceId: owner.workspace.id,
      published: true,
      edges: [
        { from: t["to-do"], to: t.backlog, requiresCab: true },
        { from: t.backlog, to: t["to-do"] },
      ],
    });
    const risk = await bindWorkflow({
      workspaceId: owner.workspace.id,
      published: true,
      edges: [
        {
          from: t["to-do"],
          to: t.backlog,
          guards: [{ type: "change_risk_at_most", level: "low" }],
        },
        { from: t.backlog, to: t["to-do"] },
      ],
    });
    const { app } = createApp();
    const list = await app.request(
      `/api/projects/${project.id}/creatable-work-item-types`,
    );
    expect(list.status).toBe(200);
    const types = (await list.json()) as Array<{ id: string }>;
    expect(types.map((row) => row.id)).not.toContain(cab.type.id);
    expect(types.map((row) => row.id)).not.toContain(risk.type.id);
    for (const type of [cab.type, risk.type]) {
      const created = await app.request(
        `/api/projects/${project.id}/work-items`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ typeId: type.id, title: "Gated creation" }),
        },
      );
      expect(created.status).toBe(422);
      expect(await created.text()).toContain(
        "published workflow cannot leave this project's default state",
      );
    }
  });
});

describe("#1462 transition active-version rechecks", () => {
  it("a person transition prefetched on v1 refuses after publish activates v2", async () => {
    const { owner, project } = await setupProject();
    await grantWorkItemProjectAccess(owner.user.id, project.id);
    const t = await templatesFor(owner.workspace.id, ["to-do", "in-progress"]);
    const graph: Edge[] = [
      { from: t["to-do"], to: t["in-progress"] },
      { from: t["in-progress"], to: t["to-do"] },
    ];
    const bound = await bindWorkflow({
      workspaceId: owner.workspace.id,
      published: true,
      edges: graph,
    });
    const todoState = await stateFor(project.id, t["to-do"]);
    const item = await insertWorkItem({
      workspaceId: owner.workspace.id,
      projectId: project.id,
      typeId: bound.type.id,
      stateId: todoState.id,
    });
    await addDraftVersion(bound.workflowId, 2, graph);
    const parked = await parkNextTransitionContext(item.id);
    try {
      const { app } = createApp();
      const transitionPromise = app.request(
        `/api/work-items/${item.key}/transition`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ toStateTemplateId: t["in-progress"] }),
        },
      );
      await parked.barrier.parked;
      const publish = await publishVersion(bound.workflowId, 2);
      expect(publish.status, await publish.clone().text()).toBe(200);
      parked.barrier.release();
      const response = await transitionPromise;
      expect(response.status).toBe(409);
      expect(await response.text()).toContain(
        "state changed while this request was in flight",
      );
      const [stored] = await db
        .select({ stateId: schema.workItemTable.stateId })
        .from(schema.workItemTable)
        .where(eq(schema.workItemTable.id, item.id));
      expect(stored?.stateId).toBe(todoState.id);
    } finally {
      parked.barrier.release();
      parked.spy.mockRestore();
    }
  });

  it("a scheduled transition prefetched on v1 is rethrown as retryable after publish activates v2, leaving the row pending", async () => {
    const { owner, project } = await setupProject();
    const t = await templatesFor(owner.workspace.id, [
      "to-do",
      "in-progress",
      "done",
    ]);
    const graph: Edge[] = [
      { from: t["to-do"], to: t["in-progress"] },
      { from: t["in-progress"], to: t["to-do"] },
      { from: t.done, to: t["to-do"] },
    ];
    const bound = await bindWorkflow({
      workspaceId: owner.workspace.id,
      published: true,
      edges: graph,
    });
    await addDraftVersion(bound.workflowId, 2, graph);
    const inProgressState = await stateFor(project.id, t["in-progress"]);
    const doneState = await stateFor(project.id, t.done);
    const item = await insertWorkItem({
      workspaceId: owner.workspace.id,
      projectId: project.id,
      typeId: bound.type.id,
      stateId: inProgressState.id,
    });
    const [timerTransition] = await db
      .select({ id: schema.workflowTransitionTable.id })
      .from(schema.workflowTransitionTable)
      .where(eq(schema.workflowTransitionTable.versionId, bound.versionId))
      .limit(1);
    if (!timerTransition) throw new Error("timer transition fixture missing");
    const [timer] = await db
      .insert(schema.scheduledTransitionTable)
      .values({
        projectId: project.id,
        workItemId: item.id,
        transitionId: timerTransition.id,
        fromStateId: inProgressState.id,
        toStateId: doneState.id,
        dueAt: new Date(Date.now() + 60_000),
      })
      .returning();
    if (!timer) throw new Error("scheduled timer fixture missing");
    const parked = await parkNextTransitionContext(item.id);
    try {
      const outcomePromise = executeSystemTransition({
        kind: "scheduled",
        workItemId: item.id,
        fromStateId: inProgressState.id,
        toStateId: doneState.id,
        claim: async (tx) => {
          const claimed = await tx
            .update(schema.scheduledTransitionTable)
            .set({ state: "fired" })
            .where(
              and(
                eq(schema.scheduledTransitionTable.id, timer.id),
                eq(schema.scheduledTransitionTable.state, "pending"),
              ),
            )
            .returning({ id: schema.scheduledTransitionTable.id });
          return claimed.length === 1;
        },
      });
      await parked.barrier.parked;
      const publish = await publishVersion(bound.workflowId, 2);
      expect(publish.status, await publish.clone().text()).toBe(200);
      parked.barrier.release();
      await expect(outcomePromise).rejects.toBeInstanceOf(
        TransitionVersionConflictError,
      );
      const [storedTimer] = await db
        .select({ state: schema.scheduledTransitionTable.state })
        .from(schema.scheduledTransitionTable)
        .where(eq(schema.scheduledTransitionTable.id, timer.id));
      expect(storedTimer?.state).toBe("pending");
      const [storedItem] = await db
        .select({ stateId: schema.workItemTable.stateId })
        .from(schema.workItemTable)
        .where(eq(schema.workItemTable.id, item.id));
      expect(storedItem?.stateId).toBe(inProgressState.id);
    } finally {
      parked.barrier.release();
      parked.spy.mockRestore();
    }
  });

  it("a reopen prefetched on v1 does not execute after publish replaces it with a non-reopen exit", async () => {
    const { owner, project } = await setupProject();
    const t = await templatesFor(owner.workspace.id, [
      "to-do",
      "in-progress",
      "done",
    ]);
    const bound = await bindWorkflow({
      workspaceId: owner.workspace.id,
      published: true,
      edges: [
        { from: t["to-do"], to: t["in-progress"] },
        { from: t["in-progress"], to: t["to-do"] },
        { from: t.done, to: t["to-do"], isReopen: true },
      ],
    });
    await addDraftVersion(bound.workflowId, 2, [
      { from: t["to-do"], to: t["in-progress"] },
      { from: t["in-progress"], to: t["to-do"] },
      { from: t.done, to: t["in-progress"] },
    ]);
    const doneState = await stateFor(project.id, t.done);
    const item = await insertWorkItem({
      workspaceId: owner.workspace.id,
      projectId: project.id,
      typeId: bound.type.id,
      stateId: doneState.id,
    });
    const parked = await parkNextTransitionContext(item.id);
    try {
      const outcomePromise = executeSystemTransition({
        kind: "reopen",
        workItemId: item.id,
      });
      await parked.barrier.parked;
      const publish = await publishVersion(bound.workflowId, 2);
      expect(publish.status, await publish.clone().text()).toBe(200);
      parked.barrier.release();
      await expect(outcomePromise).resolves.toEqual({ kind: "left_state" });
      const [storedItem] = await db
        .select({ stateId: schema.workItemTable.stateId })
        .from(schema.workItemTable)
        .where(eq(schema.workItemTable.id, item.id));
      expect(storedItem?.stateId).toBe(doneState.id);
    } finally {
      parked.barrier.release();
      parked.spy.mockRestore();
    }
  });
});

describe("#1462 lock protocol: publish vs state edits", () => {
  it("publish waits behind the workspace FOR SHARE an archive holds, then sees the post-archive projection", async () => {
    const { owner, project } = await setupProject();
    const t = await templatesFor(owner.workspace.id, [
      "to-do",
      "backlog",
      "in-progress",
      "done",
    ]);
    const bound = await bindWorkflow({
      workspaceId: owner.workspace.id,
      published: true,
      // v1 leaves Done unreachable — archiving it under the active graph is a
      // safe no-op.
      edges: [
        { from: t["to-do"], to: t.backlog },
        { from: t.backlog, to: t["in-progress"] },
        { from: t["in-progress"], to: t["to-do"] },
      ],
    });
    // Draft v2 routes In Progress through Done — publishable pre-archive,
    // stranded the moment Done's concrete state is gone.
    await db.insert(schema.workflowVersionTable).values({
      id: `${bound.workflowId}-v2`,
      workflowId: bound.workflowId,
      number: 2,
    });
    await db.insert(schema.workflowTransitionTable).values([
      {
        versionId: `${bound.workflowId}-v2`,
        fromStateTemplateId: t["to-do"],
        toStateTemplateId: t.backlog,
      },
      {
        versionId: `${bound.workflowId}-v2`,
        fromStateTemplateId: t.backlog,
        toStateTemplateId: t["in-progress"],
      },
      {
        versionId: `${bound.workflowId}-v2`,
        fromStateTemplateId: t["in-progress"],
        toStateTemplateId: t.done,
      },
      {
        versionId: `${bound.workflowId}-v2`,
        fromStateTemplateId: t.done,
        toStateTemplateId: t["to-do"],
      },
    ]);

    // Park the archive after its project lock; publish queues on the
    // workspace lock (FOR NO KEY UPDATE vs FOR SHARE) the whole time.
    const repository = await import(
      "../../apps/api/src/project/state.repository"
    );
    const originalCount = repository.countPendingScheduledTransitionsForStates;
    const barrier = createLockBarrier();
    let parkedOnce = false;
    const spy = vi
      .spyOn(repository, "countPendingScheduledTransitionsForStates")
      .mockImplementation(async (...args) => {
        if (!parkedOnce) {
          parkedOnce = true;
          const [tx] = args;
          barrier.setBackendPid(await captureBackendPid(tx));
          barrier.park();
          await barrier.releaseGate;
        }
        return originalCount(...args);
      });
    const doneState = await stateFor(project.id, t.done);
    try {
      const archiveResponsePromise = archiveState(project.id, doneState.id);
      await barrier.parked;
      const publishResponsePromise = publishVersion(bound.workflowId, 2);
      await waitForLockBlockedBy(barrier.getBackendPid());
      barrier.release();
      const [archiveResponse, publishResponse] = await Promise.all([
        archiveResponsePromise,
        publishResponsePromise,
      ]);
      expect(archiveResponse.status).toBe(200);
      // Publish re-read AFTER the fence: the archive already committed, so
      // v2's Done target is archived and In Progress has no exit.
      expect(publishResponse.status).toBe(409);
      expect(await publishResponse.text()).toBe(
        "workflow_version_strands_work_items",
      );
    } finally {
      barrier.release();
      spy.mockRestore();
    }
  });

  it("an archive waits behind the workspace FOR NO KEY UPDATE a publish holds, then sees the new active version", async () => {
    const { owner, project } = await setupProject();
    const t = await templatesFor(owner.workspace.id, [
      "to-do",
      "backlog",
      "in-progress",
      "done",
    ]);
    const bound = await bindWorkflow({
      workspaceId: owner.workspace.id,
      published: true,
      // v1 leaves Done unreachable — archiving it right now is a safe no-op.
      edges: [
        { from: t["to-do"], to: t.backlog },
        { from: t.backlog, to: t["in-progress"] },
        { from: t["in-progress"], to: t["to-do"] },
      ],
    });
    // Draft v2 routes In Progress through Done: once active, archiving Done
    // strands In Progress, so the archive must be refused.
    await db.insert(schema.workflowVersionTable).values({
      id: `${bound.workflowId}-v2`,
      workflowId: bound.workflowId,
      number: 2,
    });
    await db.insert(schema.workflowTransitionTable).values([
      {
        versionId: `${bound.workflowId}-v2`,
        fromStateTemplateId: t["to-do"],
        toStateTemplateId: t.backlog,
      },
      {
        versionId: `${bound.workflowId}-v2`,
        fromStateTemplateId: t.backlog,
        toStateTemplateId: t["in-progress"],
      },
      {
        versionId: `${bound.workflowId}-v2`,
        fromStateTemplateId: t["in-progress"],
        toStateTemplateId: t.done,
      },
      {
        versionId: `${bound.workflowId}-v2`,
        fromStateTemplateId: t.done,
        toStateTemplateId: t["to-do"],
      },
    ]);

    // Park publish after its workspace lock; the archive's workspace FOR SHARE
    // queues behind it, so its delta runs against the post-publish graph.
    const repository = await import("../../apps/api/src/workflow/repository");
    const originalStamp = repository.stampVersionPublished;
    const barrier = createLockBarrier();
    let parkedOnce = false;
    const spy = vi
      .spyOn(repository, "stampVersionPublished")
      .mockImplementation(async (...args) => {
        if (!parkedOnce) {
          parkedOnce = true;
          const [tx] = args;
          barrier.setBackendPid(await captureBackendPid(tx));
          barrier.park();
          await barrier.releaseGate;
        }
        return originalStamp(...args);
      });
    const doneState = await stateFor(project.id, t.done);
    try {
      const publishResponsePromise = publishVersion(bound.workflowId, 2);
      await barrier.parked;
      const archiveResponsePromise = archiveState(project.id, doneState.id);
      await waitForLockBlockedBy(barrier.getBackendPid());
      barrier.release();
      const [publishResponse, archiveResponse] = await Promise.all([
        publishResponsePromise,
        archiveResponsePromise,
      ]);
      expect(publishResponse.status).toBe(200);
      // The archive ran its delta against v2's graph: without In Progress →
      // Done surviving, archiving Done strands In Progress.
      expect(archiveResponse.status).toBe(409);
      expect(await archiveResponse.text()).toContain(
        "project_state_workflow_required",
      );
    } finally {
      barrier.release();
      spy.mockRestore();
    }
  });
});

describe("#1462 lock protocol: publish vs work-item writes", () => {
  it("publish waits in PostgreSQL behind a create holding the workspace FOR SHARE, then both commit", async () => {
    const { owner, project } = await setupProject();
    await grantWorkItemProjectAccess(owner.user.id, project.id);
    const t = await templatesFor(owner.workspace.id, ["to-do", "in-progress"]);
    const graph: Edge[] = [
      { from: t["to-do"], to: t["in-progress"] },
      { from: t["in-progress"], to: t["to-do"] },
    ];
    const bound = await bindWorkflow({
      workspaceId: owner.workspace.id,
      published: true,
      edges: graph,
    });
    await addDraftVersion(bound.workflowId, 2, graph);
    const repository = await import("../../apps/api/src/work-item/repository");
    const originalStates = repository.listActiveProjectStatesForProject;
    const barrier = createLockBarrier();
    let parkedOnce = false;
    const spy = vi
      .spyOn(repository, "listActiveProjectStatesForProject")
      .mockImplementation(async (...args) => {
        if (!parkedOnce && args[1] === project.id) {
          parkedOnce = true;
          barrier.setBackendPid(await captureBackendPid(args[0]));
          barrier.park();
          await barrier.releaseGate;
        }
        return originalStates(...args);
      });
    try {
      const { app } = createApp();
      const createPromise = app.request(
        `/api/projects/${project.id}/work-items`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            typeId: bound.type.id,
            title: "Created while publish waits",
          }),
        },
      );
      await barrier.parked;
      const publishPromise = publishVersion(bound.workflowId, 2);
      await waitForLockBlockedBy(barrier.getBackendPid());
      barrier.release();
      const [created, published] = await Promise.all([
        createPromise,
        publishPromise,
      ]);
      expect(created.status, await created.clone().text()).toBe(200);
      expect(published.status, await published.clone().text()).toBe(200);
    } finally {
      barrier.release();
      spy.mockRestore();
    }
  });

  it("publish waits in PostgreSQL behind an ordinary transition holding the workspace FOR SHARE, then both commit", async () => {
    const { owner, project } = await setupProject();
    await grantWorkItemProjectAccess(owner.user.id, project.id);
    const t = await templatesFor(owner.workspace.id, ["to-do", "in-progress"]);
    const graph: Edge[] = [
      { from: t["to-do"], to: t["in-progress"] },
      { from: t["in-progress"], to: t["to-do"] },
    ];
    const bound = await bindWorkflow({
      workspaceId: owner.workspace.id,
      published: true,
      edges: graph,
    });
    await addDraftVersion(bound.workflowId, 2, graph);
    const todoState = await stateFor(project.id, t["to-do"]);
    const item = await insertWorkItem({
      workspaceId: owner.workspace.id,
      projectId: project.id,
      typeId: bound.type.id,
      stateId: todoState.id,
    });
    const parked = await parkNextTransitionProjectLock(project.id);
    try {
      const { app } = createApp();
      const transitionPromise = app.request(
        `/api/work-items/${item.key}/transition`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ toStateTemplateId: t["in-progress"] }),
        },
      );
      await parked.barrier.parked;
      const publishPromise = publishVersion(bound.workflowId, 2);
      await waitForLockBlockedBy(parked.barrier.getBackendPid());
      parked.barrier.release();
      const [transitioned, published] = await Promise.all([
        transitionPromise,
        publishPromise,
      ]);
      expect(transitioned.status, await transitioned.clone().text()).toBe(200);
      expect(published.status, await published.clone().text()).toBe(200);
    } finally {
      parked.barrier.release();
      parked.spy.mockRestore();
    }
  });

  it("publish waits in PostgreSQL behind a system scheduled transition holding the workspace FOR SHARE", async () => {
    const { owner, project } = await setupProject();
    const t = await templatesFor(owner.workspace.id, [
      "to-do",
      "in-progress",
      "done",
    ]);
    const graph: Edge[] = [
      { from: t["to-do"], to: t["in-progress"] },
      { from: t["in-progress"], to: t["to-do"] },
      { from: t.done, to: t["to-do"] },
    ];
    const bound = await bindWorkflow({
      workspaceId: owner.workspace.id,
      published: true,
      edges: graph,
    });
    await addDraftVersion(bound.workflowId, 2, graph);
    const inProgressState = await stateFor(project.id, t["in-progress"]);
    const doneState = await stateFor(project.id, t.done);
    const item = await insertWorkItem({
      workspaceId: owner.workspace.id,
      projectId: project.id,
      typeId: bound.type.id,
      stateId: inProgressState.id,
    });
    const [timerTransition] = await db
      .select({ id: schema.workflowTransitionTable.id })
      .from(schema.workflowTransitionTable)
      .where(eq(schema.workflowTransitionTable.versionId, bound.versionId))
      .limit(1);
    if (!timerTransition) throw new Error("timer transition fixture missing");
    const [timer] = await db
      .insert(schema.scheduledTransitionTable)
      .values({
        projectId: project.id,
        workItemId: item.id,
        transitionId: timerTransition.id,
        fromStateId: inProgressState.id,
        toStateId: doneState.id,
        dueAt: new Date(Date.now() - 60_000),
      })
      .returning();
    if (!timer) throw new Error("scheduled timer fixture missing");
    const parked = await parkNextTransitionProjectLock(project.id);
    try {
      const outcomePromise = executeSystemTransition({
        kind: "scheduled",
        workItemId: item.id,
        fromStateId: inProgressState.id,
        toStateId: doneState.id,
        claim: async (tx) => {
          const claimed = await tx
            .update(schema.scheduledTransitionTable)
            .set({ state: "fired" })
            .where(
              and(
                eq(schema.scheduledTransitionTable.id, timer.id),
                eq(schema.scheduledTransitionTable.state, "pending"),
              ),
            )
            .returning({ id: schema.scheduledTransitionTable.id });
          return claimed.length === 1;
        },
      });
      await parked.barrier.parked;
      const publishPromise = publishVersion(bound.workflowId, 2);
      await waitForLockBlockedBy(parked.barrier.getBackendPid());
      parked.barrier.release();
      const [outcome, published] = await Promise.all([
        outcomePromise,
        publishPromise,
      ]);
      expect(outcome).toEqual({ kind: "applied" });
      expect(published.status, await published.clone().text()).toBe(200);
      const [storedTimer] = await db
        .select({ state: schema.scheduledTransitionTable.state })
        .from(schema.scheduledTransitionTable)
        .where(eq(schema.scheduledTransitionTable.id, timer.id));
      expect(storedTimer?.state).toBe("fired");
    } finally {
      parked.barrier.release();
      parked.spy.mockRestore();
    }
  });

  it("publish waits in PostgreSQL behind a system reopen holding the workspace FOR SHARE", async () => {
    const { owner, project } = await setupProject();
    const t = await templatesFor(owner.workspace.id, [
      "to-do",
      "in-progress",
      "done",
    ]);
    const graph: Edge[] = [
      { from: t["to-do"], to: t["in-progress"] },
      { from: t["in-progress"], to: t["to-do"] },
      { from: t.done, to: t["to-do"], isReopen: true },
    ];
    const bound = await bindWorkflow({
      workspaceId: owner.workspace.id,
      published: true,
      edges: graph,
    });
    await addDraftVersion(bound.workflowId, 2, graph);
    const doneState = await stateFor(project.id, t.done);
    const item = await insertWorkItem({
      workspaceId: owner.workspace.id,
      projectId: project.id,
      typeId: bound.type.id,
      stateId: doneState.id,
    });
    const parked = await parkNextTransitionProjectLock(project.id);
    try {
      const outcomePromise = executeSystemTransition({
        kind: "reopen",
        workItemId: item.id,
      });
      await parked.barrier.parked;
      const publishPromise = publishVersion(bound.workflowId, 2);
      await waitForLockBlockedBy(parked.barrier.getBackendPid());
      parked.barrier.release();
      const [outcome, published] = await Promise.all([
        outcomePromise,
        publishPromise,
      ]);
      expect(outcome).toEqual({ kind: "applied" });
      expect(published.status, await published.clone().text()).toBe(200);
      const [storedItem] = await db
        .select({ stateId: schema.workItemTable.stateId })
        .from(schema.workItemTable)
        .where(eq(schema.workItemTable.id, item.id));
      expect(storedItem?.stateId).not.toBe(doneState.id);
    } finally {
      parked.barrier.release();
      parked.spy.mockRestore();
    }
  });

  it("publish waits behind a cross-project subtree move, then sees occupancy in the target project's smaller state set", async () => {
    const { owner, project: source } = await setupProject();
    await grantWorkItemProjectAccess(owner.user.id, source.id);
    const { project: target } = await createProjectFixture({
      workspaceId: owner.workspace.id,
    });
    await seedProjectStates(target.id, owner.workspace.id);
    await grantWorkItemProjectAccess(owner.user.id, target.id);
    const t = await templatesFor(owner.workspace.id, [
      "to-do",
      "in-progress",
      "done",
      "cancelled",
    ]);
    const graph: Edge[] = [
      { from: t["to-do"], to: t["in-progress"] },
      { from: t["in-progress"], to: t["to-do"] },
      { from: t.done, to: t.cancelled },
      { from: t.cancelled, to: t.done },
    ];
    const bound = await bindWorkflow({
      workspaceId: owner.workspace.id,
      published: true,
      edges: graph,
    });
    await addDraftVersion(bound.workflowId, 2, graph);
    const suffix = randomUUID().slice(0, 8);
    const doneSource = await stateFor(source.id, t.done);
    const parent = await insertWorkItem({
      id: `zz-parent-${suffix}`,
      workspaceId: owner.workspace.id,
      projectId: source.id,
      typeId: bound.type.id,
      stateId: doneSource.id,
    });
    const child = await insertWorkItem({
      id: `aa-child-${suffix}`,
      workspaceId: owner.workspace.id,
      projectId: source.id,
      typeId: bound.type.id,
      stateId: doneSource.id,
      parentId: parent.id,
    });
    expect(child.id < parent.id).toBe(true);
    const cancelledTarget = await stateFor(target.id, t.cancelled);
    await db
      .update(schema.stateTable)
      .set({ archivedAt: new Date(), isDefault: false })
      .where(eq(schema.stateTable.id, cancelledTarget.id));

    const liveRepository = await import(
      "../../apps/api/src/work-item/assert-work-item-live"
    );
    const originalAssert = liveRepository.assertProjectStillLive;
    const barrier = createLockBarrier();
    let parkedOnce = false;
    const spy = vi
      .spyOn(liveRepository, "assertProjectStillLive")
      .mockImplementation(async (...args) => {
        if (!parkedOnce && args[1] === source.id) {
          parkedOnce = true;
          barrier.setBackendPid(await captureBackendPid(args[0]));
          barrier.park();
          await barrier.releaseGate;
        }
        return originalAssert(...args);
      });
    try {
      const { app } = createApp();
      const movePromise = app.request(`/api/v2/work-items/${parent.key}/move`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "if-match": `"${parent.version}"`,
        },
        body: JSON.stringify({
          targetProjectId: target.id,
          moveChildren: true,
        }),
      });
      await barrier.parked;
      const publishPromise = publishVersion(bound.workflowId, 2);
      await waitForLockBlockedBy(barrier.getBackendPid());
      barrier.release();
      const [moved, published] = await Promise.all([
        movePromise,
        publishPromise,
      ]);
      expect(moved.status, await moved.clone().text()).toBe(200);
      expect(published.status).toBe(409);
      expect(await published.text()).toBe(
        "workflow_version_strands_work_items",
      );
      const rows = await db
        .select({
          id: schema.workItemTable.id,
          projectId: schema.workItemTable.projectId,
        })
        .from(schema.workItemTable)
        .where(
          and(
            eq(schema.workItemTable.workspaceId, owner.workspace.id),
            eq(schema.workItemTable.typeId, bound.type.id),
          ),
        );
      expect(rows).toHaveLength(2);
      expect(rows.every((row) => row.projectId === target.id)).toBe(true);
    } finally {
      barrier.release();
      spy.mockRestore();
    }
  });

  it("publish waits behind a restore, then sees the restored item occupying an otherwise unreachable dead end", async () => {
    const { owner, project } = await setupProject();
    await grantWorkItemProjectAccess(owner.user.id, project.id);
    const t = await templatesFor(owner.workspace.id, [
      "to-do",
      "in-progress",
      "done",
    ]);
    const graph: Edge[] = [
      { from: t["to-do"], to: t["in-progress"] },
      { from: t["in-progress"], to: t["to-do"] },
    ];
    const bound = await bindWorkflow({
      workspaceId: owner.workspace.id,
      published: true,
      edges: graph,
    });
    await addDraftVersion(bound.workflowId, 2, graph);
    const doneState = await stateFor(project.id, t.done);
    const item = await insertWorkItem({
      workspaceId: owner.workspace.id,
      projectId: project.id,
      typeId: bound.type.id,
      stateId: doneState.id,
    });
    await db
      .update(schema.workItemTable)
      .set({ deletedAt: new Date() })
      .where(eq(schema.workItemTable.id, item.id));

    const repository = await import(
      "../../apps/api/src/project/state.repository"
    );
    const originalLock = repository.lockWorkspaceForShare;
    const barrier = createLockBarrier();
    let parkedOnce = false;
    const spy = vi
      .spyOn(repository, "lockWorkspaceForShare")
      .mockImplementation(async (...args) => {
        const row = await originalLock(...args);
        if (!parkedOnce && row && args[1] === owner.workspace.id) {
          parkedOnce = true;
          barrier.setBackendPid(await captureBackendPid(args[0]));
          barrier.park();
          await barrier.releaseGate;
        }
        return row;
      });
    try {
      const { app } = createApp();
      const restorePromise = app.request(
        `/api/v2/work-items/${item.key}/restore`,
        {
          method: "POST",
          headers: { "if-match": `"${item.version}"` },
        },
      );
      await barrier.parked;
      const publishPromise = publishVersion(bound.workflowId, 2);
      await waitForLockBlockedBy(barrier.getBackendPid());
      barrier.release();
      const [restored, published] = await Promise.all([
        restorePromise,
        publishPromise,
      ]);
      expect(restored.status, await restored.clone().text()).toBe(200);
      expect(published.status).toBe(409);
      expect(await published.text()).toBe(
        "workflow_version_strands_work_items",
      );
    } finally {
      barrier.release();
      spy.mockRestore();
    }
  });

  it("allows bootstrapping the first and second state on an empty project using the seeded default workflow", async () => {
    const owner = await createWorkspaceMember({ role: "owner" });
    await seedWorkspaceDefaults(owner.workspace.id);
    const { project } = await createProjectFixture({
      workspaceId: owner.workspace.id,
    });
    await grantProjectRole(owner.user.id, project.id, [
      "project:read",
      "project:manage_settings",
    ]);
    mockAuthenticatedSession(owner.user);
    const t = await templatesFor(owner.workspace.id, ["to-do", "in-progress"]);

    const first = await createState(project.id, t["to-do"]);
    expect(first.status, await first.clone().text()).toBe(200);

    const second = await createState(project.id, t["in-progress"]);
    expect(second.status, await second.clone().text()).toBe(200);

    const activeRows = await db
      .select({
        templateId: schema.stateTable.stateTemplateId,
        isDefault: schema.stateTable.isDefault,
      })
      .from(schema.stateTable)
      .where(
        and(
          eq(schema.stateTable.projectId, project.id),
          isNull(schema.stateTable.archivedAt),
        ),
      );
    expect(activeRows).toHaveLength(2);
    expect(
      activeRows.find((row) => row.templateId === t["to-do"])?.isDefault,
    ).toBe(true);
  });

  it("refuses 409 project_state_scheduled_transition when bootstrapping a first state activates an archived timer target", async () => {
    const owner = await createWorkspaceMember({ role: "owner" });
    await seedWorkspaceDefaults(owner.workspace.id);
    const { project } = await createProjectFixture({
      workspaceId: owner.workspace.id,
    });
    await grantProjectRole(owner.user.id, project.id, [
      "project:read",
      "project:manage_settings",
    ]);
    mockAuthenticatedSession(owner.user);
    const t = await templatesFor(owner.workspace.id, ["to-do", "done"]);

    await db.insert(schema.stateTable).values({
      projectId: project.id,
      stateTemplateId: t.done,
      position: 0,
      isDefault: false,
      archivedAt: new Date(),
    });
    await bindWorkflow({
      workspaceId: owner.workspace.id,
      published: true,
      edges: [
        {
          from: null,
          to: t["to-do"],
          effects: [
            {
              kind: "schedule_transition",
              afterHours: 24,
              toStateTemplateId: t.done,
            },
          ],
        },
      ],
    });

    const first = await createState(project.id, t["to-do"]);
    expect(first.status).toBe(409);
    expect(await first.text()).toContain("project_state_scheduled_transition");
  });
});
