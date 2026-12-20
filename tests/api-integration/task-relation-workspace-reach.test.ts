import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
  grantProjectAccessToWorkspaceMembers,
  grantProjectRole,
  requireRow,
} from "./helpers/fixtures";

let taskNumber = 0;

async function seedTask(projectId: string, columnId: string) {
  taskNumber += 1;
  return requireRow(
    await db
      .insert(schema.taskTable)
      .values({
        projectId,
        title: "Seeded task",
        description: "Existing",
        priority: "medium",
        status: "to-do",
        columnId,
        number: taskNumber,
        position: taskNumber,
      })
      .returning(),
    "seedTask",
  );
}

// Issue #290 follow-up: `task-relation/index.ts`'s own bespoke middleware
// (`scopeToSourceTask` for POST /api/task-relation, `scopeToRelation` for DELETE
// /api/task-relation/{id}) is NOT one of the `workspaceAccess.from*` helpers #290's
// main fix covers -- it resolves a task's workspace itself and calls
// `validateWorkspaceAccess` directly. It had the identical existence-oracle bug: a
// nonexistent source task/relation answered 404, but one that exists in a workspace
// the caller can't reach answered a bare 403 -- distinguishable from the outside.
// Deferred out of the original #290 pull request's diff and closed here with the
// same "catch the 403, re-throw as the resource's own 404" mechanism.
describe("issue #290 follow-up: task-relation's bespoke middleware closes the same oracle", () => {
  beforeEach(async () => {
    await resetTestDatabase();
  });

  describe("POST /api/task-relation (scopeToSourceTask)", () => {
    async function postCreateRelation(
      app: ReturnType<typeof createApp>["app"],
      sourceTaskId: string,
      targetTaskId: string,
    ) {
      return app.request("/api/task-relation", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sourceTaskId,
          targetTaskId,
          relationType: "blocks",
        }),
      });
    }

    it("an other-tenant sourceTaskId answers exactly like a nonexistent one", async () => {
      const member = await createWorkspaceMember();
      const foreign = await createWorkspaceMember({ role: "admin" });
      const { project, columns } = await createProjectFixture({
        workspaceId: member.workspace.id,
      });
      const { project: foreignProject, columns: foreignColumns } =
        await createProjectFixture({ workspaceId: foreign.workspace.id });
      const myTask = await seedTask(project.id, columns.todo.id);
      const foreignSourceTask = await seedTask(
        foreignProject.id,
        foreignColumns.todo.id,
      );

      mockAuthenticatedSession(member.user);
      const { app } = createApp();

      const withForeign = await postCreateRelation(
        app,
        foreignSourceTask.id,
        myTask.id,
      );
      const withNonexistent = await postCreateRelation(
        app,
        "nonexistent-task-id",
        myTask.id,
      );

      const [foreignBody, nonexistentBody] = await Promise.all([
        withForeign.text(),
        withNonexistent.text(),
      ]);

      expect(withForeign.status).toBe(withNonexistent.status);
      expect(withForeign.status).toBe(404);
      expect(foreignBody).toBe(nonexistentBody);
      expect(foreignBody).toBe("Source task not found");

      const relations = await db.query.taskRelationTable.findMany();
      expect(relations).toHaveLength(0);
    });
  });

  describe("DELETE /api/task-relation/{id} (scopeToRelation)", () => {
    async function deleteRelation(
      app: ReturnType<typeof createApp>["app"],
      id: string,
    ) {
      return app.request(`/api/task-relation/${id}`, { method: "DELETE" });
    }

    it("a relation whose source task is in another tenant answers exactly like a nonexistent relation id", async () => {
      const member = await createWorkspaceMember();
      const foreign = await createWorkspaceMember({ role: "admin" });
      const { project: foreignProject, columns: foreignColumns } =
        await createProjectFixture({ workspaceId: foreign.workspace.id });
      const foreignSource = await seedTask(
        foreignProject.id,
        foreignColumns.todo.id,
      );
      const foreignTarget = await seedTask(
        foreignProject.id,
        foreignColumns.todo.id,
      );
      const foreignRelation = requireRow(
        await db
          .insert(schema.taskRelationTable)
          .values({
            sourceTaskId: foreignSource.id,
            targetTaskId: foreignTarget.id,
            relationType: "blocks",
          })
          .returning(),
        "foreignRelation",
      );

      mockAuthenticatedSession(member.user);
      const { app } = createApp();

      const withForeign = await deleteRelation(app, foreignRelation.id);
      const withNonexistent = await deleteRelation(
        app,
        "nonexistent-relation-id",
      );

      const [foreignBody, nonexistentBody] = await Promise.all([
        withForeign.text(),
        withNonexistent.text(),
      ]);

      expect(withForeign.status).toBe(withNonexistent.status);
      expect(withForeign.status).toBe(404);
      expect(foreignBody).toBe(nonexistentBody);
      expect(foreignBody).toBe("Task relation not found");

      // Never deleted -- the middleware rejected the request before the handler
      // (and its own permission check) ever ran.
      const stillThere = await db.query.taskRelationTable.findFirst({
        where: (relation, { eq }) => eq(relation.id, foreignRelation.id),
      });
      expect(stillThere).toBeDefined();
    });
  });
});

