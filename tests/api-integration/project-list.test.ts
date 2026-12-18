import { randomUUID } from "node:crypto";
import { canonicalRowHash, type JsonValue, ZERO_HASH } from "@taskdesk/domain";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import {
  insertAuditRow,
  lockAuditChain,
  readAuditChainHeadHash,
} from "../../apps/api/src/audit/repository";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember as createRestrictedWorkspaceMember,
  grantWorkItemProjectAccess,
  requireRow,
} from "./helpers/fixtures";
import { createSeesAllWorkspaceMember as createWorkspaceMember } from "./helpers/project-reach-world";

type ProjectListEntry = typeof schema.projectTable.$inferSelect & {
  statistics: {
    completionPercentage: number;
    totalTasks: number;
    dueDate: string | null;
  };
  tasks?: unknown;
  lastProjectEditAt?: string;
};

async function seedWorkItems(
  projectId: string,
  items: {
    title: string;
    group: string;
    dueDate?: Date;
    number: number;
    archivedAt?: Date;
    deletedAt?: Date;
    stateName?: string;
  }[],
) {
  const project = requireRow(
    await db
      .select()
      .from(schema.projectTable)
      .where(eq(schema.projectTable.id, projectId)),
    "project",
  );
  const type = requireRow(
    await db
      .insert(schema.workItemTypeTable)
      .values({
        workspaceId: project.workspaceId,
        key: randomUUID(),
        name: "Task",
        category: "delivery",
      })
      .returning(),
    "type",
  );
  for (const item of items) {
    const template = requireRow(
      await db
        .insert(schema.stateTemplateTable)
        .values({
          workspaceId: project.workspaceId,
          key: randomUUID(),
          name: item.stateName ?? "Custom state",
          group: item.group,
        })
        .returning(),
      "state template",
    );
    const state = requireRow(
      await db
        .insert(schema.stateTable)
        .values({ projectId, stateTemplateId: template.id })
        .returning(),
      "state",
    );
    await db.insert(schema.workItemTable).values({
      projectId,
      workspaceId: project.workspaceId,
      typeId: type.id,
      stateId: state.id,
      title: item.title,
      number: item.number,
      key: `${project.slug}-${item.number}`,
      dueDate: item.dueDate ?? null,
      archivedAt: item.archivedAt ?? null,
      deletedAt: item.deletedAt ?? null,
    });
  }
}

