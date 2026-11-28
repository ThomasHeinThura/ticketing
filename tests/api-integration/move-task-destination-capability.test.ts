import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
  grantProjectRole,
  grantWorkItemProjectAccess,
  requireRow,
} from "./helpers/fixtures";

async function setup() {
  const member = await createWorkspaceMember();
  const source = await createProjectFixture({
    workspaceId: member.workspace.id,
  });
  const target = await createProjectFixture({
    workspaceId: member.workspace.id,
  });
  await grantWorkItemProjectAccess(member.user.id, source.project.id);
  const task = requireRow(
    await db
      .insert(schema.taskTable)
      .values({
        projectId: source.project.id,
        title: "Seeded task",
        description: "Existing",
        priority: "medium",
        status: "to-do",
        columnId: source.columns.todo.id,
        number: 1,
        position: 1,
      })
      .returning(),
    "seed task",
  );
  return { member, source, target, task };
}

const move = (taskId: string, destinationProjectId: string) =>
  createApp().app.request(`/api/task/move/${taskId}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ destinationProjectId }),
  });

describe("PUT /api/task/move/{id} requires capability on the destination project", () => {
  beforeEach(async () => {
    await resetTestDatabase();
  });

  it("answers 403 and moves nothing when the caller can only read the destination", async () => {
    const { member, target, task, source } = await setup();
    await grantProjectRole(member.user.id, target.project.id, [
      "project:read",
      "work_item:read",
    ]);
    mockAuthenticatedSession(member.user);

    const res = await move(task.id, target.project.id);
    expect(res.status, await res.clone().text()).toBe(403);
    const after = await db.query.taskTable.findFirst({
      where: eq(schema.taskTable.id, task.id),
    });
    expect(after?.projectId).toBe(source.project.id);
  });

  it("moves the task when the caller holds create and update on the destination", async () => {
    const { member, target, task } = await setup();
    await grantWorkItemProjectAccess(member.user.id, target.project.id);
    mockAuthenticatedSession(member.user);

    const res = await move(task.id, target.project.id);
    expect(res.status, await res.clone().text()).toBe(200);
    const after = await db.query.taskTable.findFirst({
      where: eq(schema.taskTable.id, task.id),
    });
    expect(after?.projectId).toBe(target.project.id);
  });
});
