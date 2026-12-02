import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Button } from "@taskdesk/ui";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ComponentType } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "@/lib/http-error";
import { headingLevels } from "@/test/headings";
import { Route } from "./$key";

const mocks = vi.hoisted(() => ({
  params: { key: "WLP-1" },
  search: {} as Record<string, unknown>,
  navigate: vi.fn(),
  query: {} as Record<string, unknown>,
  titles: [] as string[],
  projectLookups: [] as Array<string | undefined>,
  prefetchDetail: vi.fn(),
  loadDetail: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: React.PropsWithChildren) => <span>{children}</span>,
  createFileRoute: () => (options: Record<string, unknown>) => ({
    ...options,
    useParams: () => mocks.params,
    useSearch: () => mocks.search,
    useNavigate: () => mocks.navigate,
  }),
}));

vi.mock("@taskdesk/ui", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@taskdesk/ui")>()),
  SidebarTrigger: () => <span />,
}));
vi.mock("@/components/work-item/work-item-actions", () => ({
  default: () => null,
}));
vi.mock("@/components/work-item/work-item-crumb-select", () => ({
  default: ({
    itemKey,
    workspaceId,
    projectId,
    onSelect,
  }: {
    itemKey: string;
    workspaceId: string;
    projectId: string;
    onSelect: (key: string) => void;
  }) => (
    <Button
      onClick={() => onSelect("WLP-2")}
      data-testid="canonical-crumb"
      data-workspace={workspaceId}
      data-project={projectId}
    >
      {itemKey}
    </Button>
  ),
}));

vi.mock("@/components/common/task-layout", () => ({
  TaskPageFrame: ({ children }: React.PropsWithChildren) => (
    <div data-testid="task-page-frame">{children}</div>
  ),
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@/components/page-title", () => ({
  default: ({ title }: { title: string }) => {
    mocks.titles.push(title);
    return null;
  },
}));
vi.mock("@/hooks/queries/work-item/use-get-work-item", () => ({
  default: () => mocks.query,
  prefetchWorkItemDetail: (...args: unknown[]) => mocks.prefetchDetail(...args),
}));
vi.mock("@/hooks/queries/project/use-get-projects", () => ({
  default: ({ workspaceId }: { workspaceId: string | undefined }) => {
    mocks.projectLookups.push(workspaceId);
    return { data: [{ id: "proj_1", name: "Worklist", slug: "WLP" }] };
  },
}));
// The detail view is covered by its own tests; this stub exposes exactly what the route
// hands it, and a button that reports access loss the way the real mutations do.
vi.mock("@/components/work-item/load-work-item-detail", () => ({
  default: () => {
    mocks.loadDetail();
    return Promise.resolve({
      default: (props: {
        item: { title: string } | undefined;
        project: { name: string } | undefined;
        isNotFound: boolean;
        onAccessLost: () => void;
        pageHeader?: React.ReactNode;
      }) => (
        <div data-testid="detail-stub">
          {props.pageHeader}
          <span data-testid="stub-item">{props.item?.title ?? "none"}</span>
          <span data-testid="stub-project">
            {props.project?.name ?? "none"}
          </span>
          <span data-testid="stub-not-found">{String(props.isNotFound)}</span>
          {
            // ui-exempt: test double exposing the detail view's access-loss callback
            <button type="button" onClick={props.onAccessLost}>
              lose access
            </button>
          }
        </div>
      ),
    });
  },
}));

const item = {
  key: "WLP-1",
  title: "Fix the thing",
  workspaceId: "ws_1",
  projectId: "proj_1",
};

let queryClient = new QueryClient();

function Page() {
  const Component = (Route as unknown as { component: ComponentType })
    .component;
  return (
    <QueryClientProvider client={queryClient}>
      <Component />
    </QueryClientProvider>
  );
}

const lastTitle = () => mocks.titles[mocks.titles.length - 1];

beforeEach(() => {
  queryClient = new QueryClient();
  mocks.params = { key: "WLP-1" };
  mocks.search = {};
  mocks.navigate.mockReset();
  mocks.titles = [];
  mocks.projectLookups = [];
  mocks.query = {
    data: item,
    isLoading: false,
    isError: false,
    error: null,
    refetch: vi.fn(),
    isRealtimeUnavailable: false,
  };
});

afterEach(cleanup);

describe("work-item detail route loading", () => {
  type LoaderArgs = {
    context: { queryClient: QueryClient };
    params: { key: string };
    cause: "enter" | "stay" | "preload";
  };
  const runLoader = (cause: LoaderArgs["cause"]) => {
    const loader = (
      Route as unknown as { loader: (args: LoaderArgs) => unknown }
    ).loader;
    return loader({
      context: { queryClient },
      params: { key: "WLP-7" },
      cause,
    });
  };
  const settleImports = () => new Promise((resolve) => setTimeout(resolve, 0));

  beforeEach(() => {
    mocks.prefetchDetail.mockReset();
    mocks.loadDetail.mockReset();
  });

  it("starts the item read and the detail view's code together on entry, without waiting", async () => {
    // Nothing is awaited, so the loading shape still shows at once (pendingMs: 0).
    expect(runLoader("enter")).toBeUndefined();
    await settleImports();
    expect(mocks.prefetchDetail).toHaveBeenCalledWith(queryClient, "WLP-7");
    expect(mocks.loadDetail).toHaveBeenCalledTimes(1);
  });

  it("asks nothing on a search change or a hover preload of a detail link", async () => {
    runLoader("stay");
    runLoader("preload");
    await settleImports();
    expect(mocks.prefetchDetail).not.toHaveBeenCalled();
    expect(mocks.loadDetail).not.toHaveBeenCalled();
  });
});

