import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import NotificationInbox from "@/components/notification/notification-inbox";
import MyWork from "@/components/work-item/my-work";

const inboxState = vi.hoisted(() => ({ loading: true }));

// WCAG 2.4.2: the agent's My work and Inbox pages name themselves in the browser tab.

vi.mock("react-i18next", async () => ({
  ...(await vi.importActual<typeof import("react-i18next")>("react-i18next")),
  useTranslation: () => ({
    t: (key: string) =>
      ({
        "navigation:sidebar.myWork": "My work",
        "navigation:sidebar.inbox": "Inbox",
      })[key] ?? key,
    i18n: { language: "en-US", resolvedLanguage: "en-US" },
  }),
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children: unknown }) => children,
}));

vi.mock("@tanstack/react-query", async () => ({
  ...(await vi.importActual<typeof import("@tanstack/react-query")>(
    "@tanstack/react-query",
  )),
  useInfiniteQuery: () => ({ data: undefined, isLoading: true }),
  useQueryClient: () => ({
    cancelQueries: vi.fn(async () => undefined),
    invalidateQueries: vi.fn(),
  }),
}));

vi.mock("@/hooks/queries/workspace/use-active-workspace", () => ({
  default: () => ({ data: undefined }),
}));
vi.mock("@/hooks/queries/approval/use-get-my-approvals", () => ({
  default: () => ({ data: undefined, isLoading: true }),
}));
vi.mock("@/hooks/queries/notification/use-get-notifications", () => ({
  default: () => ({ data: undefined, isLoading: inboxState.loading }),
}));
vi.mock(
  "@/hooks/mutations/notification/use-mark-all-notifications-as-read",
  () => ({ default: () => ({ mutate: vi.fn(), isPending: false }) }),
);
vi.mock("@/hooks/mutations/notification/use-mark-notification-as-read", () => ({
  default: () => ({ mutate: vi.fn() }),
}));
vi.mock(
  "@/hooks/mutations/notification/use-mark-notification-as-unread",
  () => ({ default: () => ({ mutate: vi.fn() }) }),
);
vi.mock("@/hooks/queries/project/use-get-projects", () => ({
  default: () => ({ data: [], isError: false }),
}));
vi.mock("@/hooks/use-native-work-item-realtime", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/hooks/use-native-work-item-realtime")
  >()),
  useNativeWorkItemRealtime: () => ({
    status: "idle",
    subscribedOrder: new Map(),
  }),
}));
vi.mock("@/hooks/mutations/notification/use-clear-notifications", () => ({
  default: () => ({
    mutateAsync: vi.fn(),
    isPending: false,
    isError: false,
    reset: vi.fn(),
  }),
}));
vi.mock("@/components/notification/notification-content", () => ({
  isLegacyTaskNotification: () => false,
  getNotificationContent: () => "",
  getNotificationTitle: () => "",
  useNotificationClick: () => vi.fn(),
}));
vi.mock("@/components/work-item/work-item-list", () => ({
  default: () => null,
}));

afterEach(() => {
  cleanup();
  inboxState.loading = true;
});

describe("agent page titles", () => {
  it("titles My work", () => {
    render(
      <MyWork
        lens="assigned"
        item={undefined}
        onLensChange={() => undefined}
        onItemChange={() => undefined}
      />,
    );
    expect(document.title).toBe("My work · TaskDesk");
  });

  it("titles the Inbox", () => {
    const view = render(
      <NotificationInbox filter="all" onFilterChange={() => undefined} />,
    );
    expect(document.title).toBe("Inbox · TaskDesk");
    expect(screen.getByTestId("page-loading")).toHaveAttribute(
      "aria-busy",
      "true",
    );
    inboxState.loading = false;
    view.rerender(
      <NotificationInbox filter="all" onFilterChange={() => undefined} />,
    );
    expect(screen.queryByTestId("page-loading")).toBeNull();
    inboxState.loading = true;
  });

  // UX-1a (DS-01): the app shell's header bar carries the visible title on these two pages, so
  // the page keeps one visually hidden level-1 heading and never a second large title.
  it.each([
    [
      "My work",
      () => (
        <MyWork
          lens="assigned"
          item={undefined}
          onLensChange={() => undefined}
          onItemChange={() => undefined}
        />
      ),
    ],
    [
      "Inbox",
      () => <NotificationInbox filter="all" onFilterChange={() => undefined} />,
    ],
  ])("keeps %s as the one visually hidden page heading", (name, Page) => {
    inboxState.loading = false;
    render(<Page />);
    const headings = screen.getAllByRole("heading", { level: 1 });
    expect(headings).toHaveLength(1);
    expect(headings[0]).toHaveTextContent(name);
    expect(headings[0]).toHaveClass("sr-only");
    expect(document.querySelector("[data-slot=page-header]")).toBeNull();
  });

  it("NO-13: renders the inbox screen with filters for unread, mentions, and assignments", () => {
    inboxState.loading = false;
    render(<NotificationInbox filter="all" onFilterChange={() => undefined} />);
    expect(
      screen.getByRole("tab", { name: "navigation:inbox.all" }),
    ).toBeVisible();
    expect(
      screen.getByRole("tab", { name: "navigation:inbox.unread" }),
    ).toBeVisible();
    expect(
      screen.getByRole("tab", { name: "navigation:inbox.mentions" }),
    ).toBeVisible();
    expect(
      screen.getByRole("tab", { name: "navigation:inbox.assignments" }),
    ).toBeVisible();
  });
});
