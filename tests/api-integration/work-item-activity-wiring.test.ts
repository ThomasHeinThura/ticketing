/**
 * Issue #23's third slice, `WI-6` (`docs/03-features/work-items.md`): "Every field
 * change writes an `activity` row with the old and new value." This wires
 * `apps/api/src/work-item/activity.ts` (PR #275) into the create and update write
 * paths (`create-work-item.ts`, `update-work-item.ts`) and asserts on the resulting
 * `activity` rows through real Postgres -- not mocks, except for the one forced-failure
 * test that mocks `recordWorkItemActivity` itself to prove the transaction rolls back.
 *
 * Field-name mapping, checked against CA-7 (`docs/03-features/comments-and-activity.md`)
 * directly, not assumed: `priority` -> `priority` (public, `updated`/`priority` is in
 * `PUBLIC_PAIRS`), `dueDate` -> `due_date` (public, `updated`/`due_date` is in
 * `PUBLIC_PAIRS`), `startDate` -> `start_date` (CA-7's four named public `updated`
 * fields are exactly `priority`, `due_date`, `title`, `description` -- `start_date` is
 * not one of them, so it resolves `internal` by CA-7's own fail-closed default).
 */
import { createHash, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import { subscribeToEvent } from "../../apps/api/src/events";
import { createApp } from "../../apps/api/src/index";
import * as activityModule from "../../apps/api/src/work-item/activity";
import { mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
  grantWorkItemProjectAccess,
} from "./helpers/fixtures";
import { ensureCreationWorkflow } from "./helpers/workflow";

type RecordedEvent = { type: string; data: unknown };
const recordedEvents: RecordedEvent[] = [];
let eventSubscribersInitialized = false;

/**
 * Subscribes to the REAL event bus (`subscribeToEvent`), exactly the way
 * `workspace-write-create-contract.test.ts` does -- rather than mocking
 * `publishEvent`, which would characterize the stand-in instead of the real thing.
 * Subscribed once for the whole file; `recordedEvents` is cleared per test.
 */
function initEventSubscribers() {
  if (eventSubscribersInitialized) return;
  eventSubscribersInitialized = true;
  subscribeToEvent("work_item.created", async (data) => {
    recordedEvents.push({ type: "work_item.created", data });
  });
  subscribeToEvent("work_item.updated", async (data) => {
    recordedEvents.push({ type: "work_item.updated", data });
  });
}

async function makeWorkItemType(workspaceId: string) {
  const now = new Date();
  const [type] = await db
    .insert(schema.workItemTypeTable)
    .values({
      workspaceId,
      key: `type-${randomUUID()}`,
      name: "Task",
      category: "delivery",
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  if (!type) throw new Error("makeWorkItemType: insert returned no row");
  return type;
}

async function makeDefaultState(workspaceId: string, projectId: string) {
  const now = new Date();
  const [stateTemplate] = await db
    .insert(schema.stateTemplateTable)
    .values({
      workspaceId,
      key: `state-${randomUUID()}`,
      name: "Backlog",
      group: "backlog",
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  if (!stateTemplate) {
    throw new Error("makeDefaultState: state_template insert returned no row");
  }

  const [state] = await db
    .insert(schema.stateTable)
    .values({
      projectId,
      stateTemplateId: stateTemplate.id,
      isDefault: true,
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  if (!state) throw new Error("makeDefaultState: state insert returned no row");
  return state;
}

async function setupProjectWithDefaultState(
  role: "member" | "admin" | "viewer" = "member",
) {
  const creator = await createWorkspaceMember({ role });
  const { project } = await createProjectFixture({
    workspaceId: creator.workspace.id,
  });
  await grantWorkItemProjectAccess(creator.user.id, project.id);
  const type = await makeWorkItemType(creator.workspace.id);
  const state = await makeDefaultState(creator.workspace.id, project.id);
  await ensureCreationWorkflow({
    workspaceId: creator.workspace.id,
    projectId: project.id,
    typeId: type.id,
  });
  return { creator, project, type, state };
}

function createWorkItemRequest(
  app: ReturnType<typeof createApp>["app"],
  projectId: string,
  body: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
) {
  return app.request(`/api/projects/${projectId}/work-items`, {
    method: "POST",
    headers: { "content-type": "application/json", ...extraHeaders },
    body: JSON.stringify(body),
  });
}

function updateWorkItemRequest(
  app: ReturnType<typeof createApp>["app"],
  key: string,
  body: Record<string, unknown>,
  ifMatch: string | number,
  extraHeaders: Record<string, string> = {},
) {
  return app.request(`/api/work-items/${key}`, {
    method: "PATCH",
    headers: {
      "content-type": "application/json",
      "if-match": `"${ifMatch}"`,
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
}

function hashApiKeyForTest(key: string): string {
  return createHash("sha256")
    .update(key)
    .digest()
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/**
 * Same idiom as `api-key-bearer.test.ts`: a real row in `apikey`, resolved by
 * `authenticate-api-request.ts`'s own `verifyApiKey` -- not a mock of authentication.
 */
async function createApiKeyFor(
  userId: string,
  permissions: Record<string, string[]>,
): Promise<string> {
  const rawKey = `taskdesk_test_${randomUUID()}`;
  const now = new Date();
  await db.insert(schema.apikeyTable).values({
    referenceId: userId,
    userId,
    key: hashApiKeyForTest(rawKey),
    name: "work-item activity wiring test key",
    start: rawKey.slice(0, 12),
    prefix: "taskdesk",
    permissions: JSON.stringify(permissions),
    createdAt: now,
    updatedAt: now,
  });
  return rawKey;
}

async function activityRowsFor(workItemId: string) {
  return db
    .select()
    .from(schema.activityTable)
    .where(eq(schema.activityTable.workItemId, workItemId))
    .orderBy(schema.activityTable.seq);
}

describe("API integration: work-item activity wiring (#23 third slice, WI-6)", () => {
  beforeEach(async () => {
    await resetTestDatabase();
    recordedEvents.length = 0;
    initEventSubscribers();
  });

  it("create writes exactly one `created` row with the correct actor and workspace", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();

    const response = await createWorkItemRequest(app, project.id, {
      typeId: type.id,
      title: "Wired create",
    });
    expect(response.status).toBe(200);
    const created = (await response.json()) as { id: string; key: string };

    const rows = await activityRowsFor(created.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.verb).toBe("created");
    expect(rows[0]?.field).toBeNull();
    expect(rows[0]?.actorId).toBe(creator.user.id);
    expect(rows[0]?.actorType).toBe("person");
    expect(rows[0]?.workspaceId).toBe(creator.workspace.id);
    expect(rows[0]?.visibility).toBe("public");
    // CA-7's own "CALLER OBLIGATION": a public row's payload must never carry internal
    // data such as assignee/requester -- only key/title here.
    expect(rows[0]?.payload).toEqual({
      key: created.key,
      title: "Wired create",
    });

    // `docs/01-architecture/events.md` ~51: `work_item.created`'s payload beyond
    // key + url is `typeId`, `stateId`, `requesterId`, `source`.
    const createdEvents = recordedEvents.filter(
      (event) => event.type === "work_item.created",
    );
    expect(createdEvents).toHaveLength(1);
    expect(createdEvents[0]?.data).toMatchObject({
      workItemId: created.id,
      key: created.key,
      workspaceId: creator.workspace.id,
      typeId: type.id,
      requesterId: null,
      source: "agent",
    });
  });

  it("CA-6: an update of two fields writes exactly two rows with the correct old/new values and visibility", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();

    const created = await createWorkItemRequest(app, project.id, {
      typeId: type.id,
      title: "Original title",
      priority: "low",
    });
    const createdBody = (await created.json()) as {
      id: string;
      key: string;
      version: number;
    };

    const response = await updateWorkItemRequest(
      app,
      createdBody.key,
      { priority: "high", dueDate: "2026-02-01T00:00:00.000Z" },
      createdBody.version,
    );
    expect(response.status).toBe(200);

    const rows = await activityRowsFor(createdBody.id);
    // One `created` row from the insert above, plus two `updated` rows from this PATCH.
    expect(rows).toHaveLength(3);
    const updates = rows.filter((row) => row.verb === "updated");
    expect(updates).toHaveLength(2);

    const priorityRow = updates.find((row) => row.field === "priority");
    expect(priorityRow).toBeDefined();
    expect(priorityRow?.oldValue).toBe("low");
    expect(priorityRow?.newValue).toBe("high");
    expect(priorityRow?.visibility).toBe("public");

    const dueDateRow = updates.find((row) => row.field === "due_date");
    expect(dueDateRow).toBeDefined();
    expect(dueDateRow?.oldValue).toBeNull();
    expect(new Date(dueDateRow?.newValue as string).toISOString()).toBe(
      "2026-02-01T00:00:00.000Z",
    );
    expect(dueDateRow?.visibility).toBe("public");

    // `docs/01-architecture/events.md` ~52: `work_item.updated`'s payload beyond
    // key + url is `changes: [{ field, from, to }]`. One `created` event from the
    // insert above, plus exactly one `updated` event from this PATCH (not one per
    // field -- one event per call, carrying every changed field).
    const createdEvents = recordedEvents.filter(
      (event) => event.type === "work_item.created",
    );
    expect(createdEvents).toHaveLength(1);
    const updatedEvents = recordedEvents.filter(
      (event) => event.type === "work_item.updated",
    );
    expect(updatedEvents).toHaveLength(1);
    const updatedData = updatedEvents[0]?.data as {
      workItemId: string;
      changes: Array<{ field: string; from: unknown; to: unknown }>;
    };
    expect(updatedData.workItemId).toBe(createdBody.id);
    expect(updatedData.changes).toHaveLength(2);
    const priorityChange = updatedData.changes.find(
      (c) => c.field === "priority",
    );
    expect(priorityChange).toEqual({
      field: "priority",
      from: "low",
      to: "high",
      visibility: "public",
    });
    const dueDateChange = updatedData.changes.find(
      (c) => c.field === "due_date",
    );
    expect(dueDateChange?.field).toBe("due_date");
  });

  it("a startDate change writes an internal row (start_date is not one of CA-7's public `updated` fields)", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();

    const created = await createWorkItemRequest(app, project.id, {
      typeId: type.id,
      title: "Start date item",
    });
    const createdBody = (await created.json()) as {
      id: string;
      key: string;
      version: number;
    };

    const response = await updateWorkItemRequest(
      app,
      createdBody.key,
      { startDate: "2026-01-01T00:00:00.000Z" },
      createdBody.version,
    );
    expect(response.status).toBe(200);

    const rows = await activityRowsFor(createdBody.id);
    const startDateRow = rows.find((row) => row.field === "start_date");
    expect(startDateRow).toBeDefined();
    expect(startDateRow?.verb).toBe("updated");
    expect(startDateRow?.visibility).toBe("internal");
  });

  it("an unchanged-value PATCH writes zero new rows", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();

    const created = await createWorkItemRequest(app, project.id, {
      typeId: type.id,
      title: "No-op patch",
      priority: "medium",
    });
    const createdBody = (await created.json()) as {
      id: string;
      key: string;
      version: number;
    };

    const beforeRows = await activityRowsFor(createdBody.id);
    expect(beforeRows).toHaveLength(1); // the `created` row only

    const response = await updateWorkItemRequest(
      app,
      createdBody.key,
      { priority: "medium" },
      createdBody.version,
    );
    expect(response.status).toBe(200);

    const afterRows = await activityRowsFor(createdBody.id);
    expect(afterRows).toHaveLength(1);

    // No field actually changed -- no `work_item.updated` event either.
    const updatedEvents = recordedEvents.filter(
      (event) => event.type === "work_item.updated",
    );
    expect(updatedEvents).toHaveLength(0);
  });

  it("a stale If-Match (409) writes zero rows and leaves the version unchanged", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();

    const created = await createWorkItemRequest(app, project.id, {
      typeId: type.id,
      title: "Stale If-Match",
    });
    const createdBody = (await created.json()) as {
      id: string;
      key: string;
      version: number;
    };

    const response = await updateWorkItemRequest(
      app,
      createdBody.key,
      { title: "Should not land" },
      createdBody.version + 1,
    );
    expect(response.status).toBe(409);

    const rows = await activityRowsFor(createdBody.id);
    expect(rows).toHaveLength(1); // the `created` row only

    const [row] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.id, createdBody.id));
    expect(row?.version).toBe(1);
    expect(row?.title).toBe("Stale If-Match");

    const updatedEvents = recordedEvents.filter(
      (event) => event.type === "work_item.updated",
    );
    expect(updatedEvents).toHaveLength(0);
  });

  it("a soft-deleted project (404) writes zero rows", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();

    const created = await createWorkItemRequest(app, project.id, {
      typeId: type.id,
      title: "Project will be deleted",
    });
    const createdBody = (await created.json()) as {
      id: string;
      key: string;
      version: number;
    };

    await db
      .update(schema.projectTable)
      .set({ deletedAt: new Date(), purgeAfter: new Date() })
      .where(eq(schema.projectTable.id, project.id));

    const response = await updateWorkItemRequest(
      app,
      createdBody.key,
      { title: "Should not land" },
      createdBody.version,
    );
    expect(response.status).toBe(404);

    const rows = await activityRowsFor(createdBody.id);
    expect(rows).toHaveLength(1); // the `created` row only

    const updatedEvents = recordedEvents.filter(
      (event) => event.type === "work_item.updated",
    );
    expect(updatedEvents).toHaveLength(0);
  });

  it("a forced failure of the activity insert rolls back the field update", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();

    const created = await createWorkItemRequest(app, project.id, {
      typeId: type.id,
      title: "Rollback probe",
      priority: "low",
    });
    const createdBody = (await created.json()) as {
      id: string;
      key: string;
      version: number;
    };

    const spy = vi
      .spyOn(activityModule, "recordWorkItemActivity")
      .mockRejectedValueOnce(new Error("forced activity-insert failure"));

    let caught: unknown;
    try {
      const response = await updateWorkItemRequest(
        app,
        createdBody.key,
        { priority: "high" },
        createdBody.version,
      );
      // If the route's own error handling swallows a 500 into a response instead of
      // throwing, still assert on the response rather than losing the signal.
      expect(response.status).toBeGreaterThanOrEqual(500);
    } catch (error) {
      caught = error;
    }
    spy.mockRestore();

    const [row] = await db
      .select()
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.id, createdBody.id));
    // The field update rolled back with the failed activity insert: version and
    // priority are both unchanged.
    expect(row?.version).toBe(1);
    expect(row?.priority).toBe("low");

    const rows = await activityRowsFor(createdBody.id);
    expect(rows).toHaveLength(1); // the original `created` row only -- nothing else committed
    void caught;

    // The transaction never committed, so `work_item.updated` (published only after
    // commit) was never reached either.
    const updatedEvents = recordedEvents.filter(
      (event) => event.type === "work_item.updated",
    );
    expect(updatedEvents).toHaveLength(0);
  });

  it("cross-workspace check: activity rows always carry the work item's own workspace_id", async () => {
    const {
      creator: creatorA,
      project: projectA,
      type: typeA,
    } = await setupProjectWithDefaultState();
    const {
      creator: creatorB,
      project: projectB,
      type: typeB,
    } = await setupProjectWithDefaultState();

    mockAuthenticatedSession(creatorA.user);
    const appA = createApp().app;
    const createdA = await createWorkItemRequest(appA, projectA.id, {
      typeId: typeA.id,
      title: "Workspace A item",
    });
    const bodyA = (await createdA.json()) as { id: string };

    mockAuthenticatedSession(creatorB.user);
    const appB = createApp().app;
    const createdB = await createWorkItemRequest(appB, projectB.id, {
      typeId: typeB.id,
      title: "Workspace B item",
    });
    const bodyB = (await createdB.json()) as { id: string };

    const rowsA = await activityRowsFor(bodyA.id);
    const rowsB = await activityRowsFor(bodyB.id);
    expect(
      rowsA.every((row) => row.workspaceId === creatorA.workspace.id),
    ).toBe(true);
    expect(
      rowsB.every((row) => row.workspaceId === creatorB.workspace.id),
    ).toBe(true);
    expect(creatorA.workspace.id).not.toBe(creatorB.workspace.id);

    // Directly confirm the composite (workspace_id, work_item_id) pairing the schema's
    // own FK enforces: no row for A's work item carries B's workspace_id or vice versa.
    const crossRows = await db
      .select()
      .from(schema.activityTable)
      .where(
        and(
          eq(schema.activityTable.workItemId, bodyA.id),
          eq(schema.activityTable.workspaceId, creatorB.workspace.id),
        ),
      );
    expect(crossRows).toHaveLength(0);
  });

  it("work_item.updated is published strictly AFTER the field update commits, not before", async () => {
    // Proves the after-commit ordering directly, not just by code inspection: the
    // event handler below re-reads the row through the shared `db` client (a
    // DIFFERENT logical read than the one inside the update's own transaction). If
    // the event were published from inside the transaction (before commit), this
    // read would still see the OLD title, since an uncommitted write in one
    // transaction is invisible to a plain read issued outside it.
    const { creator, project, type } = await setupProjectWithDefaultState();
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();

    const created = await createWorkItemRequest(app, project.id, {
      typeId: type.id,
      title: "Before commit",
    });
    const createdBody = (await created.json()) as {
      id: string;
      key: string;
      version: number;
    };

    let resolveSeen: (title: string | null) => void;
    const titleSeenAtEventTime = new Promise<string | null>((resolve) => {
      resolveSeen = resolve;
    });
    subscribeToEvent("work_item.updated", async () => {
      const [row] = await db
        .select({ title: schema.workItemTable.title })
        .from(schema.workItemTable)
        .where(eq(schema.workItemTable.id, createdBody.id));
      resolveSeen(row?.title ?? null);
    });

    const response = await updateWorkItemRequest(
      app,
      createdBody.key,
      { title: "After commit" },
      createdBody.version,
    );
    expect(response.status).toBe(200);

    // Awaits the handler's own async DB read rather than asserting immediately --
    // `publishEvent`'s `EVENTS.emit` does not wait for an async listener to finish,
    // so a synchronous assertion right after the request would race the handler's
    // query, not the thing this test is actually checking (that the row is COMMITTED
    // by the time the handler's read runs, not merely that the handler was invoked).
    await expect(titleSeenAtEventTime).resolves.toBe("After commit");
  });

  it("an API-key-authenticated create records actor_type api_key and the key owner's id, in both the activity row and the event", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    const rawKey = await createApiKeyFor(creator.user.id, {
      work_item: ["create"],
    });
    const { app } = createApp();

    const response = await createWorkItemRequest(
      app,
      project.id,
      { typeId: type.id, title: "Created via API key" },
      { Authorization: `Bearer ${rawKey}` },
    );
    expect(response.status).toBe(200);
    const created = (await response.json()) as { id: string; key: string };

    const rows = await activityRowsFor(created.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.actorType).toBe("api_key");
    // The actor id is the KEY'S OWNER, not the key's own id -- `data-model.md`'s
    // `audit_log` row keeps a SEPARATE `api_key_id` column alongside `actor_id`
    // precisely because `actor_id` is the underlying identity, not the credential.
    expect(rows[0]?.actorId).toBe(creator.user.id);

    const createdEvents = recordedEvents.filter(
      (event) => event.type === "work_item.created",
    );
    expect(createdEvents).toHaveLength(1);
    const eventData = createdEvents[0]?.data as {
      actorId: string;
      actorType: string;
    };
    expect(eventData.actorType).toBe("api_key");
    expect(eventData.actorId).toBe(creator.user.id);
  });

  it("an API-key-authenticated update records actor_type api_key and the key owner's id, in both the activity row and the event", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();

    const created = await createWorkItemRequest(app, project.id, {
      typeId: type.id,
      title: "Will be updated via API key",
      priority: "low",
    });
    const createdBody = (await created.json()) as {
      id: string;
      key: string;
      version: number;
    };

    const rawKey = await createApiKeyFor(creator.user.id, {
      work_item: ["update", "set_priority"],
    });
    const response = await updateWorkItemRequest(
      app,
      createdBody.key,
      { priority: "high" },
      createdBody.version,
      { Authorization: `Bearer ${rawKey}` },
    );
    expect(response.status).toBe(200);

    const rows = await activityRowsFor(createdBody.id);
    const updateRow = rows.find((row) => row.verb === "updated");
    expect(updateRow).toBeDefined();
    expect(updateRow?.actorType).toBe("api_key");
    expect(updateRow?.actorId).toBe(creator.user.id);

    const updatedEvents = recordedEvents.filter(
      (event) => event.type === "work_item.updated",
    );
    expect(updatedEvents).toHaveLength(1);
    const eventData = updatedEvents[0]?.data as {
      actorId: string;
      actorType: string;
    };
    expect(eventData.actorType).toBe("api_key");
    expect(eventData.actorId).toBe(creator.user.id);
  });

  it("visibility in work_item.updated's changes[]: a priority change is public, a startDate change is internal", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();

    const created = await createWorkItemRequest(app, project.id, {
      typeId: type.id,
      title: "Visibility check",
      priority: "low",
    });
    const createdBody = (await created.json()) as {
      id: string;
      key: string;
      version: number;
    };

    const response = await updateWorkItemRequest(
      app,
      createdBody.key,
      { priority: "high", startDate: "2026-01-01T00:00:00.000Z" },
      createdBody.version,
    );
    expect(response.status).toBe(200);

    const updatedEvents = recordedEvents.filter(
      (event) => event.type === "work_item.updated",
    );
    expect(updatedEvents).toHaveLength(1);
    const eventData = updatedEvents[0]?.data as {
      changes: Array<{ field: string; visibility: string }>;
    };
    const priorityChange = eventData.changes.find(
      (c) => c.field === "priority",
    );
    expect(priorityChange?.visibility).toBe("public");
    const startDateChange = eventData.changes.find(
      (c) => c.field === "start_date",
    );
    expect(startDateChange?.visibility).toBe("internal");
  });

  it("S1 (#298): a dueDate PATCH from null to the epoch instant writes an activity row and fires the event", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();

    const created = await createWorkItemRequest(app, project.id, {
      typeId: type.id,
      title: "Epoch dueDate, forward direction",
    });
    const createdBody = (await created.json()) as {
      id: string;
      key: string;
      version: number;
    };

    // No `dueDate` was set at create, so this work item's `due_date` column starts
    // `null` -- confirmed directly rather than assumed, since S1 is exactly about a
    // `null`-vs-epoch comparison silently resolving "unchanged".
    const [beforeRow] = await db
      .select({ dueDate: schema.workItemTable.dueDate })
      .from(schema.workItemTable)
      .where(eq(schema.workItemTable.id, createdBody.id));
    expect(beforeRow?.dueDate).toBeNull();

    const response = await updateWorkItemRequest(
      app,
      createdBody.key,
      { dueDate: "1970-01-01T00:00:00.000Z" },
      createdBody.version,
    );
    expect(response.status).toBe(200);

    const rows = await activityRowsFor(createdBody.id);
    // The `created` row, plus one `updated`/`due_date` row for this PATCH -- before
    // S1's fix, `valuesDiffer(null, epoch)` was `false` (both turn into `getTime() ===
    // 0`), so this PATCH silently wrote nothing beyond the `created` row.
    expect(rows).toHaveLength(2);
    const dueDateRow = rows.find((row) => row.field === "due_date");
    expect(dueDateRow).toBeDefined();
    expect(dueDateRow?.verb).toBe("updated");
    expect(dueDateRow?.oldValue).toBeNull();
    expect(new Date(dueDateRow?.newValue as string).toISOString()).toBe(
      "1970-01-01T00:00:00.000Z",
    );

    const updatedEvents = recordedEvents.filter(
      (event) => event.type === "work_item.updated",
    );
    expect(updatedEvents).toHaveLength(1);
    const updatedData = updatedEvents[0]?.data as {
      changes: Array<{ field: string; from: unknown; to: unknown }>;
    };
    const dueDateChange = updatedData.changes.find(
      (c) => c.field === "due_date",
    );
    expect(dueDateChange?.from).toBeNull();
  });

  it("S1 (#298): a dueDate PATCH from the epoch instant back to null writes an activity row and fires the event", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();

    // `createWorkItemBody` has no `dueDate` field at all (create only takes
    // `typeId`/`title`/`description`/`priority`), so the epoch value has to be set
    // via a first PATCH, then read back off the response to PATCH it to `null` next --
    // it cannot be seeded at creation time.
    const created = await createWorkItemRequest(app, project.id, {
      typeId: type.id,
      title: "Epoch dueDate, reverse direction",
    });
    const createdBody = (await created.json()) as {
      id: string;
      key: string;
      version: number;
    };

    const toEpoch = await updateWorkItemRequest(
      app,
      createdBody.key,
      { dueDate: "1970-01-01T00:00:00.000Z" },
      createdBody.version,
    );
    expect(toEpoch.status).toBe(200);
    const afterEpoch = (await toEpoch.json()) as { version: number };

    const response = await updateWorkItemRequest(
      app,
      createdBody.key,
      { dueDate: null },
      afterEpoch.version,
    );
    expect(response.status).toBe(200);

    const rows = await activityRowsFor(createdBody.id);
    // `created` row + the epoch PATCH's `due_date` row + this PATCH's `due_date` row.
    expect(rows).toHaveLength(3);
    const dueDateRows = rows.filter((row) => row.field === "due_date");
    expect(dueDateRows).toHaveLength(2);
    const nullingRow = dueDateRows[1];
    expect(nullingRow?.verb).toBe("updated");
    expect(new Date(nullingRow?.oldValue as string).toISOString()).toBe(
      "1970-01-01T00:00:00.000Z",
    );
    expect(nullingRow?.newValue).toBeNull();

    const updatedEvents = recordedEvents.filter(
      (event) => event.type === "work_item.updated",
    );
    expect(updatedEvents).toHaveLength(2);
    const updatedData = updatedEvents[1]?.data as {
      changes: Array<{ field: string; from: unknown; to: unknown }>;
    };
    const dueDateChange = updatedData.changes.find(
      (c) => c.field === "due_date",
    );
    expect(dueDateChange?.to).toBeNull();
  });

  it("S2 (#298): an API-key-authenticated create derives work_item.created's source as api from resolveActor", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    const rawKey = await createApiKeyFor(creator.user.id, {
      work_item: ["create"],
    });
    const { app } = createApp();

    const response = await createWorkItemRequest(
      app,
      project.id,
      { typeId: type.id, title: "Created via API key, source check" },
      { Authorization: `Bearer ${rawKey}` },
    );
    expect(response.status).toBe(200);

    const createdEvents = recordedEvents.filter(
      (event) => event.type === "work_item.created",
    );
    expect(createdEvents).toHaveLength(1);
    const eventData = createdEvents[0]?.data as {
      actorType: string;
      source: string;
    };
    expect(eventData.actorType).toBe("api_key");
    expect(eventData.source).toBe("api");
  });

  it("S2 (#298): a cookie-session (portal/staff) create still sends work_item.created's source as agent", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();

    const response = await createWorkItemRequest(app, project.id, {
      typeId: type.id,
      title: "Created via session, source check",
    });
    expect(response.status).toBe(200);

    const createdEvents = recordedEvents.filter(
      (event) => event.type === "work_item.created",
    );
    expect(createdEvents).toHaveLength(1);
    const eventData = createdEvents[0]?.data as {
      actorType: string;
      source: string;
    };
    expect(eventData.actorType).toBe("person");
    expect(eventData.source).toBe("agent");
  });

  it("work_item.created carries a top-level visibility of public", async () => {
    const { creator, project, type } = await setupProjectWithDefaultState();
    mockAuthenticatedSession(creator.user);
    const { app } = createApp();

    const response = await createWorkItemRequest(app, project.id, {
      typeId: type.id,
      title: "Top-level visibility",
    });
    expect(response.status).toBe(200);

    const createdEvents = recordedEvents.filter(
      (event) => event.type === "work_item.created",
    );
    expect(createdEvents).toHaveLength(1);
    const eventData = createdEvents[0]?.data as { visibility: string };
    expect(eventData.visibility).toBe("public");
  });
});