describe("work-item detail route access loss", () => {
  it("keeps a level-1 heading while loading", () => {
    mocks.query = { ...mocks.query, data: undefined, isLoading: true };
    render(<Page />);
    expect(
      screen.getByRole("heading", { name: "WLP-1", level: 1 }),
    ).toBeInTheDocument();
    expect(headingLevels()).toEqual([1]);
  });

  it("shows the item's title and its project while the item is reachable", async () => {
    render(<Page />);
    expect(await screen.findByTestId("stub-item")).toHaveTextContent(
      "Fix the thing",
    );
    expect(screen.getByTestId("stub-project")).toHaveTextContent("Worklist");
    expect(lastTitle()).toBe("Fix the thing · WLP-1");
  });

  it("never renders cached item data (title, project lookup) after the read answers 404", async () => {
    // React Query keeps the last good `data` beside a later error.
    mocks.query = {
      ...mocks.query,
      error: new HttpError(404, "Failed to fetch work item"),
      isError: true,
    };
    render(<Page />);
    expect(await screen.findByTestId("stub-not-found")).toHaveTextContent(
      "true",
    );
    expect(screen.getByTestId("stub-item")).toHaveTextContent("none");
    expect(screen.getByTestId("stub-project")).toHaveTextContent("none");
    expect(lastTitle()).toBe("WLP-1");
    expect(mocks.titles).not.toContain("Fix the thing · WLP-1");
    // The project lookup only runs for a visible item.
    expect(mocks.projectLookups).toEqual([]);
  });

  it("shows the not-found state, and drops the cached title, when a mutation reports access loss", async () => {
    render(<Page />);
    fireEvent.click(await screen.findByRole("button", { name: "lose access" }));

    expect(await screen.findByTestId("stub-not-found")).toHaveTextContent(
      "true",
    );
    expect(screen.getByTestId("stub-item")).toHaveTextContent("none");
    expect(screen.getByTestId("stub-project")).toHaveTextContent("none");
    expect(lastTitle()).toBe("WLP-1");
  });

  it("does not carry access loss over to a different work item", async () => {
    const view = render(<Page />);
    fireEvent.click(await screen.findByRole("button", { name: "lose access" }));
    expect(await screen.findByTestId("stub-not-found")).toHaveTextContent(
      "true",
    );

    mocks.params = { key: "WLP-2" };
    mocks.query = {
      ...mocks.query,
      data: { ...item, key: "WLP-2", title: "Other" },
    };
    view.rerender(<Page />);

    expect(await screen.findByTestId("stub-item")).toHaveTextContent("Other");
    expect(screen.getByTestId("stub-not-found")).toHaveTextContent("false");
    expect(lastTitle()).toBe("Other · WLP-2");
  });

  it("removes the item's cached queries on access loss so returning to the key cannot show the old row", async () => {
    queryClient.setQueryData(["work-items", "detail", "WLP-1"], item);
    queryClient.setQueryData(["work-items", "transitions", "WLP-1"], []);
    queryClient.setQueryData(["work-items", "activity", "WLP-1"], {});
    queryClient.setQueryData(["work-items", "detail", "WLP-2"], item);
    render(<Page />);
    fireEvent.click(await screen.findByRole("button", { name: "lose access" }));

    expect(
      queryClient.getQueryData(["work-items", "detail", "WLP-1"]),
    ).toBeUndefined();
    expect(
      queryClient.getQueryData(["work-items", "transitions", "WLP-1"]),
    ).toBeUndefined();
    expect(
      queryClient.getQueryData(["work-items", "activity", "WLP-1"]),
    ).toBeUndefined();
    // Another item's cache is untouched.
    expect(
      queryClient.getQueryData(["work-items", "detail", "WLP-2"]),
    ).toBeDefined();
  });
});

it("switches the authorized canonical crumb using its permanent key and only preserves general activity state", async () => {
  mocks.search = {
    activity: "comments",
    comment: "private-old-comment",
    hierarchy: { item: "WLP-1" },
    relations: { item: "WLP-1" },
    sections: { item: "WLP-1" },
    approvalRequest: { item: "WLP-1" },
  };
  render(<Page />);
  const crumb = await screen.findByTestId("canonical-crumb");
  expect(crumb).toHaveAttribute("data-workspace", "ws_1");
  expect(crumb).toHaveAttribute("data-project", "proj_1");
  fireEvent.click(crumb);
  expect(mocks.navigate).toHaveBeenCalledExactlyOnceWith({
    to: "/agent/work-items/$key",
    params: { key: "WLP-2" },
    search: { activity: "comments" },
  });
});
