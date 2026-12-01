import { expectNoA11yViolations } from "@taskdesk/ui/test/a11y";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const navigate = vi.hoisted(() => vi.fn());
const state = vi.hoisted(() => ({
  search: {} as Record<string, string>,
  home: {
    actionRequired: { total: 3, cases: 2, approvals: 1 },
    outstanding: 7,
    closedLast30Days: 4,
    averageFirstResponse: { seconds: 5400, sampleSize: 2 } as {
      seconds: number;
      sampleSize: number;
    } | null,
  },
  caseQueries: [] as unknown[],
  projects: [] as Array<Record<string, unknown>>,
  pending: false,
}));

const ROLLOUT = {
  key: "ROLL",
  name: "Contoso rollout",
  kind: "project",
  status: "active",
  health: "amber",
  counts: { actionRequired: 2, outstanding: 5 },
};

vi.mock("@/components/portal/portal-orientation", () => ({
  PortalOrientation: () => null,
}));
vi.mock("@/query-client", () => ({ default: {} }));
vi.mock("@/fetchers/portal/cases", () => ({
  getPortalHome: vi.fn(),
  getPortalCases: vi.fn(),
}));
vi.mock("@/fetchers/portal/projects", () => ({
  getPortalProjects: vi.fn(),
  portalProjectKeys: {
    list: (id: string) => ["portal", id, "projects", "list"],
  },
}));
vi.mock("@tanstack/react-query", () => ({
  keepPreviousData: (value: unknown) => value,
  useQuery: ({ queryKey }: { queryKey: unknown[] }) => {
    // The New ticket button reads the catalogue for the General request type; this one has none.
    if (queryKey[2] === "catalogue")
      return { data: { requestTypes: [] }, isLoading: false, isError: false };
    if (queryKey[2] === "projects")
      return {
        data: { data: state.projects },
        isSuccess: true,
        isPending: false,
        isLoading: state.pending,
        isError: false,
        refetch: vi.fn(),
      };
    if (queryKey[2] === "home")
      return {
        data: state.home,
        isLoading: state.pending,
        isError: false,
        refetch: vi.fn(),
      };
    state.caseQueries.push(queryKey[3]);
    return {
      data: {
        cases: [
          {
            ref: "SUB-1",
            source: "submission",
            title: "Printer jammed",
            requestTypeName: "Hardware",
            priority: "high",
            customerStatus: "received",
            createdAt: "2026-10-20T09:00:00.000Z",
            updatedAt: "2026-10-21T09:00:00.000Z",
            project: null,
            createdBy: { name: null, isYou: true },
            isRequester: true,
            raisedBySupport: false,
            customerVisibility: "private",
            sla: null,
          },
        ],
        page: { nextCursor: null, hasMore: true },
        meta: { total: 12 },
      },
      isError: false,
      isLoading: state.pending,
      refetch: vi.fn(),
    };
  },
}));
vi.mock("@tanstack/react-router", async () => {
  const React = await vi.importActual<typeof import("react")>("react");
  return {
    createFileRoute: () => (config: { component: React.ComponentType }) =>
      Object.assign(config.component, {
        useRouteContext: () => ({ portalUserId: "customer-a" }),
        useSearch: () => state.search,
        fullPath: "/",
      }),
    useNavigate: () => navigate,
    Link: React.forwardRef<
      HTMLAnchorElement,
      React.PropsWithChildren<{
        to: string;
        params?: Record<string, string>;
        search?: Record<string, string>;
      }>
    >(({ children, to, params, search, ...props }, ref) => (
      <a
        href={`${to.replace(/\$(\w+)/gu, (_, name: string) => params?.[name] ?? "")}${
          search ? `?${new URLSearchParams(search)}` : ""
        }`}
        ref={ref}
        {...props}
      >
        {children}
      </a>
    )),
  };
});
vi.mock("react-i18next", async () => {
  const { translate } = await import("@/test/en-translation");
  return {
    ...(await vi.importActual<typeof import("react-i18next")>("react-i18next")),
    useTranslation: (namespace: string) => ({
      t: (key: string, options?: Record<string, unknown>) =>
        translate(key.includes(":") ? key : `${namespace}:${key}`, options),
      i18n: {
        language: "en-US",
        resolvedLanguage: "en-US",
        t: (_key: string, options?: { count?: number }) =>
          translate(
            `term:customer.request_${options?.count === 1 ? "one" : "other"}`,
          ),
      },
    }),
  };
});

import { Route } from "./index";

afterEach(() => {
  cleanup();
  navigate.mockReset();
  state.search = {};
  state.caseQueries = [];
  state.projects = [];
  state.pending = false;
  state.home.averageFirstResponse = { seconds: 5400, sampleSize: 2 };
  state.home.actionRequired = { total: 3, cases: 2, approvals: 1 };
});