describe("API integration: project list payload", () => {
  beforeEach(async () => {
    await resetTestDatabase();
  });

  it("does not embed task rows in the project list response", async () => {
    const member = await createWorkspaceMember();
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });

    await seedWorkItems(project.id, [
      { title: "First", group: "unstarted", number: 1 },
      { title: "Second", group: "completed", number: 2 },
      { title: "Third", group: "cancelled", number: 3 },
    ]);

    mockAuthenticatedSession(member.user);
    const { app } = createApp();

    const response = await app.request(
      `/api/project?workspaceId=${member.workspace.id}`,
    );

    expect(response.status).toBe(200);
    const payload = (await response.json()) as ProjectListEntry[];
    expect(payload).toHaveLength(1);

    // The list endpoint is a summary view. Task rows must not ride along:
    // the payload grows without bound as a project fills up.
    const entry = requireRow(payload, "payload");
    expect(entry.tasks).toBeUndefined();
  });

  it("still reports accurate task statistics without embedding tasks", async () => {
    const member = await createWorkspaceMember();
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });

    const earliest = new Date("2026-01-10T00:00:00.000Z");
    const later = new Date("2026-03-01T00:00:00.000Z");

    await seedWorkItems(project.id, [
      { title: "Open", group: "unstarted", dueDate: later, number: 1 },
      { title: "Closed", group: "completed", dueDate: earliest, number: 2 },
      { title: "Filed", group: "cancelled", number: 3 },
      { title: "Doing", group: "started", number: 4 },
    ]);

    mockAuthenticatedSession(member.user);
    const { app } = createApp();

    const response = await app.request(
      `/api/project?workspaceId=${member.workspace.id}`,
    );
    const payload = (await response.json()) as ProjectListEntry[];

    // Completed + cancelled mapped groups count as finished: 2 of 4 => 50%.
    const entry = requireRow(payload, "payload");
    expect(entry.statistics).toMatchObject({
      totalTasks: 4,
      completionPercentage: 50,
    });
    expect(new Date(entry.statistics.dueDate as string)).toEqual(earliest);
  });

  it("reports zeroed statistics for a project with no tasks", async () => {
    const member = await createWorkspaceMember();
    await createProjectFixture({ workspaceId: member.workspace.id });

    mockAuthenticatedSession(member.user);
    const { app } = createApp();

    const response = await app.request(
      `/api/project?workspaceId=${member.workspace.id}`,
    );
    const payload = (await response.json()) as ProjectListEntry[];

    const entry = requireRow(payload, "payload");
    expect(entry.statistics).toMatchObject({
      totalTasks: 0,
      completionPercentage: 0,
      dueDate: null,
    });
    expect(entry.tasks).toBeUndefined();
  });

  it("keeps statistics isolated per project", async () => {
    const member = await createWorkspaceMember();
    const { project: alpha } = await createProjectFixture({
      workspaceId: member.workspace.id,
      name: "Alpha",
      slug: "alpha",
    });
    const { project: beta } = await createProjectFixture({
      workspaceId: member.workspace.id,
      name: "Beta",
      slug: "beta",
    });

    await seedWorkItems(alpha.id, [
      { title: "A1", group: "completed", number: 1 },
      { title: "A2", group: "unstarted", number: 2 },
    ]);
    await seedWorkItems(beta.id, [
      { title: "B1", group: "completed", number: 1 },
    ]);

    mockAuthenticatedSession(member.user);
    const { app } = createApp();

    const response = await app.request(
      `/api/project?workspaceId=${member.workspace.id}`,
    );
    const payload = (await response.json()) as ProjectListEntry[];

    const byName = new Map(payload.map((p) => [p.name, p]));
    expect(byName.get("Alpha")?.statistics).toMatchObject({
      totalTasks: 2,
      completionPercentage: 50,
    });
    expect(byName.get("Beta")?.statistics).toMatchObject({
      totalTasks: 1,
      completionPercentage: 100,
    });
  });
});

