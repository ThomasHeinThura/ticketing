import { readFileSync } from "node:fs";
import type { sendNotificationEmail } from "@taskdesk/email";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ClaimedNotificationDelivery } from "../../../apps/api/src/database/repositories/notification-delivery.repository";
import type { DbTransaction } from "../../../apps/api/src/events/outbox";

const mocks = vi.hoisted(() => ({
  execute: vi.fn(),
  transaction: vi.fn(),
  configuredMentionChannels: vi.fn(),
  findMostSpecificPreferenceRow: vi.fn(),
  evaluateCurrent: vi.fn(),
  historical: false,
  destination: true,
}));

vi.mock("../../../apps/api/src/database", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../../apps/api/src/database")>();
  return {
    ...actual,
    default: {
      transaction: mocks.transaction,
    },
  };
});
vi.mock("../../../apps/api/src/auth", () => ({
  getConfiguredAgentOrigin: () => "https://agent.example.test",
  getConfiguredCustomerOrigin: () => "https://portal.example.test",
}));
vi.mock("../../../apps/api/src/notification/current-eligibility", () => ({
  evaluateCurrentNotificationReachAndPreference: mocks.evaluateCurrent,
}));
vi.mock("../../../apps/api/src/notification/fanout.repository", () => ({
  configuredMentionChannels: mocks.configuredMentionChannels,
  findMostSpecificPreferenceRow: mocks.findMostSpecificPreferenceRow,
}));
vi.mock("../../../apps/api/src/notification/legacy-task-runtime", () => ({
  legacyTaskNotificationRuntime: () => ({
    evaluateCurrentEligibility: vi.fn(),
    send: vi.fn(),
  }),
}));

import {
  CANONICAL_EMAIL_EVENT_KINDS,
  DEFAULT_ENABLED_EMAIL_EVENT_KINDS,
  IMMEDIATE_EMAIL_EVENTS,
  IMMEDIATE_ONLY_EMAIL_EVENT_KINDS,
  IN_APP_ONLY_RESOURCE_EVENTS,
  isImmediateEmailResourceEvent,
  NEWLY_ENABLED_IMMEDIATE_EMAIL_EVENT_KINDS,
} from "../../../apps/api/src/notification/email-event-contract";
import {
  immediateEmailCutoffAt,
  immediateNotificationRuntime,
} from "../../../apps/api/src/notification/immediate-runtime";
import {
  signNotificationPreferenceLink,
  verifyNotificationPreferenceLink,
} from "../../../apps/api/src/notification/preference-link";
import { defaultExternalPreference } from "../../../apps/api/src/notification/preferences";
import {
  findCurrentNotificationResource,
  findCurrentNotificationResources,
  notificationBudgetResourceKey,
} from "../../../apps/api/src/notification/repository";
import { RESOURCE_EVENT_KINDS } from "../../../apps/api/src/notification/resource-contract";

function flattenSql(chunk: unknown): string {
  if (typeof chunk === "string") return chunk;
  if (!chunk || typeof chunk !== "object") return "";
  if ("queryChunks" in chunk)
    return (chunk as { queryChunks: unknown[] }).queryChunks
      .map(flattenSql)
      .join("");
  if ("value" in chunk) {
    const value = (chunk as { value: unknown }).value;
    return Array.isArray(value) ? value.map(flattenSql).join("") : "";
  }
  return "";
}

const tx = { execute: mocks.execute } as unknown as DbTransaction;

function envelope(eventKind: string, projectId = "project-1") {
  return {
    id: "event-1",
    kind: eventKind,
    occurredAt: new Date().toISOString(),
    actor: { type: "system", id: null, name: "Test" },
    scope: {
      workspaceId: "workspace-1",
      organisationId: "organisation-1",
      ...(projectId ? { projectId } : {}),
    },
    payload: { workItemId: "item-1", key: "SUP-1", budgetId: "budget-1" },
    causationId: null,
    depth: 0,
    originAutomationId: null,
  };
}

