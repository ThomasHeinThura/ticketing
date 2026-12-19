/**
 * Issue #25's bounded slice: `docs/03-features/projects-and-engagements.md`'s
 * prerequisite routes ("title, owner (us / customer / both), due date, blocking flag,
 * completed").
 */
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import { idempotencyKeyTable } from "../../apps/api/src/database/schema";
import { createApp } from "../../apps/api/src/index";
import { mockAuthenticatedSession } from "./helpers/auth";
import { createCustomerPrincipal } from "./helpers/customer-principal";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
  grantProjectManageAccess,
  grantProjectRole,
} from "./helpers/fixtures";
import {
  approvePendingDeletion,
  ensureAgentSession,
  type PendingDeletionBody,
} from "./helpers/pending-deletion";

async function listPrerequisites(projectId: string) {
  const { app } = createApp();
  return app.request(`/api/project/${projectId}/prerequisites`);
}

async function createPrerequisite(
  projectId: string,
  body: unknown,
  key?: string,
) {
  const { app } = createApp();
  return app.request(`/api/project/${projectId}/prerequisites`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(key ? { "Idempotency-Key": key } : {}),
    },
    body: JSON.stringify(body),
  });
}

async function updatePrerequisite(
  projectId: string,
  prerequisiteId: string,
  body: unknown,
  key?: string,
  conditional = (body as { expected?: { updatedAt?: string } }).expected
    ?.updatedAt !== undefined,
  revision?: string,
) {
  const { app } = createApp();
  const { changes, expected, ...flat } = body as {
    changes?: Record<string, unknown>;
    expected?: { updatedAt?: string };
  } & Record<string, unknown>;
  const payload = changes ? { ...flat, ...changes } : body;
  const queryRevision = revision ?? expected?.updatedAt;
  const query = queryRevision
    ? `?expectedUpdatedAt=${encodeURIComponent(queryRevision)}`
    : "";
  return app.request(
    `/api/project/${projectId}/prerequisites/${prerequisiteId}${conditional ? "/conditional" : ""}${query}`,
    {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        ...(key ? { "Idempotency-Key": key } : {}),
      },
      body: JSON.stringify(payload),
    },
  );
}

async function deletePrerequisite(projectId: string, prerequisiteId: string) {
  const { app } = createApp();
  return app.request(
    `/api/project/${projectId}/prerequisites/${prerequisiteId}`,
    { method: "DELETE" },
  );
}

async function rewriteIdempotentResponseBody(
  idempotencyKey: string,
  responseBody: unknown,
) {
  const updated = await db
    .update(idempotencyKeyTable)
    .set({ responseBody })
    .where(eq(idempotencyKeyTable.key, idempotencyKey))
    .returning({ id: idempotencyKeyTable.id });
  if (updated.length !== 1) {
    throw new Error("rewriteIdempotentResponseBody: reservation missing");
  }
}

