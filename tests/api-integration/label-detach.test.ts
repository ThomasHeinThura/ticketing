import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import { subscribeToEvent } from "../../apps/api/src/events";
import { createApp } from "../../apps/api/src/index";
import { mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
  grantProjectManageAccess,
  requireRow,
} from "./helpers/fixtures";

type RecordedEvent = {
  type: string;
  data: unknown;
};

const recordedEvents: RecordedEvent[] = [];
let subscribersInitialized = false;

function initEventSubscribers() {
  if (subscribersInitialized) return;
  subscribersInitialized = true;
  subscribeToEvent("task.label_assigned", async (data) => {
    recordedEvents.push({ type: "task.label_assigned", data });
  });
  subscribeToEvent("task.label_unassigned", async (data) => {
    recordedEvents.push({ type: "task.label_unassigned", data });
  });
}

async function seedTask(userId: string, projectId: string, number = 1) {
  return requireRow(
    await db
      .insert(schema.taskTable)
      .values({
        projectId,
        userId,
        title: "Seed",
        status: "to-do",
        priority: "medium",
        number,
        position: 1,
      })
      .returning(),
    "seedTask",
  );
}

describe("API integration: label detach/attach", () => {
  beforeEach(async () => {
    await resetTestDatabase();
    recordedEvents.length = 0;
    initEventSubscribers();
  });

  it("allows a workspace definition and a task assignment with the same name to coexist", async () => {
    const member = await createWorkspaceMember();
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    await grantProjectManageAccess(member.user.id, project.id);
    const task = await seedTask(member.user.id, project.id);

    const workspaceLabel = requireRow(
      await db
        .insert(schema.labelTable)
        .values({
          name: "Bug",
          color: "#ef4444",
          workspaceId: member.workspace.id,
          taskId: null,
        })
        .returning(),
      "workspaceLabel",
    );

    const taskCopy = requireRow(
      await db
        .insert(schema.labelTable)
        .values({
          name: "Bug",
          color: "#ef4444",
          workspaceId: member.workspace.id,
          taskId: task.id,
        })
        .returning(),
      "taskCopy",
    );

    const allLabels = await db.query.labelTable.findMany({
      where: eq(schema.labelTable.workspaceId, member.workspace.id),
    });
    expect(allLabels).toHaveLength(2);
    expect(workspaceLabel.taskId).toBeNull();
    expect(taskCopy.taskId).toBe(task.id);
  });

  it("attaches a label to a task without mutating the workspace definition", async () => {
    const member = await createWorkspaceMember();
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    await grantProjectManageAccess(member.user.id, project.id);
    const task = await seedTask(member.user.id, project.id);

    mockAuthenticatedSession(member.user);
    const { app } = createApp();

    const createResponse = await app.request("/api/label", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Feature",
        color: "#3b82f6",
        workspaceId: member.workspace.id,
      }),
    });
    expect(createResponse.status).toBe(200);
    const label = (await createResponse.json()) as {
      id: string;
      name: string;
      color: string;
    };

    const attachResponse = await app.request(`/api/label/${label.id}/task`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ taskId: task.id }),
    });
    expect(attachResponse.status).toBe(200);

    const allLabels = await db.query.labelTable.findMany({
      where: and(
        eq(schema.labelTable.workspaceId, member.workspace.id),
        eq(schema.labelTable.name, "Feature"),
      ),
    });

    const workspaceLabel = allLabels.find((l) => l.taskId === null);
    const taskCopy = allLabels.find((l) => l.taskId === task.id);

    expect(workspaceLabel).toBeDefined();
    expect(taskCopy).toBeDefined();
    expect(workspaceLabel?.id).toBe(label.id);
    expect(workspaceLabel?.taskId).toBeNull();
    expect(taskCopy?.taskId).toBe(task.id);
  });

  it("replays exact legacy create, update and attach wire shapes through the registered routes", async () => {
    const member = await createWorkspaceMember();
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    await grantProjectManageAccess(member.user.id, project.id);
    const task = await seedTask(member.user.id, project.id);

    mockAuthenticatedSession(member.user);
    const { app } = createApp();
    const keyedJson = (
      key: string,
      method: string,
      body: unknown,
    ): RequestInit => ({
      method,
      headers: {
        "content-type": "application/json",
        "Idempotency-Key": key,
      },
      body: JSON.stringify(body),
    });
    const expectExactReplay = async (
      path: string,
      key: string,
      method: string,
      body: unknown,
    ) => {
      const first = await app.request(path, keyedJson(key, method, body));
      expect(first.status, await first.clone().text()).toBe(200);
      expect(first.headers.get("idempotent-replayed")).toBeNull();
      const firstBody = await first.json();
      const replay = await app.request(path, keyedJson(key, method, body));
      expect(replay.status, await replay.clone().text()).toBe(200);
      expect(replay.headers.get("idempotent-replayed")).toBe("true");
      expect(await replay.json()).toEqual(firstBody);
      return firstBody as { id: string; projectId?: string | null };
    };

    const createBody = {
      name: "Replay exact",
      color: "#3b82f6",
      workspaceId: member.workspace.id,
    };
    const created = await expectExactReplay(
      "/api/label",
      `legacy-label-create-${randomUUID()}`,
      "POST",
      createBody,
    );
    expect(created.projectId).toBeNull();

    const updateBody = { name: "Replay exact updated", color: "#22c55e" };
    const updated = await expectExactReplay(
      `/api/label/${created.id}`,
      `legacy-label-update-${randomUUID()}`,
      "PUT",
      updateBody,
    );
    expect(updated.id).toBe(created.id);
    expect(updated.projectId).toBeNull();

    const attachBody = { taskId: task.id };
    const attached = await expectExactReplay(
      `/api/label/${created.id}/task`,
      `legacy-label-attach-${randomUUID()}`,
      "PUT",
      attachBody,
    );
    expect(attached.projectId).toBeNull();
    expect(attached.id).not.toBe(created.id);
  });

  it("returns 404 rather than replaying a successful move whose source id was deleted", async () => {
    const member = await createWorkspaceMember();
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    await grantProjectManageAccess(member.user.id, project.id);
    const firstTask = await seedTask(member.user.id, project.id);
    const secondTask = await seedTask(member.user.id, project.id, 2);
    const source = requireRow(
      await db
        .insert(schema.labelTable)
        .values({
          name: "Move me",
          color: "#ef4444",
          workspaceId: member.workspace.id,
          taskId: firstTask.id,
        })
        .returning(),
      "move source",
    );

    mockAuthenticatedSession(member.user);
    const { app } = createApp();
    const key = `legacy-label-move-${randomUUID()}`;
    const init = {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        "Idempotency-Key": key,
      },
      body: JSON.stringify({ taskId: secondTask.id }),
    } as const;
    const first = await app.request(`/api/label/${source.id}/task`, init);
    expect(first.status, await first.clone().text()).toBe(200);

    const replay = await app.request(`/api/label/${source.id}/task`, init);
    expect(replay.status, await replay.clone().text()).toBe(404);
    expect(replay.headers.get("idempotent-replayed")).toBeNull();
  });

  it("makes repeated attachment idempotent without creating duplicates", async () => {
    const member = await createWorkspaceMember();
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    await grantProjectManageAccess(member.user.id, project.id);
    const task = await seedTask(member.user.id, project.id);

    const label = requireRow(
      await db
        .insert(schema.labelTable)
        .values({
          name: "Bug",
          color: "#ef4444",
          workspaceId: member.workspace.id,
          taskId: null,
        })
        .returning(),
      "label",
    );

    mockAuthenticatedSession(member.user);
    const { app } = createApp();

    const first = await app.request(`/api/label/${label.id}/task`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ taskId: task.id }),
    });
    expect(first.status).toBe(200);

    const second = await app.request(`/api/label/${label.id}/task`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ taskId: task.id }),
    });
    expect(second.status).toBe(200);

    const allLabels = await db.query.labelTable.findMany({
      where: and(
        eq(schema.labelTable.workspaceId, member.workspace.id),
        eq(schema.labelTable.name, "Bug"),
      ),
    });
    expect(allLabels).toHaveLength(2);
    expect(allLabels.filter((l) => l.taskId === task.id)).toHaveLength(1);
  });

  it("does not republish task.label_assigned when re-attaching the same workspace label", async () => {
    const member = await createWorkspaceMember();
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    await grantProjectManageAccess(member.user.id, project.id);
    const task = await seedTask(member.user.id, project.id);

    const label = requireRow(
      await db
        .insert(schema.labelTable)
        .values({
          name: "Bug",
          color: "#ef4444",
          workspaceId: member.workspace.id,
          taskId: null,
        })
        .returning(),
      "label",
    );

    mockAuthenticatedSession(member.user);
    const { app } = createApp();

    const first = await app.request(`/api/label/${label.id}/task`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ taskId: task.id }),
    });
    expect(first.status).toBe(200);

    recordedEvents.length = 0;

    const second = await app.request(`/api/label/${label.id}/task`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ taskId: task.id }),
    });
    expect(second.status).toBe(200);

    const assignedEvents = recordedEvents.filter(
      (e) => e.type === "task.label_assigned",
    );
    expect(assignedEvents).toHaveLength(0);
  });

  it("detaches a label by deleting the task assignment and leaves the workspace definition intact", async () => {
    const member = await createWorkspaceMember();
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    await grantProjectManageAccess(member.user.id, project.id);
    const task = await seedTask(member.user.id, project.id);

    const workspaceLabel = requireRow(
      await db
        .insert(schema.labelTable)
        .values({
          name: "Bug",
          color: "#ef4444",
          workspaceId: member.workspace.id,
          taskId: null,
        })
        .returning(),
      "workspaceLabel",
    );

    const taskCopy = requireRow(
      await db
        .insert(schema.labelTable)
        .values({
          name: "Bug",
          color: "#ef4444",
          workspaceId: member.workspace.id,
          taskId: task.id,
        })
        .returning(),
      "taskCopy",
    );

    mockAuthenticatedSession(member.user);
    const { app } = createApp();

    const detachResponse = await app.request(`/api/label/${taskCopy.id}/task`, {
      method: "DELETE",
    });
    expect(detachResponse.status).toBe(200);

    const remaining = await db.query.labelTable.findMany({
      where: eq(schema.labelTable.workspaceId, member.workspace.id),
    });
    expect(remaining).toHaveLength(1);
    const remainingLabel = requireRow(remaining, "remaining");
    expect(remainingLabel.id).toBe(workspaceLabel.id);
    expect(remainingLabel.taskId).toBeNull();
  });

  it("does not violate label_workspace_name_unique after detachment", async () => {
    const member = await createWorkspaceMember();
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    await grantProjectManageAccess(member.user.id, project.id);
    const task = await seedTask(member.user.id, project.id);

    const workspaceLabel = requireRow(
      await db
        .insert(schema.labelTable)
        .values({
          name: "Bug",
          color: "#ef4444",
          workspaceId: member.workspace.id,
          taskId: null,
        })
        .returning(),
      "workspaceLabel",
    );

    const taskCopy = requireRow(
      await db
        .insert(schema.labelTable)
        .values({
          name: "Bug",
          color: "#ef4444",
          workspaceId: member.workspace.id,
          taskId: task.id,
        })
        .returning(),
      "taskCopy",
    );

    mockAuthenticatedSession(member.user);
    const { app } = createApp();

    const detachResponse = await app.request(`/api/label/${taskCopy.id}/task`, {
      method: "DELETE",
    });
    expect(detachResponse.status).toBe(200);

    const workspaceRows = await db.query.labelTable.findMany({
      where: and(
        eq(schema.labelTable.workspaceId, member.workspace.id),
        eq(schema.labelTable.name, "Bug"),
      ),
    });
    const workspaceDefinitions = workspaceRows.filter((l) => l.taskId === null);
    expect(workspaceDefinitions).toHaveLength(1);
    const workspaceDefinition = requireRow(
      workspaceDefinitions,
      "workspaceDefinitions",
    );
    expect(workspaceDefinition.id).toBe(workspaceLabel.id);

    await db.insert(schema.labelTable).values({
      name: "Bug",
      color: "#ef4444",
      workspaceId: member.workspace.id,
      taskId: task.id,
    });

    const reattachedRows = await db.query.labelTable.findMany({
      where: and(
        eq(schema.labelTable.workspaceId, member.workspace.id),
        eq(schema.labelTable.name, "Bug"),
      ),
    });
    const reattachedTaskRows = reattachedRows.filter((l) => l.taskId !== null);
    const reattachedWorkspaceRows = reattachedRows.filter(
      (l) => l.taskId === null,
    );

    expect(reattachedTaskRows).toHaveLength(1);
    const reattachedTaskRow = requireRow(
      reattachedTaskRows,
      "reattachedTaskRows",
    );
    expect(reattachedTaskRow.taskId).toBe(task.id);
    expect(reattachedWorkspaceRows).toHaveLength(1);
    const reattachedWorkspaceRow = requireRow(
      reattachedWorkspaceRows,
      "reattachedWorkspaceRows",
    );
    expect(reattachedWorkspaceRow.id).toBe(workspaceLabel.id);
  });

  it("emits task.label_assigned and task.label_unassigned events through detach/attach", async () => {
    const member = await createWorkspaceMember();
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    await grantProjectManageAccess(member.user.id, project.id);
    const task = await seedTask(member.user.id, project.id);

    const label = requireRow(
      await db
        .insert(schema.labelTable)
        .values({
          name: "Bug",
          color: "#ef4444",
          workspaceId: member.workspace.id,
          taskId: null,
        })
        .returning(),
      "label",
    );

    mockAuthenticatedSession(member.user);
    const { app } = createApp();

    const attachResponse = await app.request(`/api/label/${label.id}/task`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ taskId: task.id }),
    });
    expect(attachResponse.status).toBe(200);
    const attachPayload = (await attachResponse.json()) as { id: string };

    const detachResponse = await app.request(
      `/api/label/${attachPayload.id}/task`,
      { method: "DELETE" },
    );
    expect(detachResponse.status).toBe(200);

    const assignedEvents = recordedEvents.filter(
      (e) => e.type === "task.label_assigned",
    );
    const unassignedEvents = recordedEvents.filter(
      (e) => e.type === "task.label_unassigned",
    );

    expect(assignedEvents).toHaveLength(1);
    expect(unassignedEvents).toHaveLength(1);

    const assignedEvent = requireRow(assignedEvents, "assignedEvents");
    const assignedPayload = assignedEvent.data as {
      taskId: string;
      label: { id: string; name: string };
      task: { id: string };
      projectId: string;
      userId: string;
      type: string;
    };
    expect(assignedPayload.taskId).toBe(task.id);
    expect(assignedPayload.task.id).toBe(task.id);
    expect(assignedPayload.label.name).toBe("Bug");
    expect(assignedPayload.userId).toBe(member.user.id);
    expect(assignedPayload.type).toBe("label_assigned");

    const unassignedEvent = requireRow(unassignedEvents, "unassignedEvents");
    const unassignedPayload = unassignedEvent.data as {
      taskId: string;
      label: { id: string; name: string };
      task: { id: string };
      projectId: string;
      userId: string;
      type: string;
    };
    expect(unassignedPayload.taskId).toBe(task.id);
    expect(unassignedPayload.label.id).toBe(attachPayload.id);
    expect(unassignedPayload.label.name).toBe("Bug");
    expect(unassignedPayload.type).toBe("label_unassigned");
  });

  it("issue #307 S2: attaching a label to a task in another workspace answers exactly like a nonexistent task id", async () => {
    const member = await createWorkspaceMember();
    const foreign = await createWorkspaceMember({ role: "admin" });
    const { project: foreignProject } = await createProjectFixture({
      workspaceId: foreign.workspace.id,
    });
    await grantProjectManageAccess(foreign.user.id, foreignProject.id);
    const foreignTask = await seedTask(foreign.user.id, foreignProject.id);

    mockAuthenticatedSession(member.user);
    const { app } = createApp();

    const createResponse = await app.request("/api/label", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Cross-tenant",
        color: "#3b82f6",
        workspaceId: member.workspace.id,
      }),
    });
    expect(createResponse.status).toBe(200);
    const label = (await createResponse.json()) as { id: string };

    const withForeign = await app.request(`/api/label/${label.id}/task`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ taskId: foreignTask.id }),
    });
    const withNonexistent = await app.request(`/api/label/${label.id}/task`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ taskId: "nonexistent-task-id" }),
    });

    // Before the #307 delta round, a foreign taskId resolved and then 400'd
    // "must belong to the same workspace" -- distinguishable from the 404 a
    // nonexistent taskId already gave. `assign-label-to-task.ts` now scopes the
    // task lookup itself to the label's own workspace, so both are this 404.
    const [foreignBody, nonexistentBody] = await Promise.all([
      withForeign.text(),
      withNonexistent.text(),
    ]);
    expect(withForeign.status).toBe(withNonexistent.status);
    expect(withForeign.status).toBe(404);
    expect(foreignBody).toBe(nonexistentBody);
    expect(foreignBody).toBe("Task not found");

    const stillUnattached = await db.query.labelTable.findFirst({
      where: eq(schema.labelTable.id, label.id),
    });
    expect(stillUnattached?.taskId).toBeNull();

    const foreignTaskUntouched = await db.query.labelTable.findFirst({
      where: eq(schema.labelTable.taskId, foreignTask.id),
    });
    expect(foreignTaskUntouched).toBeUndefined();
  });
});
