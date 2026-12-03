/**
 * Issue #25's bounded slice: `docs/03-features/projects-and-engagements.md`'s
 * prerequisite routes ("title, owner (us / customer / both), due date, blocking flag,
 * completed").
 */
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import db, { schema } from "../../apps/api/src/database";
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

async function createPrerequisite(projectId: string, body: unknown) {
  const { app } = createApp();
  return app.request(`/api/project/${projectId}/prerequisites`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function updatePrerequisite(
  projectId: string,
  prerequisiteId: string,
  body: unknown,
) {
  const { app } = createApp();
  return app.request(
    `/api/project/${projectId}/prerequisites/${prerequisiteId}`,
    {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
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

describe("API integration: project prerequisites", () => {
  beforeEach(async () => {
    await resetTestDatabase();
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
