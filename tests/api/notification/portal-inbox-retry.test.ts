import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  listImpl: vi.fn(),
  admitImpl: vi.fn(),
  resolveTargetsImpl: vi.fn(),
}));

vi.mock("../../../apps/api/src/auth", () => ({
  portalForHost: () => "customer",
}));

vi.mock("../../../apps/api/src/feature-flag/enforce", () => ({
  customerPortalScope: async () => ({
    instanceEnabled: true,
    workspaces: new Map(),
    projects: new Map(),
  }),
}));

vi.mock("../../../apps/api/src/permissions/resolve-identity", () => ({
  resolveIdentity: async () => ({
    side: "customer",
    userId: "user-1",
    personId: "person-1",
  }),
}));

vi.mock("../../../apps/api/src/utils/require-session-only", () => ({
  requireSessionOnly: () => async (_c: unknown, next: () => Promise<void>) =>
    next(),
}));

vi.mock("../../../apps/api/src/notification/inbox.repository", () => ({
  decodeNotificationInboxCursor: () => null,
  listVisibleNotificationInbox: state.listImpl,
  markOwnReadableNotificationRead: vi.fn(),
  markReadableNotificationsRead: vi.fn(),
}));

vi.mock("../../../apps/api/src/notification/portal-inbox-repository", () => ({
  admitPortalNotifications: state.admitImpl,
  resolvePortalNotificationTargets: state.resolveTargetsImpl,
}));

import { portalNotificationRouter } from "../../../apps/api/src/notification/portal-inbox";

function makeApp() {
  const app = new Hono<{
    Variables: {
      userId: string;
      session: { portal: string };
      apiKey?: unknown;
    };
  }>();
  app.onError((err) => {
    throw err;
  });
  app.use("*", async (c, next) => {
    c.set("userId", "user-1");
    c.set("session", { portal: "customer" });
    await next();
  });
  app.route("/api/portal/notification", portalNotificationRouter);
  return app;
}

function row(id: string, isRead = false) {
  return {
    notification: {
      id,
      kind: "submission.replied",
      isRead,
      createdAt: new Date("2026-12-26T00:00:00.000Z"),
    },
    projectId: "proj-1",
    workspaceId: "ws-1",
  };
}

describe("portal inbox target map resets on transaction retry (R3-M1)", () => {
  beforeEach(() => {
    state.listImpl.mockReset();
    state.admitImpl.mockReset();
    state.resolveTargetsImpl.mockReset();
    state.admitImpl.mockImplementation(
      async (rows: Array<{ notification: { id: string } }>) =>
        new Set(rows.map((r) => r.notification.id)),
    );
    state.resolveTargetsImpl.mockImplementation(
      async (rows: Array<{ notification: { id: string } }>) =>
        new Map(
          rows.map((r) => [
            r.notification.id,
            {
              targetKind: "submission" as const,
              requestRef: `ref-${r.notification.id}`,
              commentId: null,
            },
          ]),
        ),
    );
  });

  it("clears retained targets when retry runs count and page under a new tx", async () => {
    state.listImpl.mockImplementation(
      async (params: {
        admit: (
          rows: ReturnType<typeof row>[],
          tx: unknown,
          phase: "count" | "page",
        ) => Promise<Set<string>>;
      }) => {
        const tx1 = { attempt: 1 };
        await params.admit([row("A")], tx1, "count");
        await params.admit([row("A")], tx1, "page");

        // Simulated 40001 retry with a new transaction object and new snapshot.
        const tx2 = { attempt: 2 };
        const countIds = await params.admit([row("B"), row("C")], tx2, "count");
        const pageIds = await params.admit([row("B"), row("C")], tx2, "page");
        expect(countIds).toEqual(new Set(["B", "C"]));
        expect(pageIds).toEqual(new Set(["B", "C"]));
        return {
          rows: [row("B")],
          unreadCount: 2,
          nextCursor: "cursor-B",
        };
      },
    );

    const res = await makeApp().request(
      "/api/portal/notification/v2/inbox?limit=1&filter=all",
      {
        headers: { host: "portal.localhost" },
      },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: Array<{ id: string; requestRef: string }>;
      unreadCount: number;
      hasMore: boolean;
      nextCursor: string | null;
    };
    expect(body.data.map((item) => item.id)).toEqual(["B"]);
    expect(body.data[0]?.requestRef).toBe("ref-B");
    expect(body.unreadCount).toBe(2);
    expect(body.hasMore).toBe(true);
    expect(body.nextCursor).toBe("cursor-B");
  });

  it("clears retained targets when retry has zero unread rows and enters directly on page", async () => {
    state.listImpl.mockImplementation(
      async (params: {
        admit: (
          rows: ReturnType<typeof row>[],
          tx: unknown,
          phase: "count" | "page",
        ) => Promise<Set<string>>;
      }) => {
        const tx1 = { attempt: 1 };
        await params.admit([row("A")], tx1, "page");

        // Simulated 40001 retry where unread count is empty (admit not called for count).
        const tx2 = { attempt: 2 };
        const pageIds = await params.admit([row("B", true)], tx2, "page");
        expect(pageIds).toEqual(new Set(["B"]));
        return {
          rows: [row("B", true)],
          unreadCount: 0,
          nextCursor: null,
        };
      },
    );

    const res = await makeApp().request(
      "/api/portal/notification/v2/inbox?limit=1&filter=all",
      {
        headers: { host: "portal.localhost" },
      },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: Array<{ id: string; requestRef: string }>;
      unreadCount: number;
      hasMore: boolean;
      nextCursor: string | null;
    };
    expect(body.data.map((item) => item.id)).toEqual(["B"]);
    expect(body.data[0]?.requestRef).toBe("ref-B");
    expect(body.unreadCount).toBe(0);
    expect(body.hasMore).toBe(false);
    expect(body.nextCursor).toBeNull();
  });
});
