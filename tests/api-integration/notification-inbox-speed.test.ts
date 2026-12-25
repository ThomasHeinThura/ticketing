import { randomUUID } from "node:crypto";
import { formatSubmissionReference } from "@taskdesk/domain";
import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import getNotificationInbox from "../../apps/api/src/notification/controllers/get-notification-inbox";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
  grantProjectAccessForWorkspaceRole,
  requireRow,
} from "./helpers/fixtures";

/**
 * The inbox once took five seconds with real data while every small-fixture test passed. This is
 * the required check for that: a busy person's inbox, read the way the API route reads it. Measured when it
 * was written, on a laptop: under half a second now, and over a minute with the code that had the
 * defect. The limit leaves room for a slower CI machine. Thomas approves any change to the limit
 * or the data size.
 */
const INBOX_READ_LIMIT_MS = 3_000;
const PROJECTS = 40;
const ITEMS_PER_PROJECT = 25;
const NOTIFICATIONS = 300;

const KINDS = [
  { kind: "work_item.assigned", resourceType: "work_item" },
  { kind: "work_item.unassigned", resourceType: "work_item" },
  { kind: "work_item.transitioned", resourceType: "work_item" },
] as const;

async function busyInbox() {
  const { user, workspace } = await createWorkspaceMember({ role: "owner" });
  const type = requireRow(
    await db
      .insert(schema.workItemTypeTable)
      .values({
        workspaceId: workspace.id,
        key: `type-${randomUUID()}`,
        name: "Task",
        category: "delivery",
      })
      .returning(),
    "work item type",
  );
  const template = requireRow(
    await db
      .insert(schema.stateTemplateTable)
      .values({
        workspaceId: workspace.id,
        key: `state-${randomUUID()}`,
        name: "Open",
        group: "backlog",
      })
      .returning(),
    "state template",
  );
  const itemIds: string[] = [];
  for (let index = 0; index < PROJECTS; index += 1) {
    const { project } = await createProjectFixture({
      workspaceId: workspace.id,
      name: `Project ${index}`,
    });
    const state = requireRow(
      await db
        .insert(schema.stateTable)
        .values({
          projectId: project.id,
          stateTemplateId: template.id,
          isDefault: true,
        })
        .returning(),
      "state",
    );
    const items = await db
      .insert(schema.workItemTable)
      .values(
        Array.from({ length: ITEMS_PER_PROJECT }, (_, number) => ({
          workspaceId: workspace.id,
          projectId: project.id,
          typeId: type.id,
          stateId: state.id,
          number: number + 1,
          key: `SPD${index}-${number + 1}`,
          title: `Item ${number + 1}`,
        })),
      )
      .returning({ id: schema.workItemTable.id });
    itemIds.push(...items.map((item) => item.id));
  }
  await grantProjectAccessForWorkspaceRole(user.id, workspace.id, "owner");
  const person = requireRow(
    await db
      .select({ id: schema.personTable.id })
      .from(schema.personTable)
      .where(eq(schema.personTable.userId, user.id)),
    "person",
  );
  const requestType = requireRow(
    await db
      .insert(schema.requestTypeTable)
      .values({
        workspaceId: workspace.id,
        key: `inbox-speed-${randomUUID()}`,
        name: "Speed check request",
        group: "General",
        workItemTypeId: type.id,
        formSchema: { fields: [] },
        published: true,
        customerVisible: true,
      })
      .returning(),
    "request type",
  );
  const requestTypeVersion = requireRow(
    await db
      .insert(schema.requestTypeVersionTable)
      .values({
        workspaceId: workspace.id,
        requestTypeId: requestType.id,
        number: 1,
        formSchema: { fields: [] },
        workItemTypeId: type.id,
      })
      .returning(),
    "request type version",
  );
  const submission = requireRow(
    await db
      .insert(schema.submissionTable)
      .values({
        organisationId: workspace.organisationId,
        requesterId: person.id,
        requestTypeId: requestType.id,
        requestTypeVersionId: requestTypeVersion.id,
        formData: {},
        state: "accepted",
        submittedAt: new Date(),
        customerVisibility: "organisation",
      })
      .returning({
        id: schema.submissionTable.id,
        number: schema.submissionTable.number,
      }),
    "submission",
  );
  const expectedSubmissionRef = formatSubmissionReference(submission.number);
  await db.insert(schema.notificationTable).values([
    ...Array.from({ length: NOTIFICATIONS - 1 }, (_, index) => {
      const { kind, resourceType } = requireRow(
        [KINDS[index % KINDS.length]],
        "notification kind",
      );
      return {
        userId: user.id,
        personId: person.id,
        type: kind.replaceAll(".", "_"),
        kind,
        eventData: { kind },
        title: `Notification ${index}`,
        resourceType,
        // Spread over every project, as in a real inbox.
        resourceId: itemIds[(index * 7) % itemIds.length],
        isRead: false,
        createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)),
      };
    }),
    // Newest row on page 1 so submission-link enrichment is always exercised.
    {
      userId: user.id,
      personId: person.id,
      type: "submission_replied",
      kind: "submission.replied",
      eventData: { kind: "submission.replied" },
      title: "Customer replied",
      resourceType: "submission",
      resourceId: submission.id,
      isRead: false,
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, NOTIFICATIONS)),
    },
  ]);
  // The planner only makes its real choices, JIT included, once it knows the table sizes.
  await db.execute(sql`ANALYZE`);
  return { user, expectedSubmissionRef };
}

beforeEach(async () => resetTestDatabase());

describe("notification inbox speed", () => {
  it("reads a busy inbox within the limit", async () => {
    const { user, expectedSubmissionRef } = await busyInbox();
    const read = async () => {
      const startedAt = performance.now();
      const page = await getNotificationInbox({
        userId: user.id,
        credentialCanReadTask: true,
        filter: "all",
        limit: 25,
      });
      return { page, ms: performance.now() - startedAt };
    };
    // The first read opens the connection and fills caches.
    await read();
    const runs = [await read(), await read(), await read()];
    for (const { page } of runs) {
      expect(page.data).toHaveLength(25);
      expect(page.unreadCount).toBe(NOTIFICATIONS);
      expect(
        page.data.some(
          (item) =>
            item.resourceType === "submission" &&
            (item.eventData as { submissionRef?: string } | null)
              ?.submissionRef === expectedSubmissionRef,
        ),
      ).toBe(true);
    }
    // The middle of three, so one pause on a shared machine does not decide the result.
    const times = runs.map((run) => run.ms).sort((a, b) => a - b);
    expect(
      times[1],
      `inbox reads: ${times.map((ms) => ms.toFixed(0)).join(", ")} ms`,
    ).toBeLessThan(INBOX_READ_LIMIT_MS);
  });
});
