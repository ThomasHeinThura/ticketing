import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { and, eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { DEFAULT_WORK_ITEM_TYPES } from "../../apps/api/src/utils/default-work-item-types";
import {
  defaultWorkflowId,
  seedDefaultWorkflow,
} from "../../apps/api/src/utils/seed-default-workflow";
import { seedProjectStates } from "../../apps/api/src/utils/seed-project-states";
import { seedWorkspaceDefaults } from "../../apps/api/src/utils/seed-workspace-defaults";
import { mockAuthenticatedSession } from "./helpers/auth";
import { csrfRequest } from "./helpers/csrf";
import { resetTestDatabase } from "./helpers/database";
import {
  assignProjectLimitedRole,
  createProjectFixture,
  createWorkspaceMember,
  grantWorkItemProjectAccess,
  prepareAuthenticatedApiFixture,
  requireRow,
} from "./helpers/fixtures";
import { signUpUser } from "./helpers/organization-http";
import { createWorkspaceNative } from "./helpers/workspace-write-http";

beforeEach(resetTestDatabase);
async function fixture() {
  const owner = await createWorkspaceMember({ role: "admin" });
  await seedWorkspaceDefaults(owner.workspace.id);
  const { project } = await createProjectFixture({
    workspaceId: owner.workspace.id,
  });
  await seedProjectStates(project.id, owner.workspace.id);
  await grantWorkItemProjectAccess(owner.user.id, project.id);
  await db.insert(schema.sessionTable).values({
    id: `session-${owner.user.id}`,
    token: `token-${owner.user.id}`,
    userId: owner.user.id,
    portal: "agent",
    expiresAt: new Date(Date.now() + 3600000),
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  mockAuthenticatedSession(owner.user);
  const { app } = createApp();
  const cookie = `__Host-tdk_agent_session=token-${owner.user.id}`;
  const types = await db
    .select()
    .from(schema.workItemTypeTable)
    .where(eq(schema.workItemTypeTable.workspaceId, owner.workspace.id));
  const templates = await db
    .select()
    .from(schema.stateTemplateTable)
    .where(eq(schema.stateTemplateTable.workspaceId, owner.workspace.id));
  const states = await db
    .select()
    .from(schema.stateTable)
    .where(eq(schema.stateTable.projectId, project.id));
  const post = (path: string, body: unknown) =>
    csrfRequest(
      app,
      path,
      {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify(body),
      },
      cookie,
    );
  const create = async (typeKey: string) => {
    const type = types.find((row) => row.key === typeKey);
    if (!type) throw new Error("Synthetic type missing");
    const response = await post(`/api/projects/${project.id}/work-items`, {
      typeId: type.id,
      title: "Synthetic default workflow journey",
    });
    expect(response.status).toBe(200);
    return response.json() as Promise<{
      id: string;
      key: string;
      stateId: string;
      version: number;
    }>;
  };
  return {
    owner,
    project,
    app,
    cookie,
    types,
    templates,
    states,
    post,
    create,
  };
}
async function graph(workspaceId: string) {
  const workflows = await db
    .select()
    .from(schema.workflowTable)
    .where(eq(schema.workflowTable.workspaceId, workspaceId));
  const workflow = workflows.find(
    (row) => row.id === defaultWorkflowId(workspaceId),
  );
  if (!workflow?.activeVersionId)
    throw new Error("Published default workflow missing");
  const versions = await db
    .select()
    .from(schema.workflowVersionTable)
    .where(eq(schema.workflowVersionTable.workflowId, workflow.id));
  const edges = await db
    .select()
    .from(schema.workflowTransitionTable)
    .where(
      eq(schema.workflowTransitionTable.versionId, workflow.activeVersionId),
    );
  return { workflows, workflow, versions, edges };
}

describe("validated persisted default workflow seeding", () => {
  it("publishes the twenty non-self edges and permits every directed default board move through the real API", async () => {
    const f = await fixture();
    const seeded = await graph(f.owner.workspace.id);
    expect(seeded.versions).toHaveLength(1);
    expect(seeded.versions[0]?.publishedAt).not.toBeNull();
    expect(seeded.edges).toHaveLength(20);
    expect(
      seeded.edges.every(
        (edge) =>
          edge.fromStateTemplateId !== edge.toStateTemplateId &&
          !edge.requiresApproval &&
          !edge.requiresCab &&
          !edge.roleId &&
          Array.isArray(edge.guards) &&
          edge.guards.length === 0 &&
          Array.isArray(edge.effects) &&
          edge.effects.length === 0,
      ),
    ).toBe(true);
    const reopen = seeded.edges.filter((edge) => edge.isReopen);
    expect(reopen).toHaveLength(1);
    expect(
      f.templates.find((row) => row.id === reopen[0]?.fromStateTemplateId)
        ?.group,
    ).toBe("completed");
    expect(
      f.templates.find((row) => row.id === reopen[0]?.toStateTemplateId)?.group,
    ).toBe("unstarted");
    const item = await f.create("task");
    // Euler tour traverses every directed edge once, through the actual workflow API.
    const adjacency = new Map(
      f.states.map((state) => [
        state.id,
        f.states
          .filter((other) => other.id !== state.id)
          .map((other) => other.id),
      ]),
    );
    const stack = [item.stateId];
    const circuit: string[] = [];
    while (stack.length) {
      const current = stack[stack.length - 1];
      if (!current) throw new Error("Tour state missing");
      const next = adjacency.get(current)?.pop();
      if (next) stack.push(next);
      else {
        circuit.push(current);
        stack.pop();
      }
    }
    const tour = circuit.reverse();
    expect(tour).toHaveLength(21);
    let version = item.version;
    for (const target of tour.slice(1)) {
      const offerResponse = await f.app.request(
        `/api/work-items/${item.key}/transitions`,
      );
      expect(offerResponse.status).toBe(200);
      const offers = (await offerResponse.json()) as {
        toStateId: string;
        toStateTemplateId: string;
        available: boolean;
      }[];
      expect(offers).toHaveLength(4);
      const offer = offers.find((row) => row.toStateId === target);
      expect(offer?.available).toBe(true);
      const response = await f.post(`/api/work-items/${item.key}/transition`, {
        toStateTemplateId: offer?.toStateTemplateId,
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        stateId: target,
        version: ++version,
      });
    }
  });
  it("is idempotent and concurrent bootstrap produces one graph without changing existing rows", async () => {
    const owner = await createWorkspaceMember();
    await Promise.all([
      seedWorkspaceDefaults(owner.workspace.id),
      seedWorkspaceDefaults(owner.workspace.id),
    ]);
    const before = await graph(owner.workspace.id);
    const typesBefore = await db
      .select()
      .from(schema.workItemTypeTable)
      .where(eq(schema.workItemTypeTable.workspaceId, owner.workspace.id));
    expect(typesBefore).toHaveLength(DEFAULT_WORK_ITEM_TYPES.length);
    expect(
      typesBefore.every((row) => row.workflowId === before.workflow.id),
    ).toBe(true);
    await Promise.all([
      seedDefaultWorkflow(owner.workspace.id),
      seedWorkspaceDefaults(owner.workspace.id),
    ]);
    expect(await graph(owner.workspace.id)).toEqual(before);
    expect(
      await db
        .select()
        .from(schema.workItemTypeTable)
        .where(eq(schema.workItemTypeTable.workspaceId, owner.workspace.id)),
    ).toEqual(typesBefore);
  });
  it("repairs only builtin null-workflow types and preserves configured CAB/custom data and HELP-12", async () => {
    const f = await fixture();
    const custom = requireRow(
      await db
        .insert(schema.workflowTable)
        .values({
          workspaceId: f.owner.workspace.id,
          key: "customer-cab",
          name: "Customer CAB workflow",
        })
        .returning(),
      "customer workflow",
    );
    const version = requireRow(
      await db
        .insert(schema.workflowVersionTable)
        .values({ workflowId: custom.id, number: 1 })
        .returning(),
      "customer draft",
    );
    const from = f.templates.find((row) => row.group === "unstarted");
    const to = f.templates.find((row) => row.group === "completed");
    if (!from || !to) throw new Error("Template missing");
    await db.insert(schema.workflowTransitionTable).values({
      versionId: version.id,
      fromStateTemplateId: from.id,
      toStateTemplateId: to.id,
      requiresApproval: true,
      requiresCab: true,
      approvalPolicy: "any",
    });
    await db
      .update(schema.workflowVersionTable)
      .set({ publishedAt: new Date() })
      .where(eq(schema.workflowVersionTable.id, version.id));
    await db
      .update(schema.workflowTable)
      .set({ activeVersionId: version.id })
      .where(eq(schema.workflowTable.id, custom.id));
    await db
      .update(schema.workItemTypeTable)
      .set({ workflowId: custom.id })
      .where(
        and(
          eq(schema.workItemTypeTable.workspaceId, f.owner.workspace.id),
          eq(schema.workItemTypeTable.key, "change"),
        ),
      );
    const task = f.types.find((row) => row.key === "task");
    if (!task) throw new Error("Task type missing");
    await db
      .update(schema.workItemTypeTable)
      .set({ workflowId: null })
      .where(eq(schema.workItemTypeTable.id, task.id));
    const customType = requireRow(
      await db
        .insert(schema.workItemTypeTable)
        .values({
          workspaceId: f.owner.workspace.id,
          key: "customer-type",
          name: "Customer type",
          category: "delivery",
        })
        .returning(),
      "customer type",
    );
    const initial = f.states.find((row) => row.stateTemplateId === from.id);
    if (!initial) throw new Error("Initial state missing");
    const existingItem = requireRow(
      await db
        .insert(schema.workItemTable)
        .values({
          workspaceId: f.owner.workspace.id,
          projectId: f.project.id,
          typeId: task.id,
          stateId: initial.id,
          number: 12,
          key: "HELP-12",
          title: "Preserve walkthrough item",
          position: "12",
          version: 7,
        })
        .returning(),
      "walkthrough item",
    );
    const statesBefore = await db
      .select()
      .from(schema.stateTable)
      .where(eq(schema.stateTable.projectId, f.project.id));
    const customBefore = await db
      .select()
      .from(schema.workflowVersionTable)
      .where(eq(schema.workflowVersionTable.workflowId, custom.id));
    const edgesBefore = await db
      .select()
      .from(schema.workflowTransitionTable)
      .where(eq(schema.workflowTransitionTable.versionId, version.id));
    expect(await seedDefaultWorkflow(f.owner.workspace.id)).toMatchObject({
      attachedTypes: 1,
    });
    expect(
      requireRow(
        await db
          .select()
          .from(schema.workItemTypeTable)
          .where(eq(schema.workItemTypeTable.id, task.id)),
        "repaired type",
      ).workflowId,
    ).toBe(defaultWorkflowId(f.owner.workspace.id));
    expect(
      requireRow(
        await db
          .select()
          .from(schema.workItemTypeTable)
          .where(eq(schema.workItemTypeTable.id, customType.id)),
        "custom type",
      ).workflowId,
    ).toBeNull();
    expect(
      requireRow(
        await db
          .select()
          .from(schema.workItemTypeTable)
          .where(
            and(
              eq(schema.workItemTypeTable.workspaceId, f.owner.workspace.id),
              eq(schema.workItemTypeTable.key, "change"),
            ),
          ),
        "configured change",
      ).workflowId,
    ).toBe(custom.id);
    expect(
      await db
        .select()
        .from(schema.workflowVersionTable)
        .where(eq(schema.workflowVersionTable.workflowId, custom.id)),
    ).toEqual(customBefore);
    expect(
      await db
        .select()
        .from(schema.workflowTransitionTable)
        .where(eq(schema.workflowTransitionTable.versionId, version.id)),
    ).toEqual(edgesBefore);
    expect(
      await db
        .select()
        .from(schema.stateTable)
        .where(eq(schema.stateTable.projectId, f.project.id)),
    ).toEqual(statesBefore);
    expect(
      requireRow(
        await db
          .select()
          .from(schema.workItemTable)
          .where(eq(schema.workItemTable.id, existingItem.id)),
        "preserved item",
      ),
    ).toEqual(existingItem);
    const change = await f.create("change");
    const response = await f.post(`/api/work-items/${change.key}/transition`, {
      toStateTemplateId: to.id,
    });
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({
      blockedBy: expect.arrayContaining([
        expect.objectContaining({ kind: "cab" }),
      ]),
    });
    const customResponse = await f.post(
      `/api/projects/${f.project.id}/work-items`,
      {
        typeId: customType.id,
        title: "Unconfigured custom workflow remains explicit",
      },
    );
    expect(customResponse.status).toBe(422);
    expect(
      await db
        .select()
        .from(schema.workItemTable)
        .where(eq(schema.workItemTable.typeId, customType.id)),
    ).toHaveLength(0);
  });
  it("fails atomically on an existing customer default key rather than adopting or overwriting it", async () => {
    const owner = await createWorkspaceMember();
    const existing = requireRow(
      await db
        .insert(schema.workflowTable)
        .values({
          id: `customer-${randomUUID()}`,
          workspaceId: owner.workspace.id,
          key: "default",
          name: "Customer-owned default",
        })
        .returning(),
      "customer default",
    );
    await expect(seedWorkspaceDefaults(owner.workspace.id)).rejects.toThrow(
      "collides with customer configuration",
    );
    expect(
      await db
        .select()
        .from(schema.workflowTable)
        .where(eq(schema.workflowTable.workspaceId, owner.workspace.id)),
    ).toEqual([existing]);
    expect(
      await db
        .select()
        .from(schema.workItemTypeTable)
        .where(eq(schema.workItemTypeTable.workspaceId, owner.workspace.id)),
    ).toHaveLength(0);
    expect(
      await db
        .select()
        .from(schema.stateTemplateTable)
        .where(eq(schema.stateTemplateTable.workspaceId, owner.workspace.id)),
    ).toHaveLength(0);
  });

  it("seeds 30 bidirectional transitions when CAB adds Approved on workspace creation while preserving CAB gating", async () => {
    const { app } = createApp();
    const owner = await signUpUser(app);
    const workspaceRes = await createWorkspaceNative(app, owner.cookie, {
      name: "Flexible CAB Workspace",
    });
    expect(workspaceRes.status).toBe(200);
    const workspace = (await workspaceRes.json()) as { id: string };

    const { edges } = await graph(workspace.id);
    expect(edges).toHaveLength(30);

    const templates = await db
      .select()
      .from(schema.stateTemplateTable)
      .where(eq(schema.stateTemplateTable.workspaceId, workspace.id));
    const done = templates.find((row) => row.key === "done");
    const approved = templates.find((row) => row.key === "approved");
    expect(done).toBeDefined();
    expect(approved).toBeDefined();
    expect(
      edges.some(
        (row) =>
          row.fromStateTemplateId === done?.id &&
          row.toStateTemplateId === approved?.id,
      ),
    ).toBe(true);
    expect(
      edges.some(
        (row) =>
          row.fromStateTemplateId === approved?.id &&
          row.toStateTemplateId === done?.id,
      ),
    ).toBe(true);

    const projectRes = await csrfRequest(
      app,
      "/api/project",
      {
        method: "POST",
        headers: {
          cookie: owner.cookie,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          workspaceId: workspace.id,
          name: "Core",
          icon: "Folder",
          slug: "CORE",
        }),
      },
      owner.cookie,
    );
    expect(projectRes.status).toBe(200);
    const project = (await projectRes.json()) as { id: string };
    const types = await db
      .select()
      .from(schema.workItemTypeTable)
      .where(eq(schema.workItemTypeTable.workspaceId, workspace.id));
    const changeType = types.find((row) => row.key === "change");
    const inProgress = templates.find((row) => row.key === "in-progress");
    const createChangeRes = await csrfRequest(
      app,
      `/api/projects/${project.id}/work-items`,
      {
        method: "POST",
        headers: {
          cookie: owner.cookie,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          typeId: changeType?.id,
          title: "Change still requires CAB",
        }),
      },
      owner.cookie,
    );
    expect(createChangeRes.status).toBe(200);
    const changeItem = (await createChangeRes.json()) as { key: string };
    const disallowedRes = await csrfRequest(
      app,
      `/api/work-items/${changeItem.key}/transition`,
      {
        method: "POST",
        headers: {
          cookie: owner.cookie,
          "content-type": "application/json",
        },
        body: JSON.stringify({ toStateTemplateId: inProgress?.id }),
      },
      owner.cookie,
    );
    expect(disallowedRes.status).toBe(409);

    const blockedChangeRes = await csrfRequest(
      app,
      `/api/work-items/${changeItem.key}/transition`,
      {
        method: "POST",
        headers: {
          cookie: owner.cookie,
          "content-type": "application/json",
        },
        body: JSON.stringify({ toStateTemplateId: approved?.id }),
      },
      owner.cookie,
    );
    expect(blockedChangeRes.status).toBe(422);
    expect(await blockedChangeRes.json()).toMatchObject({
      blockedBy: expect.arrayContaining([
        expect.objectContaining({ kind: "cab" }),
      ]),
    });
  });

  it("auto-publishes Default workflow when a state template is created or re-enabled, unless customized", async () => {
    const f = await fixture();
    const initialGraph = await graph(f.owner.workspace.id);
    expect(initialGraph.edges).toHaveLength(20);

    const listRes = await f.app.request(
      `/api/workspace/${f.owner.workspace.id}/state-templates`,
      { headers: { cookie: f.cookie } },
    );
    expect(listRes.status).toBe(200);
    const { version: v0 } = (await listRes.json()) as { version: number };

    const createTplRes = await f.post(
      `/api/workspace/${f.owner.workspace.id}/state-templates`,
      {
        key: "qa",
        name: "QA",
        group: "started",
        expectedVersion: v0,
      },
    );
    expect(createTplRes.status).toBe(201);
    const qaTemplate = (await createTplRes.json()) as { id: string };

    const afterCreateGraph = await graph(f.owner.workspace.id);
    expect(afterCreateGraph.edges).toHaveLength(30);

    const task = await f.create("task");
    const toQaRes = await f.post(`/api/work-items/${task.key}/transition`, {
      toStateTemplateId: qaTemplate.id,
    });
    expect(toQaRes.status).toBe(200);

    const doneTemplate = f.templates.find((row) => row.key === "done");
    expect(doneTemplate).toBeDefined();
    const toDoneRes = await f.post(`/api/work-items/${task.key}/transition`, {
      toStateTemplateId: doneTemplate?.id,
    });
    expect(toDoneRes.status).toBe(200);

    // Disable then re-enable QA template
    const disableRes = await csrfRequest(
      f.app,
      `/api/workspace/${f.owner.workspace.id}/state-templates/${qaTemplate.id}`,
      {
        method: "PATCH",
        headers: { cookie: f.cookie, "content-type": "application/json" },
        body: JSON.stringify({ enabled: false, expectedVersion: v0 + 1 }),
      },
      f.cookie,
    );
    expect(disableRes.status).toBe(200);
    const enableRes = await csrfRequest(
      f.app,
      `/api/workspace/${f.owner.workspace.id}/state-templates/${qaTemplate.id}`,
      {
        method: "PATCH",
        headers: { cookie: f.cookie, "content-type": "application/json" },
        body: JSON.stringify({ enabled: true, expectedVersion: v0 + 2 }),
      },
      f.cookie,
    );
    expect(enableRes.status).toBe(200);
    const afterReenableGraph = await graph(f.owner.workspace.id);
    expect(afterReenableGraph.edges).toHaveLength(30);

    // Customize Default workflow (mark one edge as requiresApproval)
    const activeVersionId = afterReenableGraph.workflow.activeVersionId;
    const [firstEdge] = await db
      .select()
      .from(schema.workflowTransitionTable)
      .where(
        eq(schema.workflowTransitionTable.versionId, activeVersionId ?? ""),
      )
      .limit(1);
    await db
      .update(schema.workflowTransitionTable)
      .set({ requiresApproval: true })
      .where(eq(schema.workflowTransitionTable.id, firstEdge?.id ?? ""));

    const createUatRes = await f.post(
      `/api/workspace/${f.owner.workspace.id}/state-templates`,
      {
        key: "uat",
        name: "UAT",
        group: "started",
        expectedVersion: v0 + 3,
      },
    );
    expect(createUatRes.status).toBe(201);
    const afterCustomGraph = await graph(f.owner.workspace.id);
    expect(afterCustomGraph.workflow.activeVersionId).toBe(activeVersionId);
  });

  it("migration 0248 upgrades unrestricted default workflows to cover all active templates, skips customized ones, and is idempotent", async () => {
    const unrestrictedOwner = await createWorkspaceMember({ role: "admin" });
    await seedWorkspaceDefaults(unrestrictedOwner.workspace.id);
    await db.insert(schema.stateTemplateTable).values({
      workspaceId: unrestrictedOwner.workspace.id,
      key: "approved",
      name: "Approved",
      group: "unstarted",
    });
    expect((await graph(unrestrictedOwner.workspace.id)).edges).toHaveLength(
      20,
    );

    const customizedOwner = await createWorkspaceMember({ role: "admin" });
    await seedWorkspaceDefaults(customizedOwner.workspace.id);
    await db.insert(schema.stateTemplateTable).values({
      workspaceId: customizedOwner.workspace.id,
      key: "approved",
      name: "Approved",
      group: "unstarted",
    });
    const customBefore = await graph(customizedOwner.workspace.id);
    await db
      .update(schema.workflowTransitionTable)
      .set({ requiresApproval: true })
      .where(
        eq(schema.workflowTransitionTable.id, customBefore.edges[0]?.id ?? ""),
      );

    const migrationSql = readFileSync(
      resolve(
        process.cwd(),
        "drizzle/0248_flexible_default_workflow_all_states.sql",
      ),
      "utf8",
    );
    await db.execute(sql.raw(migrationSql));

    const upgraded = await graph(unrestrictedOwner.workspace.id);
    expect(upgraded.workflow.activeVersionId).not.toBe(
      `${defaultWorkflowId(unrestrictedOwner.workspace.id)}-v1`,
    );
    expect(upgraded.edges).toHaveLength(30);
    expect(upgraded.edges.filter((edge) => edge.isReopen)).toHaveLength(1);

    const customAfter = await graph(customizedOwner.workspace.id);
    expect(customAfter.workflow.activeVersionId).toBe(
      customBefore.workflow.activeVersionId,
    );
    expect(customAfter.edges).toHaveLength(20);

    // Re-running migration 0248 is an idempotent no-op
    await db.execute(sql.raw(migrationSql));
    const upgradedAgain = await graph(unrestrictedOwner.workspace.id);
    expect(upgradedAgain.workflow.activeVersionId).toBe(
      upgraded.workflow.activeVersionId,
    );

    // Linear / topology-restricted Default workflow (no role/approval flags) is preserved by both 0248 and API
    const linearOwner = await createWorkspaceMember({ role: "admin" });
    await seedWorkspaceDefaults(linearOwner.workspace.id);
    const linearBefore = await graph(linearOwner.workspace.id);
    const keepEdgeIds = linearBefore.edges.slice(0, 3).map((e) => e.id);
    for (const edge of linearBefore.edges) {
      if (!keepEdgeIds.includes(edge.id)) {
        await db
          .delete(schema.workflowTransitionTable)
          .where(eq(schema.workflowTransitionTable.id, edge.id));
      }
    }
    await db.insert(schema.stateTemplateTable).values({
      workspaceId: linearOwner.workspace.id,
      key: "approved",
      name: "Approved",
      group: "unstarted",
    });
    await db.execute(sql.raw(migrationSql));
    const linearAfter = await graph(linearOwner.workspace.id);
    expect(linearAfter.workflow.activeVersionId).toBe(
      linearBefore.workflow.activeVersionId,
    );
    expect(linearAfter.edges).toHaveLength(3);

    // Customer-created workflow with key='default' (id != defaultWorkflowId) is preserved untouched by 0248
    const customerOwner = await createWorkspaceMember({ role: "admin" });
    const t1 = requireRow(
      await db
        .insert(schema.stateTemplateTable)
        .values({
          workspaceId: customerOwner.workspace.id,
          key: "backlog",
          name: "Backlog",
          group: "backlog",
        })
        .returning(),
      "t1",
    );
    const t2 = requireRow(
      await db
        .insert(schema.stateTemplateTable)
        .values({
          workspaceId: customerOwner.workspace.id,
          key: "done",
          name: "Done",
          group: "completed",
        })
        .returning(),
      "t2",
    );
    await db.insert(schema.stateTemplateTable).values({
      workspaceId: customerOwner.workspace.id,
      key: "qa",
      name: "QA",
      group: "started",
    });
    const customWfId = `customer-default-${randomUUID()}`;
    const customVerId = `${customWfId}-v1`;
    await db.insert(schema.workflowTable).values({
      id: customWfId,
      workspaceId: customerOwner.workspace.id,
      key: "default",
      name: "Customer Default",
      activeVersionId: null,
    });
    await db.insert(schema.workflowVersionTable).values({
      id: customVerId,
      workflowId: customWfId,
      number: 1,
      publishedAt: new Date(),
    });
    await db.insert(schema.workflowTransitionTable).values([
      {
        id: `${customVerId}-1`,
        versionId: customVerId,
        fromStateTemplateId: t1.id,
        toStateTemplateId: t2.id,
      },
      {
        id: `${customVerId}-2`,
        versionId: customVerId,
        fromStateTemplateId: t2.id,
        toStateTemplateId: t1.id,
      },
    ]);
    await db
      .update(schema.workflowTable)
      .set({ activeVersionId: customVerId })
      .where(eq(schema.workflowTable.id, customWfId));
    await db.execute(sql.raw(migrationSql));
    const [customerWfAfter] = await db
      .select()
      .from(schema.workflowTable)
      .where(eq(schema.workflowTable.id, customWfId));
    expect(customerWfAfter?.activeVersionId).toBe(customVerId);
  });

  it("soft-deletes custom state templates, frees key for reuse, re-syncs Default workflow, and protects built-in/in-use/CAB templates", async () => {
    const f = await fixture();

    const list0Res = await f.app.request(
      `/api/workspace/${f.owner.workspace.id}/state-templates`,
      { headers: { cookie: f.cookie } },
    );
    expect(list0Res.status).toBe(200);
    const list0 = (await list0Res.json()) as {
      version: number;
      templates: Array<{ id: string; key: string }>;
    };
    const toDoTpl = list0.templates.find((row) => row.key === "to-do");
    expect(toDoTpl).toBeDefined();

    // 1. Built-in template cannot be deleted
    const delBuiltinRes = await csrfRequest(
      f.app,
      `/api/workspace/${f.owner.workspace.id}/state-templates/${toDoTpl?.id}?expectedVersion=${list0.version}`,
      { method: "DELETE", headers: { cookie: f.cookie } },
      f.cookie,
    );
    expect(delBuiltinRes.status).toBe(409);
    expect(await delBuiltinRes.json()).toMatchObject({
      message: "builtin_state_template_cannot_be_deleted",
    });

    // 2. Create custom template "test" -> Default workflow syncs to 30 edges
    const createTestRes = await f.post(
      `/api/workspace/${f.owner.workspace.id}/state-templates`,
      {
        key: "test",
        name: "test",
        group: "backlog",
        expectedVersion: list0.version,
      },
    );
    expect(createTestRes.status).toBe(201);
    const testTpl = (await createTestRes.json()) as { id: string };
    expect((await graph(f.owner.workspace.id)).edges).toHaveLength(30);

    // 3. Move a work item into "test" -> delete refused with 409 state_in_use
    const task = await f.create("task");
    const toTestRes = await f.post(`/api/work-items/${task.key}/transition`, {
      toStateTemplateId: testTpl.id,
    });
    expect(toTestRes.status).toBe(200);

    const delInUseRes = await csrfRequest(
      f.app,
      `/api/workspace/${f.owner.workspace.id}/state-templates/${testTpl.id}?expectedVersion=${list0.version + 1}`,
      { method: "DELETE", headers: { cookie: f.cookie } },
      f.cookie,
    );
    expect(delInUseRes.status).toBe(409);
    expect(await delInUseRes.json()).toMatchObject({
      code: "state_in_use",
      affectedItems: expect.arrayContaining([
        expect.objectContaining({ key: task.key }),
      ]),
    });

    // 4. Move work item back out -> delete succeeds (200), archives states, re-syncs Default workflow to 20
    const doneTpl = list0.templates.find((row) => row.key === "done");
    const toDoneRes = await f.post(`/api/work-items/${task.key}/transition`, {
      toStateTemplateId: doneTpl?.id,
    });
    expect(toDoneRes.status).toBe(200);

    const delRes = await csrfRequest(
      f.app,
      `/api/workspace/${f.owner.workspace.id}/state-templates/${testTpl.id}?expectedVersion=${list0.version + 1}`,
      { method: "DELETE", headers: { cookie: f.cookie } },
      f.cookie,
    );
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toMatchObject({
      deleted: true,
      id: testTpl.id,
      version: list0.version + 2,
    });

    const [deletedRow] = await db
      .select()
      .from(schema.stateTemplateTable)
      .where(eq(schema.stateTemplateTable.id, testTpl.id));
    expect(deletedRow?.deletedAt).not.toBeNull();
    expect(deletedRow?.archivedAt).not.toBeNull();
    expect((await graph(f.owner.workspace.id)).edges).toHaveLength(20);

    // PATCH on soft-deleted template returns 404
    const patchDeletedRes = await csrfRequest(
      f.app,
      `/api/workspace/${f.owner.workspace.id}/state-templates/${testTpl.id}`,
      {
        method: "PATCH",
        headers: { cookie: f.cookie, "content-type": "application/json" },
        body: JSON.stringify({
          expectedVersion: list0.version + 2,
          name: "revived",
        }),
      },
      f.cookie,
    );
    expect(patchDeletedRes.status).toBe(404);

    // Key "test" is freed for reuse & disabled custom template can also be deleted
    const recreateRes = await f.post(
      `/api/workspace/${f.owner.workspace.id}/state-templates`,
      {
        key: "test",
        name: "test2",
        group: "started",
        expectedVersion: list0.version + 2,
      },
    );
    expect(recreateRes.status).toBe(201);
    const recreated = (await recreateRes.json()) as { id: string };

    const disableRecreatedRes = await csrfRequest(
      f.app,
      `/api/workspace/${f.owner.workspace.id}/state-templates/${recreated.id}`,
      {
        method: "PATCH",
        headers: { cookie: f.cookie, "content-type": "application/json" },
        body: JSON.stringify({
          enabled: false,
          expectedVersion: list0.version + 3,
        }),
      },
      f.cookie,
    );
    expect(disableRecreatedRes.status).toBe(200);

    const deleteDisabledRes = await csrfRequest(
      f.app,
      `/api/workspace/${f.owner.workspace.id}/state-templates/${recreated.id}?expectedVersion=${list0.version + 4}`,
      { method: "DELETE", headers: { cookie: f.cookie } },
      f.cookie,
    );
    expect(deleteDisabledRes.status).toBe(200);

    // 5. Deleting "approved" when Change (CAB approval) is active returns 409 state_template_in_use_by_workflow
    const cabApplyRes = await f.post("/api/change-cab-template", {
      workspaceId: f.owner.workspace.id,
      projectIds: [f.project.id],
    });
    expect(cabApplyRes.status).toBe(200);
    const cabListRes = await f.app.request(
      `/api/workspace/${f.owner.workspace.id}/state-templates`,
      { headers: { cookie: f.cookie } },
    );
    const cabList = (await cabListRes.json()) as {
      version: number;
      templates: Array<{ id: string; key: string }>;
    };
    const approvedTpl = cabList.templates.find((row) => row.key === "approved");
    expect(approvedTpl).toBeDefined();
    const delApprovedRes = await csrfRequest(
      f.app,
      `/api/workspace/${f.owner.workspace.id}/state-templates/${approvedTpl?.id}?expectedVersion=${cabList.version}`,
      { method: "DELETE", headers: { cookie: f.cookie } },
      f.cookie,
    );
    expect(delApprovedRes.status).toBe(409);
    expect(await delApprovedRes.json()).toMatchObject({
      message: "state_template_in_use_by_workflow",
    });
  });

  it("enforces stale version, draft workflow, override-project, default-promotion, and reach protections on state template delete", async () => {
    const f = await fixture();
    const listRes = await f.app.request(
      `/api/workspace/${f.owner.workspace.id}/state-templates`,
      { headers: { cookie: f.cookie } },
    );
    const list0 = (await listRes.json()) as {
      version: number;
      templates: Array<{ id: string; key: string }>;
    };

    // 1. Create custom template "qa" and test stale expectedVersion (409)
    const createQaRes = await f.post(
      `/api/workspace/${f.owner.workspace.id}/state-templates`,
      {
        key: "qa",
        name: "QA",
        group: "started",
        expectedVersion: list0.version,
      },
    );
    expect(createQaRes.status).toBe(201);
    const qaTpl = (await createQaRes.json()) as { id: string };

    const staleRes = await csrfRequest(
      f.app,
      `/api/workspace/${f.owner.workspace.id}/state-templates/${qaTpl.id}?expectedVersion=${list0.version}`,
      { method: "DELETE", headers: { cookie: f.cookie } },
      f.cookie,
    );
    expect(staleRes.status).toBe(409);
    expect(await staleRes.json()).toMatchObject({
      message: "workspace_project_settings_conflict",
    });

    // 2. Unpublished draft workflow referencing "qa" blocks delete (409 state_template_in_use_by_workflow)
    const wfId = randomUUID();
    const draftVersionId = randomUUID();
    const backlogTpl = list0.templates.find((t) => t.key === "backlog");
    expect(backlogTpl).toBeDefined();
    if (!backlogTpl) throw new Error("backlog template missing");
    await db.insert(schema.workflowTable).values({
      id: wfId,
      workspaceId: f.owner.workspace.id,
      name: "Draft Only Workflow",
      key: "draft-only",
    });
    await db.insert(schema.workflowVersionTable).values({
      id: draftVersionId,
      workflowId: wfId,
      number: 1,
      publishedAt: null,
    });
    await db.insert(schema.workflowTransitionTable).values({
      id: randomUUID(),
      versionId: draftVersionId,
      fromStateTemplateId: backlogTpl.id,
      toStateTemplateId: qaTpl.id,
      notePolicy: "none",
      requiresApproval: false,
      requiresCab: false,
      isReopen: false,
    });
    const draftBlockedRes = await csrfRequest(
      f.app,
      `/api/workspace/${f.owner.workspace.id}/state-templates/${qaTpl.id}?expectedVersion=${list0.version + 1}`,
      { method: "DELETE", headers: { cookie: f.cookie } },
      f.cookie,
    );
    expect(draftBlockedRes.status).toBe(409);
    expect(await draftBlockedRes.json()).toMatchObject({
      message: "state_template_in_use_by_workflow",
    });

    // 3. Deleting a custom template that is currently a project's isDefault promotes another active state
    const createPromotableRes = await f.post(
      `/api/workspace/${f.owner.workspace.id}/state-templates`,
      {
        key: "promotable",
        name: "Promotable",
        group: "unstarted",
        expectedVersion: list0.version + 1,
      },
    );
    expect(createPromotableRes.status).toBe(201);
    const promotableTpl = (await createPromotableRes.json()) as { id: string };

    await db
      .update(schema.stateTable)
      .set({ isDefault: false })
      .where(eq(schema.stateTable.projectId, f.project.id));
    await db
      .update(schema.stateTable)
      .set({ isDefault: true })
      .where(
        and(
          eq(schema.stateTable.projectId, f.project.id),
          eq(schema.stateTable.stateTemplateId, promotableTpl.id),
        ),
      );

    const deletePromotableRes = await csrfRequest(
      f.app,
      `/api/workspace/${f.owner.workspace.id}/state-templates/${promotableTpl.id}?expectedVersion=${list0.version + 2}`,
      { method: "DELETE", headers: { cookie: f.cookie } },
      f.cookie,
    );
    expect(deletePromotableRes.status).toBe(200);
    const remainingDefaults = await db
      .select()
      .from(schema.stateTable)
      .where(
        and(
          eq(schema.stateTable.projectId, f.project.id),
          eq(schema.stateTable.isDefault, true),
          sql`${schema.stateTable.archivedAt} IS NULL`,
        ),
      );
    expect(remainingDefaults).toHaveLength(1);
    expect(remainingDefaults[0]?.stateTemplateId).not.toBe(promotableTpl.id);

    // 4. Override project with a single active concrete state blocks deleting that template (409)
    const createSoleRes = await f.post(
      `/api/workspace/${f.owner.workspace.id}/state-templates`,
      {
        key: "sole-override",
        name: "Sole Override",
        group: "started",
        expectedVersion: list0.version + 3,
      },
    );
    expect(createSoleRes.status).toBe(201);
    const soleTpl = (await createSoleRes.json()) as { id: string };
    const { project: overrideProject } = await createProjectFixture({
      workspaceId: f.owner.workspace.id,
    });
    await db
      .update(schema.projectTable)
      .set({ stateSetMode: "override" })
      .where(eq(schema.projectTable.id, overrideProject.id));
    await db.insert(schema.stateTable).values({
      projectId: overrideProject.id,
      stateTemplateId: soleTpl.id,
      position: 0,
      isDefault: true,
    });
    const soleBlockedRes = await csrfRequest(
      f.app,
      `/api/workspace/${f.owner.workspace.id}/state-templates/${soleTpl.id}?expectedVersion=${list0.version + 4}`,
      { method: "DELETE", headers: { cookie: f.cookie } },
      f.cookie,
    );
    expect(soleBlockedRes.status).toBe(409);
    expect(await soleBlockedRes.json()).toMatchObject({
      message: "workspace_requires_enabled_state",
    });

    // 5. Non-sees_all custom role with workspace:manage_settings + work_item:read gets redacted affectedItems
    const createHiddenRes = await f.post(
      `/api/workspace/${f.owner.workspace.id}/state-templates`,
      {
        key: "hidden-check",
        name: "Hidden Check",
        group: "started",
        expectedVersion: list0.version + 4,
      },
    );
    expect(createHiddenRes.status).toBe(201);
    const hiddenTpl = (await createHiddenRes.json()) as { id: string };
    const hiddenTask = await f.create("task");
    const toHiddenRes = await f.post(
      `/api/work-items/${hiddenTask.key}/transition`,
      { toStateTemplateId: hiddenTpl.id },
    );
    expect(toHiddenRes.status).toBe(200);

    const restrictedUserId = `user-${randomUUID()}`;
    const restrictedEmail = `restricted-${randomUUID()}@example.com`;
    await db.insert(schema.userTable).values({
      id: restrictedUserId,
      name: "Restricted Admin",
      email: restrictedEmail,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await prepareAuthenticatedApiFixture(restrictedUserId);
    await db.insert(schema.workspaceUserTable).values({
      id: `wu-${restrictedUserId}`,
      workspaceId: f.owner.workspace.id,
      userId: restrictedUserId,
      role: "admin",
      joinedAt: new Date(),
    });
    await assignProjectLimitedRole(
      restrictedUserId,
      f.owner.workspace.id,
      "admin",
    );
    await db.insert(schema.sessionTable).values({
      id: `session-${restrictedUserId}`,
      token: `token-${restrictedUserId}`,
      userId: restrictedUserId,
      portal: "agent",
      expiresAt: new Date(Date.now() + 3600000),
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    mockAuthenticatedSession({
      id: restrictedUserId,
      name: "Restricted Admin",
      email: restrictedEmail,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const restrictedCookie = `__Host-tdk_agent_session=token-${restrictedUserId}`;
    const restrictedDelRes = await csrfRequest(
      f.app,
      `/api/workspace/${f.owner.workspace.id}/state-templates/${hiddenTpl.id}?expectedVersion=${list0.version + 5}`,
      { method: "DELETE", headers: { cookie: restrictedCookie } },
      restrictedCookie,
    );
    expect(restrictedDelRes.status).toBe(409);
    expect(await restrictedDelRes.json()).toMatchObject({
      code: "state_in_use",
      hasHiddenAffectedItems: true,
      affectedItems: [],
    });
  });
});
