import { randomUUID } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createProjectLimitedWorkspaceMember,
  grantProjectManageAccess,
  grantProjectRole,
} from "./helpers/fixtures";
import { createSeesAllWorkspaceMember as createWorkspaceMember } from "./helpers/project-reach-world";

type ProjectListEntry = typeof schema.projectTable.$inferSelect;

async function listProjects(workspaceId: string, includeArchived = false) {
  const { app } = createApp();
  const response = await app.request(
    `/api/project?workspaceId=${workspaceId}${
      includeArchived ? "&includeArchived=true" : ""
    }`,
  );
  return (await response.json()) as ProjectListEntry[];
}

function archiveRequest(projectId: string) {
  const { app } = createApp();
  return app.request(`/api/project/${projectId}/archive`, { method: "PUT" });
}

function reorderRequest(
  workspaceId: string,
  projects: Array<{ id: string; position: number }>,
  idempotencyKey?: string,
) {
  const { app } = createApp();
  return app.request(`/api/project/reorder?workspaceId=${workspaceId}`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
    },
    body: JSON.stringify({ projects }),
  });
}

async function setProjectPositions(
  projects: ReadonlyArray<readonly [string, number]>,
) {
  for (const [id, position] of projects) {
    await db
      .update(schema.projectTable)
      .set({ position })
      .where(eq(schema.projectTable.id, id));
  }
}

async function projectOrdering(workspaceId: string) {
  return db
    .select({
      id: schema.projectTable.id,
      position: schema.projectTable.position,
    })
    .from(schema.projectTable)
    .where(eq(schema.projectTable.workspaceId, workspaceId))
    .orderBy(
      asc(schema.projectTable.position),
      asc(schema.projectTable.createdAt),
      asc(schema.projectTable.id),
    );
}

async function revokeProjectMembership(userId: string, projectId: string) {
  const [person] = await db
    .select({ id: schema.personTable.id })
    .from(schema.personTable)
    .where(eq(schema.personTable.userId, userId))
    .limit(1);
  if (!person) throw new Error("revokeProjectMembership: person missing");
  await db
    .delete(schema.membershipTable)
    .where(
      and(
        eq(schema.membershipTable.personId, person.id),
        eq(schema.membershipTable.scope, "project"),
        eq(schema.membershipTable.scopeId, projectId),
      ),
    );
}

async function setupReplayOrderingWorld(omittedCanRead = true) {
  const member = await createProjectLimitedWorkspaceMember({ role: "admin" });
  const { project: first } = await createProjectFixture({
    workspaceId: member.workspace.id,
    name: "Replay first",
  });
  const { project: omitted } = await createProjectFixture({
    workspaceId: member.workspace.id,
    name: "Replay archived omitted",
  });
  const { project: second } = await createProjectFixture({
    workspaceId: member.workspace.id,
    name: "Replay second",
  });
  await setProjectPositions([
    [first.id, 0],
    [omitted.id, 1],
    [second.id, 2],
  ]);
  await db
    .update(schema.projectTable)
    .set({ archivedAt: new Date("2026-01-02T00:00:00.000Z") })
    .where(eq(schema.projectTable.id, omitted.id));
  for (const project of [first, omitted, second]) {
    await grantProjectRole(
      member.user.id,
      project.id,
      project.id === omitted.id && !omittedCanRead ? [] : ["project:read"],
    );
  }
  mockAuthenticatedSession(member.user);
  return { member, first, omitted, second };
}

