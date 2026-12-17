/**
 * Webhook pipeline end to end against the database (`WH-3`, `WH-4`, `WH-6`, `WH-7`, `WH-8`,
 * `WH-14`): the parent consumer enqueues, the delivery worker signs and records, the owner's
 * reach is decided at send time, and a failing endpoint backs off, dies and auto-disables.
 *
 * The HTTP client is injected, so nothing leaves the process; the SSRF client and the signature
 * are covered by `tests/api/webhook/*` without a database.
 */
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { executeAction } from "../../apps/api/src/automation/actions-executor";
import type { EffectiveRole } from "../../apps/api/src/automation/effective-role";
import { loadWorkItemsByKey } from "../../apps/api/src/automation/facts";
import db, { schema } from "../../apps/api/src/database";
import {
  webhookDeliveryTable,
  webhookTable,
} from "../../apps/api/src/database/schema";
import { enqueueOutboxEvent } from "../../apps/api/src/events/outbox";
import { parseParentEnvelope } from "../../apps/api/src/events/outbox-consumer";
import { createApp } from "../../apps/api/src/index";
import { encryptSecret } from "../../apps/api/src/notification-preferences/secrets";
import { resolveIdentity } from "../../apps/api/src/permissions/resolve-identity";
import { ensureInternalOrganisation } from "../../apps/api/src/utils/seed-internal-organisation";
import {
  enqueueWebhookDeliveries,
  webhookParentConsumer,
} from "../../apps/api/src/webhook/consumer";
import {
  deliverWebhookNow,
  drainWebhookDeliveries,
  processNextWebhookDelivery,
  WEBHOOK_DRAIN_LIMIT,
} from "../../apps/api/src/webhook/delivery";
import { enqueueRedelivery } from "../../apps/api/src/webhook/repository";
import type { WebhookSendResult } from "../../apps/api/src/webhook/safe-http";
import { signWebhookBody } from "../../apps/api/src/webhook/signature";
import {
  executeSystemTransition,
  transitionWorkItem,
} from "../../apps/api/src/work-item/controllers/transition-work-item";
import { mockAuthenticatedSession } from "./helpers/auth";
import { csrfRequest } from "./helpers/csrf";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
  grantProjectRole,
  grantWorkItemProjectAccess,
  requireRow,
} from "./helpers/fixtures";

process.env.TASKDESK_ENCRYPTION_KEY ??= "e1".repeat(32);

const SECRET = "whsec_integration_secret_0000000";

type Sent = {
  url: string;
  headers: Record<string, string>;
  rawBody: string;
};

function sender(result: Partial<WebhookSendResult> = {}) {
  const sent: Sent[] = [];
  const send = async (input: Sent): Promise<WebhookSendResult> => {
    sent.push(input);
    return {
      statusCode: 200,
      durationMs: 12,
      responseBody: "ok",
      error: null,
      success: true,
      ...result,
    };
  };
  return {
    sent,
    deps: {
      send: send as never,
      now: () => new Date(),
    },
  };
}

async function personFor(userId: string) {
  return requireRow(
    await db
      .select()
      .from(schema.personTable)
      .where(eq(schema.personTable.userId, userId))
      .limit(1),
    "person",
  );
}

async function makeWebhook(
  workspaceId: string,
  ownerUserId: string,
  overrides: Partial<typeof webhookTable.$inferInsert> = {},
) {
  const owner = await personFor(ownerUserId);
  return requireRow(
    await db
      .insert(webhookTable)
      .values({
        workspaceId,
        name: "Ops hook",
        url: "https://hooks.example.com/in",
        secret: encryptSecret(SECRET) as string,
        events: ["work_item.created"],
        createdBy: owner.id,
        ...overrides,
      })
      .returning(),
    "webhook",
  );
}

async function emit(
  workspaceId: string,
  projectId: string,
  kind = "work_item.created",
) {
  const id = `evt_${randomUUID()}`;
  await db.transaction((tx) =>
    enqueueOutboxEvent(tx, {
      id,
      kind,
      occurredAt: new Date().toISOString(),
      actor: { type: "system", id: null, name: "System" },
      scope: { workspaceId, projectId },
      payload: { key: "TEST-1", url: "/agent/work-items/TEST-1" },
      causationId: null,
      depth: 0,
      originAutomationId: null,
    }),
  );
  const [row] = await db
    .select()
    .from(schema.outboxTable)
    .where(eq(schema.outboxTable.eventId, id));
  return {
    id,
    envelope: parseParentEnvelope(requireRow(row ? [row] : [], "outbox row")),
  };
}

async function emitWorkItemEvent(input: {
  workspaceId: string;
  projectId: string;
  workItem: { id: string; key: string };
  actor: {
    type: "api_key" | "automation" | "person" | "system";
    id: string | null;
    name: string;
  };
  kind?: string;
  payload?: Record<string, unknown>;
}) {
  const id = `evt_${randomUUID()}`;
  const kind = input.kind ?? "work_item.created";
  await db.transaction((tx) =>
    enqueueOutboxEvent(tx, {
      id,
      kind,
      occurredAt: new Date().toISOString(),
      actor: input.actor,
      scope: { workspaceId: input.workspaceId, projectId: input.projectId },
      payload: {
        workItemId: input.workItem.id,
        key: input.workItem.key,
        url: `/agent/work-items/${input.workItem.key}`,
        ...input.payload,
      },
      causationId: null,
      depth: 0,
      originAutomationId: null,
    }),
  );
  const [row] = await db
    .select()
    .from(schema.outboxTable)
    .where(eq(schema.outboxTable.eventId, id));
  return {
    id,
    envelope: parseParentEnvelope(
      requireRow(row ? [row] : [], "work item outbox row"),
    ),
  };
}

async function deliveries(webhookId: string) {
  return db
    .select()
    .from(webhookDeliveryTable)
    .where(eq(webhookDeliveryTable.webhookId, webhookId));
}

function storedCommentWebhookBody(input: {
  workItemKey: string;
  actorId: string;
  visibility?: "public" | "internal";
}) {
  const url = `https://ticketing.test/agent/work-items/${input.workItemKey}`;
  return {
    id: `evt_stored_${randomUUID()}`,
    event: "work_item.commented",
    occurredAt: "2026-10-23T10:00:00.000Z",
    instance: "https://ticketing.test",
    actor: { id: input.actorId, name: "Thomas Hein Thura" },
    data: {
      workItem: {
        key: input.workItemKey,
        title: "Stored title snapshot",
        url,
        priority: "medium",
        stateName: "Stored state snapshot",
        assigneeName: "Stored assignee snapshot",
      },
      details: {
        commentId: `comment_${randomUUID()}`,
        ...(input.visibility === undefined
          ? {}
          : { visibility: input.visibility }),
      },
      url,
    },
  };
}

