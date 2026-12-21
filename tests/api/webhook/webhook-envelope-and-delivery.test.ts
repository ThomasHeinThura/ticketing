import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  WEBHOOK_AUTO_DISABLE_AFTER_MS,
  WEBHOOK_EVENT_KEYS,
  WEBHOOK_EXCLUDED_W_EVENT_KEYS,
} from "../../../apps/api/src/webhook/constants";
import {
  nextFailureStreak,
  outcomeAfterAttempt,
  webhookEditorPath,
} from "../../../apps/api/src/webhook/delivery";
import {
  absoluteUrl,
  extractWebhookContextInput,
  type InternalEnvelope,
  isPlaceholderActorName,
  isStoredWebhookBodyDeliverable,
  pickSafeWebhookDisplayName,
  projectWebhookEnvelope,
  visibleChanges,
} from "../../../apps/api/src/webhook/envelope";
import { receivesEverything } from "../../../apps/api/src/webhook/reach";

const EVENTS_MD = fileURLToPath(
  new URL("../../../docs/technical/events.md", import.meta.url),
);

/** The W column of the events.md Catalogue, parsed rather than copied. */
function catalogueWebhookKeys(): string[] {
  const doc = readFileSync(EVENTS_MD, "utf8");
  const start = doc.indexOf("## Catalogue");
  const keys: string[] = [];
  for (const line of doc.slice(start).split("\n").slice(1)) {
    if (line.startsWith("## ")) break;
    const match = /^\| `([a-z_]+\.[a-z_]+)` \|/.exec(line);
    if (!match?.[1]) continue;
    const cells = line
      .slice(1, line.lastIndexOf("|"))
      .split("|")
      .map((cell) => cell.trim());
    if (cells[3]?.startsWith("✅")) keys.push(match[1]);
  }
  return keys;
}

describe("webhook events are the W column of events.md", () => {
  it("matches the catalogue W column minus the documented exclusions, both ways", () => {
    const catalogue = catalogueWebhookKeys();
    expect(catalogue.length).toBeGreaterThan(20);
    const excluded = new Set<string>(WEBHOOK_EXCLUDED_W_EVENT_KEYS);
    const deliverable = catalogue.filter((key) => !excluded.has(key));
    expect([...WEBHOOK_EVENT_KEYS].sort()).toEqual([...deliverable].sort());
    // Every exclusion is a real W-column key, so a rename cannot orphan the exclusion list.
    for (const key of excluded) expect(catalogue).toContain(key);
  });
});

describe("delivery outcome (WH-4, WH-5)", () => {
  it("is delivered on success at any attempt", () => {
    expect(outcomeAfterAttempt(1, true)).toEqual({ state: "delivered" });
    expect(outcomeAfterAttempt(6, true)).toEqual({ state: "delivered" });
  });

  it("retries with the documented backoff then dies after the sixth failed attempt", () => {
    expect(outcomeAfterAttempt(1, false)).toEqual({
      state: "pending",
      delayMs: 30_000,
    });
    expect(outcomeAfterAttempt(5, false)).toEqual({
      state: "pending",
      delayMs: 21_600_000,
    });
    expect(outcomeAfterAttempt(6, false)).toEqual({ state: "dead" });
  });
});

describe("continuous failure window (WH-7)", () => {
  const now = new Date("2026-10-23T12:00:00.000Z");

  it("starts the window at the first failure", () => {
    expect(
      nextFailureStreak({ failingSince: null, success: false, now }),
    ).toEqual({ failingSince: now, autoDisable: false });
  });

  it("does not disable just short of 24 hours", () => {
    const since = new Date(now.getTime() - WEBHOOK_AUTO_DISABLE_AFTER_MS + 1);
    expect(
      nextFailureStreak({ failingSince: since, success: false, now })
        .autoDisable,
    ).toBe(false);
  });

  it("disables at 24 hours of continuous failure", () => {
    const since = new Date(now.getTime() - WEBHOOK_AUTO_DISABLE_AFTER_MS);
    expect(
      nextFailureStreak({ failingSince: since, success: false, now })
        .autoDisable,
    ).toBe(true);
  });

  it("is reset by any success", () => {
    const since = new Date(now.getTime() - 2 * WEBHOOK_AUTO_DISABLE_AFTER_MS);
    expect(
      nextFailureStreak({ failingSince: since, success: true, now }),
    ).toEqual({ failingSince: null, autoDisable: false });
  });
});