describe("Portal dashboard", () => {
  it("keeps the shared portal placeholder until the dashboard reads finish", () => {
    state.pending = true;
    const Component = Route as unknown as React.ComponentType;
    const view = render(<Component />);
    const loading = screen.getByTestId("page-loading");
    expect(loading).toHaveAttribute("aria-busy", "true");
    expect(loading).toHaveClass("sm:p-6");
    state.pending = false;
    view.rerender(<Component />);
    expect(screen.queryByTestId("page-loading")).toBeNull();
    expect(screen.getByText("Action required")).toBeVisible();
  });
  it("shows the KPI cards, each linking to the list it counts", () => {
    const Component = Route as unknown as React.ComponentType;
    render(<Component />);
    // Both figures are non-zero: the card is not one link; each half of the hint links to the
    // list it counts.
    expect(screen.queryByRole("link", { name: /Action required/ })).toBeNull();
    expect(screen.getByText("Action required")).toBeVisible();
    expect(
      screen.getByRole("link", { name: "2 need information" }),
    ).toHaveAttribute("href", "/requests?scope=all&status=need_more_info");
    expect(screen.getByRole("link", { name: "1 to approve" })).toHaveAttribute(
      "href",
      "/approvals",
    );
    expect(screen.getByRole("link", { name: /Outstanding7/ })).toHaveAttribute(
      "href",
      "/requests?scope=all&status=received%2Cneed_more_info%2Cin_progress",
    );
    // The 30-day figure has no list that matches it, so it is not a link.
    expect(screen.queryByRole("link", { name: /Closed/ })).toBeNull();
    expect(screen.getByText("In the last 30 days")).toBeVisible();
    expect(screen.getByText("1.5 hr")).toBeVisible();
  });

  it("links the action card to the readable need-more-information list", () => {
    state.home.actionRequired = { total: 2, cases: 2, approvals: 0 };
    const Component = Route as unknown as React.ComponentType;
    render(<Component />);
    const action = screen.getByRole("link", { name: /Action required/ });
    expect(action).toHaveTextContent("2 need information · 0 to approve");
    expect(action).toHaveAttribute(
      "href",
      "/requests?scope=all&status=need_more_info",
    );
  });

  it("links the action card to approvals when only approvals wait", () => {
    state.home.actionRequired = { total: 1, cases: 0, approvals: 1 };
    const Component = Route as unknown as React.ComponentType;
    render(<Component />);
    expect(
      screen.getByRole("link", { name: /Action required/ }),
    ).toHaveAttribute("href", "/approvals");
  });

  it("hides the response time without data and lists my outstanding cases", () => {
    state.home.averageFirstResponse = null;
    const Component = Route as unknown as React.ComponentType;
    render(<Component />);
    expect(screen.queryByText("Average first response")).toBeNull();
    expect(state.caseQueries.at(-1)).toEqual({
      scope: "mine",
      status: "received,need_more_info,in_progress",
      limit: 10,
    });
    expect(screen.getByText("Printer jammed")).toBeVisible();
    // CP-2: My requests leaves out Requester / Assigned to ("You" / "Your team" on every row).
    expect(screen.queryByText("Your team")).toBeNull();
    expect(screen.getByText(/Showing 1 of 12/)).toBeVisible();
  });

  it("shows Requester and Assigned to for All requests (CP-2)", () => {
    state.search = { scope: "all" };
    const Component = Route as unknown as React.ComponentType;
    render(<Component />);
    expect(screen.getByText("Your team")).toBeVisible();
    expect(screen.getByText("You")).toBeVisible();
  });

  it("fills the KPI row whether three or four figures show (CP-7)", () => {
    const Component = Route as unknown as React.ComponentType;
    const grid = () =>
      screen
        .getByRole("region", { name: "Dashboard" })
        .querySelector("[data-slot=portal-kpi-card]")?.parentElement;
    const { unmount } = render(<Component />);
    expect(grid()).toHaveClass("xl:grid-cols-4");
    unmount();
    state.home.averageFirstResponse = null;
    render(<Component />);
    expect(grid()).toHaveClass("@xl:grid-cols-3");
    expect(grid()?.className).not.toMatch(/grid-cols-4/);
  });

  it("writes the My / All toggle to the URL", () => {
    const Component = Route as unknown as React.ComponentType;
    render(<Component />);
    fireEvent.click(screen.getByRole("button", { name: /^All / }));
    const call = navigate.mock.calls.at(-1)?.[0] as {
      search: (previous: Record<string, unknown>) => Record<string, unknown>;
      replace: boolean;
    };
    expect(call.replace).toBe(true);
    expect(call.search({ project: "ACME" })).toEqual({
      project: "ACME",
      scope: "all",
    });
  });

  it("shows a card per project linking to its details, with status, health and counts", () => {
    state.projects = [ROLLOUT];
    const Component = Route as unknown as React.ComponentType;
    render(<Component />);
    expect(
      screen.getByRole("heading", { name: "Your projects" }),
    ).toBeVisible();
    expect(
      screen.getByRole("link", { name: "Contoso rollout" }),
    ).toHaveAttribute("href", "/projects/ROLL");
    const card = within(screen.getByRole("region", { name: "Your projects" }));
    expect(card.getByText("ROLL")).toBeVisible();
    expect(card.getByText("Delivery project")).toBeVisible();
    expect(card.getByText("Active")).toBeVisible();
    expect(card.getByText("At risk")).toBeVisible();
    expect(card.getByText("2")).toBeVisible();
    expect(card.getByText("5")).toBeVisible();
    expect(
      screen.getByRole("link", { name: "View all projects" }),
    ).toHaveAttribute("href", "/projects");
  });

  it("shows only the selected project's card and no section without projects", () => {
    state.projects = [ROLLOUT, { ...ROLLOUT, key: "OPS", name: "Operations" }];
    state.search = { project: "OPS" };
    const Component = Route as unknown as React.ComponentType;
    const { unmount } = render(<Component />);
    expect(screen.getByRole("link", { name: "Operations" })).toBeVisible();
    expect(screen.queryByRole("link", { name: "Contoso rollout" })).toBeNull();
    unmount();
    state.projects = [];
    state.search = {};
    render(<Component />);
    expect(screen.queryByRole("heading", { name: "Your projects" })).toBeNull();
  });

  it("has no serious or critical axe violations (G4)", async () => {
    state.projects = [ROLLOUT];
    const Component = Route as unknown as React.ComponentType;
    const { container } = render(<Component />);
    await expectNoA11yViolations(container, { impact: "serious-or-critical" });
  });
});