it("ignores stale legacy rows and archived/deleted canonical items while using terminal group mapping", async () => {
  const member = await createWorkspaceMember();
  const { project } = await createProjectFixture({
    workspaceId: member.workspace.id,
  });
  const earliest = new Date("2026-01-10T00:00:00.000Z");
  const later = new Date("2026-03-01T00:00:00.000Z");
  await seedWorkItems(project.id, [
    {
      title: "Delivered",
      group: "completed",
      stateName: "Needs review",
      number: 1,
      dueDate: earliest,
    },
    { title: "Cancelled", group: "cancelled", stateName: "Waiting", number: 2 },
    {
      title: "Still open",
      group: "started",
      stateName: "Done",
      number: 3,
      dueDate: later,
    },
    {
      title: "Archived",
      group: "completed",
      number: 4,
      archivedAt: new Date(),
      dueDate: new Date("1999-01-01"),
    },
    {
      title: "Deleted",
      group: "completed",
      number: 5,
      deletedAt: new Date(),
      dueDate: new Date("1998-01-01"),
    },
  ]);
  await db.insert(schema.taskTable).values([
    {
      projectId: project.id,
      title: "STALE_LEGACY_SENTINEL",
      status: "done",
      number: 1,
      dueDate: new Date("1990-01-01"),
    },
    {
      projectId: project.id,
      title: "Another stale row",
      status: "archived",
      number: 2,
    },
  ]);
  mockAuthenticatedSession(member.user);
  const { app } = createApp();
  const response = await app.request(
    `/api/project?workspaceId=${member.workspace.id}`,
  );
  expect(response.status).toBe(200);
  const entry = requireRow(
    (await response.json()) as ProjectListEntry[],
    "project list",
  );
  expect(entry.statistics).toEqual({
    totalTasks: 3,
    completionPercentage: 67,
    dueDate: earliest.toISOString(),
  });
  expect(JSON.stringify(entry)).not.toContain("STALE_LEGACY_SENTINEL");
});
it("keeps hidden, deleted and foreign projects out of canonical statistics and only includes archived projects when requested", async () => {
  const member = await createRestrictedWorkspaceMember({ role: "member" });
  const { project: visible } = await createProjectFixture({
    workspaceId: member.workspace.id,
  });
  await grantWorkItemProjectAccess(member.user.id, visible.id);
  const { project: hidden } = await createProjectFixture({
    workspaceId: member.workspace.id,
  });
  const { project: archived } = await createProjectFixture({
    workspaceId: member.workspace.id,
  });
  await grantWorkItemProjectAccess(member.user.id, archived.id);
  await db
    .update(schema.projectTable)
    .set({ archivedAt: new Date() })
    .where(eq(schema.projectTable.id, archived.id));
  const { project: deleted } = await createProjectFixture({
    workspaceId: member.workspace.id,
  });
  await grantWorkItemProjectAccess(member.user.id, deleted.id);
  await db
    .update(schema.projectTable)
    .set({ deletedAt: new Date() })
    .where(eq(schema.projectTable.id, deleted.id));
  const foreignMember = await createRestrictedWorkspaceMember({
    role: "owner",
  });
  const { project: foreign } = await createProjectFixture({
    workspaceId: foreignMember.workspace.id,
  });
  await seedWorkItems(visible.id, [
    { title: "Visible", group: "started", number: 1 },
  ]);
  await seedWorkItems(hidden.id, [
    {
      title: "HIDDEN_PROJECT_SENTINEL",
      group: "completed",
      number: 1,
      dueDate: new Date("1990-01-01"),
    },
  ]);
  await seedWorkItems(archived.id, [
    { title: "Archived project item", group: "cancelled", number: 1 },
  ]);
  await seedWorkItems(foreign.id, [
    { title: "FOREIGN_PROJECT_SENTINEL", group: "completed", number: 1 },
  ]);
  mockAuthenticatedSession(member.user);
  const { app } = createApp();
  const current = (await (
    await app.request(`/api/project?workspaceId=${member.workspace.id}`)
  ).json()) as ProjectListEntry[];
  expect(current.map((row) => row.id)).toEqual([visible.id]);
  expect(current[0]?.statistics).toEqual({
    totalTasks: 1,
    completionPercentage: 0,
    dueDate: null,
  });
  const withArchived = (await (
    await app.request(
      `/api/project?workspaceId=${member.workspace.id}&includeArchived=true`,
    )
  ).json()) as ProjectListEntry[];
  expect(withArchived.map((row) => row.id).sort()).toEqual(
    [visible.id, archived.id].sort(),
  );
  expect(
    withArchived.find((row) => row.id === archived.id)?.statistics,
  ).toEqual({ totalTasks: 1, completionPercentage: 100, dueDate: null });
  expect(JSON.stringify(withArchived)).not.toContain("HIDDEN_PROJECT_SENTINEL");
  expect(JSON.stringify(withArchived)).not.toContain(
    "FOREIGN_PROJECT_SENTINEL",
  );
});

