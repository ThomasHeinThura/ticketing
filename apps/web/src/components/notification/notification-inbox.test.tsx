import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { useSyncExternalStore } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { translate } from "@/test/en-translation";
import type { Notification } from "@/types/notification";
import NotificationInbox from "./notification-inbox";

const mocks = vi.hoisted(() => ({
  open: vi.fn(),
  markRead: vi.fn(),
  markUnread: vi.fn(),
  notifications: [] as Notification[],
  listeners: new Set<() => void>(),
  revision: 0,
  pending: false,
  clearError: false,
  clearCalls: 0,
  clearResolvers: [] as Array<{ resolve: () => void; reject: () => void }>,
  emit: () => {
    mocks.revision += 1;
    mocks.listeners.forEach((listener) => {
      listener();
    });
  },
}));

vi.mock("@/hooks/queries/notification/use-get-notifications", () => ({
  default: (filter: string) => {
    useSyncExternalStore(
      (listener) => {
        mocks.listeners.add(listener);
        return () => mocks.listeners.delete(listener);
      },
      () => mocks.revision,
    );
    const data =
      filter === "read"
        ? mocks.notifications.filter((item) => item.isRead)
        : filter === "unread"
          ? mocks.notifications.filter((item) => !item.isRead)
          : mocks.notifications;
    return {
      data: {
        pages: [
          {
            data,
            unreadCount: mocks.notifications.filter((item) => !item.isRead)
              .length,
          },
        ],
      },
      isLoading: false,
      isError: false,
      refetch: vi.fn(),
      hasNextPage: false,
      fetchNextPage: vi.fn(),
      isFetchingNextPage: false,
    };
  },
}));
vi.mock(
  "@/hooks/mutations/notification/use-mark-all-notifications-as-read",
  () => ({
    default: () => ({ mutate: vi.fn(), isPending: false }),
  }),
);
vi.mock("@/hooks/mutations/notification/use-mark-notification-as-read", () => ({
  default: () => ({
    mutate: (id: string) => {
      mocks.markRead(id);
      mocks.notifications = mocks.notifications.map((item) =>
        item.id === id ? { ...item, isRead: true } : item,
      );
      mocks.emit();
    },
  }),
}));
vi.mock(
  "@/hooks/mutations/notification/use-mark-notification-as-unread",
  () => ({
    default: () => ({
      mutate: (id: string) => {
        mocks.markUnread(id);
        mocks.notifications = mocks.notifications.map((item) =>
          item.id === id ? { ...item, isRead: false } : item,
        );
        mocks.emit();
      },
    }),
  }),
);
vi.mock("@/hooks/mutations/notification/use-clear-notifications", () => ({
  default: () => ({
    mutateAsync: (filter: string) => {
      mocks.clearCalls += 1;
      mocks.pending = true;
      mocks.clearError = false;
      mocks.emit();
      return new Promise<void>((resolve, reject) => {
        mocks.clearResolvers.push({
          resolve: () => {
            mocks.notifications =
              filter === "read"
                ? mocks.notifications.filter((item) => !item.isRead)
                : [];
            mocks.pending = false;
            mocks.clearError = false;
            mocks.emit();
            resolve();
          },
          reject: () => {
            mocks.pending = false;
            mocks.clearError = true;
            mocks.emit();
            reject(new Error("clear failed"));
          },
        });
      });
    },
    reset: () => {
      mocks.clearError = false;
      mocks.emit();
    },
    get isPending() {
      return mocks.pending;
    },
    get isError() {
      return mocks.clearError;
    },
  }),
}));
vi.mock(
  "@/components/notification/notification-content",
  async (importOriginal) => {
    const actual =
      await importOriginal<typeof import("./notification-content")>();
    return { ...actual, useNotificationClick: () => mocks.open };
  },
);
vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => {} },
  useTranslation: () => ({
    t: (key: string) => translate(key),
    i18n: { language: "en-US" },
  }),
}));

function sampleNotification(): Notification {
  return {
    id: "notification-1",
    type: "task_created",
    title: "A new task",
    content: "Review the project plan",
    createdAt: "2026-12-20T12:00:00.000Z",
    isRead: false,
    eventData: null,
  } as Notification;
}

