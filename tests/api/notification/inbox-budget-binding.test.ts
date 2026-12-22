import { describe, expect, it, vi } from "vitest";

vi.mock("../../../apps/api/src/database", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../../apps/api/src/database")>();
  return {
    ...actual,
    default: {
      transaction: vi.fn(),
    },
  };
});

import { nativeNotificationResourceRequests } from "../../../apps/api/src/notification/inbox.repository";

function budgetInboxRow(budgetId: string | null) {
  return {
    id: `notice-${budgetId ?? "missing"}`,
    userId: "user-1",
    personId: "person-1",
    type: "info",
    isRead: false,
    resourceId: "project-1",
    resourceType: "project",
    eventId: `event-${budgetId ?? "missing"}`,
    kind: "budget.threshold_reached",
    readAt: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
    eventKind: null,
    scopeWorkspaceId: "workspace-1",
    scopeProjectId: "project-1",
    budgetId,
  };
}

describe("serving inbox budget bindings", () => {
  it("carries same-project notices as distinct exact budget resource requests", () => {
    expect(
      nativeNotificationResourceRequests([
        budgetInboxRow("budget-live"),
        budgetInboxRow("budget-deleted"),
      ]),
    ).toEqual([
      {
        resourceType: "project",
        resourceId: "project-1",
        eventKind: "budget.threshold_reached",
        workspaceId: "workspace-1",
        budgetId: "budget-live",
      },
      {
        resourceType: "project",
        resourceId: "project-1",
        eventKind: "budget.threshold_reached",
        workspaceId: "workspace-1",
        budgetId: "budget-deleted",
      },
    ]);
  });

  it("fails closed without an exact envelope project and budget binding", () => {
    const missing = budgetInboxRow(null);
    const mismatched = {
      ...budgetInboxRow("budget-live"),
      scopeProjectId: "other-project",
    };
    const wrongWorkspace = {
      ...budgetInboxRow("budget-live"),
      scopeWorkspaceId: null,
    };
    expect(
      nativeNotificationResourceRequests([missing, mismatched, wrongWorkspace]),
    ).toEqual([]);
  });
});