async function appendAuditFixture(input: {
  workspaceId: string;
  projectId: string;
  action: string;
  entityType?: string;
  entityId?: string;
  after?: JsonValue | null;
  createdAt: Date;
  actorId?: string | null;
}) {
  return db.transaction(async (tx) => {
    await lockAuditChain(tx);
    const prevHash = (await readAuditChainHeadHash(tx)) ?? ZERO_HASH;
    const createdAtText = input.createdAt.toISOString().replace("Z", "000Z");
    const entityType = input.entityType ?? "project";
    const entityId = input.entityId ?? input.projectId;
    const after = input.after ?? null;
    const rowHash = canonicalRowHash(
      {
        actorId: input.actorId ?? null,
        actorType: "person",
        apiKeyId: null,
        impersonatorId: null,
        actorIp: null,
        userAgent: null,
        traceId: null,
        workspaceId: input.workspaceId,
        action: input.action,
        entityType,
        entityId,
        before: null,
        after,
        createdAt: createdAtText,
      },
      prevHash,
    );
    await insertAuditRow(tx, {
      id: randomUUID(),
      actorId: input.actorId ?? null,
      actorType: "person",
      apiKeyId: null,
      impersonatorId: null,
      actorIp: null,
      userAgent: null,
      traceId: null,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      organisationId: null,
      action: input.action,
      entityType,
      entityId,
      beforeJson: null,
      afterJson: after === null ? null : JSON.stringify(after),
      createdAtText,
      prevHash,
      rowHash,
    });
  });
}

async function listProjectPayload(
  app: ReturnType<typeof createApp>["app"],
  workspaceId: string,
) {
  const response = await app.request(`/api/project?workspaceId=${workspaceId}`);
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as ProjectListEntry[];
}