describe("API integration: project prerequisites", () => {
  beforeEach(async () => {
    await resetTestDatabase();
  });

  it("replays keyed creation once only while authority, parent and target remain valid", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    const { project: other } = await createProjectFixture({
      workspaceId: member.workspace.id,
      slug: "other",
    });
    await grantProjectManageAccess(member.user.id, project.id);
    mockAuthenticatedSession(member.user);
    const body = {
      title: "Access approved",
      ownerSide: "customer",
      dueDate: "2026-12-20T00:00:00.000Z",
      isBlocking: true,
    };
    const key = "prerequisite-create-replay-1";
    const write = () => createPrerequisite(project.id, body, key);

    const first = await write();
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as Record<string, unknown> & {
      id: string;
    };
    expect(
      await db
        .select()
        .from(schema.auditLogTable)
        .where(eq(schema.auditLogTable.entityType, "prerequisite")),
    ).toEqual([]);
    const replay = await write();
    expect(replay.status).toBe(200);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(await replay.json()).toEqual(firstBody);
    expect(
      await db
        .select()
        .from(schema.prerequisiteTable)
        .where(eq(schema.prerequisiteTable.projectId, project.id)),
    ).toHaveLength(1);
    expect(
      (
        await createPrerequisite(
          project.id,
          { ...body, title: "A different prerequisite" },
          key,
        )
      ).status,
    ).toBe(422);
    expect(
      await db
        .select()
        .from(schema.prerequisiteTable)
        .where(eq(schema.prerequisiteTable.projectId, project.id)),
    ).toHaveLength(1);

    for (const poisoned of [
      { ...firstBody, title: "Forged title" },
      { ...firstBody, projectId: other.id },
      { ...firstBody, completedAt: firstBody.createdAt },
      { id: firstBody.id },
    ]) {
      await rewriteIdempotentResponseBody(key, poisoned);
      const response = await write();
      expect(response.status).toBe(409);
      expect(await response.text()).toContain(
        "prerequisite_replay_result_unavailable",
      );
    }

    const [foreign] = await db
      .insert(schema.prerequisiteTable)
      .values({
        projectId: other.id,
        title: "Foreign prerequisite",
        ownerSide: "us",
      })
      .returning();
    if (!foreign) throw new Error("foreign prerequisite missing");
    await rewriteIdempotentResponseBody(key, {
      ...firstBody,
      id: foreign.id,
    });
    expect((await write()).status).toBe(404);

    await rewriteIdempotentResponseBody(key, firstBody);
    const recovered = await write();
    expect(recovered.status).toBe(200);
    expect(await recovered.json()).toEqual(firstBody);

    await db
      .update(schema.workspaceUserTable)
      .set({ role: "viewer" })
      .where(eq(schema.workspaceUserTable.userId, member.user.id));
    expect((await write()).status).toBe(403);
    await db
      .update(schema.workspaceUserTable)
      .set({ role: "admin" })
      .where(eq(schema.workspaceUserTable.userId, member.user.id));

    await db
      .delete(schema.prerequisiteTable)
      .where(eq(schema.prerequisiteTable.id, firstBody.id));
    expect((await write()).status).toBe(404);
  });

  it("conditionally updates once and refuses stale, mixed and wrong-parent requests", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    const { project: other } = await createProjectFixture({
      workspaceId: member.workspace.id,
      slug: "other",
    });
    await grantProjectManageAccess(member.user.id, project.id);
    await grantProjectManageAccess(member.user.id, other.id);
    mockAuthenticatedSession(member.user);
    const created = await createPrerequisite(project.id, {
      title: "Original",
      ownerSide: "us",
    });
    expect(created.status).toBe(200);
    const row = (await created.json()) as {
      id: string;
      title: string;
      ownerSide: string;
      dueDate: string | null;
      isBlocking: boolean;
      completedAt: string | null;
      updatedAt: string;
    };
    const expected = {
      title: row.title,
      ownerSide: row.ownerSide,
      dueDate: row.dueDate,
      isBlocking: row.isBlocking,
      completedAt: row.completedAt,
      updatedAt: row.updatedAt,
    };
    const body = { changes: { title: "Updated" }, expected };
    expect((await updatePrerequisite(other.id, row.id, body)).status).toBe(404);
    expect((await updatePrerequisite(project.id, row.id, {})).status).toBe(400);
    expect(
      (await updatePrerequisite(project.id, row.id, {}, undefined, true))
        .status,
    ).toBe(400);
    expect(
      (await updatePrerequisite(project.id, row.id, { changes: {}, expected }))
        .status,
    ).toBe(400);
    const responses = await Promise.all([
      updatePrerequisite(project.id, row.id, body),
      updatePrerequisite(project.id, row.id, {
        changes: { title: "Competing" },
        expected,
      }),
    ]);
    expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
    expect((await updatePrerequisite(project.id, row.id, body)).status).toBe(
      409,
    );
    const [baseline] = await db
      .select()
      .from(schema.prerequisiteTable)
      .where(eq(schema.prerequisiteTable.id, row.id));
    if (!baseline) throw new Error("prerequisite missing after edit");
    const reopened = await updatePrerequisite(project.id, row.id, {
      changes: { completed: true },
      expected: { updatedAt: baseline.updatedAt.toISOString() },
    });
    expect(reopened.status).toBe(200);
    const [afterComplete] = await db
      .select()
      .from(schema.prerequisiteTable)
      .where(eq(schema.prerequisiteTable.id, row.id));
    if (!afterComplete)
      throw new Error("prerequisite missing after completion");
    const reopen = await updatePrerequisite(project.id, row.id, {
      changes: { completed: false },
      expected: { updatedAt: afterComplete.updatedAt.toISOString() },
    });
    expect(reopen.status).toBe(200);
    expect(
      (
        await updatePrerequisite(project.id, row.id, {
          title: "Legacy ABA intermediate",
        })
      ).status,
    ).toBe(200);
    expect(
      (await updatePrerequisite(project.id, row.id, { title: baseline.title }))
        .status,
    ).toBe(200);
    const [afterLegacyAba] = await db
      .select()
      .from(schema.prerequisiteTable)
      .where(eq(schema.prerequisiteTable.id, row.id));
    if (!afterLegacyAba)
      throw new Error("prerequisite missing after legacy ABA");
    expect(
      (
        await updatePrerequisite(project.id, row.id, {
          changes: { isBlocking: baseline.isBlocking },
          expected: { updatedAt: baseline.updatedAt.toISOString() },
        })
      ).status,
    ).toBe(409);
  });

  it("replays a keyed update only while its target remains accessible", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    await grantProjectManageAccess(member.user.id, project.id);
    mockAuthenticatedSession(member.user);
    const created = await createPrerequisite(project.id, {
      title: "Original",
      ownerSide: "customer",
    });
    const row = (await created.json()) as {
      id: string;
      title: string;
      ownerSide: string;
      dueDate: string | null;
      isBlocking: boolean;
      completedAt: string | null;
      updatedAt: string;
    };
    const body = {
      changes: { completed: true },
      expected: {
        title: row.title,
        ownerSide: row.ownerSide,
        dueDate: row.dueDate,
        isBlocking: row.isBlocking,
        completedAt: row.completedAt,
        updatedAt: row.updatedAt,
      },
    };
    const key = "prerequisite-update-replay-1";
    const first = await updatePrerequisite(project.id, row.id, body, key);
    expect(first.status).toBe(200);
    const replay = await updatePrerequisite(project.id, row.id, body, key);
    expect(replay.status).toBe(200);
    expect(replay.headers.get("idempotent-replayed")).toBeTruthy();
    expect(await replay.json()).toEqual(await first.json());
    expect(
      (
        await updatePrerequisite(
          project.id,
          row.id,
          { ...body, changes: { completed: false } },
          key,
        )
      ).status,
    ).toBe(422);
    expect(
      (
        await updatePrerequisite(
          project.id,
          row.id,
          body,
          key,
          true,
          new Date(Date.parse(row.updatedAt) + 1000).toISOString(),
        )
      ).status,
    ).toBe(422);
    await db
      .update(schema.workspaceUserTable)
      .set({ role: "viewer" })
      .where(eq(schema.workspaceUserTable.userId, member.user.id));
    expect(
      (await updatePrerequisite(project.id, row.id, body, key)).status,
    ).toBe(403);
    await db
      .update(schema.workspaceUserTable)
      .set({ role: "admin" })
      .where(eq(schema.workspaceUserTable.userId, member.user.id));
    await db
      .delete(schema.prerequisiteTable)
      .where(eq(schema.prerequisiteTable.id, row.id));
    expect(
      (await updatePrerequisite(project.id, row.id, body, key)).status,
    ).toBe(404);
  });

  it("rejects an invalid ownerSide", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    await grantProjectManageAccess(member.user.id, project.id);
    mockAuthenticatedSession(member.user);

    const response = await createPrerequisite(project.id, {
      title: "Customer signs the SOW",
      ownerSide: "nobody",
    });

    expect(response.status).toBe(400);
  });

  it("rejects creation from a role without project:update", async () => {
    const member = await createWorkspaceMember({ role: "viewer" });
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    await grantProjectManageAccess(member.user.id, project.id);
    mockAuthenticatedSession(member.user);

    const response = await createPrerequisite(project.id, {
      title: "Customer signs the SOW",
      ownerSide: "customer",
    });

    expect(response.status).toBe(403);
  });

  it("creates, lists, ticks off, and deletes a prerequisite", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    await grantProjectManageAccess(member.user.id, project.id);
    await grantProjectRole(member.user.id, project.id, ["project:read"]);
    mockAuthenticatedSession(member.user);
    await ensureAgentSession(member.user.id);

    const createResponse = await createPrerequisite(project.id, {
      title: "Customer signs the SOW",
      ownerSide: "customer",
      isBlocking: true,
    });
    expect(createResponse.status).toBe(200);
    const created = (await createResponse.json()) as {
      id: string;
      ownerSide: string;
      isBlocking: boolean;
      completedAt: string | null;
    };
    expect(created.ownerSide).toBe("customer");
    expect(created.isBlocking).toBe(true);
    expect(created.completedAt).toBeNull();

    const listResponse = await listPrerequisites(project.id);
    expect(listResponse.status).toBe(200);
    const listed = (await listResponse.json()) as Array<{ id: string }>;
    expect(listed.map((p) => p.id)).toEqual([created.id]);

    const completeResponse = await updatePrerequisite(project.id, created.id, {
      completed: true,
    });
    expect(completeResponse.status).toBe(200);
    const completed = (await completeResponse.json()) as {
      completedAt: string | null;
    };
    expect(completed.completedAt).not.toBeNull();

    // DELETE only requests: 202 and the prerequisite survives until the requester approves.
    const deleteResponse = await deletePrerequisite(project.id, created.id);
    expect(deleteResponse.status).toBe(202);
    const pending = (await deleteResponse.json()) as PendingDeletionBody;
    const stillListed = (await (
      await listPrerequisites(project.id)
    ).json()) as Array<{
      id: string;
    }>;
    expect(stillListed.map((row) => row.id)).toEqual([created.id]);
    const { app } = createApp();
    const approved = await approvePendingDeletion(app, member.user.id, pending);
    expect(approved.status, await approved.clone().text()).toBe(200);

    const secondDelete = await deletePrerequisite(project.id, created.id);
    expect(secondDelete.status).toBe(404);
  });

  it("404s updating a prerequisite that belongs to a different project", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const { project: projectA } = await createProjectFixture({
      workspaceId: member.workspace.id,
      slug: "project-a",
    });
    await grantProjectManageAccess(member.user.id, projectA.id);
    const { project: projectB } = await createProjectFixture({
      workspaceId: member.workspace.id,
      slug: "project-b",
    });
    await grantProjectManageAccess(member.user.id, projectB.id);
    mockAuthenticatedSession(member.user);

    const createResponse = await createPrerequisite(projectA.id, {
      title: "Belongs to A",
      ownerSide: "us",
    });
    const created = (await createResponse.json()) as { id: string };

    const response = await updatePrerequisite(projectB.id, created.id, {
      completed: true,
    });

    expect(response.status).toBe(404);
  });

  it("rejects a NUL byte in title (S1, Opus review of PR #438)", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    await grantProjectManageAccess(member.user.id, project.id);
    mockAuthenticatedSession(member.user);

    const response = await createPrerequisite(project.id, {
      title: "Bad\u0000title",
      ownerSide: "us",
    });

    expect(response.status).toBe(400);
  });

  it("rejects a title exceeding the length limit (S3, Opus review of PR #438)", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    await grantProjectManageAccess(member.user.id, project.id);
    mockAuthenticatedSession(member.user);

    const response = await createPrerequisite(project.id, {
      title: "a".repeat(201),
      ownerSide: "us",
    });

    expect(response.status).toBe(400);
  });

  it("rejects a NUL byte in the prerequisiteId path param (F1, delta Opus review of PR #438)", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    await grantProjectManageAccess(member.user.id, project.id);
    mockAuthenticatedSession(member.user);

    const response = await updatePrerequisite(
      project.id,
      encodeURIComponent("\u0000x"),
      { completed: true },
    );

    expect(response.status).toBe(400);
  });

  it("PR-11: refuses a customer session trying to tick off a prerequisite and leaves completedAt null", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    await grantProjectManageAccess(member.user.id, project.id);
    const [staffPerson] = await db
      .select({ id: schema.personTable.id })
      .from(schema.personTable)
      .where(eq(schema.personTable.userId, member.user.id))
      .limit(1);
    if (!staffPerson) throw new Error("staff person missing");
    const customer = await createCustomerPrincipal();
    await db
      .update(schema.projectTable)
      .set({ organisationId: customer.orgId })
      .where(eq(schema.projectTable.id, project.id));
    await db.insert(schema.customerProjectAccessTable).values({
      personId: customer.person.id,
      projectId: project.id,
      grantedBy: staffPerson.id,
    });
    mockAuthenticatedSession(member.user);
    const createdResponse = await createPrerequisite(project.id, {
      title: "Customer signs off go-live",
      ownerSide: "customer",
      isBlocking: true,
    });
    expect(createdResponse.status).toBe(200);
    const created = (await createdResponse.json()) as {
      id: string;
      completedAt: string | null;
    };
    expect(created.completedAt).toBeNull();

    mockAuthenticatedSession(customer.user, { portal: "customer" });
    const agentAttempt = await updatePrerequisite(project.id, created.id, {
      completed: true,
    });
    expect([401, 403]).toContain(agentAttempt.status);

    const { app } = createApp();
    const portalAttempt = await app.request(
      `/api/portal/projects/${project.slug}/prerequisites/${created.id}`,
      {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          "x-forwarded-host": "portal.localhost",
          host: "portal.localhost",
        },
        body: JSON.stringify({ completed: true }),
      },
    );
    expect(portalAttempt.status).toBe(404);

    const [persisted] = await db
      .select({ completedAt: schema.prerequisiteTable.completedAt })
      .from(schema.prerequisiteTable)
      .where(eq(schema.prerequisiteTable.id, created.id));
    expect(persisted?.completedAt).toBeNull();
  });
});
