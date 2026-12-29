/**
 * `POST /api/work-items/{key}/transition` and `GET /api/work-items/{key}/transitions`
 * (issue #442, `docs/03-features/workflows.md`) -- the state-transition EXECUTION route
 * the persistence PR (#31/#443) deliberately left unbuilt.
 */
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { Client } from "pg";
import { beforeEach, describe, expect, it, vi } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import { slaPauseTable } from "../../apps/api/src/database/migration-schema";
import { createApp } from "../../apps/api/src/index";
import { resolveRequestIdentity } from "../../apps/api/src/permissions/resolve-request-identity";
import { ensureInternalOrganisation } from "../../apps/api/src/utils/seed-internal-organisation";
import { transitionWorkItem } from "../../apps/api/src/work-item/controllers/transition-work-item";
import { mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
  grantProjectAccessForWorkspaceRole,
  grantWorkItemProjectAccess,
  prepareAuthenticatedApiFixture,
  requireRow,
  WORK_ITEM_PROJECT_CAPABILITIES,
} from "./helpers/fixtures";
import { raceProjectSoftDelete } from "./helpers/race-soft-delete";

const publishEventMock = vi.hoisted(() => vi.fn());

vi.mock("../../apps/api/src/events", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../apps/api/src/events")>();
  return { ...actual, publishEvent: publishEventMock };
});

beforeEach(() => {
  publishEventMock.mockReset();
});

async function makeWorkItemType(
  workspaceId: string,
  workflowId: string | null,
) {
  const now = new Date();
  return requireRow(
    await db
      .insert(schema.workItemTypeTable)
      .values({
        workspaceId,
        key: `type-${randomUUID()}`,
        name: "Ticket",
        category: "service",
        workflowId,
        createdAt: now,
        updatedAt: now,
      })
      .returning(),
    "makeWorkItemType",
  );
}

async function makeState(
  workspaceId: string,
  projectId: string,
  options: { group: string; isDefault?: boolean },
) {
  const now = new Date();
  const stateTemplate = requireRow(
    await db
      .insert(schema.stateTemplateTable)
      .values({
        workspaceId,
        key: `state-${randomUUID()}`,
        name: options.group,
        group: options.group,
        createdAt: now,
        updatedAt: now,
      })
      .returning(),
    "makeState: state_template",
  );
  const state = requireRow(
    await db
      .insert(schema.stateTable)
      .values({
        projectId,
        stateTemplateId: stateTemplate.id,
        isDefault: options.isDefault ?? false,
        createdAt: now,
        updatedAt: now,
      })
      .returning(),
    "makeState: state",
  );
  return { stateTemplate, state };
}

async function makeWorkflow(
  workspaceId: string,
  transitions: (Partial<typeof schema.workflowTransitionTable.$inferInsert> & {
    fromStateTemplateId: string | null;
    toStateTemplateId: string;
  })[],
) {
  const workflow = requireRow(
    await db
      .insert(schema.workflowTable)
      .values({
        workspaceId,
        key: `wf-${randomUUID()}`,
        name: "Ticket workflow",
      })
      .returning(),
    "makeWorkflow: workflow",
  );
  const version = requireRow(
    await db
      .insert(schema.workflowVersionTable)
      .values({ workflowId: workflow.id, number: 1, publishedAt: new Date() })
      .returning(),
    "makeWorkflow: version",
  );
  const insertedTransitions =
    transitions.length === 0
      ? []
      : await db
          .insert(schema.workflowTransitionTable)
          .values(
            transitions.map((t) => ({
              versionId: version.id,
              guards: [],
              effects: [],
              ...t,
            })),
          )
          .returning();
  await db
    .update(schema.workflowTable)
    .set({ activeVersionId: version.id })
    .where(eq(schema.workflowTable.id, workflow.id));
  return { workflow, version, transitions: insertedTransitions };
}

async function addWorkspaceMember(workspaceId: string, role: string) {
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
    role,
    joinedAt: new Date(),
  });

  if (role !== "owner") {
    const now = new Date();
    await db.insert(schema.workspaceRoleTable).values({
      workspaceId,
      role,
      permission: JSON.stringify({}),
      isSystem: true,
      createdAt: now,
      updatedAt: now,
    });
  }

  await grantProjectAccessForWorkspaceRole(user.id, workspaceId, role);
  return user;
}

/** A `person` row for a user, mapping `person.user_id` for actor-role resolution. */
async function makePerson(userId: string) {
  const [existingPerson] = await db
    .select()
    .from(schema.personTable)
    .where(eq(schema.personTable.userId, userId))
    .limit(1);
  if (existingPerson) return existingPerson;

  const organisation = await ensureInternalOrganisation();
  const now = new Date();
  return requireRow(
    await db
      .insert(schema.personTable)
      .values({
        userId,
        organisationId: organisation.id,
        side: "staff",
        active: true,
        createdAt: now,
        updatedAt: now,
      })
      .returning(),
    "makePerson",
  );
}

/** A standalone `person` row for use as a pure assignee target -- no login, no `user_id`.
 * `onRoster` inserts a `membership` row scoped to `projectId` (any role -- eligibility
 * only checks presence, per `assignee-eligibility.ts`). */
async function makeAssigneePerson(options: {
  projectId?: string;
  active?: boolean;
}) {
  const organisation = await ensureInternalOrganisation();
  const now = new Date();
  const person = requireRow(
    await db
      .insert(schema.personTable)
      .values({
        organisationId: organisation.id,
        side: "staff",
        active: options.active ?? true,
        createdAt: now,
        updatedAt: now,
      })
      .returning(),
    "makeAssigneePerson",
  );
  if (options.projectId) {
    const role = requireRow(
      await db
        .insert(schema.roleTable)
        .values({
          scope: "project",
          key: `role-${randomUUID()}`,
          name: "Project Member",
          rank: 1,
        })
        .returning(),
      "makeAssigneePerson: role",
    );
    await db
      .insert(schema.membershipTable)
      .values({
        personId: person.id,
        scope: "project",
        scopeId: options.projectId,
        roleId: role.id,
      })
      .onConflictDoNothing();
  }
  return person;
}

/** A second, independent raw connection for a genuinely concurrent, uncommitted
 * transaction -- same pattern as `work-item-parent-cycle-guard.test.ts`. */
async function openRawClient(): Promise<Client> {
  const client = new Client({
    connectionString: process.env.TASKDESK_DATABASE_URL,
  });
  await client.connect();
  return client;
}