async function insertStoredCommentDelivery(input: {
  webhookId: string;
  workspaceId: string;
  projectId: string | null;
  source: "event" | "automation";
  requestBody: unknown;
  state?: "pending" | "delivered";
}) {
  return requireRow(
    await db
      .insert(webhookDeliveryTable)
      .values({
        webhookId: input.webhookId,
        workspaceId: input.workspaceId,
        eventId: `evt_missing_${randomUUID()}`,
        eventKind: "work_item.commented",
        source: input.source,
        projectId: input.projectId,
        requestBody: input.requestBody,
        state: input.state ?? "pending",
        nextAttemptAt: sql`now() - interval '1 second'`,
      })
      .returning(),
    "stored comment delivery",
  );
}

async function makeDue(webhookId: string) {
  await db
    .update(webhookDeliveryTable)
    .set({ nextAttemptAt: sql`now() - interval '1 second'` })
    .where(eq(webhookDeliveryTable.webhookId, webhookId));
}

describe("webhook pipeline", () => {
  beforeEach(async () => {
    await resetTestDatabase();
  });

  it("does not fan an organisation-only identity event out to workspace webhooks", async () => {
    const { user, workspace } = await createWorkspaceMember();
    const webhook = await makeWebhook(workspace.id, user.id, {
      events: ["identity.provisioned"],
    });
    const id = `evt_${randomUUID()}`;
    await db.transaction((tx) =>
      enqueueOutboxEvent(tx, {
        id,
        kind: "identity.provisioned",
        occurredAt: new Date().toISOString(),
        actor: { type: "system", id: null, name: "TaskDesk SCIM" },
        scope: {},
        payload: {
          identityConnectionId: "customer-connection",
          personId: "customer-person",
          via: "scim",
          organisationId: "customer-organisation",
        },
        causationId: null,
        depth: 0,
        originAutomationId: null,
      }),
    );
    const [row] = await db
      .select()
      .from(schema.outboxTable)
      .where(eq(schema.outboxTable.eventId, id));
    const envelope = parseParentEnvelope(
      requireRow(row ? [row] : [], "identity outbox row"),
    );

    await db.transaction((tx) => enqueueWebhookDeliveries(tx, envelope));
    expect(await deliveries(webhook.id)).toEqual([]);
  });

  it("queues one delivery per active, subscribed webhook, and a replay adds none (WH-3, EV-2)", async () => {
    const { user, workspace } = await createWorkspaceMember();
    const { project } = await createProjectFixture({
      workspaceId: workspace.id,
    });
    const subscribed = await makeWebhook(workspace.id, user.id);
    const other = await makeWebhook(workspace.id, user.id, {
      events: ["work_item.deleted"],
    });
    const inactive = await makeWebhook(workspace.id, user.id, {
      active: false,
      disabledAt: new Date(),
      disabledReason: "manual",
    });
    const { envelope } = await emit(workspace.id, project.id);

    expect(webhookParentConsumer.handles("work_item.created")).toBe(true);
    expect(webhookParentConsumer.handles("pending_action.decided")).toBe(false);
    for (let replay = 0; replay < 2; replay++)
      await db.transaction((tx) => enqueueWebhookDeliveries(tx, envelope));

    expect(await deliveries(subscribed.id)).toHaveLength(1);
    expect(await deliveries(other.id)).toHaveLength(0);
    expect(await deliveries(inactive.id)).toHaveLength(0);
  });

  it("signs and records a delivery for an owner who can see the project (WH-1, WH-2, WH-14)", async () => {
    const { user, workspace } = await createWorkspaceMember();
    const { project } = await createProjectFixture({
      workspaceId: workspace.id,
    });
    await grantProjectRole(user.id, project.id, [
      "project:read",
      "work_item:read",
    ]);
    const webhook = await makeWebhook(workspace.id, user.id);
    const { id, envelope } = await emit(workspace.id, project.id);
    await db.transaction((tx) => enqueueWebhookDeliveries(tx, envelope));

    const { sent, deps } = sender();
    const result = await processNextWebhookDelivery(deps);
    expect(result.kind).toBe("delivered");
    expect(sent).toHaveLength(1);
    const call = sent[0] as Sent;
    expect(call.url).toBe(webhook.url);
    expect(call.headers["X-TaskDesk-Event"]).toBe("work_item.created");
    expect(call.headers["X-TaskDesk-Signature"]).toBe(
      signWebhookBody(SECRET, call.rawBody),
    );
    expect(JSON.parse(call.rawBody)).toMatchObject({
      id,
      event: "work_item.created",
      data: { workItem: { key: "TEST-1" } },
    });
    const [row] = await deliveries(webhook.id);
    expect(row).toMatchObject({
      state: "delivered",
      attempt: 1,
      statusCode: 200,
      error: null,
    });
    expect(call.headers["X-TaskDesk-Delivery"]).toBe(row?.id);
    // The recorded body is what was signed, so redelivery sends the same event (WH-8).
    expect(row?.requestBody).toMatchObject({ id });
  });

  it("skips, without sending, an event outside the owner's reach, and keeps the webhook active (WH-14)", async () => {
    const { user, workspace } = await createWorkspaceMember();
    const { project } = await createProjectFixture({
      workspaceId: workspace.id,
    });
    const webhook = await makeWebhook(workspace.id, user.id);
    const { envelope } = await emit(workspace.id, project.id);
    await db.transaction((tx) => enqueueWebhookDeliveries(tx, envelope));

    const { sent, deps } = sender();
    expect((await processNextWebhookDelivery(deps)).kind).toBe("skipped");
    expect(sent).toHaveLength(0);
    const [row] = await deliveries(webhook.id);
    expect(row).toMatchObject({
      state: "skipped_out_of_reach",
      requestBody: null,
      attempt: 0,
    });
    const [live] = await db
      .select()
      .from(webhookTable)
      .where(eq(webhookTable.id, webhook.id));
    expect(live?.active).toBe(true);
  });

  it("pauses a webhook whose owner left the workspace instead of delivering (WH-14)", async () => {
    const { user, workspace } = await createWorkspaceMember();
    const { project } = await createProjectFixture({
      workspaceId: workspace.id,
    });
    const webhook = await makeWebhook(workspace.id, user.id);
    const { envelope } = await emit(workspace.id, project.id);
    await db.transaction((tx) => enqueueWebhookDeliveries(tx, envelope));
    await db
      .delete(schema.workspaceUserTable)
      .where(
        and(
          eq(schema.workspaceUserTable.workspaceId, workspace.id),
          eq(schema.workspaceUserTable.userId, user.id),
        ),
      );

    const { sent, deps } = sender();
    expect((await processNextWebhookDelivery(deps)).kind).toBe("cancelled");
    expect(sent).toHaveLength(0);
    const [live] = await db
      .select()
      .from(webhookTable)
      .where(eq(webhookTable.id, webhook.id));
    expect(live).toMatchObject({
      active: false,
      disabledReason: "owner_left",
    });
    expect((await deliveries(webhook.id))[0]).toMatchObject({
      state: "cancelled",
      error: "owner_left",
    });
  });

  it("backs off 30 s after the first failure and is dead after the sixth attempt (WH-4, WH-5)", async () => {
    const { user, workspace } = await createWorkspaceMember();
    const { project } = await createProjectFixture({
      workspaceId: workspace.id,
    });
    await grantProjectRole(user.id, project.id, [
      "project:read",
      "work_item:read",
    ]);
    const webhook = await makeWebhook(workspace.id, user.id);
    const { envelope } = await emit(workspace.id, project.id);
    await db.transaction((tx) => enqueueWebhookDeliveries(tx, envelope));
    const { deps } = sender({
      statusCode: 500,
      success: false,
      error: "http_500",
    });

    const before = Date.now();
    expect((await processNextWebhookDelivery(deps)).kind).toBe("retry");
    const [first] = await deliveries(webhook.id);
    expect(first).toMatchObject({ state: "pending", attempt: 1 });
    expect(first?.nextAttemptAt.getTime()).toBeGreaterThanOrEqual(
      before + 29_000,
    );
    const [afterFirst] = await db
      .select()
      .from(webhookTable)
      .where(eq(webhookTable.id, webhook.id));
    expect(afterFirst?.failingSince).not.toBeNull();
    expect(afterFirst?.lastError).toBe("http_500");

    for (let attempt = 2; attempt <= 6; attempt++) {
      await makeDue(webhook.id);
      const outcome = await processNextWebhookDelivery(deps);
      expect(outcome.kind).toBe(attempt === 6 ? "dead" : "retry");
    }
    expect((await deliveries(webhook.id))[0]).toMatchObject({
      state: "dead",
      attempt: 6,
    });
  });

  it("auto-disables a webhook that has failed continuously for 24 hours and emits the event (WH-7)", async () => {
    const { user, workspace } = await createWorkspaceMember();
    const { project } = await createProjectFixture({
      workspaceId: workspace.id,
    });
    await grantProjectRole(user.id, project.id, [
      "project:read",
      "work_item:read",
    ]);
    const webhook = await makeWebhook(workspace.id, user.id, {
      failingSince: new Date(Date.now() - 25 * 3_600_000),
    });
    const { envelope } = await emit(workspace.id, project.id);
    await db.transaction((tx) => enqueueWebhookDeliveries(tx, envelope));

    const { deps } = sender({
      statusCode: 503,
      success: false,
      error: "http_503",
    });
    await processNextWebhookDelivery(deps);
    const [live] = await db
      .select()
      .from(webhookTable)
      .where(eq(webhookTable.id, webhook.id));
    expect(live).toMatchObject({
      active: false,
      disabledReason: "failing_24h",
    });
    const events = await db
      .select()
      .from(schema.outboxTable)
      .where(eq(schema.outboxTable.kind, "webhook.auto_disabled"));
    expect(events).toHaveLength(1);
    expect(events[0]?.workspaceId).toBe(workspace.id);
  });

  it("redelivers the recorded body as a new delivery (WH-8)", async () => {
    const { user, workspace } = await createWorkspaceMember();
    const { project } = await createProjectFixture({
      workspaceId: workspace.id,
    });
    await grantProjectRole(user.id, project.id, [
      "project:read",
      "work_item:read",
    ]);
    const webhook = await makeWebhook(workspace.id, user.id);
    const { id, envelope } = await emit(workspace.id, project.id);
    await db.transaction((tx) => enqueueWebhookDeliveries(tx, envelope));
    const { sent, deps } = sender();
    await processNextWebhookDelivery(deps);
    const [original] = await deliveries(webhook.id);

    const queued = await enqueueRedelivery(
      requireRow(original ? [original] : [], "original"),
    );
    expect(queued).toMatchObject({
      source: "redelivery",
      redeliveryOf: original?.id,
      state: "pending",
    });
    // Manual redelivery schedules with the host clock; the claim uses PostgreSQL now().
    await makeDue(webhook.id);
    await processNextWebhookDelivery(deps, queued.id);
    expect(sent).toHaveLength(2);
    expect(JSON.parse((sent[1] as Sent).rawBody).id).toBe(id);
    expect(
      (await deliveries(webhook.id)).map((row) => row.state).sort(),
    ).toEqual(["delivered", "delivered"]);
  });

  it("continues draining queued deliveries after a successful send frees its webhook", async () => {
    const { user, workspace } = await createWorkspaceMember();
    const { project } = await createProjectFixture({
      workspaceId: workspace.id,
    });
    await grantProjectRole(user.id, project.id, [
      "project:read",
      "work_item:read",
    ]);
    const webhook = await makeWebhook(workspace.id, user.id);
    for (let i = 0; i < 4; i++) {
      const { envelope } = await emit(
        workspace.id,
        project.id,
        "work_item.created",
      );
      await db.transaction((tx) => enqueueWebhookDeliveries(tx, envelope));
    }
    await makeDue(webhook.id);
    const { sent, deps } = sender();
    expect(await drainWebhookDeliveries(deps)).toMatchObject({
      processed: 4,
      delivered: 4,
    });
    expect(sent).toHaveLength(4);
    expect(
      (await deliveries(webhook.id)).every((row) => row.state === "delivered"),
    ).toBe(true);
  });

  it("skips remaining deliveries of a hung or dead-lettered webhook in the same drain run so another webhook's due deliveries still send (P-10)", async () => {
    const { user, workspace } = await createWorkspaceMember();
    const { project } = await createProjectFixture({
      workspaceId: workspace.id,
    });
    await grantProjectRole(user.id, project.id, [
      "project:read",
      "work_item:read",
    ]);
    const hung = await makeWebhook(workspace.id, user.id, {
      name: "Hung endpoint",
      url: "https://hung.example.com/in",
      events: ["work_item.assigned"],
    });
    const deadHook = await makeWebhook(workspace.id, user.id, {
      name: "Exhausted endpoint",
      url: "https://dead.example.com/in",
      events: ["work_item.deleted"],
    });
    const healthy = await makeWebhook(workspace.id, user.id, {
      name: "Healthy endpoint",
      url: "https://healthy.example.com/in",
      events: ["work_item.created"],
    });

    // Queue more than WEBHOOK_DRAIN_LIMIT due deliveries for the hung webhook ahead of healthy's.
    for (let i = 0; i < WEBHOOK_DRAIN_LIMIT + 5; i++) {
      const { envelope } = await emit(
        workspace.id,
        project.id,
        "work_item.assigned",
      );
      await db.transaction((tx) => enqueueWebhookDeliveries(tx, envelope));
    }
    // Also queue two due deliveries at attempt=5 (so the next failure dies) on deadHook.
    for (let i = 0; i < 2; i++) {
      const { envelope } = await emit(
        workspace.id,
        project.id,
        "work_item.deleted",
      );
      await db.transaction((tx) => enqueueWebhookDeliveries(tx, envelope));
    }

    const { envelope: healthyEnvelope } = await emit(
      workspace.id,
      project.id,
      "work_item.created",
    );
    await db.transaction((tx) => enqueueWebhookDeliveries(tx, healthyEnvelope));

    await db
      .update(webhookDeliveryTable)
      .set({ nextAttemptAt: sql`now() - interval '10 seconds'` })
      .where(eq(webhookDeliveryTable.webhookId, hung.id));
    await db
      .update(webhookDeliveryTable)
      .set({
        attempt: 5,
        nextAttemptAt: sql`now() - interval '5 seconds'`,
      })
      .where(eq(webhookDeliveryTable.webhookId, deadHook.id));
    await db
      .update(webhookDeliveryTable)
      .set({ nextAttemptAt: sql`now() - interval '1 second'` })
      .where(eq(webhookDeliveryTable.webhookId, healthy.id));

    const sent: Sent[] = [];
    let releaseHung!: () => void;
    const pendingHung = new Promise<void>((resolve) => {
      releaseHung = resolve;
    });
    let healthySent!: () => void;
    const pendingHealthy = new Promise<void>((resolve) => {
      healthySent = resolve;
    });
    const draining = drainWebhookDeliveries({
      now: () => new Date(),
      send: (async (input: Sent): Promise<WebhookSendResult> => {
        sent.push(input);
        if (input.url === hung.url) await pendingHung;
        if (input.url === healthy.url) healthySent();
        const success = input.url === healthy.url;
        return {
          statusCode: success ? 200 : null,
          durationMs: success ? 12 : 10_000,
          responseBody: success ? "ok" : null,
          error: success ? null : "timeout",
          success,
        };
      }) as never,
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        pendingHealthy,
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("healthy webhook blocked by hung send")),
            2_000,
          );
        }),
      ]);
      expect(sent.filter((call) => call.url === hung.url)).toHaveLength(1);
      expect(
        (await deliveries(hung.id)).some((row) => row.leaseToken !== null),
      ).toBe(true);
    } finally {
      clearTimeout(timer);
      releaseHung();
      await draining;
    }
    const summary = await draining;

    expect(summary).toEqual({
      processed: 3,
      delivered: 1,
      retried: 1,
      dead: 1,
      degraded: true,
    });
    expect(await deliveries(healthy.id)).toEqual([
      expect.objectContaining({ state: "delivered", attempt: 1 }),
    ]);
    const hungRows = await deliveries(hung.id);
    expect(hungRows.filter((row) => row.attempt === 1)).toHaveLength(1);
    expect(hungRows.filter((row) => row.attempt === 0)).toHaveLength(
      WEBHOOK_DRAIN_LIMIT + 4,
    );
    const deadRows = await deliveries(deadHook.id);
    expect(deadRows.filter((row) => row.state === "dead")).toHaveLength(1);
    expect(deadRows.filter((row) => row.state === "pending")).toHaveLength(1);
  });
});

