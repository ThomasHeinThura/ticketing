import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ComponentType, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Route } from "./backlog";

const mocks = vi.hoisted(() => ({
  projects: [] as Array<{
    id: string;
    slug: string;
    name: string;
    workspaceId: string;
  }>,
  projectsLoading: false,
  items: [] as Array<{
    id: string;
    key: string;
    title: string;
    priority: string | null;
    stateId: string;
    stateName: string;
    stateCategory: string;
    rank: string;
    assignee: { id: string; name: string } | null;
  }>,
  itemsLoading: false,
  canRank: false,
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: Record<string, unknown>) => ({
    ...options,
    useParams: () => ({ projectKey: "SUP" }),
    useSearch: () => ({}),
    useNavigate: () => vi.fn(),
  }),
  Link: ({ children, to }: { children?: ReactNode; to?: string }) => (
    <a href={to}>{children}</a>
  ),
}));
vi.mock("react-i18next", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-i18next")>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, options?: { defaultValue?: string }) =>
        options?.defaultValue ?? key,
    }),
  };
});
vi.mock("@/components/page-title", () => ({ default: () => null }));
vi.mock("@/hooks/queries/workspace/use-active-workspace", () => ({
  default: () => ({ data: { id: "ws-1" }, isLoading: false }),
}));
vi.mock("@/hooks/queries/project/use-get-projects", () => ({
  default: () => ({
    data: mocks.projects,
    isPending: mocks.projectsLoading,
    isLoading: mocks.projectsLoading,
    isError: false,
    refetch: vi.fn(),
  }),
}));
vi.mock("@/hooks/queries/work-item/use-get-board-work-items", () => ({
  boardWorkItemsOptions: vi.fn(),
  default: () => ({
    data: { pages: [{ items: mocks.items, nextCursor: null }] },
    isLoading: mocks.itemsLoading,
    isPending: mocks.itemsLoading,
    isSuccess: !mocks.itemsLoading,
    isError: false,
    hasNextPage: false,
    isFetchingNextPage: false,
    fetchNextPage: vi.fn(),
    refetch: vi.fn(),
  }),
}));
vi.mock("@/hooks/use-workspace-permission", () => ({
  useWorkspacePermission: () => ({
    canCreateTasks: () => false,
    canRankTasks: () => mocks.canRank,
    canAssignTasks: () => true,
    canUpdateTasks: () => true,
    canSetPriorityTasks: () => true,
    canTransitionTasks: () => true,
    canDeleteTasks: () => false,
    isCheckingPermissions: false,
  }),
}));
vi.mock("@/hooks/use-native-work-item-realtime", () => ({
  useNativeWorkItemRealtime: () => ({ status: "connected" }),
}));

const BacklogRoute = (Route as unknown as { component: ComponentType })
  .component;

function renderBacklog() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <BacklogRoute />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  mocks.projects = [
    { id: "p-1", slug: "SUP", name: "Support", workspaceId: "ws-1" },
  ];
  mocks.projectsLoading = false;
  mocks.items = [];
  mocks.itemsLoading = false;
  mocks.canRank = false;
});
afterEach(cleanup);

describe("Project backlog accessibility", () => {
  it("exposes one h1 when project is missing and while loading", () => {
    mocks.projects = [];
    const notFoundView = renderBacklog();
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    notFoundView.unmount();

    mocks.projects = [
      { id: "p-1", slug: "SUP", name: "Support", workspaceId: "ws-1" },
    ];
    mocks.itemsLoading = true;
    renderBacklog();
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
  });

  it("labels the bulk-selection column header", async () => {
    mocks.items = [
      {
        id: "wi-1",
        key: "SUP-1",
        title: "First item",
        priority: "medium",
        stateId: "s-1",
        stateName: "Backlog",
        stateCategory: "backlog",
        rank: "a0",
        assignee: null,
      },
    ];
    renderBacklog();
    const toggle = await screen.findByRole("button", {
      name: "workItems:bulk.selectMode",
    });
    fireEvent.click(toggle);
    expect(
      screen.getByRole("columnheader", { name: "workItems:bulk.selectMode" }),
    ).toBeInTheDocument();
  });

  it("hides decorative icons on rank move buttons from assistive technology", async () => {
    mocks.canRank = true;
    mocks.items = [
      {
        id: "wi-1",
        key: "SUP-1",
        title: "First item",
        priority: "medium",
        stateId: "s-1",
        stateName: "Backlog",
        stateCategory: "backlog",
        rank: "a0",
        assignee: null,
      },
    ];
    renderBacklog();
    const moveUp = await screen.findByTestId("backlog-move-up-SUP-1");
    const moveDown = screen.getByTestId("backlog-move-down-SUP-1");
    expect(moveUp.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
    expect(moveDown.querySelector("svg")).toHaveAttribute(
      "aria-hidden",
      "true",
    );
  });
});
