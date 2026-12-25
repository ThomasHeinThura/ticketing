import { and, eq, ne } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { seedProjectStates } from "../../apps/api/src/utils/seed-project-states";
import { seedWorkspaceDefaults } from "../../apps/api/src/utils/seed-workspace-defaults";
import { createWorkItem } from "../../apps/api/src/work-item/controllers/create-work-item";
import { getWorkspaceTimeline } from "../../apps/api/src/work-item/timeline.repository";
import { mockAnonymousSession, mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
  grantProjectRole,
  requireRow,
} from "./helpers/fixtures";
import { setFeature } from "./helpers/p5-reports";
import {
  createItem,
  makeApiKey,
  setupWorld,
  TITLE,
} from "./helpers/reach-world";

beforeEach(resetTestDatabase);

async function createTimelineItem(input: {
  projectId: string;
  workspaceId: string;
  typeId: string;
  title: string;
  actorId: string;
  startDate: Date | null;
  dueDate: Date | null;
}) {
  const item = await createWorkItem({
    projectId: input.projectId,
    workspaceId: input.workspaceId,
    typeId: input.typeId,
    title: input.title,
    actorId: input.actorId,
    actorType: "person",
  });
  await db
    .update(schema.workItemTable)
    .set({ startDate: input.startDate, dueDate: input.dueDate })
    .where(eq(schema.workItemTable.id, item.id));
  return item;
}