describe("POST /api/task-relation parked replay revalidation (issue #1469)", () => {
  beforeEach(async () => {
    await resetTestDatabase();
  });

  async function world(role = "owner") {
    const member = await createWorkspaceMember({ role });
    const { project, columns } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    await grantProjectAccessToWorkspaceMembers(member.workspace.id, project.id);
    const source = await seedTask(project.id, columns.todo.id);
    const target = await seedTask(project.id, columns.todo.id);
    mockAuthenticatedSession(member.user);
    const { app } = createApp();
    return { member, project, columns, source, target, app };
  }

  function write(
    app: ReturnType<typeof createApp>["app"],
    sourceTaskId: string,
    targetTaskId: string,
    key: string,
  ) {
    return app.request("/api/task-relation", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "Idempotency-Key": key,
      },
      body: JSON.stringify({
        sourceTaskId,
        targetTaskId,
        relationType: "blocks",
      }),
    });
  }

  const mutationCounts = async () => ({
    relations: await db.select().from(schema.taskRelationTable),
    events: await db
      .select()
      .from(schema.outboxTable)
      .where(eq(schema.outboxTable.kind, "task-relation.created")),
  });

  it("replays a keyed creation once only with no duplicate mutation or event", async () => {
    const f = await world();
    const key = "task-relation-create-replay-fixture";
    const send = () => write(f.app, f.source.id, f.target.id, key);

    const first = await send();
    expect(first.status).toBe(200);
    const firstBody = await first.json();
    const before = await mutationCounts();
    expect(before.relations).toHaveLength(1);
    expect(before.events).toHaveLength(1);

    const replay = await send();
    expect(replay.status).toBe(200);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(await replay.json()).toEqual(firstBody);

    const after = await mutationCounts();
    expect(after.relations).toHaveLength(1);
    expect(after.events).toHaveLength(1);
  });

  it("refuses the parked receipt while source update authority is lost and serves it once restored", async () => {
    // A member's project role replaces its workspace grants on the project, so flipping
    // that role read-only revokes update authority there; an owner's union semantics
    // would keep it by design and could never exercise this denial.
    const f = await world("member");
    const key = "task-relation-create-replay-source-authority-fixture";
    const send = () => write(f.app, f.source.id, f.target.id, key);

    const first = await send();
    expect(first.status).toBe(200);

    // One project membership per person and project: this returns the same role
    // row the world fixture already granted, so its capability flip below decides
    // the caller's update authority on the source task's project.
    const role = await grantProjectRole(f.member.user.id, f.project.id, []);
    const originalCapabilities = requireRow(
      await db
        .select()
        .from(schema.roleTable)
        .where(eq(schema.roleTable.id, role.id)),
      "role",
    ).capabilities;

    // Read-only capabilities: reach is preserved but update is not, the same
    // 403 split the fresh path's source gate answers.
    await db
      .update(schema.roleTable)
      .set({ capabilities: ["project:read", "work_item:read"] })
      .where(eq(schema.roleTable.id, role.id));
    const denied = await send();
    expect(denied.status).toBe(403);
    expect(denied.headers.get("idempotent-replayed")).toBeNull();

    await db
      .update(schema.roleTable)
      .set({ capabilities: originalCapabilities })
      .where(eq(schema.roleTable.id, role.id));
    const restored = await send();
    expect(restored.status).toBe(200);
    expect(restored.headers.get("idempotent-replayed")).toBe("true");
    expect(await restored.json()).toEqual(await first.json());
    expect(await db.select().from(schema.taskRelationTable)).toHaveLength(1);
  });

  it("refuses the parked receipt once the target is gone, the project freezes or the relation row is deleted", async () => {
    const f = await world();
    const key = "task-relation-create-replay-liveness-fixture";
    const send = () => write(f.app, f.source.id, f.target.id, key);

    const first = await send();
    expect(first.status).toBe(200);

    await db
      .update(schema.projectTable)
      .set({ archivedAt: new Date() })
      .where(eq(schema.projectTable.id, f.project.id));
    const frozen = await send();
    expect(frozen.status).toBe(404);
    expect(frozen.headers.get("idempotent-replayed")).toBeNull();

    await db
      .update(schema.projectTable)
      .set({ archivedAt: null })
      .where(eq(schema.projectTable.id, f.project.id));
    const recovered = await send();
    expect(recovered.status).toBe(200);
    expect(recovered.headers.get("idempotent-replayed")).toBe("true");

    await db.delete(schema.taskRelationTable);
    const unbound = await send();
    expect(unbound.status).toBe(409);
    expect(await unbound.text()).toBe(
      "task_relation_replay_result_unavailable",
    );
    expect(unbound.headers.get("idempotent-replayed")).toBeNull();

    const after = await mutationCounts();
    expect(after.relations).toHaveLength(0);
    expect(after.events).toHaveLength(1);
  });
});
