import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  notifications: [] as Array<Record<string, unknown>>,
  navigate: vi.fn(),
  markAsRead: vi.fn(),
  toastInfo: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => mocks.navigate,
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: "en-US" },
  }),
}));
vi.mock("@/lib/toast", () => ({ toast: { info: mocks.toastInfo } }));
vi.mock("@/hooks/queries/notification/use-get-notifications", () => ({
  default: () => ({
    data: {
      pages: [
        {
          data: mocks.notifications,
          unreadCount: mocks.notifications.length,
        },
      ],
    },
  }),
}));
vi.mock("@/hooks/mutations/notification/use-clear-notifications", () => ({
  default: () => ({ mutate: vi.fn() }),
}));
vi.mock(
  "@/hooks/mutations/notification/use-mark-all-notifications-as-read",
  () => ({ default: () => ({ mutate: vi.fn() }) }),
);
vi.mock("@/hooks/mutations/notification/use-mark-notification-as-read", () => ({
  default: () => ({ mutate: mocks.markAsRead }),
}));
vi.mock("@/hooks/use-keyboard-shortcuts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/use-keyboard-shortcuts")>()),
  useRegisterShortcuts: () => {},
}));
vi.mock("@/lib/format", () => ({ formatRelativeTime: () => "1m" }));
// The menu sits behind a namespace boundary; these tests run with every string loaded.
vi.mock("@/lib/i18n", () => ({
  areAllNamespacesLoaded: () => true,
  whenAllNamespacesLoaded: () => Promise.resolve(),
}));

import { isLegacyTaskNotification } from "./notification-content";
import NotificationDropdown, {
  type NotificationDropdownRef,
} from "./notification-dropdown";

const base = {
  isRead: false,
  createdAt: "2026-11-01T00:00:00.000Z",
  title: null,
  content: null,
};

async function openMenu() {
  const ref = createRef<NotificationDropdownRef>();
  render(<NotificationDropdown ref={ref} />);
  await act(async () => ref.current?.toggle());
  return screen.findByRole("menu");
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  mocks.notifications = [];
});

describe("legacy task notification (never opens an old task URL)", () => {
  it("opens instance health from an operator anomaly", async () => {
    mocks.notifications = [
      {
        ...base,
        id: "anomaly",
        type: "operator_anomaly",
        resourceType: "instance",
        resourceId: "singleton",
        eventData: { rule: "stale_import" },
      },
    ];
    const menu = await openMenu();
    fireEvent.click(
      within(menu).getByText("notifications:events.operator_anomaly.title"),
    );
    expect(mocks.navigate).toHaveBeenCalledWith({ href: "/god-mode" });
  });
  it("is recognised only for a task resource with no canonical work item key", () => {
    expect(isLegacyTaskNotification({ resourceType: "task" })).toBe(true);
    expect(
      isLegacyTaskNotification({ resourceType: "task", workItemKey: null }),
    ).toBe(true);
    expect(
      isLegacyTaskNotification({ resourceType: "task", workItemKey: "HELP-1" }),
    ).toBe(false);
    expect(isLegacyTaskNotification({ resourceType: "comment" })).toBe(false);
  });

  it("shows the item as unavailable and a message instead of navigating", async () => {
    mocks.notifications = [
      {
        ...base,
        id: "n-legacy",
        type: "task_assigned",
        resourceType: "task",
        resourceId: "task-1",
        eventData: {
          workspaceId: "ws-1",
          projectId: "p-1",
          taskTitle: "Reset password",
        },
      },
    ];
    const menu = await openMenu();
    expect(within(menu).getByText("notifications:unavailable")).toBeVisible();

    fireEvent.click(within(menu).getByText(/task_assigned/));

    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(mocks.toastInfo).toHaveBeenCalledExactlyOnceWith(
      "notifications:unavailableMessage",
    );
    expect(mocks.markAsRead).toHaveBeenCalledExactlyOnceWith("n-legacy");
  });

  it("still opens the canonical work item when the notification has its key", async () => {
    mocks.notifications = [
      {
        ...base,
        id: "n-item",
        type: "task_assigned",
        resourceType: "task",
        resourceId: "task-1",
        workItemKey: "HELP-7",
        eventData: { workspaceId: "ws-1", projectId: "p-1" },
      },
    ];
    const menu = await openMenu();
    expect(
      within(menu).queryByText("notifications:unavailable"),
    ).not.toBeInTheDocument();

    fireEvent.click(within(menu).getByText(/task_assigned/));

    expect(mocks.toastInfo).not.toHaveBeenCalled();
    expect(mocks.navigate).toHaveBeenCalledOnce();
    const href = String(mocks.navigate.mock.calls[0]?.[0]?.href);
    expect(href).toContain("/agent/work-items/HELP-7");
    expect(href).not.toContain("/dashboard/workspace/");
  });

  it("NO-14: navigates a comment notification to its work item with the exact comment target", async () => {
    mocks.notifications = [
      {
        ...base,
        id: "n-comment",
        type: "task_comment",
        resourceType: "comment",
        resourceId: "cmt-42",
        workItemKey: "HELP-7",
        eventData: { workspaceId: "ws-1", projectId: "p-1" },
      },
    ];
    const menu = await openMenu();
    fireEvent.click(
      within(menu).getByText("notifications:events.task_comment.title"),
    );

    expect(mocks.navigate).toHaveBeenCalledOnce();
    expect(String(mocks.navigate.mock.calls[0]?.[0]?.href)).toBe(
      "/agent/work-items/HELP-7?comment=cmt-42",
    );
    expect(mocks.markAsRead).toHaveBeenCalledExactlyOnceWith("n-comment");
  });
});

describe("budget threshold notification", () => {
  it("opens the linked project's budget settings", async () => {
    mocks.notifications = [
      {
        ...base,
        id: "n-budget",
        type: "budget_threshold_reached",
        kind: "budget.threshold_reached",
        resourceType: "project",
        resourceId: "project-42",
      },
    ];
    const menu = await openMenu();
    fireEvent.click(within(menu).getByText(/budget_threshold_reached/));
    expect(mocks.navigate).toHaveBeenCalledWith({
      href: "/dashboard/settings/projects/project-42/budget",
    });
  });
});

describe("overdue prerequisite notification", () => {
  it("opens the project's Prerequisites tab", async () => {
    mocks.notifications = [
      {
        ...base,
        id: "n-prerequisite",
        type: "info",
        kind: "prerequisite.overdue",
        resourceType: "prerequisite",
        resourceId: "prerequisite-1",
        title: "Prerequisite overdue",
        content: "Sign the contract is overdue.",
        eventData: {
          projectKey: "atlas",
          prerequisiteTitle: "Sign the contract",
        },
      },
    ];
    const menu = await openMenu();
    expect(
      within(menu).getByText(
        "notifications:events.prerequisite_overdue.content",
      ),
    ).toBeTruthy();
    fireEvent.click(
      within(menu).getByText("notifications:events.prerequisite_overdue.title"),
    );
    expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith({
      href: "/agent/projects/atlas/prerequisites",
    });
    expect(mocks.markAsRead).toHaveBeenCalledExactlyOnceWith("n-prerequisite");
  });
});