async function setupProject() {
  const { user: creator, workspace } = await createWorkspaceMember({
    role: "admin",
  });
  const { project } = await createProjectFixture({ workspaceId: workspace.id });
  await grantWorkItemProjectAccess(creator.id, project.id);
  return { creator, workspace, project };
}

async function createWorkItem(
  app: ReturnType<typeof createApp>["app"],
  projectId: string,
  typeId: string,
) {
  const created = await app.request(`/api/projects/${projectId}/work-items`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ typeId, title: "Transition me" }),
  });
  return (await created.json()) as { key: string; stateId: string };
}

function transitionRequest(
  app: ReturnType<typeof createApp>["app"],
  key: string,
  body: Record<string, unknown>,
) {
  return app.request(`/api/work-items/${key}/transition`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

function listTransitions(
  app: ReturnType<typeof createApp>["app"],
  key: string,
) {
  return app.request(`/api/work-items/${key}/transitions`);
}

describe("API integration: work item transition (#442, workflows.md)", () => {
  beforeEach(async () => {
    await resetTestDatabase();
  });

  it("SLA-10/11: opens waiting-customer pauses and resumes only matching automatic rows", async () => {
    const { creator, workspace, project } = await setupProject();
    const backlog = await makeState(workspace.id, project.id, {
      group: "backlog",
      isDefault: true,
    });
    const waiting = await makeState(workspace.id, project.id, {
      group: "started",
    });
    const active = await makeState(workspace.id, project.id, {
      group: "started",
    });
    const { workflow } = await makeWorkflow(workspace.id, [
      {
        fromStateTemplateId: backlog.stateTemplate.id,
        toStateTemplateId: waiting.stateTemplate.id,
        roleId: null,
        effects: [{ kind: "pause_sla" }],
      },
      {
        fromStateTemplateId: waiting.stateTemplate.id,
        toStateTemplateId: active.stateTemplate.id,
        roleId: null,
        effects: [{ kind: "resume_sla" }],
      },
    ]);
    const type = await makeWorkItemType(workspace.id, workflow.id);
    mockAuthenticatedSession(creator);
    const { app } = createApp();
    const { key } = await createWorkItem(app, project.id, type.id);

    const paused = await transitionRequest(app, key, {
      toStateTemplateId: waiting.stateTemplate.id,
    });
    expect(paused.status, await paused.clone().text()).toBe(200);
    const [item] = await db
      .select({ id: schema.workItemTable.id })
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.key, key));
    const itemId = requireRow([item], "paused work item").id;
    const openPauses = await db
      .select()
      .from(slaPauseTable)
      .where(eq(slaPauseTable.workItemId, itemId));
    expect(openPauses).toHaveLength(2);
    expect(openPauses.map((row) => row.metric).sort()).toEqual([
      "first_response",
      "resolution",
    ]);
    expect(openPauses.every((row) => row.reason === "waiting_customer")).toBe(
      true,
    );
    expect(openPauses.every((row) => row.endedAt === null)).toBe(true);

    // Preserve the manual reason to prove an automatic resume never closes it.
    await db
      .update(slaPauseTable)
      .set({ reason: "manual" })
      .where(eq(slaPauseTable.metric, "resolution"));
    const resumed = await transitionRequest(app, key, {
      toStateTemplateId: active.stateTemplate.id,
    });
    expect(resumed.status, await resumed.clone().text()).toBe(200);
    const afterResume = await db
      .select()
      .from(slaPauseTable)
      .where(eq(slaPauseTable.workItemId, itemId));
    expect(
      afterResume.find((row) => row.metric === "first_response")?.endedAt,
    ).not.toBeNull();
    expect(
      afterResume.find((row) => row.metric === "resolution")?.endedAt,
    ).toBeNull();
    expect(afterResume.find((row) => row.metric === "resolution")?.reason).toBe(
      "manual",
    );
  });

  it("SLA-10/11: executes pause then resume effects in their authored order", async () => {
    const { creator, workspace, project } = await setupProject();
    const backlog = await makeState(workspace.id, project.id, {
      group: "backlog",
      isDefault: true,
    });
    const active = await makeState(workspace.id, project.id, {
      group: "started",
    });
    const { workflow } = await makeWorkflow(workspace.id, [
      {
        fromStateTemplateId: backlog.stateTemplate.id,
        toStateTemplateId: active.stateTemplate.id,
        roleId: null,
        effects: [{ kind: "pause_sla" }, { kind: "resume_sla" }],
      },
    ]);
    const type = await makeWorkItemType(workspace.id, workflow.id);
    mockAuthenticatedSession(creator);
    const { app } = createApp();
    const { key } = await createWorkItem(app, project.id, type.id);

    const response = await transitionRequest(app, key, {
      toStateTemplateId: active.stateTemplate.id,
    });
    expect(response.status, await response.clone().text()).toBe(200);

    const [item] = await db
      .select({
        id: schema.workItemTable.id,
        stateId: schema.workItemTable.stateId,
      })
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.key, key));
    const workItem = requireRow([item], "ordered pause/resume work item");
    expect(workItem.stateId).toBe(active.state.id);

    const pauses = await db
      .select()
      .from(slaPauseTable)
      .where(eq(slaPauseTable.workItemId, workItem.id));
    expect(pauses).toHaveLength(2);
    expect(pauses.map((row) => row.metric).sort()).toEqual([
      "first_response",
      "resolution",
    ]);
    expect(pauses.every((row) => row.reason === "waiting_customer")).toBe(true);
    expect(pauses.every((row) => row.endedAt !== null)).toBe(true);
    expect(
      pauses.every(
        (row) =>
          row.endedAt !== null &&
          row.endedAt.getTime() >= row.startedAt.getTime(),
      ),
    ).toBe(true);
  });

  it("SLA-10/11: executes resume then pause effects against existing open rows", async () => {
    const { creator, workspace, project } = await setupProject();
    const backlog = await makeState(workspace.id, project.id, {
      group: "backlog",
      isDefault: true,
    });
    const waiting = await makeState(workspace.id, project.id, {
      group: "started",
    });
    const active = await makeState(workspace.id, project.id, {
      group: "started",
    });
    const { workflow } = await makeWorkflow(workspace.id, [
      {
        fromStateTemplateId: backlog.stateTemplate.id,
        toStateTemplateId: waiting.stateTemplate.id,
        roleId: null,
        effects: [{ kind: "pause_sla" }],
      },
      {
        fromStateTemplateId: waiting.stateTemplate.id,
        toStateTemplateId: active.stateTemplate.id,
        roleId: null,
        effects: [{ kind: "resume_sla" }, { kind: "pause_sla" }],
      },
    ]);
    const type = await makeWorkItemType(workspace.id, workflow.id);
    mockAuthenticatedSession(creator);
    const { app } = createApp();
    const { key } = await createWorkItem(app, project.id, type.id);

    const initialPause = await transitionRequest(app, key, {
      toStateTemplateId: waiting.stateTemplate.id,
    });
    expect(initialPause.status, await initialPause.clone().text()).toBe(200);

    const [item] = await db
      .select({ id: schema.workItemTable.id })
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.key, key));
    const workItemId = requireRow(
      [item],
      "existing ordered-pause work item",
    ).id;
    const existingPauses = await db
      .select()
      .from(slaPauseTable)
      .where(eq(slaPauseTable.workItemId, workItemId));
    expect(existingPauses).toHaveLength(2);
    expect(existingPauses.every((row) => row.endedAt === null)).toBe(true);

    const response = await transitionRequest(app, key, {
      toStateTemplateId: active.stateTemplate.id,
    });
    expect(response.status, await response.clone().text()).toBe(200);

    const [afterItem] = await db
      .select({ stateId: schema.workItemTable.stateId })
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.id, workItemId));
    expect(afterItem?.stateId).toBe(active.state.id);

    const afterPauses = await db
      .select()
      .from(slaPauseTable)
      .where(eq(slaPauseTable.workItemId, workItemId));
    expect(afterPauses).toHaveLength(4);
    for (const metric of ["first_response", "resolution"] as const) {
      const metricPauses = afterPauses.filter((row) => row.metric === metric);
      expect(metricPauses).toHaveLength(2);
      expect(metricPauses.filter((row) => row.endedAt !== null)).toHaveLength(
        1,
      );
      expect(metricPauses.filter((row) => row.endedAt === null)).toHaveLength(
        1,
      );
      expect(
        metricPauses.find((row) => row.endedAt !== null)?.startedAt,
      ).toEqual(existingPauses.find((row) => row.metric === metric)?.startedAt);
    }
  });

  it("SLA-11: duplicate automatic pause returns 409 and rolls back the whole transition", async () => {
    const { creator, workspace, project } = await setupProject();
    const backlog = await makeState(workspace.id, project.id, {
      group: "backlog",
      isDefault: true,
    });
    const waiting = await makeState(workspace.id, project.id, {
      group: "started",
    });
    const { workflow } = await makeWorkflow(workspace.id, [
      {
        fromStateTemplateId: backlog.stateTemplate.id,
        toStateTemplateId: waiting.stateTemplate.id,
        roleId: null,
        effects: [{ kind: "pause_sla" }],
      },
    ]);
    const type = await makeWorkItemType(workspace.id, workflow.id);
    mockAuthenticatedSession(creator);
    const { app } = createApp();
    const { key } = await createWorkItem(app, project.id, type.id);
    const [item] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.key, key));
    const workItem = requireRow([item], "duplicate pause work item");
    await db.insert(slaPauseTable).values({
      workItemId: workItem.id,
      metric: "first_response",
      reason: "waiting_customer",
    });

    const response = await transitionRequest(app, key, {
      toStateTemplateId: waiting.stateTemplate.id,
    });
    expect(response.status, await response.clone().text()).toBe(409);
    const [after] = await db
      .select({ stateId: schema.workItemTable.stateId })
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.id, workItem.id));
    expect(after?.stateId).toBe(backlog.state.id);
    expect(
      await db
        .select()
        .from(slaPauseTable)
        .where(eq(slaPauseTable.workItemId, workItem.id)),
    ).toHaveLength(1);
  });

  it("completion with an open manual SLA pause returns 409 and rolls back all writes", async () => {
    const { creator, workspace, project } = await setupProject();
    const open = await makeState(workspace.id, project.id, {
      group: "started",
      isDefault: true,
    });
    const done = await makeState(workspace.id, project.id, {
      group: "completed",
    });
    const { workflow } = await makeWorkflow(workspace.id, [
      {
        fromStateTemplateId: open.stateTemplate.id,
        toStateTemplateId: done.stateTemplate.id,
        roleId: null,
        effects: [],
      },
    ]);
    const type = await makeWorkItemType(workspace.id, workflow.id);
    mockAuthenticatedSession(creator);
    const { app } = createApp();
    const { key } = await createWorkItem(app, project.id, type.id);
    const item = requireRow(
      await db
        .select()
        .from(schema.workItemTable)
        .where(eq(schema.workItemTable.key, key)),
      "manual pause item",
    );
    await db.insert(slaPauseTable).values([
      {
        workItemId: item.id,
        metric: "first_response",
        reason: "waiting_customer",
      },
      { workItemId: item.id, metric: "resolution", reason: "manual" },
    ]);
    await db.insert(schema.workItemSlaCacheTable).values({
      workItemId: item.id,
      metric: "resolution",
      state: "at_risk",
      dueAt: new Date(),
      computedAt: new Date(),
    });
    const pauses = await db
      .select()
      .from(slaPauseTable)
      .where(eq(slaPauseTable.workItemId, item.id));
    const cache = await db
      .select()
      .from(schema.workItemSlaCacheTable)
      .where(eq(schema.workItemSlaCacheTable.workItemId, item.id));
    const outbox = await db.select().from(schema.outboxTable);
    const response = await transitionRequest(app, key, {
      toStateTemplateId: done.stateTemplate.id,
    });
    expect(response.status).toBe(409);
    const after = requireRow(
      await db
        .select()
        .from(schema.workItemTable)
        .where(eq(schema.workItemTable.id, item.id)),
      "rolled back item",
    );
    expect(after.stateId).toBe(item.stateId);
    expect(after.resolvedAt).toBeNull();
    expect(
      await db
        .select()
        .from(slaPauseTable)
        .where(eq(slaPauseTable.workItemId, item.id)),
    ).toEqual(pauses);
    expect(
      await db
        .select()
        .from(schema.workItemSlaCacheTable)
        .where(eq(schema.workItemSlaCacheTable.workItemId, item.id)),
    ).toEqual(cache);
    expect(await db.select().from(schema.outboxTable)).toEqual(outbox);
  });

  it("rejects a caller without work_item:transition with 403", async () => {
    const { creator, workspace, project } = await setupProject();
    const backlog = await makeState(workspace.id, project.id, {
      group: "backlog",
      isDefault: true,
    });
    const inProgress = await makeState(workspace.id, project.id, {
      group: "started",
    });
    const { workflow } = await makeWorkflow(workspace.id, [
      {
        fromStateTemplateId: backlog.stateTemplate.id,
        toStateTemplateId: inProgress.stateTemplate.id,
        roleId: null,
      },
    ]);
    const type = await makeWorkItemType(workspace.id, workflow.id);

    mockAuthenticatedSession(creator);
    const { app } = createApp();
    const { key } = await createWorkItem(app, project.id, type.id);

    const viewer = await addWorkspaceMember(workspace.id, "viewer");
    mockAuthenticatedSession(viewer);
    const response = await transitionRequest(app, key, {
      toStateTemplateId: inProgress.stateTemplate.id,
    });
    expect(response.status).toBe(403);
  });

  it("409s when no transition matches the requested target from the current state", async () => {
    const { creator, workspace, project } = await setupProject();
    const backlog = await makeState(workspace.id, project.id, {
      group: "backlog",
      isDefault: true,
    });
    const inProgress = await makeState(workspace.id, project.id, {
      group: "started",
    });
    const done = await makeState(workspace.id, project.id, {
      group: "completed",
    });
    const { workflow } = await makeWorkflow(workspace.id, [
      {
        fromStateTemplateId: backlog.stateTemplate.id,
        toStateTemplateId: inProgress.stateTemplate.id,
        roleId: null,
      },
    ]);
    const type = await makeWorkItemType(workspace.id, workflow.id);

    mockAuthenticatedSession(creator);
    const { app } = createApp();
    const { key } = await createWorkItem(app, project.id, type.id);

    // There is no backlog -> done edge at all.
    const response = await transitionRequest(app, key, {
      toStateTemplateId: done.stateTemplate.id,
    });
    expect(response.status).toBe(409);
  });

  it("WF-8 / WF-20: succeeds: writes the state, an activity row, and publishes work_item.transitioned", async () => {
    const { creator, workspace, project } = await setupProject();
    const backlog = await makeState(workspace.id, project.id, {
      group: "backlog",
      isDefault: true,
    });
    const inProgress = await makeState(workspace.id, project.id, {
      group: "started",
    });
    const { workflow, version } = await makeWorkflow(workspace.id, [
      {
        fromStateTemplateId: backlog.stateTemplate.id,
        toStateTemplateId: inProgress.stateTemplate.id,
        roleId: null,
      },
    ]);
    const type = await makeWorkItemType(workspace.id, workflow.id);

    mockAuthenticatedSession(creator);
    const { app } = createApp();
    const { key } = await createWorkItem(app, project.id, type.id);
    publishEventMock.mockReset();

    const response = await transitionRequest(app, key, {
      toStateTemplateId: inProgress.stateTemplate.id,
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      stateId: string;
      version: number;
    };
    expect(body.stateId).toBe(inProgress.state.id);
    expect(body.version).toBe(2);

    const [workItemRow] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.key, key));
    expect(workItemRow?.stateId).toBe(inProgress.state.id);

    const activityRows = await db
      .select()
      .from(schema.activityTable)
      .where(
        and(
          eq(schema.activityTable.workItemId, workItemRow?.id ?? ""),
          eq(schema.activityTable.verb, "transitioned"),
        ),
      );
    expect(activityRows).toHaveLength(1);
    expect(activityRows[0]?.workflowVersionId).toBe(version.id);

    expect(publishEventMock).toHaveBeenCalledWith(
      "work_item.transitioned",
      expect.objectContaining({
        key,
        fromStateId: backlog.state.id,
        toStateId: inProgress.state.id,
        workflowVersion: version.number,
      }),
    );
  });

  it("refuses only the held edge in a mixed stored workflow while allowing its supported sibling", async () => {
    const { creator, workspace, project } = await setupProject();
    const backlog = await makeState(workspace.id, project.id, {
      group: "backlog",
      isDefault: true,
    });
    const inProgress = await makeState(workspace.id, project.id, {
      group: "started",
    });
    const later = await makeState(workspace.id, project.id, {
      group: "started",
    });
    const { workflow, transitions } = await makeWorkflow(workspace.id, [
      {
        fromStateTemplateId: backlog.stateTemplate.id,
        toStateTemplateId: inProgress.stateTemplate.id,
        roleId: null,
        requiresApproval: true,
        approvalPolicy: "any",
        effects: [
          { kind: "set_field", field: "resolution", value: "fixed" },
          { kind: "clear_assignee" },
          { kind: "pause_sla" },
          {
            kind: "schedule_transition",
            afterMinutes: 30,
            toStateTemplateId: later.stateTemplate.id,
          },
        ],
      },
      {
        fromStateTemplateId: backlog.stateTemplate.id,
        toStateTemplateId: later.stateTemplate.id,
        roleId: null,
      },
    ]);
    const transition = requireRow(transitions, "set_field transition");
    const type = await makeWorkItemType(workspace.id, workflow.id);

    mockAuthenticatedSession(creator);
    const { app } = createApp();
    const { key } = await createWorkItem(app, project.id, type.id);
    const [item] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.key, key));
    const workItem = requireRow([item], "set_field work item");
    const assignee = await makeAssigneePerson({ projectId: project.id });
    await db
      .update(schema.workItemTable)
      .set({ assigneeId: assignee.id })
      .where(eq(schema.workItemTable.id, workItem.id));

    const requester = await makePerson(creator.id);
    const now = new Date();
    await db.insert(schema.approvalTable).values([
      {
        workspaceId: workspace.id,
        workItemId: workItem.id,
        transitionId: transition.id,
        kind: "customer",
        requestedBy: requester.id,
        approverId: requester.id,
        state: "approved",
        expiresAt: new Date(now.getTime() + 60 * 60 * 1000),
      },
      {
        workspaceId: workspace.id,
        workItemId: workItem.id,
        transitionId: transition.id,
        kind: "customer",
        requestedBy: requester.id,
        approverId: requester.id,
        state: "pending",
        expiresAt: new Date(now.getTime() + 60 * 60 * 1000),
      },
    ]);
    publishEventMock.mockReset();

    const response = await transitionRequest(app, key, {
      toStateTemplateId: inProgress.stateTemplate.id,
    });
    expect(response.status, await response.clone().text()).toBe(422);

    const [after] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.id, workItem.id));
    expect(after).toMatchObject({
      stateId: backlog.state.id,
      assigneeId: assignee.id,
      version: workItem.version,
    });
    expect(
      await db
        .select()
        .from(slaPauseTable)
        .where(eq(slaPauseTable.workItemId, workItem.id)),
    ).toHaveLength(0);
    expect(
      await db
        .select()
        .from(schema.scheduledTransitionTable)
        .where(eq(schema.scheduledTransitionTable.workItemId, workItem.id)),
    ).toHaveLength(0);
    const approvalStates = await db
      .select({ state: schema.approvalTable.state })
      .from(schema.approvalTable)
      .where(eq(schema.approvalTable.workItemId, workItem.id));
    expect(approvalStates.map((row) => row.state).sort()).toEqual([
      "approved",
      "pending",
    ]);
    expect(
      await db
        .select()
        .from(schema.activityTable)
        .where(
          and(
            eq(schema.activityTable.workItemId, workItem.id),
            eq(schema.activityTable.verb, "transitioned"),
          ),
        ),
    ).toHaveLength(0);
    expect(
      await db
        .select()
        .from(schema.auditLogTable)
        .where(
          and(
            eq(schema.auditLogTable.entityId, workItem.id),
            eq(schema.auditLogTable.action, "work_item.transitioned"),
          ),
        ),
    ).toHaveLength(0);
    expect(publishEventMock).not.toHaveBeenCalledWith(
      "work_item.transitioned",
      expect.anything(),
    );

    const supportedResponse = await transitionRequest(app, key, {
      toStateTemplateId: later.stateTemplate.id,
    });
    expect(
      supportedResponse.status,
      await supportedResponse.clone().text(),
    ).toBe(200);
    const [supportedAfter] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.id, workItem.id));
    expect(supportedAfter).toMatchObject({
      stateId: later.state.id,
      assigneeId: assignee.id,
      version: workItem.version + 1,
    });
    expect(
      await db
        .select()
        .from(schema.scheduledTransitionTable)
        .where(eq(schema.scheduledTransitionTable.workItemId, workItem.id)),
    ).toHaveLength(0);
    expect(publishEventMock).toHaveBeenCalledWith(
      "work_item.transitioned",
      expect.objectContaining({
        key,
        fromStateId: backlog.state.id,
        toStateId: later.state.id,
      }),
    );
  });

  it("WF-10 / WF-11 / WF-12: blocks with 422 when a required note is missing, then succeeds with one", async () => {
    const { creator, workspace, project } = await setupProject();
    const backlog = await makeState(workspace.id, project.id, {
      group: "backlog",
      isDefault: true,
    });
    const done = await makeState(workspace.id, project.id, {
      group: "completed",
    });
    const { workflow } = await makeWorkflow(workspace.id, [
      {
        fromStateTemplateId: backlog.stateTemplate.id,
        toStateTemplateId: done.stateTemplate.id,
        roleId: null,
        notePolicy: "required",
        noteVisibility: "public",
      },
    ]);
    const type = await makeWorkItemType(workspace.id, workflow.id);

    mockAuthenticatedSession(creator);
    const { app } = createApp();
    const { key } = await createWorkItem(app, project.id, type.id);

    const blocked = await transitionRequest(app, key, {
      toStateTemplateId: done.stateTemplate.id,
    });
    expect(blocked.status).toBe(422);
    const blockedBody = (await blocked.json()) as {
      blockedBy: { kind: string; reasonCode: string }[];
    };
    expect(blockedBody.blockedBy).toEqual([
      { kind: "note", reasonCode: "note.required" },
    ]);

    const withNote = await transitionRequest(app, key, {
      toStateTemplateId: done.stateTemplate.id,
      note: "Fixed the underlying cause.",
    });
    expect(withNote.status).toBe(200);

    const [workItemRow] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.key, key));
    // WF-17: entering the `completed` group sets `resolved_at`.
    expect(workItemRow?.resolvedAt).not.toBeNull();

    const comments = await db
      .select()
      .from(schema.commentTable)
      .where(eq(schema.commentTable.workItemId, workItemRow?.id ?? ""));
    expect(comments).toHaveLength(1);
    expect(comments[0]?.visibility).toBe("public");
    const activities = await db
      .select()
      .from(schema.activityTable)
      .where(
        and(
          eq(schema.activityTable.workItemId, workItemRow?.id ?? ""),
          eq(schema.activityTable.verb, "transitioned"),
        ),
      );
    expect(activities).toHaveLength(1);
    expect(comments[0]?.activityId).toBe(activities[0]?.id);
    const author = await makePerson(creator.id);
    expect(comments[0]?.authorId).toBe(author.id);
    expect(comments[0]?.authorId).not.toBe(creator.id);
  });

  it("GET /transitions returns only the legal edge, disabled with a reason when blocked", async () => {
    const { creator, workspace, project } = await setupProject();
    const backlog = await makeState(workspace.id, project.id, {
      group: "backlog",
      isDefault: true,
    });
    const inProgress = await makeState(workspace.id, project.id, {
      group: "started",
    });
    const done = await makeState(workspace.id, project.id, {
      group: "completed",
    });
    const { workflow } = await makeWorkflow(workspace.id, [
      {
        fromStateTemplateId: backlog.stateTemplate.id,
        toStateTemplateId: inProgress.stateTemplate.id,
        roleId: null,
      },
      {
        fromStateTemplateId: backlog.stateTemplate.id,
        toStateTemplateId: done.stateTemplate.id,
        roleId: null,
        notePolicy: "required",
      },
    ]);
    const type = await makeWorkItemType(workspace.id, workflow.id);

    mockAuthenticatedSession(creator);
    const { app } = createApp();
    const { key } = await createWorkItem(app, project.id, type.id);

    const response = await listTransitions(app, key);
    expect(response.status).toBe(200);
    const offers = (await response.json()) as {
      toStateTemplateId: string;
      toStateName: string;
      available: boolean;
      blockedBy: { kind: string; reasonCode: string }[];
    }[];
    expect(offers).toHaveLength(2);
    const toInProgress = offers.find(
      (o) => o.toStateTemplateId === inProgress.stateTemplate.id,
    );
    const toDone = offers.find(
      (o) => o.toStateTemplateId === done.stateTemplate.id,
    );
    expect(toInProgress?.available).toBe(true);
    expect(toInProgress?.toStateName).toBe(inProgress.stateTemplate.name);
    expect(toDone?.toStateName).toBe(done.stateTemplate.name);
    expect(toDone?.available).toBe(false);
    expect(toDone?.blockedBy).toEqual([
      { kind: "note", reasonCode: "note.required" },
    ]);
  });

  it("role-gated transition: only an actor holding the transition's role may take it", async () => {
    const { creator, workspace, project } = await setupProject();
    const backlog = await makeState(workspace.id, project.id, {
      group: "backlog",
      isDefault: true,
    });
    const inProgress = await makeState(workspace.id, project.id, {
      group: "started",
    });
    const role = requireRow(
      await db
        .insert(schema.roleTable)
        .values({
          scope: "project",
          key: `role-${randomUUID()}`,
          name: "Reviewer",
          rank: 1,
        })
        .returning(),
      "role",
    );
    const { workflow } = await makeWorkflow(workspace.id, [
      {
        fromStateTemplateId: backlog.stateTemplate.id,
        toStateTemplateId: inProgress.stateTemplate.id,
        roleId: role.id,
      },
    ]);
    const type = await makeWorkItemType(workspace.id, workflow.id);

    const member = await addWorkspaceMember(workspace.id, "member");
    mockAuthenticatedSession(creator);
    const { app } = createApp();
    const { key } = await createWorkItem(app, project.id, type.id);

    // The member holds work_item:transition (route capability) but no membership
    // row carrying THIS transition's own role -- the domain engine's own legality
    // check, distinct from the route's capability gate.
    mockAuthenticatedSession(member);
    const withoutRole = await transitionRequest(app, key, {
      toStateTemplateId: inProgress.stateTemplate.id,
    });
    expect(withoutRole.status).toBe(409);

    const memberPerson = await makePerson(member.id);
    // Move the member onto the transition's own role; that role carries the same item
    // capabilities so the route's project-capability check still passes.
    await db
      .update(schema.roleTable)
      .set({
        capabilities: [...WORK_ITEM_PROJECT_CAPABILITIES],
        workspaceId: workspace.id,
      })
      .where(eq(schema.roleTable.id, role.id));
    await db
      .update(schema.membershipTable)
      .set({ roleId: role.id })
      .where(
        and(
          eq(schema.membershipTable.personId, memberPerson.id),
          eq(schema.membershipTable.scopeId, project.id),
        ),
      );

    const withRole = await transitionRequest(app, key, {
      toStateTemplateId: inProgress.stateTemplate.id,
    });
    expect(withRole.status).toBe(200);
  });

  it("WF-15 / WF-16: B1 (Opus security review of PR #457): a concurrent write clearing the assignee cannot slip past an assignee_present guard", async () => {
    const { creator, workspace, project } = await setupProject();
    const backlog = await makeState(workspace.id, project.id, {
      group: "backlog",
      isDefault: true,
    });
    const done = await makeState(workspace.id, project.id, {
      group: "completed",
    });
    const { workflow } = await makeWorkflow(workspace.id, [
      {
        fromStateTemplateId: backlog.stateTemplate.id,
        toStateTemplateId: done.stateTemplate.id,
        roleId: null,
        guards: [{ type: "assignee_present" }],
      },
    ]);
    const type = await makeWorkItemType(workspace.id, workflow.id);

    mockAuthenticatedSession(creator);
    const { app } = createApp();
    const { key } = await createWorkItem(app, project.id, type.id);

    const assignee = await makeAssigneePerson({ projectId: project.id });
    const [workItemRow] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.key, key));
    const workItemId = requireRow([workItemRow], "workItemRow").id;
    await db
      .update(schema.workItemTable)
      .set({ assigneeId: assignee.id })
      .where(eq(schema.workItemTable.id, workItemId));

    const raw = await openRawClient();
    try {
      await raw.query("BEGIN");
      // Uncommitted: clears the assignee this guard needs, and holds the row lock.
      await raw.query("UPDATE work_item SET assignee_id = NULL WHERE id = $1", [
        workItemId,
      ]);

      const responsePromise = Promise.resolve(
        transitionRequest(app, key, {
          toStateTemplateId: done.stateTemplate.id,
        }),
      );
      responsePromise.catch(() => {});

      // Give the app's own `SELECT ... FOR UPDATE` time to reach Postgres and start
      // blocking on the still-open transaction above before it is released.
      await new Promise((resolve) => setTimeout(resolve, 200));
      await raw.query("COMMIT");

      const response = await responsePromise;
      // Pre-fix (B1): this returned 200, having evaluated the guard against the STALE,
      // pre-transaction read that still saw an assignee. Post-fix: the locked read sees
      // the now-committed `assignee_id = NULL`, so the guard blocks.
      expect(response.status).toBe(422);
      const body = (await response.json()) as {
        blockedBy: { kind: string; reasonCode: string }[];
      };
      expect(body.blockedBy).toEqual([
        { kind: "guard", reasonCode: "guard.assignee_present" },
      ]);
    } finally {
      await raw.end();
    }

    const [finalRow] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.id, workItemId));
    // Blocked -- the state never moved.
    expect(finalRow?.stateId).toBe(backlog.state.id);
  });

  it("AS-13: B2 (Opus security review of PR #457): set_assignee refuses an off-roster/inactive target and leaves the whole transition unapplied", async () => {
    const { creator, workspace, project } = await setupProject();
    const backlog = await makeState(workspace.id, project.id, {
      group: "backlog",
      isDefault: true,
    });
    const inProgress = await makeState(workspace.id, project.id, {
      group: "started",
    });
    const ineligible = await makeAssigneePerson({ active: true }); // no roster row at all
    const { workflow } = await makeWorkflow(workspace.id, [
      {
        fromStateTemplateId: backlog.stateTemplate.id,
        toStateTemplateId: inProgress.stateTemplate.id,
        roleId: null,
        effects: [{ kind: "set_assignee", personId: ineligible.id }],
      },
    ]);
    const type = await makeWorkItemType(workspace.id, workflow.id);

    mockAuthenticatedSession(creator);
    const { app } = createApp();
    const { key } = await createWorkItem(app, project.id, type.id);

    const response = await transitionRequest(app, key, {
      toStateTemplateId: inProgress.stateTemplate.id,
    });
    // Pre-fix (B2): this returned 200 and wrote `ineligible.id` straight into
    // `assignee_id`, with no roster/active/tenant check at all.
    expect(response.status).toBe(422);
    const body = (await response.json()) as {
      blockedBy: { kind: string; reasonCode: string }[];
    };
    expect(body.blockedBy).toEqual([
      { kind: "assignee", reasonCode: "assignee.not_on_roster" },
    ]);

    const [workItemRow] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.key, key));
    // The WHOLE transition is refused -- state doesn't move either, matching the
    // review's own instruction ("fail the whole transition closed").
    expect(workItemRow?.assigneeId).toBeNull();
    expect(workItemRow?.stateId).toBe(backlog.state.id);
  });

  it("AS-13: set_assignee applies for an eligible target and publishes work_item.assigned", async () => {
    const { creator, workspace, project } = await setupProject();
    const backlog = await makeState(workspace.id, project.id, {
      group: "backlog",
      isDefault: true,
    });
    const inProgress = await makeState(workspace.id, project.id, {
      group: "started",
    });
    const eligible = await makeAssigneePerson({ projectId: project.id });
    const { workflow } = await makeWorkflow(workspace.id, [
      {
        fromStateTemplateId: backlog.stateTemplate.id,
        toStateTemplateId: inProgress.stateTemplate.id,
        roleId: null,
        effects: [{ kind: "set_assignee", personId: eligible.id }],
      },
    ]);
    const type = await makeWorkItemType(workspace.id, workflow.id);

    mockAuthenticatedSession(creator);
    const { app } = createApp();
    const { key } = await createWorkItem(app, project.id, type.id);
    publishEventMock.mockReset();

    const response = await transitionRequest(app, key, {
      toStateTemplateId: inProgress.stateTemplate.id,
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { assigneeId: string | null };
    expect(body.assigneeId).toBe(eligible.id);

    expect(publishEventMock).toHaveBeenCalledWith(
      "work_item.assigned",
      expect.objectContaining({
        key,
        assigneeId: eligible.id,
        previousAssigneeId: null,
      }),
    );

    const [workItemRow] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.key, key));
    const activityRows = await db
      .select()
      .from(schema.activityTable)
      .where(
        and(
          eq(schema.activityTable.workItemId, workItemRow?.id ?? ""),
          eq(schema.activityTable.field, "assigneeId"),
        ),
      );
    expect(activityRows).toHaveLength(1);
  });

  it("schedule_transition inserts a pending scheduled_transition row", async () => {
    const { creator, workspace, project } = await setupProject();
    const backlog = await makeState(workspace.id, project.id, {
      group: "backlog",
      isDefault: true,
    });
    const inProgress = await makeState(workspace.id, project.id, {
      group: "started",
    });
    const later = await makeState(workspace.id, project.id, {
      group: "completed",
    });
    const { workflow } = await makeWorkflow(workspace.id, [
      {
        fromStateTemplateId: backlog.stateTemplate.id,
        toStateTemplateId: inProgress.stateTemplate.id,
        roleId: null,
        effects: [
          {
            kind: "schedule_transition",
            afterMinutes: 60,
            toStateTemplateId: later.stateTemplate.id,
          },
        ],
      },
    ]);
    const type = await makeWorkItemType(workspace.id, workflow.id);

    mockAuthenticatedSession(creator);
    const { app } = createApp();
    const { key } = await createWorkItem(app, project.id, type.id);

    const response = await transitionRequest(app, key, {
      toStateTemplateId: inProgress.stateTemplate.id,
    });
    expect(response.status).toBe(200);

    const [workItemRow] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.key, key));
    const scheduled = await db
      .select()
      .from(schema.scheduledTransitionTable)
      .where(
        eq(schema.scheduledTransitionTable.workItemId, workItemRow?.id ?? ""),
      );
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0]?.toStateId).toBe(later.state.id);
    expect(scheduled[0]?.state).toBe("pending");
  });

  it("WF-18: leaving the completed group clears resolved_at", async () => {
    const { creator, workspace, project } = await setupProject();
    const backlog = await makeState(workspace.id, project.id, {
      group: "backlog",
      isDefault: true,
    });
    const done = await makeState(workspace.id, project.id, {
      group: "completed",
    });
    const reopened = await makeState(workspace.id, project.id, {
      group: "started",
    });
    const { workflow } = await makeWorkflow(workspace.id, [
      {
        fromStateTemplateId: backlog.stateTemplate.id,
        toStateTemplateId: done.stateTemplate.id,
        roleId: null,
      },
      {
        fromStateTemplateId: done.stateTemplate.id,
        toStateTemplateId: reopened.stateTemplate.id,
        roleId: null,
        isReopen: true,
      },
    ]);
    const type = await makeWorkItemType(workspace.id, workflow.id);

    mockAuthenticatedSession(creator);
    const { app } = createApp();
    const { key } = await createWorkItem(app, project.id, type.id);

    const toDone = await transitionRequest(app, key, {
      toStateTemplateId: done.stateTemplate.id,
    });
    expect(toDone.status).toBe(200);
    let [workItemRow] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.key, key));
    expect(workItemRow?.resolvedAt).not.toBeNull();

    const toReopened = await transitionRequest(app, key, {
      toStateTemplateId: reopened.stateTemplate.id,
    });
    expect(toReopened.status).toBe(200);
    [workItemRow] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.key, key));
    expect(workItemRow?.resolvedAt).toBeNull();
  });

  it("WF-15 / WF-16: D1 (Opus delta review of PR #457): a concurrent child reopen cannot slip past a children_closed guard", async () => {
    const { creator, workspace, project } = await setupProject();
    const backlog = await makeState(workspace.id, project.id, {
      group: "backlog",
      isDefault: true,
    });
    const childDone = await makeState(workspace.id, project.id, {
      group: "completed",
    });
    const childReopened = await makeState(workspace.id, project.id, {
      group: "started",
    });
    const parentDone = await makeState(workspace.id, project.id, {
      group: "completed",
    });
    const { workflow } = await makeWorkflow(workspace.id, [
      {
        fromStateTemplateId: backlog.stateTemplate.id,
        toStateTemplateId: parentDone.stateTemplate.id,
        roleId: null,
        guards: [{ type: "children_closed" }],
      },
    ]);
    const type = await makeWorkItemType(workspace.id, workflow.id);

    mockAuthenticatedSession(creator);
    const { app } = createApp();
    const { key: parentKey } = await createWorkItem(app, project.id, type.id);
    const { key: childKey } = await createWorkItem(app, project.id, type.id);

    const [parentRow] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.key, parentKey));
    const [childRow] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.key, childKey));
    const parentId = requireRow([parentRow], "parentRow").id;
    const childId = requireRow([childRow], "childRow").id;

    // The child starts already "completed" and parented -- set directly, bypassing the
    // hierarchy route entirely (this test is only about the guard's own race, not
    // set-parent's cycle machinery).
    await db
      .update(schema.workItemTable)
      .set({ parentId, stateId: childDone.state.id })
      .where(eq(schema.workItemTable.id, childId));

    const raw = await openRawClient();
    try {
      await raw.query("BEGIN");
      // Uncommitted: reopens the child (the exact fact `children_closed` needs), and
      // holds the child's own row lock.
      await raw.query("UPDATE work_item SET state_id = $1 WHERE id = $2", [
        childReopened.state.id,
        childId,
      ]);

      const responsePromise = Promise.resolve(
        transitionRequest(app, parentKey, {
          toStateTemplateId: parentDone.stateTemplate.id,
        }),
      );
      responsePromise.catch(() => {});

      // Give the app's own locked children read time to reach Postgres and start
      // blocking on the still-open transaction above before it is released.
      await new Promise((resolve) => setTimeout(resolve, 200));
      await raw.query("COMMIT");

      const response = await responsePromise;
      // Pre-fix (D1): the locked read JOINED to `state`, and Postgres's EvalPlanQual
      // re-check returned a STALE, empty result for the just-reopened child -- an empty
      // array reads as vacuously "all children closed," and this returned 200. Post-fix:
      // the lock is taken on `work_item` alone, then the child's (now-fresh)
      // `state_id` is resolved in a separate step, so the guard correctly sees the child
      // as reopened and blocks.
      expect(response.status).toBe(422);
      const body = (await response.json()) as {
        blockedBy: { kind: string; reasonCode: string }[];
      };
      expect(body.blockedBy).toEqual([
        { kind: "guard", reasonCode: "guard.children_closed" },
      ]);
    } finally {
      await raw.end();
    }

    const [finalParentRow] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.id, parentId));
    // Blocked -- the parent never moved.
    expect(finalParentRow?.stateId).toBe(backlog.state.id);
  });

  it("#490: a concurrent soft-delete cannot slip past the locked stateId check and complete a transition on a deleted item", async () => {
    const { creator, workspace, project } = await setupProject();
    const backlog = await makeState(workspace.id, project.id, {
      group: "backlog",
      isDefault: true,
    });
    const done = await makeState(workspace.id, project.id, {
      group: "completed",
    });
    const { workflow } = await makeWorkflow(workspace.id, [
      {
        fromStateTemplateId: backlog.stateTemplate.id,
        toStateTemplateId: done.stateTemplate.id,
        roleId: null,
      },
    ]);
    const type = await makeWorkItemType(workspace.id, workflow.id);

    mockAuthenticatedSession(creator);
    const { app } = createApp();
    const { key } = await createWorkItem(app, project.id, type.id);

    const [workItemRow] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.key, key));
    const workItemId = requireRow([workItemRow], "workItemRow").id;

    const raw = await openRawClient();
    try {
      await raw.query("BEGIN");
      // Uncommitted: soft-deletes the subject item -- same shape `delete-work-item.ts`
      // itself uses (sets `deleted_at`, never bumps `version`) -- and holds the row lock.
      await raw.query("UPDATE work_item SET deleted_at = now() WHERE id = $1", [
        workItemId,
      ]);

      const responsePromise = Promise.resolve(
        transitionRequest(app, key, {
          toStateTemplateId: done.stateTemplate.id,
        }),
      );
      responsePromise.catch(() => {});

      // Give the app's own `SELECT ... FOR UPDATE` time to reach Postgres and start
      // blocking on the still-open transaction above before it is released.
      await new Promise((resolve) => setTimeout(resolve, 200));
      await raw.query("COMMIT");

      const response = await responsePromise;
      // Pre-fix (#490): the locked read only fetched/checked `stateId`, so a soft-delete
      // landing in this window did not stop the transition -- this returned 200 against a
      // deleted item. Post-fix: the locked read also sees the now-committed `deleted_at`
      // and refuses with the route's own conflict 409.
      expect(response.status).toBe(409);
    } finally {
      await raw.end();
    }

    const [finalRow] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.id, workItemId));
    // Blocked -- the state never moved.
    expect(finalRow?.stateId).toBe(backlog.state.id);
    expect(finalRow?.deletedAt).not.toBeNull();
  });

  it("#490: a concurrent archive cannot slip past the locked stateId check and complete a transition on an archived item", async () => {
    const { creator, workspace, project } = await setupProject();
    const backlog = await makeState(workspace.id, project.id, {
      group: "backlog",
      isDefault: true,
    });
    const done = await makeState(workspace.id, project.id, {
      group: "completed",
    });
    const { workflow } = await makeWorkflow(workspace.id, [
      {
        fromStateTemplateId: backlog.stateTemplate.id,
        toStateTemplateId: done.stateTemplate.id,
        roleId: null,
      },
    ]);
    const type = await makeWorkItemType(workspace.id, workflow.id);

    mockAuthenticatedSession(creator);
    const { app } = createApp();
    const { key } = await createWorkItem(app, project.id, type.id);

    const [workItemRow] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.key, key));
    const workItemId = requireRow([workItemRow], "workItemRow").id;

    const raw = await openRawClient();
    try {
      await raw.query("BEGIN");
      await raw.query(
        "UPDATE work_item SET archived_at = now() WHERE id = $1",
        [workItemId],
      );

      const responsePromise = Promise.resolve(
        transitionRequest(app, key, {
          toStateTemplateId: done.stateTemplate.id,
        }),
      );
      responsePromise.catch(() => {});

      await new Promise((resolve) => setTimeout(resolve, 200));
      await raw.query("COMMIT");

      const response = await responsePromise;
      expect(response.status).toBe(409);
    } finally {
      await raw.end();
    }

    const [finalRow] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.id, workItemId));
    expect(finalRow?.stateId).toBe(backlog.state.id);
    expect(finalRow?.archivedAt).not.toBeNull();
  });

  it("#493: a concurrent project soft-delete cannot slip past the locked read and complete a transition on a work item whose project is gone", async () => {
    const { creator, workspace, project } = await setupProject();
    const backlog = await makeState(workspace.id, project.id, {
      group: "backlog",
      isDefault: true,
    });
    const done = await makeState(workspace.id, project.id, {
      group: "completed",
    });
    const { workflow } = await makeWorkflow(workspace.id, [
      {
        fromStateTemplateId: backlog.stateTemplate.id,
        toStateTemplateId: done.stateTemplate.id,
        roleId: null,
      },
    ]);
    const type = await makeWorkItemType(workspace.id, workflow.id);

    mockAuthenticatedSession(creator);
    const { app } = createApp();
    const { key } = await createWorkItem(app, project.id, type.id);

    const [workItemRow] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.key, key));
    const workItemId = requireRow([workItemRow], "workItemRow").id;
    const identity = await resolveRequestIdentity({ userId: creator.id });
    if (!identity) throw new Error("creator identity did not resolve");

    const race = await raceProjectSoftDelete(project.id, () =>
      transitionWorkItem(
        workItemId,
        identity,
        identity.personId,
        creator.id,
        "person",
        {
          toStateTemplateId: done.stateTemplate.id,
        },
      ),
    );
    expect(race.blockedOnRowLock).toBe(true);
    expect(race.operation.status).toBe("rejected");
    if (race.operation.status !== "rejected") {
      throw new Error("transition did not reject after project deletion");
    }
    expect(race.operation.reason).toMatchObject({ status: 404 });

    const [finalRow] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.id, workItemId));
    expect(finalRow?.stateId).toBe(backlog.state.id);
  });
});