beforeEach(() => {
  vi.stubGlobal("matchMedia", (media: string) => ({
    matches: false,
    media,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  mocks.listeners.clear();
  mocks.pending = false;
  mocks.clearError = false;
  mocks.clearCalls = 0;
  mocks.clearResolvers = [];
  mocks.notifications = [sampleNotification()];
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("NotificationInbox split preview", () => {
  it("shows the selected notification and exposes preview actions", () => {
    render(<NotificationInbox filter="all" onFilterChange={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: /A new task/ }));
    expect(screen.getByRole("heading", { name: "A new task" })).toBeVisible();
    expect(
      screen.queryByText(mocks.notifications[0]?.type ?? "", { exact: false }),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Open target" }));
    expect(mocks.open).toHaveBeenCalledWith(mocks.notifications[0]);
    fireEvent.click(
      within(
        screen.getByRole("dialog", { name: "Notification preview" }),
      ).getByRole("button", { name: "Mark read" }),
    );
    expect(mocks.markRead).toHaveBeenCalledWith("notification-1");
  });

  it("moves focus to the filter when an action removes the last row", async () => {
    render(<NotificationInbox filter="unread" onFilterChange={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: /A new task/ }));
    const action = within(
      screen.getByRole("region", { name: "Notification preview" }),
    ).getByRole("button", { name: "Mark read" });
    action.focus();
    fireEvent.click(action);
    await waitFor(() =>
      expect(screen.getByRole("tab", { name: /Unread/ })).toHaveFocus(),
    );
  });

  it("updates the preview action after marking an unread item read", () => {
    render(<NotificationInbox filter="all" onFilterChange={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: /A new task/ }));
    const preview = screen.getByRole("region", {
      name: "Notification preview",
    });
    fireEvent.click(within(preview).getByRole("button", { name: "Mark read" }));
    expect(
      within(preview).getByRole("button", { name: "Mark unread" }),
    ).toBeVisible();
  });

  it("removes a read item after marking it unread and keeps the other read item", () => {
    mocks.notifications = [
      {
        ...sampleNotification(),
        id: "read-first",
        title: "First read",
        isRead: true,
      },
      {
        ...sampleNotification(),
        id: "read-second",
        title: "Second read",
        isRead: true,
      },
    ];
    render(<NotificationInbox filter="read" onFilterChange={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: /First read/ }));
    fireEvent.click(
      within(
        screen.getByRole("region", { name: "Notification preview" }),
      ).getByRole("button", { name: "Mark unread" }),
    );
    expect(
      screen.queryByRole("heading", { name: "First read" }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Second read/ })).toBeVisible();
  });

  it("clears read notifications and does not restore them when filters change", async () => {
    const previousWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", {
      value: 1440,
      configurable: true,
    });
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query === "(min-width: 1280px)",
      media: query,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    try {
      mocks.notifications = [
        {
          ...sampleNotification(),
          id: "read-first",
          title: "First read",
          isRead: true,
        },
        {
          ...sampleNotification(),
          id: "unread-one",
          title: "Unread one",
          isRead: false,
        },
      ];
      const onFilterChange = vi.fn();
      const { rerender } = render(
        <NotificationInbox filter="read" onFilterChange={onFilterChange} />,
      );
      fireEvent.click(screen.getByRole("button", { name: /First read/ }));
      fireEvent.click(
        screen.getByRole("button", {
          name: translate("navigation:inbox.clearRead"),
        }),
      );
      const dialog = await screen.findByRole("alertdialog");
      fireEvent.click(
        within(dialog).getByRole("button", {
          name: translate("navigation:inbox.clearRead"),
        }),
      );
      mocks.clearResolvers[0]?.resolve();
      await waitFor(() =>
        expect(
          screen.queryByRole("heading", { name: "First read" }),
        ).not.toBeInTheDocument(),
      );
      expect(
        screen.queryByRole("region", { name: "Notification preview" }),
      ).not.toBeInTheDocument();
      rerender(
        <NotificationInbox filter="all" onFilterChange={onFilterChange} />,
      );
      expect(
        screen.queryByRole("button", { name: /First read/ }),
      ).not.toBeInTheDocument();
    } finally {
      Object.defineProperty(window, "innerWidth", {
        value: previousWidth,
        configurable: true,
      });
      vi.unstubAllGlobals();
    }
  });

  it("opens the phone preview with Open target visible and restores focus on close", async () => {
    const previousWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", {
      value: 390,
      configurable: true,
    });
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query !== "(min-width: 1280px)",
      media: query,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    try {
      mocks.notifications = Array.from({ length: 20 }, (_, index) => ({
        ...sampleNotification(),
        id: `phone-${index}`,
        title: `Phone notification ${index + 1}`,
      }));
      render(<NotificationInbox filter="all" onFilterChange={vi.fn()} />);
      const trigger = screen.getAllByRole("button", {
        name: /Phone notification 1/,
      })[0];
      if (!trigger) throw new Error("Expected first phone notification");
      trigger.focus();
      fireEvent.click(trigger);
      const dialog = await screen.findByRole("dialog");
      expect(
        within(dialog).getByRole("button", { name: "Open target" }),
      ).toBeVisible();
      fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
      await waitFor(() => expect(trigger).toHaveFocus());
    } finally {
      Object.defineProperty(window, "innerWidth", {
        value: previousWidth,
        configurable: true,
      });
      vi.unstubAllGlobals();
    }
  });

  it("keeps clear-read open after rejection and closes after a successful retry", async () => {
    mocks.notifications = [
      {
        ...sampleNotification(),
        id: "read-first",
        title: "First read",
        isRead: true,
      },
    ];
    render(<NotificationInbox filter="read" onFilterChange={vi.fn()} />);
    fireEvent.click(
      screen.getByRole("button", {
        name: translate("navigation:inbox.clearRead"),
      }),
    );
    const dialog = await screen.findByRole("alertdialog");
    const confirm = within(dialog).getByRole("button", { name: "Clear read" });
    const cancel = within(dialog).getByRole("button", { name: "Cancel" });
    fireEvent.click(confirm);
    await waitFor(() => {
      expect(confirm).toBeDisabled();
      expect(cancel).toBeDisabled();
    });
    expect(mocks.clearCalls).toBe(1);
    mocks.clearResolvers[0]?.reject();
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      translate("notifications:clearError"),
    );
    expect(confirm).toBeEnabled();
    fireEvent.click(confirm);
    expect(mocks.clearCalls).toBe(2);
    mocks.clearResolvers[1]?.resolve();
    await waitFor(() =>
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument(),
    );
  });
});