async function createStateForProject(
  workspaceId: string,
  projectId: string,
  options: { name: string; group: string; isDefault?: boolean },
) {
  const template = requireRow(
    await db
      .insert(schema.stateTemplateTable)
      .values({
        workspaceId,
        key: `st-${randomUUID()}`,
        name: options.name,
        group: options.group,
      })
      .returning(),
    "stateTemplate",
  );
  const state = requireRow(
    await db
      .insert(schema.stateTable)
      .values({
        projectId,
        stateTemplateId: template.id,
        isDefault: options.isDefault ?? false,
      })
      .returning(),
    "state",
  );
  return { template, state };
}

async function setupTransitionScenario() {
  const { user, workspace } = await createWorkspaceMember({
    userName: "Thomas Hein Thura",
    role: "admin",
  });
  const person = await personFor(user.id);
  const slug = `mscpw-${randomUUID().slice(0, 6)}`;
  const { project } = await createProjectFixture({
    workspaceId: workspace.id,
    name: "MS - Canal Plus WSO2",
    slug,
  });
  await grantWorkItemProjectAccess(user.id, project.id);

  const backlog = await createStateForProject(workspace.id, project.id, {
    name: "Backlog",
    group: "backlog",
    isDefault: true,
  });
  const inProgress = await createStateForProject(workspace.id, project.id, {
    name: "In Progress",
    group: "started",
  });
  const done = await createStateForProject(workspace.id, project.id, {
    name: "Done",
    group: "completed",
  });

  const workflow = requireRow(
    await db
      .insert(schema.workflowTable)
      .values({
        workspaceId: workspace.id,
        key: `wf-${randomUUID()}`,
        name: "Support workflow",
      })
      .returning(),
    "workflow",
  );
  const version = requireRow(
    await db
      .insert(schema.workflowVersionTable)
      .values({
        workflowId: workflow.id,
        number: 1,
        publishedAt: new Date(),
      })
      .returning(),
    "workflowVersion",
  );
  await db.insert(schema.workflowTransitionTable).values([
    {
      versionId: version.id,
      fromStateTemplateId: backlog.template.id,
      toStateTemplateId: inProgress.template.id,
      roleId: null,
      notePolicy: "optional",
      noteVisibility: "internal",
      guards: [],
      effects: [],
    },
    {
      versionId: version.id,
      fromStateTemplateId: inProgress.template.id,
      toStateTemplateId: done.template.id,
      roleId: null,
      guards: [],
      effects: [],
    },
    {
      versionId: version.id,
      fromStateTemplateId: done.template.id,
      toStateTemplateId: inProgress.template.id,
      roleId: null,
      isReopen: true,
      guards: [],
      effects: [],
    },
  ]);
  await db
    .update(schema.workflowTable)
    .set({ activeVersionId: version.id })
    .where(eq(schema.workflowTable.id, workflow.id));

  const type = requireRow(
    await db
      .insert(schema.workItemTypeTable)
      .values({
        workspaceId: workspace.id,
        key: `ticket-${randomUUID()}`,
        name: "Ticket",
        category: "service",
        workflowId: workflow.id,
      })
      .returning(),
    "workItemType",
  );

  const workItem = requireRow(
    await db
      .insert(schema.workItemTable)
      .values({
        workspaceId: workspace.id,
        projectId: project.id,
        typeId: type.id,
        stateId: backlog.state.id,
        number: 26,
        key: `${slug}-26`,
        title: "Jira license issue",
        priority: "medium",
        assigneeId: person.id,
      })
      .returning(),
    "workItem",
  );

  const webhook = await makeWebhook(workspace.id, user.id, {
    events: ["work_item.transitioned"],
  });

  return {
    user,
    person,
    workspace,
    project,
    backlog,
    inProgress,
    done,
    workItem,
    webhook,
  };
}