describe("API integration: project list lastProjectEditAt", () => {
  beforeEach(async () => {
    await resetTestDatabase();
  });

  it("falls back to createdAt and ignores task, staffing, reorder, preference and non-visible audit activity", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const workspaceId = member.workspace.id;
    const { project } = await createProjectFixture({
      workspaceId,
      name: "Recency fallback",
    });
    const { project: second } = await createProjectFixture({
      workspaceId,
      name: "Recency fallback second",
    });

    const rows: Array<{
      action: string;
      entityType?: string;
      entityId?: string;
      after: JsonValue | null;
      createdAt: Date;
    }> = [
      {
        action: "work_item.updated",
        entityType: "work_item",
        entityId: `work-item-${randomUUID()}`,
        after: { changedFields: ["title"] },
        createdAt: new Date("2026-02-01T00:00:00.000Z"),
      },
      {
        action: "project.membership_updated",
        after: { changedFields: ["name"] },
        createdAt: new Date("2026-02-02T00:00:00.000Z"),
      },
      {
        action: "project.reordered",
        after: { changedFields: ["position"] },
        createdAt: new Date("2026-02-03T00:00:00.000Z"),
      },
      {
        action: "user_preference.updated",
        entityType: "user_preference",
        entityId: member.user.id,
        after: { changedFields: ["projectList"] },
        createdAt: new Date("2026-02-04T00:00:00.000Z"),
      },
      {
        action: "project.general_settings_updated",
        after: { changedFields: ["position"] },
        createdAt: new Date("2026-02-05T00:00:00.000Z"),
      },
      {
        action: "project.summary_updated",
        after: {},
        createdAt: new Date("2026-02-06T00:00:00.000Z"),
      },
      {
        action: "project.general_settings_updated",
        after: null,
        createdAt: new Date("2026-02-07T00:00:00.000Z"),
      },
    ];
    for (const row of rows) {
      await appendAuditFixture({
        workspaceId,
        projectId: project.id,
        actorId: member.user.id,
        ...row,
      });
    }

    mockAuthenticatedSession(member.user);
    const { app } = createApp();
    const reorder = await app.request(
      `/api/project/reorder?workspaceId=${workspaceId}`,
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          projects: [
            { id: second.id, position: 0 },
            { id: project.id, position: 1 },
          ],
        }),
      },
    );
    expect(reorder.status, await reorder.clone().text()).toBe(200);

    const payload = await listProjectPayload(app, workspaceId);
    const entry = payload.find((row) => row.id === project.id);
    expect(entry).toBeDefined();
    expect(entry?.lastProjectEditAt).toBe(String(entry?.createdAt));
  });

  it("uses the newest qualifying visible general-settings or summary edit for each project", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const workspaceId = member.workspace.id;
    const { project: general } = await createProjectFixture({
      workspaceId,
      name: "General recency",
      slug: "general-recency",
    });
    const { project: summary } = await createProjectFixture({
      workspaceId,
      name: "Summary recency",
      slug: "summary-recency",
    });
    const { project: fallback } = await createProjectFixture({
      workspaceId,
      name: "Fallback recency",
      slug: "fallback-recency",
    });
    const foreignOwner = await createWorkspaceMember({ role: "admin" });

    const generalEditAt = new Date("2026-03-02T03:04:05.000Z");
    const summaryEditAt = new Date("2026-03-04T05:06:07.000Z");
    await appendAuditFixture({
      workspaceId,
      projectId: general.id,
      actorId: member.user.id,
      action: "project.general_settings_updated",
      after: { changedFields: ["name", "description", "kind", "status"] },
      createdAt: generalEditAt,
    });
    await appendAuditFixture({
      workspaceId,
      projectId: general.id,
      actorId: member.user.id,
      action: "project.general_settings_updated",
      after: { changedFields: ["position"] },
      createdAt: new Date("2026-03-06T00:00:00.000Z"),
    });
    await appendAuditFixture({
      workspaceId: foreignOwner.workspace.id,
      projectId: general.id,
      actorId: member.user.id,
      action: "project.general_settings_updated",
      after: { changedFields: ["name"] },
      createdAt: new Date("2026-03-07T00:00:00.000Z"),
    });
    await appendAuditFixture({
      workspaceId,
      projectId: summary.id,
      actorId: member.user.id,
      action: "project.summary_updated",
      after: { changedFields: ["statusNote"] },
      createdAt: summaryEditAt,
    });

    mockAuthenticatedSession(member.user);
    const { app } = createApp();
    const payload = await listProjectPayload(app, workspaceId);
    const byId = new Map(payload.map((row) => [row.id, row]));

    expect(new Date(byId.get(general.id)?.lastProjectEditAt ?? "")).toEqual(
      generalEditAt,
    );
    expect(new Date(byId.get(summary.id)?.lastProjectEditAt ?? "")).toEqual(
      summaryEditAt,
    );
    expect(byId.get(fallback.id)?.lastProjectEditAt).toBe(
      String(byId.get(fallback.id)?.createdAt),
    );
  });

  it("accepts every project-list-visible metadata field as a qualifying edit", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const workspaceId = member.workspace.id;
    const { project } = await createProjectFixture({
      workspaceId,
      name: "Visible field recency",
    });
    mockAuthenticatedSession(member.user);
    const { app } = createApp();
    const visibleFields = [
      "name",
      "icon",
      "slug",
      "description",
      "kind",
      "supportLevel",
      "serviceCalendarId",
      "defaultCommentVisibility",
      "managerId",
      "startDate",
      "endDate",
      "defaultAssigneeId",
      "status",
      "objective",
      "inScope",
      "outOfScope",
      "successCriteria",
      "statusNote",
    ] as const;

    for (const [index, field] of visibleFields.entries()) {
      const editedAt = new Date(Date.UTC(2026, 4, 1, 0, 0, 0) + index * 1_000);
      await appendAuditFixture({
        workspaceId,
        projectId: project.id,
        actorId: member.user.id,
        action: "project.general_settings_updated",
        after: { changedFields: [field] },
        createdAt: editedAt,
      });
      const payload = await listProjectPayload(app, workspaceId);
      const entry = payload.find((row) => row.id === project.id);
      expect(new Date(entry?.lastProjectEditAt ?? ""), field).toEqual(editedAt);
    }
  });

  it("does not include lastProjectEditAt in the single-project response", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const workspaceId = member.workspace.id;
    const { project } = await createProjectFixture({ workspaceId });
    await appendAuditFixture({
      workspaceId,
      projectId: project.id,
      actorId: member.user.id,
      action: "project.general_settings_updated",
      after: { changedFields: ["name"] },
      createdAt: new Date("2026-04-01T00:00:00.000Z"),
    });

    mockAuthenticatedSession(member.user);
    const { app } = createApp();
    const response = await app.request(`/api/project/${project.id}`);
    expect(response.status, await response.clone().text()).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).not.toHaveProperty("lastProjectEditAt");
  });
});
