import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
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
  canCreate: false,
  createInitialState: undefined as { id: string; name: string } | undefined,
  createFinalFocus: undefined as (() => HTMLElement | false) | undefined,
  closeCreateDialog: undefined as (() => void) | undefined,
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
    canCreateTasks: () => mocks.canCreate,
    canRankTasks: () => mocks.canRank,
    canAssignTasks: () => true,
    canUpdateTasks: () => true,
    canSetPriorityTasks: () => true,
    canTransitionTasks: () => true,
    canDeleteTasks: () => false,
    isCheckingPermissions: false,
  }),
}));
vi.mock("@/components/work-item/work-item-create-dialog-shell-loader", () => ({
  preloadWorkItemCreateDialogShell: () => undefined,
  loadWorkItemCreateDialogShell: () =>
    Promise.resolve({
      default: ({
        initialState,
        finalFocus,
        onClose,
      }: {
        initialState?: { id: string; name: string };
        finalFocus: () => HTMLElement | false;
        onClose: () => void;
      }) => {
        mocks.createInitialState = initialState;
        mocks.createFinalFocus = finalFocus;
        mocks.closeCreateDialog = onClose;
        return <div data-testid="backlog-create-dialog" />;
      },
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
  mocks.canCreate = false;
  mocks.createInitialState = undefined;
  mocks.createFinalFocus = undefined;
  mocks.closeCreateDialog = undefined;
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

  it("returns focus to the group add button when create is opened from a group header", async () => {
    mocks.canCreate = true;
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

    const groupAddButton = await screen.findByRole("button", {
      name: "tasks:kanban.addTask: Backlog",
    });
    const toolbarCreateButton = screen.getByTestId("create-work-item-trigger");

    fireEvent.click(groupAddButton);
    await screen.findByTestId("backlog-create-dialog");
    expect(mocks.createInitialState).toEqual({ id: "s-1", name: "Backlog" });
    expect(mocks.createFinalFocus?.()).toBe(groupAddButton);

    mocks.closeCreateDialog?.();
    fireEvent.click(toolbarCreateButton);
    await screen.findByTestId("backlog-create-dialog");
    expect(mocks.createInitialState).toBeUndefined();
    expect(mocks.createFinalFocus?.()).toBe(toolbarCreateButton);
  });

  it("keeps each group heading and its items inside a named rowgroup without orphaned header-cell sections", async () => {
    mocks.items = [
      {
        id: "wi-1",
        key: "SUP-1",
        title: "First backlog item",
        priority: "medium",
        stateId: "s-1",
        stateName: "Backlog",
        stateCategory: "backlog",
        rank: "a0",
        assignee: null,
      },
      {
        id: "wi-2",
        key: "SUP-2",
        title: "First todo item",
        priority: "high",
        stateId: "s-2",
        stateName: "Todo",
        stateCategory: "unstarted",
        rank: "a0",
        assignee: null,
      },
    ];
    const { container } = renderBacklog();

    const backlogGroup = await screen.findByRole("rowgroup", {
      name: "Backlog",
    });
    const todoGroup = screen.getByRole("rowgroup", { name: "Todo" });

    expect(container.querySelector("td section")).toBeNull();
    expect(
      within(backlogGroup).getByRole("heading", { level: 2, name: "Backlog" }),
    ).toBeInTheDocument();
    expect(
      within(backlogGroup).getByTestId("backlog-row-SUP-1"),
    ).toBeInTheDocument();
    expect(within(backlogGroup).queryByTestId("backlog-row-SUP-2")).toBeNull();

    expect(
      within(todoGroup).getByRole("heading", { level: 2, name: "Todo" }),
    ).toBeInTheDocument();
    expect(
      within(todoGroup).getByTestId("backlog-row-SUP-2"),
    ).toBeInTheDocument();
    expect(within(todoGroup).queryByTestId("backlog-row-SUP-1")).toBeNull();
  });
});