const baseEnvelope: InternalEnvelope = {
  id: "evt_1",
  kind: "work_item.created",
  occurredAt: "2026-10-23T10:00:00.000Z",
  actor: { type: "person", id: "p1", name: "Jane Smith" },
  scope: { workspaceId: "ws1", projectId: "pr1" },
  payload: {
    key: "SUP-1",
    url: "/agent/work-items/SUP-1",
    typeId: "t1",
  },
};

describe("auto-disable notice link (WH-7)", () => {
  it("points at the agent webhook editor route, not a non-existent integrations path", () => {
    expect(webhookEditorPath("wh_1")).toBe(
      "/dashboard/settings/workspace/webhooks/wh_1",
    );
    expect(webhookEditorPath("a/b c")).toBe(
      "/dashboard/settings/workspace/webhooks/a%2Fb%20c",
    );
  });
});

describe("envelope projection", () => {
  const context = {
    instance: "https://ticket.example.com/",
    workItem: { key: "SUP-1", title: "Printer offline" },
    project: { key: "SUP", name: "Contoso Support" },
  };

  it("projects id, event, occurredAt, instance, actor and data with a url", () => {
    const projected = projectWebhookEnvelope(baseEnvelope, context);
    if (projected.kind !== "deliver") throw new Error("expected delivery");
    expect(projected.body).toMatchObject({
      id: "evt_1",
      event: "work_item.created",
      occurredAt: "2026-10-23T10:00:00.000Z",
      instance: "https://ticket.example.com/",
      actor: { id: "p1", name: "Jane Smith" },
      data: {
        workItem: {
          key: "SUP-1",
          title: "Printer offline",
          url: "https://ticket.example.com/agent/work-items/SUP-1",
          priority: null,
          stateName: null,
          assigneeName: null,
        },
        project: { key: "SUP", name: "Contoso Support" },
        url: "https://ticket.example.com/agent/work-items/SUP-1",
      },
    });
  });

  it("never sends the internal-only fields", () => {
    const projected = projectWebhookEnvelope(
      {
        ...baseEnvelope,
        causationId: "evt_0",
        depth: 3,
        originAutomationId: "am_1",
      } as InternalEnvelope,
      context,
    );
    if (projected.kind !== "deliver") throw new Error("expected delivery");
    const text = JSON.stringify(projected.body);
    expect(text).not.toContain("causationId");
    expect(text).not.toContain("depth");
    expect(text).not.toContain("originAutomationId");
  });

  it("renders a system actor as null", () => {
    const projected = projectWebhookEnvelope(
      { ...baseEnvelope, actor: { type: "system", id: null, name: "System" } },
      context,
    );
    if (projected.kind !== "deliver") throw new Error("expected delivery");
    expect(projected.body.actor).toBeNull();
  });

  it("puts SLA fields under `sla`", () => {
    const projected = projectWebhookEnvelope(
      {
        ...baseEnvelope,
        kind: "sla.breached",
        payload: {
          key: "SUP-1",
          url: "/agent/work-items/SUP-1",
          metric: "resolution",
          breachedByMinutes: 45,
        },
      },
      context,
    );
    if (projected.kind !== "deliver") throw new Error("expected delivery");
    expect(projected.body.data.sla).toEqual({
      metric: "resolution",
      breachedByMinutes: 45,
    });
  });

  it("drops internal change entries from work_item.updated (NO-19)", () => {
    const projected = projectWebhookEnvelope(
      {
        ...baseEnvelope,
        kind: "work_item.updated",
        payload: {
          key: "SUP-1",
          url: "/agent/work-items/SUP-1",
          changes: [
            { field: "title", from: "a", to: "b", visibility: "public" },
            { field: "costCentre", from: 1, to: 2, visibility: "internal" },
          ],
        },
      },
      context,
    );
    if (projected.kind !== "deliver") throw new Error("expected delivery");
    expect(JSON.stringify(projected.body)).not.toContain("costCentre");
    expect(JSON.stringify(projected.body)).toContain("title");
  });

  it("delivers nothing when every change is internal", () => {
    expect(
      projectWebhookEnvelope(
        {
          ...baseEnvelope,
          kind: "work_item.updated",
          payload: {
            key: "SUP-1",
            changes: [{ field: "x", visibility: "internal" }],
          },
        },
        context,
      ),
    ).toEqual({ kind: "nothing_visible" });
  });

  it("filters changes defensively", () => {
    expect(visibleChanges(undefined)).toEqual([]);
    expect(visibleChanges([null, 3, { field: "a" }])).toEqual([]);
    const publicChange = {
      field: "title",
      visibility: "public",
      to: "Visible title",
    };
    const changes = [
      publicChange,
      { field: "private", to: "INTERNAL_ONLY_VALUE", visibility: "internal" },
      { field: "unclassified", to: "UNCLASSIFIED_VALUE" },
      {
        field: "unknown",
        to: "UNKNOWN_VISIBILITY_VALUE",
        visibility: "unknown",
      },
      { visibility: "public", to: "MALFORMED_VALUE" },
      [],
    ];
    expect(visibleChanges(changes)).toEqual([publicChange]);
    const projected = projectWebhookEnvelope(
      {
        ...baseEnvelope,
        kind: "work_item.updated",
        payload: { key: "SUP-1", changes },
      },
      context,
    );
    if (projected.kind !== "deliver")
      throw new Error("expected public change delivery");
    expect(projected.body.data.details).toEqual({ changes: [publicChange] });
    expect(
      projectWebhookEnvelope(
        {
          ...baseEnvelope,
          kind: "work_item.updated",
          payload: { key: "SUP-1", changes: changes.slice(1) },
        },
        context,
      ),
    ).toEqual({ kind: "nothing_visible" });
  });

  it("makes only same-origin relative links absolute", () => {
    expect(absoluteUrl("https://x.test/", "/agent/a")).toBe(
      "https://x.test/agent/a",
    );
    expect(absoluteUrl("https://x.test", "https://y.test/a")).toBe(
      "https://y.test/a",
    );
    expect(absoluteUrl("https://x.test", "javascript:1")).toBeNull();
    expect(absoluteUrl("https://x.test", 5)).toBeNull();
  });

  it("projects additive workItem priority, stateName and assigneeName", () => {
    const projected = projectWebhookEnvelope(baseEnvelope, {
      ...context,
      workItem: {
        key: "SUP-1",
        title: "Printer offline",
        priority: "medium",
        stateName: "In Progress",
        assigneeName: "Thomas Hein Thura",
      },
    });
    if (projected.kind !== "deliver") throw new Error("expected delivery");
    expect(projected.body.data.workItem).toEqual({
      key: "SUP-1",
      title: "Printer offline",
      url: "https://ticket.example.com/agent/work-items/SUP-1",
      priority: "medium",
      stateName: "In Progress",
      assigneeName: "Thomas Hein Thura",
    });
  });

  it("picks normal display names and rejects empty or mailbox-shaped candidates", () => {
    expect(pickSafeWebhookDisplayName("Alice Smith", null)).toBe("Alice Smith");
    expect(pickSafeWebhookDisplayName("Bob (Ops)", null)).toBe("Bob (Ops)");
    expect(pickSafeWebhookDisplayName("Alex Example")).toBe("Alex Example");
    expect(pickSafeWebhookDisplayName("Ops @ Team")).toBe("Ops @ Team");
    expect(pickSafeWebhookDisplayName("Alex <internal>")).toBe(
      "Alex <internal>",
    );
    expect(pickSafeWebhookDisplayName("@example.com")).toBe("@example.com");
    expect(pickSafeWebhookDisplayName("foo@bar")).toBe("foo@bar");
    expect(pickSafeWebhookDisplayName("user@-bad.com")).toBe("user@-bad.com");
    expect(pickSafeWebhookDisplayName(null, "sign-in@example.com")).toBeNull();
    expect(pickSafeWebhookDisplayName("alice@example.com")).toBeNull();
    expect(pickSafeWebhookDisplayName("alex'@example.com")).toBeNull();
    expect(pickSafeWebhookDisplayName("ops+alert!@sub.example.com")).toBeNull();
    expect(pickSafeWebhookDisplayName("ALEX@EXAMPLE.COM")).toBeNull();
    expect(pickSafeWebhookDisplayName("Alex x@example.com")).toBeNull();
    for (const mailbox of [
      "josé@example.com",
      "မောင်@example.com",
      "user@münchen.de",
      "user@例え.jp",
      "user@exämple.com",
      "user@exa\u0308mple.com",
      "user@例え。jp",
      "Contact user@example.com: urgent",
      "Contact user@example.com!",
      "Alex <josé@example.com>",
      "Alex (user@münchen.de)",
      "user@example.com.",
    ]) {
      expect(pickSafeWebhookDisplayName(mailbox)).toBeNull();
    }
    for (const safeName of ["Alice @ Eng", "Team A", "O'Connor"]) {
      expect(pickSafeWebhookDisplayName(safeName)).toBe(safeName);
    }
    expect(
      pickSafeWebhookDisplayName("sign-in@example.com", "sign-in@example.com"),
    ).toBeNull();
    expect(
      pickSafeWebhookDisplayName("Alex Example <alex@example.com>"),
    ).toBeNull();
    expect(pickSafeWebhookDisplayName("Alex (alex@example.com)")).toBeNull();
    expect(
      pickSafeWebhookDisplayName("Alex Example <alex'@example.com>"),
    ).toBeNull();
    expect(pickSafeWebhookDisplayName("Alex (alex'@example.com)")).toBeNull();
    expect(
      pickSafeWebhookDisplayName(
        "Alex Example <alex@example.com>",
        "Alex Example",
      ),
    ).toBe("Alex Example");
    expect(
      pickSafeWebhookDisplayName("sign-in@example.com", "Alice Smith"),
    ).toBe("Alice Smith");
    expect(pickSafeWebhookDisplayName(" ", "")).toBeNull();
  });

  it("rejects supplementary-plane IDN domains and trailing IDN dot separators", () => {
    // A supplementary-plane Unicode letter in an internationalised domain is a
    // surrogate pair in UTF-16; the scan must not truncate halfway through it.
    for (const mailbox of [
      "user@𐐀.com",
      "user@𐐀𐐨.com",
      "user@ex𐐀ample.com",
      "Alex <user@𐐀.com>",
      "user@example.com。",
      "user@example.com．",
      "user@example.com｡",
      "user@例え.jp。",
      "user@例え。jp。",
      "user@example.com..",
      "user@example.com.。。",
    ]) {
      expect(pickSafeWebhookDisplayName(mailbox)).toBeNull();
    }
    // Fallback candidates take the same guard.
    expect(pickSafeWebhookDisplayName(null, "user@𐐀.com")).toBeNull();
    expect(pickSafeWebhookDisplayName(null, "user@example.com。")).toBeNull();
    expect(pickSafeWebhookDisplayName("user@𐐀.com", "Alice Smith")).toBe(
      "Alice Smith",
    );
    // Benign names, including supplementary-plane letters without any
    // mailbox shape, keep passing through untouched.
    for (const safeName of [
      "Alice 𐐀 Smith",
      "Ops @ Team",
      "user@𐐀",
      "user@𐐀.",
    ]) {
      expect(pickSafeWebhookDisplayName(safeName)).toBe(safeName);
    }
  });

  it("never projects a supplementary-plane or trailing-separator mailbox through the actor fallback", () => {
    for (const mailbox of ["user@𐐀.com", "user@example.com。"]) {
      const projected = projectWebhookEnvelope(
        {
          ...baseEnvelope,
          actor: { type: "person", id: "p1", name: "TaskDesk actor" },
        },
        { ...context, actorName: mailbox },
      );
      if (projected.kind !== "deliver") throw new Error("expected delivery");
      expect(projected.body.actor).toEqual({
        id: "p1",
        name: "TaskDesk actor",
      });
    }
    for (const mailbox of ["user@𐐀.com", "user@example.com。"]) {
      const projected = projectWebhookEnvelope(
        {
          ...baseEnvelope,
          actor: { type: "person", id: "p1", name: mailbox },
        },
        { ...context, actorName: "Thomas Hein Thura" },
      );
      if (projected.kind !== "deliver") throw new Error("expected delivery");
      expect(projected.body.actor).toEqual({
        id: "p1",
        name: "Thomas Hein Thura",
      });
    }
  });

  it("never emits a mailbox-shaped actor or assignee name", () => {
    const unsafeContext = {
      ...context,
      actorName: "Alex Example <alex'@example.com>",
      workItem: {
        key: "SUP-1",
        title: "Printer offline",
        assigneeName: "Alex (alex'@example.com)",
      },
    };
    const person = projectWebhookEnvelope(
      {
        ...baseEnvelope,
        actor: { type: "person", id: "p1", name: "TaskDesk actor" },
      },
      unsafeContext,
    );
    if (person.kind !== "deliver") throw new Error("expected delivery");
    expect(person.body.actor).toEqual({ id: "p1", name: "TaskDesk actor" });
    expect(person.body.data.workItem).toMatchObject({ assigneeName: null });
    expect(JSON.stringify(person.body)).not.toContain("@example.com");

    const apiKey = projectWebhookEnvelope(
      {
        ...baseEnvelope,
        actor: { type: "api_key", id: "p1", name: "API key actor" },
      },
      unsafeContext,
    );
    if (apiKey.kind !== "deliver") throw new Error("expected delivery");
    expect(apiKey.body.actor).toEqual({ id: "p1", name: "API key actor" });

    const directEmail = projectWebhookEnvelope(
      {
        ...baseEnvelope,
        actor: { type: "person", id: "p1", name: "sign-in@example.com" },
      },
      { ...context, actorName: null },
    );
    if (directEmail.kind !== "deliver") throw new Error("expected delivery");
    expect(directEmail.body.actor).toEqual({
      id: "p1",
      name: "TaskDesk actor",
    });

    const directMailbox = projectWebhookEnvelope(
      {
        ...baseEnvelope,
        actor: {
          type: "person",
          id: "p1",
          name: "Alex Example <alex@example.com>",
        },
      },
      { ...context, actorName: null },
    );
    if (directMailbox.kind !== "deliver") throw new Error("expected delivery");
    expect(directMailbox.body.actor).toEqual({
      id: "p1",
      name: "TaskDesk actor",
    });

    for (const unsafeActorName of [
      "alex'@example.com",
      "ops+alert!@sub.example.com",
      "Alex Example <alex'@example.com>",
      "Alex (alex'@example.com)",
    ]) {
      const directPunctuation = projectWebhookEnvelope(
        {
          ...baseEnvelope,
          actor: { type: "person", id: "p1", name: unsafeActorName },
        },
        { ...context, actorName: null },
      );
      if (directPunctuation.kind !== "deliver") {
        throw new Error("expected delivery");
      }
      expect(directPunctuation.body.actor).toEqual({
        id: "p1",
        name: "TaskDesk actor",
      });
    }

    const resolved = projectWebhookEnvelope(
      {
        ...baseEnvelope,
        actor: { type: "person", id: "p1", name: "sign-in@example.com" },
      },
      { ...context, actorName: "Directory Name" },
    );
    if (resolved.kind !== "deliver") throw new Error("expected delivery");
    expect(resolved.body.actor).toEqual({ id: "p1", name: "Directory Name" });

    for (const fallbackName of ["josé@example.com", "user@münchen.de"]) {
      const unsafeFallback = projectWebhookEnvelope(
        {
          ...baseEnvelope,
          actor: { type: "person", id: "p1", name: "TaskDesk actor" },
        },
        { ...context, actorName: fallbackName },
      );
      if (unsafeFallback.kind !== "deliver")
        throw new Error("expected delivery");
      expect(unsafeFallback.body.actor).toEqual({
        id: "p1",
        name: "TaskDesk actor",
      });
      expect(JSON.stringify(unsafeFallback.body)).not.toContain(fallbackName);
    }
  });

  it("delivers work_item.commented only when visibility is explicitly public", () => {
    const commentPayload = {
      key: "SUP-1",
      url: "/agent/work-items/SUP-1",
      commentId: "comment_1",
    };
    const publicComment = projectWebhookEnvelope(
      {
        ...baseEnvelope,
        kind: "work_item.commented",
        payload: { ...commentPayload, visibility: "public" },
      },
      context,
    );
    if (publicComment.kind !== "deliver")
      throw new Error("expected public comment delivery");
    expect(publicComment.body.data.details).toEqual({
      commentId: "comment_1",
      visibility: "public",
    });
    expect(publicComment.body.data.workItem).toMatchObject({
      key: "SUP-1",
      title: "Printer offline",
    });

    for (const payload of [
      { ...commentPayload, visibility: "internal" },
      commentPayload,
    ]) {
      expect(
        projectWebhookEnvelope(
          {
            ...baseEnvelope,
            kind: "work_item.commented",
            payload,
          },
          context,
        ),
      ).toEqual({ kind: "nothing_visible" });
    }
  });

  it("classifies stored comment bodies by their projected details visibility", () => {
    const body = (details: unknown) => ({ data: { details } });
    expect(
      isStoredWebhookBodyDeliverable(
        "work_item.commented",
        body({ visibility: "public" }),
      ),
    ).toBe(true);
    expect(
      isStoredWebhookBodyDeliverable(
        "work_item.commented",
        body({ visibility: "internal" }),
      ),
    ).toBe(false);
    expect(
      isStoredWebhookBodyDeliverable("work_item.commented", body({})),
    ).toBe(false);
    expect(isStoredWebhookBodyDeliverable("work_item.commented", null)).toBe(
      false,
    );
    expect(isStoredWebhookBodyDeliverable("work_item.created", body({}))).toBe(
      true,
    );
  });

  it("hydrates work_item.transitioned state names while preserving NO-19 note filtering", () => {
    const transitionEnvelope: InternalEnvelope = {
      ...baseEnvelope,
      kind: "work_item.transitioned",
      payload: {
        key: "SUP-1",
        url: "/agent/work-items/SUP-1",
        fromStateId: "st_1",
        toStateId: "st_2",
        workflowVersion: 1,
        note: "secret internal note",
        noteVisibility: "internal",
      },
    };
    const projected = projectWebhookEnvelope(transitionEnvelope, {
      ...context,
      transitionStates: {
        fromStateName: "Backlog",
        toStateName: "In Progress",
      },
    });
    if (projected.kind !== "deliver") throw new Error("expected delivery");
    expect(projected.body.data.details).toEqual({
      fromStateId: "st_1",
      fromStateName: "Backlog",
      toStateId: "st_2",
      toStateName: "In Progress",
      workflowVersion: 1,
      noteVisibility: "internal",
    });

    // Preserves explicit payload state names if already supplied.
    const explicit = projectWebhookEnvelope(
      {
        ...transitionEnvelope,
        payload: {
          ...transitionEnvelope.payload,
          fromStateName: "Explicit From",
          toStateName: "Explicit To",
        },
      },
      {
        ...context,
        transitionStates: {
          fromStateName: "Ignored From",
          toStateName: "Ignored To",
        },
      },
    );
    if (explicit.kind !== "deliver") throw new Error("expected delivery");
    expect(explicit.body.data.details).toMatchObject({
      fromStateName: "Explicit From",
      toStateName: "Explicit To",
    });

    // Defaults unresolved state names to null when state IDs are present.
    const unresolved = projectWebhookEnvelope(transitionEnvelope, context);
    if (unresolved.kind !== "deliver") throw new Error("expected delivery");
    expect(unresolved.body.data.details).toMatchObject({
      fromStateId: "st_1",
      fromStateName: null,
      toStateId: "st_2",
      toStateName: null,
    });

    // Does not add state name keys when state IDs are absent.
    const noStateIds = projectWebhookEnvelope(
      {
        ...baseEnvelope,
        kind: "work_item.transitioned",
        payload: { key: "SUP-1", url: "/agent/work-items/SUP-1" },
      },
      {
        ...context,
        transitionStates: { fromStateName: "Backlog", toStateName: "Done" },
      },
    );
    if (noStateIds.kind !== "deliver") throw new Error("expected delivery");
    expect(noStateIds.body.data.details).toEqual({});
  });

  it("replaces placeholder actor names with context.actorName and preserves explicit actor names", () => {
    expect(isPlaceholderActorName("")).toBe(true);
    expect(isPlaceholderActorName("   ")).toBe(true);
    expect(isPlaceholderActorName("TaskDesk actor")).toBe(true);
    expect(isPlaceholderActorName("API key actor")).toBe(true);
    expect(isPlaceholderActorName("sign-in@example.com")).toBe(true);
    expect(isPlaceholderActorName("alex'@example.com")).toBe(true);
    expect(isPlaceholderActorName("Alex Example <alex@example.com>")).toBe(
      true,
    );
    expect(isPlaceholderActorName("Alex Example <alex'@example.com>")).toBe(
      true,
    );
    expect(isPlaceholderActorName("Jane Smith")).toBe(false);

    for (const placeholder of ["TaskDesk actor", "API key actor", "", "  "]) {
      const projected = projectWebhookEnvelope(
        {
          ...baseEnvelope,
          actor: { type: "person", id: "p1", name: placeholder },
        },
        { ...context, actorName: "Thomas Hein Thura" },
      );
      if (projected.kind !== "deliver") throw new Error("expected delivery");
      expect(projected.body.actor).toEqual({
        id: "p1",
        name: "Thomas Hein Thura",
      });
    }

    for (const explicitName of [
      "Jane Smith",
      "Customer",
      "Auto-triage rule",
      "Ops @ Team",
    ]) {
      const projected = projectWebhookEnvelope(
        {
          ...baseEnvelope,
          actor: { type: "person", id: "p1", name: explicitName },
        },
        { ...context, actorName: "Someone Else" },
      );
      if (projected.kind !== "deliver") throw new Error("expected delivery");
      expect(projected.body.actor).toEqual({ id: "p1", name: explicitName });
    }

    const fallback = projectWebhookEnvelope(
      {
        ...baseEnvelope,
        actor: { type: "person", id: "p1", name: "TaskDesk actor" },
      },
      { ...context, actorName: null },
    );
    if (fallback.kind !== "deliver") throw new Error("expected delivery");
    expect(fallback.body.actor).toEqual({ id: "p1", name: "TaskDesk actor" });

    const sys = projectWebhookEnvelope(
      { ...baseEnvelope, actor: { type: "system", id: null, name: "" } },
      { ...context, actorName: "Thomas Hein Thura" },
    );
    if (sys.kind !== "deliver") throw new Error("expected delivery");
    expect(sys.body.actor).toBeNull();
  });

  it("extracts transition state IDs only for work_item.transitioned", () => {
    const transitionInput = extractWebhookContextInput(
      {
        ...baseEnvelope,
        kind: "work_item.transitioned",
        payload: {
          key: " SUP-1 ",
          fromStateId: "st_1",
          toStateId: "st_2",
        },
      },
      { workspaceId: "ws1", projectId: "pr1", instance: "https://x.test" },
    );
    expect(transitionInput).toEqual({
      kind: "work_item.transitioned",
      workspaceId: "ws1",
      projectId: "pr1",
      instance: "https://x.test",
      workItemKey: "SUP-1",
      actor: baseEnvelope.actor,
      fromStateId: "st_1",
      toStateId: "st_2",
    });

    const otherInput = extractWebhookContextInput(
      {
        ...baseEnvelope,
        kind: "work_item.updated",
        payload: {
          key: "SUP-1",
          fromStateId: "st_1",
          toStateId: "st_2",
        },
      },
      { workspaceId: "ws1", projectId: "pr1", instance: "https://x.test" },
    );
    expect(otherInput.fromStateId).toBeNull();
    expect(otherInput.toStateId).toBeNull();
  });
});

describe("WH-14/WH-15 'receives everything'", () => {
  const none = { reach: { kind: "membership" as const }, memberships: [] };

  it("is true for instance-wide reach and for sees_all on this workspace only", () => {
    expect(
      receivesEverything({ reach: { kind: "all" }, memberships: [] }, "ws1"),
    ).toBe(true);
    expect(
      receivesEverything(
        {
          reach: { kind: "membership" },
          memberships: [{ scope: "workspace", scopeId: "ws1", seesAll: true }],
        },
        "ws1",
      ),
    ).toBe(true);
    expect(
      receivesEverything(
        {
          reach: { kind: "membership" },
          memberships: [{ scope: "workspace", scopeId: "ws2", seesAll: true }],
        },
        "ws1",
      ),
    ).toBe(false);
  });

  it("is false for an ordinary member, even with project memberships", () => {
    expect(receivesEverything(none, "ws1")).toBe(false);
    expect(
      receivesEverything(
        {
          reach: { kind: "membership" },
          memberships: [{ scope: "project", scopeId: "pr1", seesAll: false }],
        },
        "ws1",
      ),
    ).toBe(false);
  });
});