describe("workspace timeline bounded read", () => {
  it.each([
    [
      "Asia/Tokyo",
      "2025-12-31T15:30:00Z",
      "2026-01-31T14:30:00Z",
      "2025-12-31T14:30:00Z",
      "2026-01-31T15:30:00Z",
    ],
    [
      "America/Los_Angeles",
      "2026-01-01T08:30:00Z",
      "2026-02-01T07:30:00Z",
      "2026-01-01T07:30:00Z",
      "2026-02-01T08:30:00Z",
    ],
  ])(
    "uses %s calendar days for timed and date-only due dates",
    async (timeZone, first, last, before, after) => {
      const actor = await createWorkspaceMember({ role: "member" });
      await seedWorkspaceDefaults(actor.workspace.id);
      const { project } = await createProjectFixture({
        workspaceId: actor.workspace.id,
      });
      await grantProjectRole(actor.user.id, project.id, [
        "project:read",
        "work_item:read",
      ]);
      await seedProjectStates(project.id, actor.workspace.id);
      const type = requireRow(
        await db
          .select()
          .from(schema.workItemTypeTable)
          .where(
            and(
              eq(schema.workItemTypeTable.workspaceId, actor.workspace.id),
              eq(schema.workItemTypeTable.key, "task"),
            ),
          ),
        "work item type",
      );
      await db
        .insert(schema.instanceSettingTable)
        .values({ id: "singleton", timezone: timeZone })
        .onConflictDoUpdate({
          target: schema.instanceSettingTable.id,
          set: { timezone: timeZone },
        });
      const items = [];
      for (const [index, due] of [
        first,
        last,
        before,
        after,
        "2026-01-01T00:00:00Z",
        "2026-01-31T00:00:00Z",
      ].entries()) {
        items.push(
          await createTimelineItem({
            projectId: project.id,
            workspaceId: actor.workspace.id,
            typeId: type.id,
            title: `Zone item ${index}`,
            actorId: actor.user.id,
            startDate: null,
            dueDate: new Date(due),
          }),
        );
      }
      const query = {
        userId: actor.user.id,
        workspaceId: actor.workspace.id,
        reachableProjectIds: [project.id],
        from: "2026-01-01",
        to: "2026-01-31",
        limit: 50,
        includeUndated: false,
      };
      const result = await getWorkspaceTimeline(query);
      expect(result.items.map((item) => item.id).sort()).toEqual(
        items
          .filter((_, index) => [0, 1, 4, 5].includes(index))
          .map((item) => item.id)
          .sort(),
      );
      expect(result.outsideRangeCount).toBe(2);
      const page = await getWorkspaceTimeline({ ...query, limit: 1 });
      expect(page.nextCursor).toBeTruthy();
      await db
        .update(schema.instanceSettingTable)
        .set({ timezone: "UTC" })
        .where(eq(schema.instanceSettingTable.id, "singleton"));
      await expect(
        getWorkspaceTimeline({
          ...query,
          limit: 1,
          cursor: page.nextCursor ?? undefined,
        }),
      ).rejects.toMatchObject({ status: 400 });
    },
  );

  it("keeps an item whose local due day is before its start day at both window edges", async () => {
    const actor = await createWorkspaceMember({ role: "member" });
    await seedWorkspaceDefaults(actor.workspace.id);
    const { project } = await createProjectFixture({
      workspaceId: actor.workspace.id,
    });
    await grantProjectRole(actor.user.id, project.id, [
      "project:read",
      "work_item:read",
    ]);
    await seedProjectStates(project.id, actor.workspace.id);
    const type = requireRow(
      await db
        .select()
        .from(schema.workItemTypeTable)
        .where(
          and(
            eq(schema.workItemTypeTable.workspaceId, actor.workspace.id),
            eq(schema.workItemTypeTable.key, "task"),
          ),
        ),
      "work item type",
    );
    await db
      .insert(schema.instanceSettingTable)
      .values({ id: "singleton", timezone: "America/Los_Angeles" })
      .onConflictDoUpdate({
        target: schema.instanceSettingTable.id,
        set: { timezone: "America/Los_Angeles" },
      });
    const item = await createTimelineItem({
      projectId: project.id,
      workspaceId: actor.workspace.id,
      typeId: type.id,
      title: "Inverted boundary",
      actorId: actor.user.id,
      startDate: new Date("2026-01-02T00:00:00Z"),
      dueDate: new Date("2026-01-02T03:00:00Z"),
    });
    for (const [from, to] of [
      ["2026-01-02", "2026-01-31"],
      ["2025-12-01", "2026-01-01"],
    ] as const) {
      const result = await getWorkspaceTimeline({
        userId: actor.user.id,
        workspaceId: actor.workspace.id,
        reachableProjectIds: [project.id],
        from,
        to,
        limit: 50,
        includeUndated: false,
      });
      expect(result.items.map((row) => row.id)).toEqual([item.id]);
      expect(result.outsideRangeCount).toBe(0);
    }
  });

  it("rechecks workspace reach, skips archived rows, and binds cursors to the query", async () => {
    const actor = await createWorkspaceMember({ role: "member" });
    await seedWorkspaceDefaults(actor.workspace.id);
    const { project } = await createProjectFixture({
      workspaceId: actor.workspace.id,
    });
    await grantProjectRole(actor.user.id, project.id, [
      "project:read",
      "work_item:read",
    ]);
    await seedProjectStates(project.id, actor.workspace.id);
    const type = requireRow(
      await db
        .select()
        .from(schema.workItemTypeTable)
        .where(
          and(
            eq(schema.workItemTypeTable.workspaceId, actor.workspace.id),
            eq(schema.workItemTypeTable.key, "task"),
          ),
        ),
      "work item type",
    );
    const first = await createTimelineItem({
      projectId: project.id,
      workspaceId: actor.workspace.id,
      typeId: type.id,
      title: "Timeline first",
      actorId: actor.user.id,
      startDate: new Date("2026-01-01T00:00:00Z"),
      dueDate: new Date("2026-01-03T00:00:00Z"),
    });
    const second = await createTimelineItem({
      projectId: project.id,
      workspaceId: actor.workspace.id,
      typeId: type.id,
      title: "Timeline second",
      actorId: actor.user.id,
      startDate: new Date("2026-01-04T00:00:00Z"),
      dueDate: new Date("2026-01-05T00:00:00Z"),
    });
    const third = await createTimelineItem({
      projectId: project.id,
      workspaceId: actor.workspace.id,
      typeId: type.id,
      title: "Timeline third",
      actorId: actor.user.id,
      startDate: new Date("2026-01-06T00:00:00Z"),
      dueDate: new Date("2026-01-07T00:00:00Z"),
    });
    const futureStart = await createTimelineItem({
      projectId: project.id,
      workspaceId: actor.workspace.id,
      typeId: type.id,
      title: "Timeline future start",
      actorId: actor.user.id,
      startDate: new Date("2026-02-01T00:00:00Z"),
      dueDate: null,
    });
    const pastDue = await createTimelineItem({
      projectId: project.id,
      workspaceId: actor.workspace.id,
      typeId: type.id,
      title: "Timeline past due",
      actorId: actor.user.id,
      startDate: null,
      dueDate: new Date("2025-12-31T00:00:00Z"),
    });
    const spanning = await createTimelineItem({
      projectId: project.id,
      workspaceId: actor.workspace.id,
      typeId: type.id,
      title: "Timeline spanning",
      actorId: actor.user.id,
      startDate: new Date("2025-12-31T00:00:00Z"),
      dueDate: new Date("2026-02-01T00:00:00Z"),
    });
    const deleted = await createTimelineItem({
      projectId: project.id,
      workspaceId: actor.workspace.id,
      typeId: type.id,
      title: "Timeline deleted",
      actorId: actor.user.id,
      startDate: new Date("2026-01-08T00:00:00Z"),
      dueDate: new Date("2026-01-09T00:00:00Z"),
    });
    await db
      .update(schema.workItemTable)
      .set({ archivedAt: new Date() })
      .where(eq(schema.workItemTable.id, second.id));
    await db
      .update(schema.workItemTable)
      .set({ deletedAt: new Date() })
      .where(eq(schema.workItemTable.id, deleted.id));
    const page1 = await getWorkspaceTimeline({
      userId: actor.user.id,
      workspaceId: actor.workspace.id,
      reachableProjectIds: [project.id],
      from: "2026-01-01",
      to: "2026-01-31",
      limit: 1,
      includeUndated: false,
    });
    expect(page1.items.map((item) => item.id)).toEqual([spanning.id]);
    expect(page1.nextCursor).toBeTruthy();
    const page2 = await getWorkspaceTimeline({
      userId: actor.user.id,
      workspaceId: actor.workspace.id,
      reachableProjectIds: [project.id],
      from: "2026-01-01",
      to: "2026-01-31",
      limit: 1,
      cursor: page1.nextCursor ?? undefined,
      includeUndated: false,
    });
    expect(page2.items.map((item) => item.id)).toEqual([first.id]);
    expect(page2.nextCursor).toBeTruthy();
    const page3 = await getWorkspaceTimeline({
      userId: actor.user.id,
      workspaceId: actor.workspace.id,
      reachableProjectIds: [project.id],
      from: "2026-01-01",
      to: "2026-01-31",
      limit: 1,
      cursor: page2.nextCursor ?? undefined,
      includeUndated: false,
    });
    expect(page3.items.map((item) => item.id)).toEqual([third.id]);
    expect(page3.nextCursor).toBeNull();
    const overlap = await getWorkspaceTimeline({
      userId: actor.user.id,
      workspaceId: actor.workspace.id,
      reachableProjectIds: [project.id],
      from: "2026-01-01",
      to: "2026-01-31",
      limit: 20,
      includeUndated: false,
    });
    expect(overlap.items.map((item) => item.id)).toContain(spanning.id);
    expect(overlap.items.map((item) => item.id)).not.toContain(futureStart.id);
    expect(overlap.items.map((item) => item.id)).not.toContain(pastDue.id);
    expect(overlap.outsideRangeCount).toBe(2);
    const finalDayAfternoon = await createTimelineItem({
      projectId: project.id,
      workspaceId: actor.workspace.id,
      typeId: type.id,
      title: "Timeline final day afternoon",
      actorId: actor.user.id,
      startDate: new Date("2026-12-31T12:00:00Z"),
      dueDate: null,
    });
    const yearRange = await getWorkspaceTimeline({
      userId: actor.user.id,
      workspaceId: actor.workspace.id,
      reachableProjectIds: [project.id],
      from: "2026-01-01",
      to: "2026-12-31",
      limit: 20,
      includeUndated: false,
    });
    expect(yearRange.items.map((item) => item.id)).toContain(
      finalDayAfternoon.id,
    );
    expect(yearRange.outsideRangeCount).toBe(1);
    await expect(
      getWorkspaceTimeline({
        userId: actor.user.id,
        workspaceId: actor.workspace.id,
        reachableProjectIds: [project.id],
        from: "2024-01-01",
        to: "2027-01-02",
        limit: 1,
        includeUndated: false,
      }),
    ).rejects.toMatchObject({ status: 400 });
  });

  it("paginates through dated and undated rows without dropping or repeating items", async () => {
    const actor = await createWorkspaceMember({ role: "member" });
    await seedWorkspaceDefaults(actor.workspace.id);
    const { project } = await createProjectFixture({
      workspaceId: actor.workspace.id,
    });
    await grantProjectRole(actor.user.id, project.id, [
      "project:read",
      "work_item:read",
    ]);
    await seedProjectStates(project.id, actor.workspace.id);
    const type = requireRow(
      await db
        .select()
        .from(schema.workItemTypeTable)
        .where(
          and(
            eq(schema.workItemTypeTable.workspaceId, actor.workspace.id),
            eq(schema.workItemTypeTable.key, "task"),
          ),
        ),
      "work item type",
    );
    const ids: string[] = [];
    for (const [title, startDate, dueDate] of [
      [
        "dated-a",
        new Date("2026-01-01T00:00:00Z"),
        new Date("2026-01-01T00:00:00Z"),
      ],
      [
        "dated-b",
        new Date("2026-01-02T00:00:00Z"),
        new Date("2026-01-02T00:00:00Z"),
      ],
      ["undated-a", null, null],
      ["undated-b", null, null],
    ] as const) {
      const item = await createTimelineItem({
        projectId: project.id,
        workspaceId: actor.workspace.id,
        typeId: type.id,
        title,
        actorId: actor.user.id,
        startDate,
        dueDate,
      });
      ids.push(item.id);
    }
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await getWorkspaceTimeline({
        userId: actor.user.id,
        workspaceId: actor.workspace.id,
        reachableProjectIds: [project.id],
        from: "2026-01-01",
        to: "2026-01-31",
        limit: 1,
        cursor,
        includeUndated: true,
      });
      seen.push(...page.items.map((item) => item.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(new Set(seen)).toEqual(new Set(ids));
    expect(seen).toHaveLength(ids.length);
  });

  it("excludes items in archived states and templates from both rows and counts", async () => {
    const actor = await createWorkspaceMember({ role: "member" });
    await seedWorkspaceDefaults(actor.workspace.id);
    const { project } = await createProjectFixture({
      workspaceId: actor.workspace.id,
    });
    await grantProjectRole(actor.user.id, project.id, [
      "project:read",
      "work_item:read",
    ]);
    await seedProjectStates(project.id, actor.workspace.id);
    const type = requireRow(
      await db
        .select()
        .from(schema.workItemTypeTable)
        .where(
          and(
            eq(schema.workItemTypeTable.workspaceId, actor.workspace.id),
            eq(schema.workItemTypeTable.key, "task"),
          ),
        ),
      "work item type",
    );
    const hidden = await createTimelineItem({
      projectId: project.id,
      workspaceId: actor.workspace.id,
      typeId: type.id,
      title: "Archived state item",
      actorId: actor.user.id,
      startDate: new Date("2027-01-01T00:00:00Z"),
      dueDate: null,
    });
    const visible = await createTimelineItem({
      projectId: project.id,
      workspaceId: actor.workspace.id,
      typeId: type.id,
      title: "Visible state item",
      actorId: actor.user.id,
      startDate: new Date("2026-01-10T00:00:00Z"),
      dueDate: null,
    });
    const otherState = requireRow(
      await db
        .select()
        .from(schema.stateTable)
        .where(
          and(
            eq(schema.stateTable.projectId, project.id),
            ne(schema.stateTable.id, hidden.stateId),
          ),
        )
        .limit(1),
      "alternate state",
    );
    await db
      .update(schema.workItemTable)
      .set({ stateId: otherState.id })
      .where(eq(schema.workItemTable.id, visible.id));
    const state = requireRow(
      await db
        .select()
        .from(schema.stateTable)
        .where(eq(schema.stateTable.id, hidden.stateId)),
      "item state",
    );
    await db
      .update(schema.stateTable)
      .set({ archivedAt: new Date() })
      .where(eq(schema.stateTable.id, state.id));
    await db
      .update(schema.stateTemplateTable)
      .set({ archivedAt: new Date() })
      .where(eq(schema.stateTemplateTable.id, state.stateTemplateId));
    const result = await getWorkspaceTimeline({
      userId: actor.user.id,
      workspaceId: actor.workspace.id,
      reachableProjectIds: [project.id],
      from: "2026-01-01",
      to: "2026-01-31",
      limit: 20,
      includeUndated: true,
    });
    expect(result.items.map((item) => item.id)).toEqual([visible.id]);
    expect(result.items.map((item) => item.id)).not.toContain(hidden.id);
    expect(result.outsideRangeCount).toBe(0);
  });

  it("names the project on milestones and hides unreachable projects' milestones", async () => {
    const actor = await createWorkspaceMember({ role: "member" });
    await seedWorkspaceDefaults(actor.workspace.id);
    const { project } = await createProjectFixture({
      workspaceId: actor.workspace.id,
    });
    const { project: hidden } = await createProjectFixture({
      workspaceId: actor.workspace.id,
    });
    await grantProjectRole(actor.user.id, project.id, [
      "project:read",
      "work_item:read",
    ]);
    await db.insert(schema.milestoneTable).values(
      [project, hidden].map(({ id }) => ({
        projectId: id,
        name: "Launch",
        date: new Date("2026-01-31T00:00:00Z"),
      })),
    );
    const result = await getWorkspaceTimeline({
      userId: actor.user.id,
      workspaceId: actor.workspace.id,
      reachableProjectIds: [project.id],
      from: "2026-01-01",
      to: "2026-01-31",
      limit: 20,
      includeUndated: false,
    });
    expect(result.items).toEqual([]);
    expect(result.milestones).toMatchObject([
      {
        projectId: project.id,
        projectKey: project.slug,
        projectName: project.name,
        name: "Launch",
      },
    ]);
  });

  it("caps milestones and work items together and continues the work items", async () => {
    const actor = await createWorkspaceMember({ role: "member" });
    await seedWorkspaceDefaults(actor.workspace.id);
    const { project } = await createProjectFixture({
      workspaceId: actor.workspace.id,
    });
    await grantProjectRole(actor.user.id, project.id, [
      "project:read",
      "work_item:read",
    ]);
    await db.insert(schema.milestoneTable).values(
      Array.from({ length: 5 }, (_, index) => ({
        projectId: project.id,
        name: `Milestone ${index}`,
        date: new Date("2026-01-15T00:00:00Z"),
      })),
    );
    await seedProjectStates(project.id, actor.workspace.id);
    const type = requireRow(
      await db
        .select()
        .from(schema.workItemTypeTable)
        .where(
          and(
            eq(schema.workItemTypeTable.workspaceId, actor.workspace.id),
            eq(schema.workItemTypeTable.key, "task"),
          ),
        ),
      "work item type",
    );
    for (let index = 0; index < 5; index += 1)
      await createTimelineItem({
        projectId: project.id,
        workspaceId: actor.workspace.id,
        typeId: type.id,
        title: `Item ${index}`,
        actorId: actor.user.id,
        startDate: null,
        dueDate: new Date("2026-01-10T00:00:00Z"),
      });
    const page = (cursor?: string) =>
      getWorkspaceTimeline({
        userId: actor.user.id,
        workspaceId: actor.workspace.id,
        reachableProjectIds: [project.id],
        from: "2026-01-01",
        to: "2026-01-31",
        limit: 4,
        cursor,
        includeUndated: false,
      });
    const first = await page();
    expect(first.milestones).toHaveLength(2);
    expect(first.milestonesTruncated).toBe(true);
    expect(first.items).toHaveLength(2);
    const second = await page(first.nextCursor ?? undefined);
    expect(second.milestones).toEqual([]);
    expect(second.items).toHaveLength(3);
    expect(second.nextCursor).toBeNull();
    expect(
      new Set([...first.items, ...second.items].map((item) => item.id)).size,
    ).toBe(5);
  });

  it("enforces the feature switch, key scope and project reach over HTTP", async () => {
    const world = await setupWorld();
    const { app } = createApp();
    await createItem(app, world, TITLE);
    await db
      .update(schema.workItemTable)
      .set({ dueDate: new Date("2026-01-10T00:00:00Z") });
    await db.insert(schema.milestoneTable).values({
      projectId: world.project.id,
      name: "Private go-live",
      date: new Date("2026-01-15T00:00:00Z"),
    });
    const get = (headers: Record<string, string> = {}) =>
      app.request(
        `/api/workspaces/${world.workspaceId}/timeline?from=2026-01-01&to=2026-01-31`,
        { headers },
      );

    mockAuthenticatedSession(world.projectMember.user);
    await setFeature(world.workspaceId, "feature.timeline", false);
    expect((await get()).status).toBe(404);
    mockAnonymousSession();
    const narrowKey = await makeApiKey(world.projectMember.user.id, {
      work_item: ["read"],
    });
    expect((await get({ "x-api-key": narrowKey })).status).toBe(403);
    mockAuthenticatedSession(world.projectMember.user);

    await setFeature(world.workspaceId, "feature.timeline", true);
    const member = await get();
    expect(member.status).toBe(200);
    expect(await member.json()).toMatchObject({
      items: [{ title: TITLE }],
      milestones: [{ name: "Private go-live" }],
    });

    mockAuthenticatedSession(world.outsiderLead.user);
    const outsider = await get();
    expect(outsider.status).toBe(200);
    expect(await outsider.json()).toMatchObject({
      items: [],
      milestones: [],
      outsideRangeCount: 0,
      undatedCount: 0,
    });

    mockAnonymousSession();
    for (const [permissions, status] of [
      [{ work_item: ["read"] }, 403],
      [{ project: ["read"] }, 403],
      [null, 403],
      [{ work_item: ["read"], project: ["read"] }, 200],
    ] as const) {
      const key = await makeApiKey(
        world.projectMember.user.id,
        permissions as Record<string, string[]> | null,
      );
      const response = await get({ "x-api-key": key });
      const text = await response.text();
      expect(response.status, text).toBe(status);
      if (status === 403) expect(text).not.toContain("Private go-live");
    }
  });

  it("returns no foreign workspace rows or counts and rejects a tampered cursor", async () => {
    const actor = await createWorkspaceMember({ role: "member" });
    const foreign = await createWorkspaceMember({ role: "member" });
    const denied = await getWorkspaceTimeline({
      userId: actor.user.id,
      workspaceId: foreign.workspace.id,
      reachableProjectIds: [],
      from: "2026-01-01",
      to: "2026-12-31",
      limit: 1,
      includeUndated: true,
    });
    expect(denied).toMatchObject({
      items: [],
      milestones: [],
      outsideRangeCount: 0,
      undatedCount: 0,
    });
    await expect(
      getWorkspaceTimeline({
        userId: actor.user.id,
        workspaceId: actor.workspace.id,
        reachableProjectIds: [],
        from: "2026-01-01",
        to: "2026-12-31",
        limit: 1,
        cursor: "tampered",
        includeUndated: false,
      }),
    ).rejects.toMatchObject({ status: 400 });
  });
});