async function nextOutboxTransitionEnvelope(
  workItemKey: string,
  seenEventIds: Set<string>,
) {
  const rows = await db
    .select()
    .from(schema.outboxTable)
    .where(eq(schema.outboxTable.kind, "work_item.transitioned"));
  for (const row of rows) {
    if (seenEventIds.has(row.eventId)) continue;
    const envelope = parseParentEnvelope(row);
    if (envelope.payload.key === workItemKey) {
      seenEventIds.add(row.eventId);
      return envelope;
    }
  }
  throw new Error(
    `No unseen work_item.transitioned outbox row for ${workItemKey}`,
  );
}

describe("webhook payload enrichment", () => {
  beforeEach(async () => {
    await resetTestDatabase();
  });

  it("enriches work_item.transitioned deliveries for person, api_key, system, and archived states while keeping NO-19 note filtering", async () => {
    const s = await setupTransitionScenario();
    const seenEventIds = new Set<string>();
    const identity = await resolveIdentity({
      userId: s.user.id,
      credential: "session",
    });
    if (!identity) throw new Error("expected staff identity");

    // 1. Browser session transition with an internal note (must still be stripped).
    await transitionWorkItem(
      s.workItem.id,
      identity,
      s.person.id,
      s.user.id,
      "person",
      {
        toStateTemplateId: s.inProgress.template.id,
        note: "internal handoff secret",
      },
    );
    const personEnvelope = await nextOutboxTransitionEnvelope(
      s.workItem.key,
      seenEventIds,
    );
    await db.transaction((tx) => enqueueWebhookDeliveries(tx, personEnvelope));

    const firstSend = sender();
    expect((await processNextWebhookDelivery(firstSend.deps)).kind).toBe(
      "delivered",
    );
    const personBody = JSON.parse((firstSend.sent[0] as Sent).rawBody);
    expect(personBody).toMatchObject({
      event: "work_item.transitioned",
      actor: { id: s.user.id, name: "Thomas Hein Thura" },
      data: {
        project: { key: s.project.slug, name: "MS - Canal Plus WSO2" },
        workItem: {
          key: s.workItem.key,
          title: "Jira license issue",
          priority: "medium",
          stateName: "In Progress",
          assigneeName: "Thomas Hein Thura",
        },
        details: {
          fromStateId: s.backlog.state.id,
          fromStateName: "Backlog",
          toStateId: s.inProgress.state.id,
          toStateName: "In Progress",
          noteVisibility: "internal",
        },
      },
    });
    expect(firstSend.sent[0]?.rawBody).not.toContain("internal handoff secret");

    // 2. API-key-attributed transition resolves the owner's real display name.
    await transitionWorkItem(
      s.workItem.id,
      identity,
      s.person.id,
      s.user.id,
      "api_key",
      { toStateTemplateId: s.done.template.id },
    );
    const apiKeyEnvelope = await nextOutboxTransitionEnvelope(
      s.workItem.key,
      seenEventIds,
    );
    await db.transaction((tx) => enqueueWebhookDeliveries(tx, apiKeyEnvelope));

    const secondSend = sender();
    expect((await processNextWebhookDelivery(secondSend.deps)).kind).toBe(
      "delivered",
    );
    expect(JSON.parse((secondSend.sent[0] as Sent).rawBody)).toMatchObject({
      actor: { id: s.user.id, name: "Thomas Hein Thura" },
      data: {
        workItem: { stateName: "Done" },
        details: {
          fromStateId: s.inProgress.state.id,
          fromStateName: "In Progress",
          toStateId: s.done.state.id,
          toStateName: "Done",
        },
      },
    });

    // 3. System transition produces actor: null and still resolves archived state names.
    const outcome = await executeSystemTransition({
      kind: "reopen",
      workItemId: s.workItem.id,
    });
    expect(outcome).toEqual({ kind: "applied" });
    await db
      .update(schema.stateTable)
      .set({ archivedAt: new Date() })
      .where(eq(schema.stateTable.id, s.done.state.id));
    const systemEnvelope = await nextOutboxTransitionEnvelope(
      s.workItem.key,
      seenEventIds,
    );
    await db.transaction((tx) => enqueueWebhookDeliveries(tx, systemEnvelope));

    const thirdSend = sender();
    expect((await processNextWebhookDelivery(thirdSend.deps)).kind).toBe(
      "delivered",
    );
    const systemBody = JSON.parse((thirdSend.sent[0] as Sent).rawBody);
    expect(systemBody.actor).toBeNull();
    expect(systemBody.data.details).toMatchObject({
      fromStateId: s.done.state.id,
      fromStateName: "Done",
      toStateId: s.inProgress.state.id,
      toStateName: "In Progress",
    });
  });

  it("filters mailbox-shaped account and person display names for actors and assignees", async () => {
    const s = await setupTransitionScenario();
    await makeWebhook(s.workspace.id, s.user.id, {
      events: ["work_item.created"],
    });

    const embeddedEmail = `oidc-${randomUUID()}@example.com`;
    const normalMailbox = `Alex Example <${embeddedEmail}>`;
    const bareApostrophe = "alex'@example.com";
    const barePunctuation = "ops+alert!@sub.example.com";
    const mailboxApostrophe = "Alex Example <alex'@example.com>";
    const parentheticalApostrophe = "Alex (alex'@example.com)";
    const scenarios = [
      {
        person: normalMailbox,
        user: normalMailbox,
        expected: null,
        unsafe: [embeddedEmail],
      },
      {
        person: normalMailbox,
        user: "Alex Example",
        expected: "Alex Example",
        unsafe: [embeddedEmail],
      },
      {
        person: null,
        user: normalMailbox,
        expected: null,
        unsafe: [embeddedEmail],
      },
      {
        person: "Ops @ Team",
        user: "Alex Example",
        expected: "Ops @ Team",
        unsafe: [],
      },
      {
        person: "Alex <internal>",
        user: "@example.com",
        expected: "Alex <internal>",
        unsafe: [],
      },
      {
        person: bareApostrophe,
        user: "Alex Example",
        expected: "Alex Example",
        unsafe: [bareApostrophe],
      },
      {
        person: null,
        user: barePunctuation,
        expected: null,
        unsafe: [barePunctuation],
      },
      {
        person: mailboxApostrophe,
        user: "Alex Example",
        expected: "Alex Example",
        unsafe: [bareApostrophe],
      },
      {
        person: null,
        user: parentheticalApostrophe,
        expected: null,
        unsafe: [bareApostrophe],
      },
    ] as const;

    for (const scenario of scenarios) {
      const member = await createWorkspaceMember({
        userName: scenario.user,
        role: "member",
      });
      await db.insert(schema.workspaceUserTable).values({
        workspaceId: s.workspace.id,
        userId: member.user.id,
        role: "member",
        joinedAt: new Date(),
      });
      const person = await personFor(member.user.id);
      if (scenario.person !== null) {
        await db
          .update(schema.personTable)
          .set({ displayName: scenario.person })
          .where(eq(schema.personTable.id, person.id));
      }
      await db
        .update(schema.workItemTable)
        .set({ assigneeId: person.id })
        .where(eq(schema.workItemTable.id, s.workItem.id));
      const { envelope } = await emitWorkItemEvent({
        workspaceId: s.workspace.id,
        projectId: s.project.id,
        workItem: s.workItem,
        actor: {
          type: "person",
          id: member.user.id,
          name: "TaskDesk actor",
        },
      });
      await db.transaction((tx) => enqueueWebhookDeliveries(tx, envelope));

      const { sent, deps } = sender();
      expect((await processNextWebhookDelivery(deps)).kind).toBe("delivered");
      const raw = (sent[0] as Sent).rawBody;
      const body = JSON.parse(raw);
      expect(body.actor).toEqual({
        id: member.user.id,
        name: scenario.expected ?? "TaskDesk actor",
      });
      expect(body.data.workItem.assigneeName).toBe(scenario.expected);
      for (const unsafe of scenario.unsafe) {
        expect(raw).not.toContain(unsafe);
      }
    }
  });

  it("hides an inactive staff assignee even when the membership row exists", async () => {
    const s = await setupTransitionScenario();
    await makeWebhook(s.workspace.id, s.user.id, {
      events: ["work_item.created"],
    });
    const member = await createWorkspaceMember({
      userName: "Inactive Assignee",
      role: "member",
    });
    await db.insert(schema.workspaceUserTable).values({
      workspaceId: s.workspace.id,
      userId: member.user.id,
      role: "member",
      joinedAt: new Date(),
    });
    const inactivePerson = await personFor(member.user.id);
    await db
      .update(schema.personTable)
      .set({ active: false })
      .where(eq(schema.personTable.id, inactivePerson.id));
    await db
      .update(schema.workItemTable)
      .set({ assigneeId: inactivePerson.id })
      .where(eq(schema.workItemTable.id, s.workItem.id));

    const { envelope } = await emitWorkItemEvent({
      workspaceId: s.workspace.id,
      projectId: s.project.id,
      workItem: s.workItem,
      actor: { type: "person", id: s.user.id, name: "TaskDesk actor" },
    });
    await db.transaction((tx) => enqueueWebhookDeliveries(tx, envelope));
    const { sent, deps } = sender();
    expect((await processNextWebhookDelivery(deps)).kind).toBe("delivered");
    const body = JSON.parse((sent[0] as Sent).rawBody);
    expect(body.data.workItem.assigneeName).toBeNull();
  });

  it("fails closed on cross-workspace or cross-project actors, assignees and state IDs", async () => {
    const s = await setupTransitionScenario();
    const foreign = await createWorkspaceMember({
      userName: "Foreign Secret User",
      role: "admin",
    });
    const foreignPerson = await personFor(foreign.user.id);
    const { project: foreignProject } = await createProjectFixture({
      workspaceId: foreign.workspace.id,
    });
    const foreignFrom = await createStateForProject(
      foreign.workspace.id,
      foreignProject.id,
      { name: "Foreign Secret From", group: "backlog", isDefault: true },
    );
    const foreignTo = await createStateForProject(
      foreign.workspace.id,
      foreignProject.id,
      { name: "Foreign Secret To", group: "started" },
    );
    const sameProjectForeignTemplateState = requireRow(
      await db
        .insert(schema.stateTable)
        .values({
          projectId: s.project.id,
          stateTemplateId: foreignFrom.template.id,
          isDefault: false,
        })
        .returning(),
      "same-project state with foreign template",
    );

    // Point workItem.assigneeId at a person outside this workspace (#320 S3).
    await db
      .update(schema.workItemTable)
      .set({
        assigneeId: foreignPerson.id,
        stateId: sameProjectForeignTemplateState.id,
      })
      .where(eq(schema.workItemTable.id, s.workItem.id));

    const eventId = `evt_${randomUUID()}`;
    await db.transaction((tx) =>
      enqueueOutboxEvent(tx, {
        id: eventId,
        kind: "work_item.transitioned",
        occurredAt: new Date().toISOString(),
        actor: { type: "person", id: foreign.user.id, name: "TaskDesk actor" },
        scope: { workspaceId: s.workspace.id, projectId: s.project.id },
        payload: {
          workItemId: s.workItem.id,
          key: s.workItem.key,
          url: `/agent/work-items/${s.workItem.key}`,
          fromStateId: sameProjectForeignTemplateState.id,
          toStateId: foreignTo.state.id,
          note: "hidden internal note",
          noteVisibility: "internal",
        },
        causationId: null,
        depth: 0,
        originAutomationId: null,
      }),
    );
    const [outboxRow] = await db
      .select()
      .from(schema.outboxTable)
      .where(eq(schema.outboxTable.eventId, eventId));
    const envelope = parseParentEnvelope(
      requireRow(outboxRow ? [outboxRow] : [], "foreign outbox row"),
    );
    await db.transaction((tx) => enqueueWebhookDeliveries(tx, envelope));

    const { sent, deps } = sender();
    expect((await processNextWebhookDelivery(deps)).kind).toBe("delivered");
    const raw = (sent[0] as Sent).rawBody;
    const body = JSON.parse(raw);

    expect(body.actor).toEqual({
      id: foreign.user.id,
      name: "TaskDesk actor",
    });
    expect(body.data.workItem.assigneeName).toBeNull();
    expect(body.data.workItem.stateName).toBeNull();
    expect(body.data.details).toMatchObject({
      fromStateId: sameProjectForeignTemplateState.id,
      fromStateName: null,
      toStateId: foreignTo.state.id,
      toStateName: null,
    });
    expect(raw).not.toContain("Foreign Secret");
    expect(raw).not.toContain("hidden internal note");

    const deliverActor = async (actorId: string) => {
      const scoped = await emitWorkItemEvent({
        workspaceId: s.workspace.id,
        projectId: s.project.id,
        workItem: s.workItem,
        kind: "work_item.transitioned",
        actor: { type: "person", id: actorId, name: "TaskDesk actor" },
        payload: {
          fromStateId: s.backlog.state.id,
          toStateId: s.inProgress.state.id,
        },
      });
      await db.transaction((tx) =>
        enqueueWebhookDeliveries(tx, scoped.envelope),
      );
      const scopedSender = sender();
      expect((await processNextWebhookDelivery(scopedSender.deps)).kind).toBe(
        "delivered",
      );
      return JSON.parse((scopedSender.sent[0] as Sent).rawBody);
    };

    const sameOrgAdmin = await createWorkspaceMember({
      userName: "Same Organisation Admin",
      role: "member",
    });
    await db
      .update(schema.userTable)
      .set({ role: "admin" })
      .where(eq(schema.userTable.id, sameOrgAdmin.user.id));
    const foreignAdminOrganisation = requireRow(
      await db
        .insert(schema.organisationTable)
        .values({
          key: `org-foreign-admin-${randomUUID()}`,
          name: "Foreign Admin Org",
        })
        .returning(),
      "foreign admin organisation",
    );
    const foreignOrgAdmin = await createWorkspaceMember({
      userName: "Foreign Organisation Admin",
      role: "member",
    });
    await db
      .update(schema.userTable)
      .set({ role: "admin" })
      .where(eq(schema.userTable.id, foreignOrgAdmin.user.id));
    const foreignOrgAdminPerson = await personFor(foreignOrgAdmin.user.id);
    await db
      .update(schema.personTable)
      .set({ organisationId: foreignAdminOrganisation.id })
      .where(eq(schema.personTable.id, foreignOrgAdminPerson.id));

    const sameOrgBody = await deliverActor(sameOrgAdmin.user.id);
    expect(sameOrgBody.actor).toEqual({
      id: sameOrgAdmin.user.id,
      name: "Same Organisation Admin",
    });
    const foreignOrgBody = await deliverActor(foreignOrgAdmin.user.id);
    expect(foreignOrgBody.actor).toEqual({
      id: foreignOrgAdmin.user.id,
      name: "TaskDesk actor",
    });
    expect(JSON.stringify(foreignOrgBody)).not.toContain(
      "Foreign Organisation Admin",
    );
  });

  it("resolves a customer actor only when the customer belongs to the project's organisation", async () => {
    const s = await setupTransitionScenario();
    await ensureInternalOrganisation();
    const sameOrg = requireRow(
      await db
        .insert(schema.organisationTable)
        .values({
          key: `org-same-${randomUUID()}`,
          name: "Same Customer Org",
        })
        .returning(),
      "sameOrg",
    );
    const otherOrg = requireRow(
      await db
        .insert(schema.organisationTable)
        .values({
          key: `org-other-${randomUUID()}`,
          name: "Other Customer Org",
        })
        .returning(),
      "otherOrg",
    );
    await db
      .update(schema.projectTable)
      .set({ organisationId: sameOrg.id })
      .where(eq(schema.projectTable.id, s.project.id));

    const makeCustomer = async (
      orgId: string,
      displayName: string,
      addStrayWorkspaceMembership = false,
    ) => {
      const userId = `cust-${randomUUID()}`;
      await db.insert(schema.userTable).values({
        id: userId,
        email: `${userId}@example.com`,
        emailVerified: true,
        name: displayName,
      });
      const person = requireRow(
        await db
          .insert(schema.personTable)
          .values({
            userId,
            organisationId: orgId,
            side: "customer",
            displayName,
          })
          .returning(),
        "customer person",
      );
      if (addStrayWorkspaceMembership) {
        await db.insert(schema.workspaceUserTable).values({
          workspaceId: s.workspace.id,
          userId,
          role: "member",
          joinedAt: new Date(),
        });
      }
      return { userId, person };
    };

    const sameCustomer = await makeCustomer(sameOrg.id, "Alice Same Org");
    const otherCustomer = await makeCustomer(
      otherOrg.id,
      "Mallory Other Org",
      true,
    );

    const deliverForActor = async (actorId: string) => {
      const eventId = `evt_${randomUUID()}`;
      await db.transaction((tx) =>
        enqueueOutboxEvent(tx, {
          id: eventId,
          kind: "work_item.transitioned",
          occurredAt: new Date().toISOString(),
          actor: { type: "person", id: actorId, name: "TaskDesk actor" },
          scope: { workspaceId: s.workspace.id, projectId: s.project.id },
          payload: {
            workItemId: s.workItem.id,
            key: s.workItem.key,
            url: `/agent/work-items/${s.workItem.key}`,
            fromStateId: s.backlog.state.id,
            toStateId: s.inProgress.state.id,
          },
          causationId: null,
          depth: 0,
          originAutomationId: null,
        }),
      );
      const [row] = await db
        .select()
        .from(schema.outboxTable)
        .where(eq(schema.outboxTable.eventId, eventId));
      const envelope = parseParentEnvelope(
        requireRow(row ? [row] : [], "customer outbox row"),
      );
      await db.transaction((tx) => enqueueWebhookDeliveries(tx, envelope));
      const { sent, deps } = sender();
      expect((await processNextWebhookDelivery(deps)).kind).toBe("delivered");
      return JSON.parse((sent[0] as Sent).rawBody);
    };

    const sameBody = await deliverForActor(sameCustomer.userId);
    expect(sameBody.actor).toEqual({
      id: sameCustomer.userId,
      name: "Alice Same Org",
    });

    await db
      .update(schema.workItemTable)
      .set({ assigneeId: otherCustomer.person.id })
      .where(eq(schema.workItemTable.id, s.workItem.id));
    const otherBody = await deliverForActor(otherCustomer.userId);
    expect(otherBody.actor).toEqual({
      id: otherCustomer.userId,
      name: "TaskDesk actor",
    });
    expect(otherBody.data.workItem.assigneeName).toBeNull();
  });

  it("cancels internal and legacy comment deliveries before sending, and delivers public comments enriched", async () => {
    const s = await setupTransitionScenario();
    const webhook = await makeWebhook(s.workspace.id, s.user.id, {
      events: ["work_item.commented"],
    });

    const deliverComment = async (visibility?: "public" | "internal") => {
      const commentId = `comment_${randomUUID()}`;
      const { envelope } = await emitWorkItemEvent({
        workspaceId: s.workspace.id,
        projectId: s.project.id,
        workItem: s.workItem,
        kind: "work_item.commented",
        actor: { type: "person", id: s.user.id, name: "TaskDesk actor" },
        payload: {
          commentId,
          ...(visibility === undefined ? {} : { visibility }),
        },
      });
      await db.transaction((tx) => enqueueWebhookDeliveries(tx, envelope));
      const { sent, deps } = sender();
      const outcome = await processNextWebhookDelivery(deps);
      return { outcome, sent, commentId };
    };

    for (const visibility of ["internal", undefined] as const) {
      const suppressed = await deliverComment(visibility);
      expect(suppressed.outcome.kind).toBe("cancelled");
      expect(suppressed.sent).toHaveLength(0);
    }
    const cancelledRows = (await deliveries(webhook.id)).filter(
      (row) => row.error === "no_visible_changes",
    );
    expect(cancelledRows).toHaveLength(2);
    for (const row of cancelledRows) {
      expect(row).toMatchObject({
        state: "cancelled",
        requestBody: null,
        attempt: 0,
      });
    }

    const publicComment = await deliverComment("public");
    expect(publicComment.outcome.kind).toBe("delivered");
    expect(publicComment.sent).toHaveLength(1);
    const body = JSON.parse((publicComment.sent[0] as Sent).rawBody);
    expect(body).toMatchObject({
      actor: { id: s.user.id, name: "Thomas Hein Thura" },
      data: {
        workItem: {
          key: s.workItem.key,
          title: "Jira license issue",
          assigneeName: "Thomas Hein Thura",
        },
        details: {
          commentId: publicComment.commentId,
          visibility: "public",
        },
      },
    });
  });

  it("refuses internal and legacy comment automation webhooks before queueing, and sends public comments enriched", async () => {
    const s = await setupTransitionScenario();
    const webhook = await makeWebhook(s.workspace.id, s.user.id, {
      events: ["work_item.commented"],
    });
    const role: EffectiveRole = {
      id: "role_comment_webhook_test",
      key: "comment-webhook-test",
      name: "Comment webhook test",
      scope: "workspace",
      workspaceId: s.workspace.id,
      rank: 90,
      capabilities: ["work_item:read"],
    };

    const callAutomationWebhook = async (
      visibility?: "public" | "internal",
    ) => {
      const commentId = `comment_${randomUUID()}`;
      const envelope = {
        id: `evt_${randomUUID()}`,
        kind: "work_item.commented",
        occurredAt: new Date().toISOString(),
        actor: { type: "person", id: s.user.id, name: "TaskDesk actor" },
        scope: { workspaceId: s.workspace.id, projectId: s.project.id },
        payload: {
          workItemId: s.workItem.id,
          key: s.workItem.key,
          url: `/agent/work-items/${s.workItem.key}`,
          commentId,
          ...(visibility === undefined ? {} : { visibility }),
        },
        depth: 0,
      };
      const result = await executeAction(
        { type: "call_webhook", webhookId: webhook.id },
        0,
        {
          automation: {
            id: "am_comment_webhook_test",
            name: "Notify comments",
            workspaceId: s.workspace.id,
            projectId: null,
          },
          role,
          envelope,
          loadItem: async () =>
            (await loadWorkItemsByKey(s.workspace.id, [s.workItem.key])).get(
              s.workItem.key,
            ) ?? null,
          instance: "https://ticketing.test",
        },
      );
      return { result, commentId };
    };

    for (const visibility of ["internal", undefined] as const) {
      const suppressed = await callAutomationWebhook(visibility);
      expect(suppressed.result).toMatchObject({
        ok: false,
        error: "no_visible_changes",
      });
    }
    expect(await deliveries(webhook.id)).toEqual([]);

    const publicComment = await callAutomationWebhook("public");
    expect(publicComment.result).toMatchObject({ ok: true });
    const [delivery] = await deliveries(webhook.id);
    expect(delivery).toMatchObject({ source: "automation", state: "pending" });
    expect(delivery?.requestBody).toMatchObject({
      actor: { id: s.user.id, name: "Thomas Hein Thura" },
      data: {
        workItem: {
          key: s.workItem.key,
          title: "Jira license issue",
          assigneeName: "Thomas Hein Thura",
        },
        details: {
          commentId: publicComment.commentId,
          visibility: "public",
        },
        automation: { id: "am_comment_webhook_test", name: "Notify comments" },
      },
    });

    const { sent, deps } = sender();
    expect((await processNextWebhookDelivery(deps)).kind).toBe("delivered");
    expect(sent).toHaveLength(1);
    expect(JSON.parse((sent[0] as Sent).rawBody)).toMatchObject({
      actor: { id: s.user.id, name: "Thomas Hein Thura" },
      data: {
        details: {
          commentId: publicComment.commentId,
          visibility: "public",
        },
      },
    });
  });

  it("cancels stored internal and legacy comment bodies on event retries and automation deliveries", async () => {
    const s = await setupTransitionScenario();
    const webhook = await makeWebhook(s.workspace.id, s.user.id, {
      events: ["work_item.commented"],
      url: "https://127.0.0.1/hook",
    });

    for (const [source, visibility] of [
      ["event", "internal"],
      ["event", undefined],
      ["automation", "internal"],
      ["automation", undefined],
    ] as const) {
      const stored = await insertStoredCommentDelivery({
        webhookId: webhook.id,
        workspaceId: s.workspace.id,
        projectId: s.project.id,
        source,
        requestBody: storedCommentWebhookBody({
          workItemKey: s.workItem.key,
          actorId: s.user.id,
          visibility,
        }),
      });
      if (source === "event") {
        expect((await deliverWebhookNow(stored.id)).kind).toBe("cancelled");
      } else {
        const { sent, deps } = sender();
        expect((await processNextWebhookDelivery(deps, stored.id)).kind).toBe(
          "cancelled",
        );
        expect(sent).toHaveLength(0);
      }
      const finished = requireRow(
        await db
          .select()
          .from(webhookDeliveryTable)
          .where(eq(webhookDeliveryTable.id, stored.id)),
        "finished stored comment delivery",
      );
      expect(finished).toMatchObject({
        state: "cancelled",
        error: "no_visible_changes",
        attempt: 0,
      });
    }
  });

  it("returns 409 without queueing when a stored internal or legacy comment is manually redelivered", async () => {
    const s = await setupTransitionScenario();
    const webhook = await makeWebhook(s.workspace.id, s.user.id, {
      events: ["work_item.commented"],
    });
    const now = new Date();
    await db.insert(schema.sessionTable).values({
      id: `session-${s.user.id}`,
      token: `token-${s.user.id}`,
      userId: s.user.id,
      portal: "agent",
      expiresAt: new Date(now.getTime() + 3_600_000),
      createdAt: now,
      updatedAt: now,
    });
    mockAuthenticatedSession(s.user);
    const { app } = createApp();
    const cookie = `__Host-tdk_agent_session=token-${s.user.id}`;

    for (const visibility of ["internal", undefined] as const) {
      const original = await insertStoredCommentDelivery({
        webhookId: webhook.id,
        workspaceId: s.workspace.id,
        projectId: s.project.id,
        source: "event",
        state: "delivered",
        requestBody: storedCommentWebhookBody({
          workItemKey: s.workItem.key,
          actorId: s.user.id,
          visibility,
        }),
      });
      const rowsBefore = (await deliveries(webhook.id)).length;
      const response = await csrfRequest(
        app,
        `/api/webhooks/deliveries/${original.id}/redeliver`,
        {
          method: "POST",
          headers: { cookie, "x-workspace-id": s.workspace.id },
        },
        cookie,
      );
      expect(response.status, await response.clone().text()).toBe(409);
      expect(await response.text()).toMatch(/no_visible_changes/u);
      expect(await deliveries(webhook.id)).toHaveLength(rowsBefore);
    }
  });

  it("delivers a stored public comment body byte-for-byte without the outbox row", async () => {
    const s = await setupTransitionScenario();
    const webhook = await makeWebhook(s.workspace.id, s.user.id, {
      events: ["work_item.commented"],
    });
    const stored = await insertStoredCommentDelivery({
      webhookId: webhook.id,
      workspaceId: s.workspace.id,
      projectId: s.project.id,
      source: "event",
      requestBody: storedCommentWebhookBody({
        workItemKey: s.workItem.key,
        actorId: s.user.id,
        visibility: "public",
      }),
    });
    expect(
      await db
        .select()
        .from(schema.outboxTable)
        .where(eq(schema.outboxTable.eventId, stored.eventId)),
    ).toEqual([]);
    const expectedRawBody = JSON.stringify(stored.requestBody);

    const { sent, deps } = sender();
    expect((await processNextWebhookDelivery(deps, stored.id)).kind).toBe(
      "delivered",
    );
    expect(sent).toHaveLength(1);
    expect((sent[0] as Sent).rawBody).toBe(expectedRawBody);
  });
});