describe("API integration: project reorder", () => {
  beforeEach(async () => {
    await resetTestDatabase();
  });

  it("persists the new order across a re-fetch", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const { project: first } = await createProjectFixture({
      workspaceId: member.workspace.id,
      name: "First",
    });
    const { project: second } = await createProjectFixture({
      workspaceId: member.workspace.id,
      name: "Second",
    });

    mockAuthenticatedSession(member.user);

    const response = await reorderRequest(member.workspace.id, [
      { id: second.id, position: 0 },
      { id: first.id, position: 1 },
    ]);

    expect(response.status).toBe(200);

    const projects = await listProjects(member.workspace.id);
    expect(projects.map((project) => project.id)).toEqual([
      second.id,
      first.id,
    ]);
  });

  it("rejects a project that belongs to another workspace", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const outsider = await createWorkspaceMember({ role: "admin" });

    const { project: first } = await createProjectFixture({
      workspaceId: member.workspace.id,
      name: "First",
    });
    const { project: second } = await createProjectFixture({
      workspaceId: member.workspace.id,
      name: "Second",
    });
    const { project: foreign } = await createProjectFixture({
      workspaceId: outsider.workspace.id,
    });

    mockAuthenticatedSession(member.user);

    // A caller with legitimate access to their own workspace must not be able
    // to smuggle a foreign project id into the batch.
    const response = await reorderRequest(member.workspace.id, [
      { id: second.id, position: 0 },
      { id: first.id, position: 1 },
      { id: foreign.id, position: 2 },
    ]);

    expect(response.status).toBe(404);

    // The rejected batch must not have applied partially: the two legitimate
    // ids come before the foreign one, so a per-row loop would already have
    // renumbered them by the time it failed.
    const projects = await listProjects(member.workspace.id);
    expect(projects.map((project) => project.id)).toEqual([
      first.id,
      second.id,
    ]);
  });

  it("rejects a fractional position", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });

    mockAuthenticatedSession(member.user);

    const response = await reorderRequest(member.workspace.id, [
      { id: project.id, position: 1.5 },
    ]);

    expect(response.status).toBe(400);
  });

  it("rejects a negative position", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });

    mockAuthenticatedSession(member.user);

    const response = await reorderRequest(member.workspace.id, [
      { id: project.id, position: -1 },
    ]);

    expect(response.status).toBe(400);
  });

  it("rejects a duplicated project id", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });

    mockAuthenticatedSession(member.user);

    const response = await reorderRequest(member.workspace.id, [
      { id: project.id, position: 0 },
      { id: project.id, position: 1 },
    ]);

    expect(response.status).toBe(400);
  });

  it("normalizes out-of-range and sparse positions to 0..n-1", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const { project: first } = await createProjectFixture({
      workspaceId: member.workspace.id,
      name: "First",
    });
    const { project: second } = await createProjectFixture({
      workspaceId: member.workspace.id,
      name: "Second",
    });
    const { project: third } = await createProjectFixture({
      workspaceId: member.workspace.id,
      name: "Third",
    });

    mockAuthenticatedSession(member.user);

    // A client-supplied position near the integer ceiling must not be stored
    // verbatim: `createProject` appends at max(position) + 1, so persisting it
    // would overflow the column on the next create in this workspace.
    const response = await reorderRequest(member.workspace.id, [
      { id: third.id, position: 0 },
      { id: first.id, position: 5 },
      { id: second.id, position: 2_000_000_000 },
    ]);

    expect(response.status).toBe(200);

    const projects = await listProjects(member.workspace.id);
    expect(projects.map((project) => project.id)).toEqual([
      third.id,
      first.id,
      second.id,
    ]);
    expect(projects.map((project) => project.position)).toEqual([0, 1, 2]);
  });

  it("keeps workspace projects missing from the payload in place", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const { project: first } = await createProjectFixture({
      workspaceId: member.workspace.id,
      name: "First",
    });
    const { project: second } = await createProjectFixture({
      workspaceId: member.workspace.id,
      name: "Second",
    });
    // Clients only ever see non-archived projects, so a partial payload is
    // legitimate; the omitted project keeps a slot in the ordering.
    const { project: omitted } = await createProjectFixture({
      workspaceId: member.workspace.id,
      name: "Omitted",
    });

    mockAuthenticatedSession(member.user);

    const response = await reorderRequest(member.workspace.id, [
      { id: second.id, position: 0 },
      { id: first.id, position: 1 },
    ]);

    expect(response.status).toBe(200);

    const projects = await listProjects(member.workspace.id);
    expect(projects.map((project) => project.id)).toEqual([
      second.id,
      first.id,
      omitted.id,
    ]);
    expect(projects.map((project) => project.position)).toEqual([0, 1, 2]);
  });

  it("keeps an archived project's slot in the ordering", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const { project: first } = await createProjectFixture({
      workspaceId: member.workspace.id,
      name: "First",
    });
    // Deliberately in the middle: an archived project seeded last would be
    // indistinguishable from one the controller shunted to the end.
    const { project: archived } = await createProjectFixture({
      workspaceId: member.workspace.id,
      name: "Archived",
    });
    // Archiving is a project-scoped write: the actor must hold it on THIS project (#720).
    await grantProjectManageAccess(member.user.id, archived.id);
    const { project: second } = await createProjectFixture({
      workspaceId: member.workspace.id,
      name: "Second",
    });

    mockAuthenticatedSession(member.user);

    expect((await archiveRequest(archived.id)).status).toBe(200);

    // The client never sees the archived project, so it cannot send it. The
    // controller has to leave it where it is and slot the payload around it.
    const response = await reorderRequest(member.workspace.id, [
      { id: second.id, position: 0 },
      { id: first.id, position: 1 },
    ]);

    expect(response.status).toBe(200);

    const visibleProjects = await listProjects(member.workspace.id);
    expect(visibleProjects.map((project) => project.id)).toEqual([
      second.id,
      first.id,
    ]);

    const allProjects = await listProjects(member.workspace.id, true);
    expect(allProjects.map((project) => project.id)).toEqual([
      second.id,
      archived.id,
      first.id,
    ]);
    expect(allProjects.map((project) => project.position)).toEqual([0, 1, 2]);
  });

  it("excludes a soft-deleted project from the ordering and the response (#187)", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const { project: first } = await createProjectFixture({
      workspaceId: member.workspace.id,
      name: "First",
    });
    // Deliberately in the middle, mirroring the archived-project test above --
    // unlike an archived project, a soft-deleted one must NOT hold a slot.
    const { project: deleted } = await createProjectFixture({
      workspaceId: member.workspace.id,
      name: "Deleted",
    });
    const { project: second } = await createProjectFixture({
      workspaceId: member.workspace.id,
      name: "Second",
    });

    await db
      .update(schema.projectTable)
      .set({ deletedAt: new Date(), purgeAfter: new Date() })
      .where(eq(schema.projectTable.id, deleted.id));

    mockAuthenticatedSession(member.user);

    const response = await reorderRequest(member.workspace.id, [
      { id: second.id, position: 0 },
      { id: first.id, position: 1 },
    ]);

    expect(response.status).toBe(200);

    const payload = (await response.json()) as ProjectListEntry[];
    expect(payload.map((project) => project.id)).toEqual([second.id, first.id]);
    // No gap left for the deleted project -- positions collapse to 0..n-1
    // across only the projects that still count.
    expect(payload.map((project) => project.position)).toEqual([0, 1]);

    const allProjects = await listProjects(member.workspace.id, true);
    expect(allProjects.map((project) => project.id)).toEqual([
      second.id,
      first.id,
    ]);
  });

  it("rejects an empty payload", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    await createProjectFixture({ workspaceId: member.workspace.id });

    mockAuthenticatedSession(member.user);

    const response = await reorderRequest(member.workspace.id, []);

    expect(response.status).toBe(400);
  });

  it("rejects a member without project update permission", async () => {
    const viewer = await createWorkspaceMember({ role: "viewer" });
    const { project } = await createProjectFixture({
      workspaceId: viewer.workspace.id,
    });

    mockAuthenticatedSession(viewer.user);

    const response = await reorderRequest(viewer.workspace.id, [
      { id: project.id, position: 0 },
    ]);

    expect(response.status).toBe(403);
  });

  it("replays a permitted exact retry without changing the ordering", async () => {
    const { member, first, omitted, second } =
      await setupReplayOrderingWorld(false);
    const idempotencyKey = randomUUID();
    const payload = [
      { id: second.id, position: 0 },
      { id: first.id, position: 1 },
    ];

    const firstResponse = await reorderRequest(
      member.workspace.id,
      payload,
      idempotencyKey,
    );
    expect(firstResponse.status).toBe(200);
    expect(firstResponse.headers.get("idempotent-replayed")).toBeNull();
    const receipt = (await firstResponse.json()) as ProjectListEntry[];
    expect(receipt.map((project) => project.id)).toEqual([
      second.id,
      omitted.id,
      first.id,
    ]);
    expect(receipt.map((project) => project.position)).toEqual([0, 1, 2]);
    await setProjectPositions([
      [first.id, 0],
      [second.id, 1],
      [omitted.id, 2],
    ]);
    const beforeReplay = await projectOrdering(member.workspace.id);

    const replay = await reorderRequest(
      member.workspace.id,
      payload,
      idempotencyKey,
    );

    expect(replay.status).toBe(200);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    const replayed = (await replay.json()) as ProjectListEntry[];
    expect(replayed.map((project) => project.id)).toEqual([
      first.id,
      second.id,
      omitted.id,
    ]);
    expect(replayed.map((project) => project.position)).toEqual([0, 1, 2]);
    expect(await projectOrdering(member.workspace.id)).toEqual(beforeReplay);
  });

  it("uses the original 404 when a submitted project loses reach before replay", async () => {
    const { member, first, omitted, second } = await setupReplayOrderingWorld();
    const idempotencyKey = randomUUID();
    const payload = [
      { id: second.id, position: 0 },
      { id: first.id, position: 1 },
    ];

    const firstResponse = await reorderRequest(
      member.workspace.id,
      payload,
      idempotencyKey,
    );
    expect(firstResponse.status).toBe(200);
    const receipt = (await firstResponse.json()) as ProjectListEntry[];
    expect(receipt.map((project) => project.id)).toEqual([
      second.id,
      omitted.id,
      first.id,
    ]);
    await revokeProjectMembership(member.user.id, first.id);
    const beforeReplay = await projectOrdering(member.workspace.id);

    const replay = await reorderRequest(
      member.workspace.id,
      payload,
      idempotencyKey,
    );

    expect(replay.status).toBe(404);
    expect(replay.headers.get("idempotent-replayed")).toBeNull();
    expect(await projectOrdering(member.workspace.id)).toEqual(beforeReplay);

    await grantProjectRole(member.user.id, first.id, ["project:read"]);
    const restoredReplay = await reorderRequest(
      member.workspace.id,
      payload,
      idempotencyKey,
    );
    expect(restoredReplay.status).toBe(200);
    expect(restoredReplay.headers.get("idempotent-replayed")).toBe("true");
    expect(await restoredReplay.json()).toEqual(receipt);
    expect(await projectOrdering(member.workspace.id)).toEqual(beforeReplay);
  });

  it("filters an omitted archived row that loses reach before replay", async () => {
    const { member, first, omitted, second } = await setupReplayOrderingWorld();
    const idempotencyKey = randomUUID();
    const payload = [
      { id: second.id, position: 0 },
      { id: first.id, position: 1 },
    ];

    const firstResponse = await reorderRequest(
      member.workspace.id,
      payload,
      idempotencyKey,
    );
    expect(firstResponse.status).toBe(200);
    const receipt = (await firstResponse.json()) as ProjectListEntry[];
    expect(receipt.map((project) => project.id)).toEqual([
      second.id,
      omitted.id,
      first.id,
    ]);
    expect(receipt[1]?.archivedAt).not.toBeNull();
    await revokeProjectMembership(member.user.id, omitted.id);
    const beforeReplay = await projectOrdering(member.workspace.id);

    const replay = await reorderRequest(
      member.workspace.id,
      payload,
      idempotencyKey,
    );

    expect(replay.status).toBe(200);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    const replayed = (await replay.json()) as ProjectListEntry[];
    expect(replayed.map((project) => project.id)).toEqual([
      second.id,
      first.id,
    ]);
    expect(replayed.map((project) => project.position)).toEqual([0, 2]);
    expect(await projectOrdering(member.workspace.id)).toEqual(beforeReplay);
  });

  it("places a newly created project at the end of the order", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    await createProjectFixture({
      workspaceId: member.workspace.id,
      name: "Existing",
    });

    mockAuthenticatedSession(member.user);
    const { app } = createApp();

    const response = await app.request(
      `/api/project?workspaceId=${member.workspace.id}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Newest",
          workspaceId: member.workspace.id,
          icon: "Folder",
          slug: "NEWEST",
        }),
      },
    );

    expect(response.status).toBe(200);

    const projects = await listProjects(member.workspace.id);
    expect(projects.at(-1)?.name).toBe("Newest");
  });
});