function delivery(
  eventKind: string,
  resourceType: string,
  resourceId = "item-1",
): ClaimedNotificationDelivery {
  return {
    id: `delivery-${eventKind}`,
    eventId: "event-1",
    recipientPersonId: "person-1",
    channel: "notify.email",
    workspaceId: "workspace-1",
    organisationId: "organisation-1",
    dedupeKey: `dedupe-${eventKind}`,
    attempts: 0,
    eventKind,
    payload: envelope(eventKind),
    eventData: null,
    title: "Notification",
    body: "A safe notification summary.",
    resourceType,
    resourceId,
  };
}

function eligible(_eventKind: string) {
  return {
    kind: "eligible" as const,
    projection: {
      title: "Notification",
      body: "A safe notification summary.",
      url: "/agent/work-items/SUP-1",
      audience: "agent" as const,
    },
  };
}

function selectorFromEmailUrl(url: string) {
  const token = new URL(url).hash.slice("#preference_token=".length);
  return verifyNotificationPreferenceLink(token, "agent")?.selector;
}

describe("immediate email event/channel parity", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.historical = false;
    mocks.destination = true;
    mocks.execute.mockImplementation(async (query: unknown) => {
      const text = flattenSql(query).replace(/\s+/gu, " ");
      if (text.includes("AS historical"))
        return { rows: [{ historical: mocks.historical }] };
      if (text.includes('FROM person p JOIN "user"'))
        return {
          rows: mocks.destination
            ? [
                {
                  email: "person@example.test",
                  locale: "en-US",
                  side: "staff",
                },
              ]
            : [],
        };
      return { rows: [] };
    });
    mocks.transaction.mockImplementation(async (callback) => callback(tx));
    mocks.configuredMentionChannels.mockResolvedValue(["notify.email"]);
    mocks.findMostSpecificPreferenceRow.mockResolvedValue(undefined);
    mocks.evaluateCurrent.mockImplementation(async (_tx, row) =>
      eligible(row.eventKind),
    );
    vi.stubEnv(
      "TASKDESK_AUTH_SECRET",
      "synthetic-signing-secret-at-least-32-bytes",
    );
    vi.stubEnv("TASKDESK_IMMEDIATE_EMAIL_CUTOFF_AT", "2000-01-01T00:00:00Z");
  });

  it("adjudicates every canonical resource/event pair exactly once", () => {
    for (const [resourceType, eventKinds] of Object.entries(
      RESOURCE_EVENT_KINDS,
    )) {
      for (const eventKind of eventKinds) {
        const immediate = isImmediateEmailResourceEvent(
          resourceType,
          eventKind,
        );
        const inAppOnly = Boolean(
          (IN_APP_ONLY_RESOURCE_EVENTS as Record<string, readonly string[]>)[
            resourceType
          ]?.includes(eventKind),
        );
        expect(
          immediate || inAppOnly,
          `${resourceType}/${eventKind} must be explicitly adjudicated`,
        ).toBe(true);
        expect(
          immediate && inAppOnly,
          `${resourceType}/${eventKind} cannot be both immediate and in-app-only`,
        ).toBe(false);
      }
    }
    for (const [resourceType, eventKinds] of Object.entries(
      IMMEDIATE_EMAIL_EVENTS,
    )) {
      for (const eventKind of eventKinds) {
        expect(
          (
            RESOURCE_EVENT_KINDS as Record<
              string,
              readonly string[] | undefined
            >
          )[resourceType],
          `${resourceType}/${eventKind} is not a canonical notification pair`,
        ).toContain(eventKind);
      }
    }
    for (const [resourceType, eventKinds] of Object.entries(
      IN_APP_ONLY_RESOURCE_EVENTS,
    )) {
      for (const eventKind of eventKinds) {
        expect(
          (
            RESOURCE_EVENT_KINDS as Record<
              string,
              readonly string[] | undefined
            >
          )[resourceType],
          `${resourceType}/${eventKind} is not a canonical notification pair`,
        ).toContain(eventKind);
      }
    }
    for (const eventKind of NEWLY_ENABLED_IMMEDIATE_EMAIL_EVENT_KINDS) {
      expect(
        Object.values(IMMEDIATE_EMAIL_EVENTS).flat(),
        `${eventKind} regressed out of the immediate matrix`,
      ).toContain(eventKind);
      expect(CANONICAL_EMAIL_EVENT_KINDS.has(eventKind)).toBe(true);
    }
    expect(IN_APP_ONLY_RESOURCE_EVENTS.workspace).toEqual([
      "workspace.created",
    ]);
    expect(IN_APP_ONLY_RESOURCE_EVENTS.work_item).toContain(
      "work_item.unblocked",
    );
    expect(IN_APP_ONLY_RESOURCE_EVENTS.api_key).toEqual([
      "api_key.auto_disabled",
    ]);
  });

  it("preserves the intentional empty-channel producers", () => {
    const unblocked = readFileSync(
      new URL(
        "../../../apps/api/src/notification/work-item-unblocked.ts",
        import.meta.url,
      ),
      "utf8",
    );
    const apiKey = readFileSync(
      new URL(
        "../../../apps/api/src/notification/recipient-resolvers.ts",
        import.meta.url,
      ),
      "utf8",
    );
    const workspaceCreate = readFileSync(
      new URL(
        "../../../apps/api/src/workspace/controllers/create-workspace.ts",
        import.meta.url,
      ),
      "utf8",
    );
    expect(unblocked).toContain("channels: []");
    expect(apiKey).toContain('event.kind !== "api_key.auto_disabled"');
    expect(apiKey).toContain("channels: []");
    expect(workspaceCreate).toContain(
      "resolveWorkspaceCreatedRecipient(resolverTx, envelope, async () => [])",
    );
  });

  it.each([...NEWLY_ENABLED_IMMEDIATE_EMAIL_EVENT_KINDS])(
    "allows newly enabled fresh event %s to reach current eligibility",
    async (eventKind) => {
      const resourceType = eventKind.startsWith("budget.")
        ? "project"
        : eventKind.startsWith("webhook.")
          ? "webhook"
          : "work_item";
      const runtime = immediateNotificationRuntime(vi.fn());
      await expect(
        runtime.evaluateCurrentEligibility(
          tx,
          delivery(
            eventKind,
            resourceType,
            resourceType === "project" ? "project-1" : "item-1",
          ),
        ),
      ).resolves.toMatchObject({ kind: "eligible" });
    },
  );

  it("uses finite suppression diagnostics for unsupported and in-app-only pairs", async () => {
    const runtime = immediateNotificationRuntime(vi.fn());
    await expect(
      runtime.evaluateCurrentEligibility(
        tx,
        delivery("workspace.created", "workspace", "workspace-1"),
      ),
    ).resolves.toEqual({ kind: "suppress", reason: "in_app_only_event" });
    await expect(
      runtime.evaluateCurrentEligibility(
        tx,
        delivery("work_item.unblocked", "work_item"),
      ),
    ).resolves.toEqual({ kind: "suppress", reason: "in_app_only_event" });
    await expect(
      runtime.evaluateCurrentEligibility(
        tx,
        delivery("unknown.event", "work_item"),
      ),
    ).resolves.toEqual({
      kind: "suppress",
      reason: "unsupported_immediate_email_event",
    });
    await expect(
      runtime.evaluateCurrentEligibility(tx, {
        ...delivery("work_item.assigned", "work_item"),
        channel: "notify.webhook",
      }),
    ).resolves.toEqual({
      kind: "suppress",
      reason: "unsupported_immediate_channel",
    });
  });

  it("holds only pre-cutoff rows for newly enabled kinds non-terminally, not fresh rows", async () => {
    mocks.historical = true;
    const runtime = immediateNotificationRuntime(vi.fn());
    await expect(
      runtime.evaluateCurrentEligibility(
        tx,
        delivery("work_item.assigned", "work_item"),
      ),
    ).resolves.toMatchObject({
      kind: "defer",
      reason: "historical_backlog_held",
    });
    // Mentions were already supported before the parity fix: their transient retries are
    // not part of the historical stuck-new-event backlog and must not be fenced by restart.
    await expect(
      runtime.evaluateCurrentEligibility(
        tx,
        delivery("work_item.mentioned", "comment", "comment-1"),
      ),
    ).resolves.toMatchObject({ kind: "eligible" });
    mocks.historical = false;
    await expect(
      runtime.evaluateCurrentEligibility(
        tx,
        delivery("work_item.assigned", "work_item"),
      ),
    ).resolves.toMatchObject({ kind: "eligible" });
  });

  it("does not reconstruct the rollout boundary from process start after a restart", async () => {
    vi.stubEnv("TASKDESK_IMMEDIATE_EMAIL_CUTOFF_AT", "");
    mocks.historical = true;
    const runtime = immediateNotificationRuntime(vi.fn());
    await expect(
      runtime.evaluateCurrentEligibility(
        tx,
        delivery("work_item.assigned", "work_item"),
      ),
    ).resolves.toMatchObject({ kind: "eligible" });
  });

  it("rejects a bare or invalid cutoff without terminally suppressing deferred mail", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const invalid of ["2026-11-01 00:00:00", "not-a-date"]) {
      vi.stubEnv("TASKDESK_IMMEDIATE_EMAIL_CUTOFF_AT", invalid);
      expect(immediateEmailCutoffAt()).toBeNull();
      mocks.historical = true;
      await expect(
        immediateNotificationRuntime(vi.fn()).evaluateCurrentEligibility(
          tx,
          delivery("work_item.assigned", "work_item"),
        ),
      ).resolves.toMatchObject({ kind: "eligible" });
    }
    expect(warning).toHaveBeenCalledWith(
      "TASKDESK_IMMEDIATE_EMAIL_CUTOFF_AT is invalid; historical immediate-email cutoff disabled",
    );
    warning.mockRestore();
  });

  it("accepts only timezone-explicit ISO instants as the activation boundary", () => {
    for (const valid of [
      "2026-11-01T00:00:00Z",
      "2024-02-29T00:00:00Z",
      "2026-11-01T00:00Z",
      "2026-11-01T05:30:00+05:30",
      "2026-11-01T00:00:00.123-04:00",
    ]) {
      vi.stubEnv("TASKDESK_IMMEDIATE_EMAIL_CUTOFF_AT", valid);
      expect(immediateEmailCutoffAt()?.toISOString()).toBe(
        new Date(valid).toISOString(),
      );
    }
    for (const invalid of [
      "2026-11-01T00:00:00",
      "2026-11-01T00:00:00+0530",
      "2026-11-01T00:00:00+05:60",
      "2026-02-30T00:00:00Z",
      "2026-02-29T00:00:00Z",
      "2026-13-01T00:00:00Z",
    ]) {
      vi.stubEnv("TASKDESK_IMMEDIATE_EMAIL_CUTOFF_AT", invalid);
      expect(immediateEmailCutoffAt()).toBeNull();
    }
  });

  it("sends a fresh assigned email immediately and signs the winning scoped selector", async () => {
    mocks.findMostSpecificPreferenceRow.mockResolvedValue({
      scope: "project",
      enabled: true,
      digest: "off",
    });
    const send = vi.fn<typeof sendNotificationEmail>(async () => ({
      success: true,
    }));
    const runtime = immediateNotificationRuntime(send);
    await runtime.send(
      "notify.email",
      eligible("work_item.assigned").projection,
      {
        signal: new AbortController().signal,
        idempotencyKey: "test-idempotency",
        delivery: delivery("work_item.assigned", "work_item"),
      },
    );
    expect(send).toHaveBeenCalledOnce();
    const content = send.mock.calls[0]?.[2] as { preferenceUrl: string };
    expect(selectorFromEmailUrl(content.preferenceUrl)).toEqual({
      eventKind: "work_item.assigned",
      channel: "notify.email",
      scope: "project",
      scopeId: "project-1",
    });
  });

  it.each([
    ["workspace", "workspace-1"],
    ["global", null],
  ] as const)(
    "signs the exact winning %s preference without substitution",
    async (scope, scopeId) => {
      mocks.findMostSpecificPreferenceRow.mockResolvedValue(
        scope === "global"
          ? { scope: "global", enabled: true, digest: "off" }
          : { scope: "workspace", enabled: true, digest: "off" },
      );
      const send = vi.fn<typeof sendNotificationEmail>(async () => ({
        success: true,
      }));
      await immediateNotificationRuntime(send).send(
        "notify.email",
        eligible("work_item.assigned").projection,
        {
          signal: new AbortController().signal,
          idempotencyKey: `test-${scope}`,
          delivery: delivery("work_item.assigned", "work_item"),
        },
      );
      const content = send.mock.calls[0]?.[2] as { preferenceUrl: string };
      expect(selectorFromEmailUrl(content.preferenceUrl)).toMatchObject({
        scope,
        scopeId,
      });
    },
  );

  it("propagates quiet-hours deferral, digest-independent suppression and wrong-tenant scope loss", async () => {
    const until = new Date(Date.now() + 60_000);
    const runtime = immediateNotificationRuntime(vi.fn());
    for (const current of [
      { kind: "defer" as const, until, reason: "quiet_hours" as const },
      { kind: "suppress" as const, reason: "resource_scope_changed" },
      { kind: "suppress" as const, reason: "channel_disabled" },
    ]) {
      mocks.evaluateCurrent.mockResolvedValueOnce(current);
      await expect(
        runtime.evaluateCurrentEligibility(
          tx,
          delivery("work_item.assigned", "work_item"),
        ),
      ).resolves.toEqual(current);
    }
  });

  it("keeps destination failure transient and distinct from unsupported configuration", async () => {
    mocks.destination = false;
    const runtime = immediateNotificationRuntime(vi.fn());
    await expect(
      runtime.evaluateCurrentEligibility(
        tx,
        delivery("work_item.assigned", "work_item"),
      ),
    ).resolves.toEqual({
      kind: "unresolved",
      reason: "destination_unresolved",
    });
  });

  it("rejects signed-token scope tampering even when the signature is reused", () => {
    const now = Date.parse("2026-11-01T00:00:00Z");
    const token = signNotificationPreferenceLink(
      {
        audience: "agent",
        recipientPersonId: "person-1",
        selector: {
          eventKind: "work_item.assigned",
          channel: "notify.email",
          scope: "project",
          scopeId: "project-1",
        },
      },
      now,
    );
    const [payload, signature] = token.split(".");
    const claims = JSON.parse(
      Buffer.from(payload ?? "", "base64url").toString("utf8"),
    ) as { selector: Record<string, unknown> };
    const altered = Buffer.from(
      JSON.stringify({
        ...claims,
        selector: { ...claims.selector, scope: "global", scopeId: null },
      }),
    ).toString("base64url");
    expect(
      verifyNotificationPreferenceLink(`${altered}.${signature}`, "agent", now),
    ).toBeNull();
  });

  it("unifies defaults and digest eligibility with the canonical email matrix", () => {
    for (const eventKind of [
      "work_item.assigned",
      "work_item.unassigned",
      "work_item.mentioned",
      "sla.breached",
    ]) {
      expect(DEFAULT_ENABLED_EMAIL_EVENT_KINDS.has(eventKind)).toBe(true);
      expect(
        defaultExternalPreference(eventKind, "notify.email"),
      ).toMatchObject({ enabled: true, digest: "off" });
    }
    for (const eventKind of [
      "work_item.mentioned",
      "approval.expiring",
      "sla.breached",
      "report.export_ready",
    ])
      expect(IMMEDIATE_ONLY_EMAIL_EVENT_KINDS.has(eventKind)).toBe(true);
    expect(
      defaultExternalPreference("unknown.event", "notify.email").enabled,
    ).toBe(false);
  });

  it("fails closed when the budget row is missing or belongs to another project", async () => {
    const input = {
      resourceType: "project",
      resourceId: "project-1",
      eventKind: "budget.threshold_reached",
      workspaceId: "workspace-1",
      budgetId: "budget-1",
    };
    const missingTx = {
      execute: vi.fn(async () => ({ rows: [] })),
    } as unknown as DbTransaction;
    await expect(
      findCurrentNotificationResource(missingTx, input),
    ).resolves.toBeNull();

    const mismatchedTx = {
      execute: vi.fn(async () => ({
        rows: [
          {
            id: "project-1",
            workspaceId: "workspace-1",
            organisationId: "organisation-1",
            ownerPersonId: "person-1",
            budgetProjectId: "other-project",
          },
        ],
      })),
    } as unknown as DbTransaction;
    await expect(
      findCurrentNotificationResource(mismatchedTx, input),
    ).resolves.toBeNull();
  });

  it("batch-resolves same-project live and missing budget notices only through exact bindings", async () => {
    const selectRows = (
      rows: Array<Record<string, unknown>>,
    ): DbTransaction => {
      const chain = Object.assign(Promise.resolve(rows), {
        from: () => chain,
        innerJoin: () => chain,
        where: () => chain,
        limit: () => chain,
      });
      return { select: () => chain } as unknown as DbTransaction;
    };
    const identity = {
      userId: "user-1",
      personId: "person-1",
      side: "staff",
      organisationId: "organisation-1",
      portal: "agent",
      credential: "session",
      memberships: [],
      teamIds: [],
      reach: { kind: "membership" },
      authority: [],
    } as never;
    const request = {
      resourceType: "project" as const,
      resourceId: "project-1",
      eventKind: "budget.threshold_reached",
      workspaceId: "workspace-1",
      budgetId: "budget-1",
    };
    for (const row of [
      {
        budgetId: "other-budget",
        id: "project-1",
        workspaceId: "workspace-1",
      },
      {
        budgetId: "budget-1",
        id: "other-project",
        workspaceId: "workspace-1",
      },
      {
        budgetId: "budget-1",
        id: "project-1",
        workspaceId: "other-workspace",
      },
    ]) {
      await expect(
        findCurrentNotificationResources(selectRows([row]), identity, [
          request,
        ]),
      ).resolves.toEqual(new Map());
    }
    const matching = await findCurrentNotificationResources(
      selectRows([
        {
          budgetId: "budget-1",
          id: "project-1",
          workspaceId: "workspace-1",
          organisationId: "organisation-1",
          ownerPersonId: "person-1",
        },
      ]),
      identity,
      [request],
    );
    expect(
      matching.get(notificationBudgetResourceKey("project-1", "budget-1")),
    ).toMatchObject({
      projectId: "project-1",
      workspaceId: "workspace-1",
      ownerPersonId: "person-1",
    });

    const mixed = await findCurrentNotificationResources(
      selectRows([
        {
          budgetId: "budget-1",
          id: "project-1",
          workspaceId: "workspace-1",
          organisationId: "organisation-1",
          ownerPersonId: "person-1",
        },
      ]),
      identity,
      [request, { ...request, budgetId: "budget-deleted" }],
    );
    expect(
      mixed.get(notificationBudgetResourceKey("project-1", "budget-1")),
    ).toBeDefined();
    expect(
      mixed.get(notificationBudgetResourceKey("project-1", "budget-deleted")),
    ).toBeUndefined();
    expect(mixed.get("project\u0000project-1")).toBeUndefined();
  });
});
