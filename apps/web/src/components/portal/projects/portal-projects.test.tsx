import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expectNoA11yViolations } from "@taskdesk/ui/test/a11y";
import { fireEvent, render, screen, within } from "@testing-library/react";
import type { ComponentProps, ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  PortalProjectDetail,
  PortalProjectOption,
} from "@/fetchers/portal/projects";
import { HttpError } from "@/lib/http-error";
import { PortalProjectDetails } from "./portal-project-details";
import { PortalProjectsCards } from "./portal-projects-cards";
import { PortalProjectsList } from "./portal-projects-list";

const navigate = vi.hoisted(() => vi.fn());
const getPortalProjects = vi.hoisted(() => vi.fn());
const getPortalProject = vi.hoisted(() => vi.fn());
const getPortalHome = vi.hoisted(() => vi.fn());
const getPortalCases = vi.hoisted(() => vi.fn());
const getPortalWorkList = vi.hoisted(() => vi.fn());
const getPortalWorkBoard = vi.hoisted(() => vi.fn());

vi.mock("@tanstack/react-router", async () => {
  const React = await vi.importActual<typeof import("react")>("react");
  return {
    useNavigate: () => navigate,
    Link: React.forwardRef<
      HTMLAnchorElement,
      React.AnchorHTMLAttributes<HTMLAnchorElement> & {
        to: string;
        params?: Record<string, string>;
        search?: Record<string, string | undefined>;
      }
    >(({ children, to, params, search, ...props }, ref) => {
      const path = params?.projectKey
        ? to.replace("$projectKey", params.projectKey)
        : to;
      const query = new URLSearchParams(
        Object.entries(search ?? {}).filter(
          (entry): entry is [string, string] => entry[1] !== undefined,
        ),
      ).toString();
      return (
        <a href={query ? `${path}?${query}` : path} ref={ref} {...props}>
          {children}
        </a>
      );
    }),
  };
});

vi.mock("@/lib/i18n/portal-translation", () => ({
  usePortalTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options
        ? `${key}(${Object.entries(options)
            .map(([name, value]) => `${name}=${String(value)}`)
            .join(",")})`
        : key,
    i18n: { resolvedLanguage: "en-US", language: "en-US" },
  }),
}));

vi.mock("@/fetchers/portal/cases", () => ({ getPortalHome, getPortalCases }));

vi.mock("@/fetchers/portal/projects", () => ({
  getPortalProjects,
  getPortalProject,
  portalProjectKeys: {
    list: (id: string) => ["portal", id, "projects", "list"],
    detail: (id: string, key: string) => [
      "portal",
      id,
      "projects",
      "detail",
      key,
    ],
  },
}));

vi.mock("@/fetchers/portal/work", () => ({
  getPortalWorkList,
  getPortalWorkBoard,
  portalWorkKeys: {
    work: (id: string, key: string, view: string) => [
      "portal",
      id,
      "projects",
      "detail",
      key,
      "work",
      view,
    ],
  },
}));

const option = (
  overrides: Partial<PortalProjectOption> = {},
): PortalProjectOption => ({
  key: "CON",
  name: "Contoso rollout",
  kind: "project",
  status: "active",
  health: "green",
  counts: { actionRequired: 2, outstanding: 5 },
  ...overrides,
});

const detail = (
  overrides: Partial<PortalProjectDetail> = {},
): PortalProjectDetail => ({
  ...option(),
  description: "Customer onboarding programme",
  createdAt: "2026-01-05T09:00:00.000Z",
  supportLevel: "L2",
  serviceCalendarName: "Business hours",
  summary: {
    objective: "Go live on the new portal",
    inScope: "Migration",
    outOfScope: null,
    successCriteria: "All users migrated",
  },
  goLive: { name: "Launch", date: "2026-06-30T00:00:00.000Z", reached: false },
  milestones: [
    {
      id: "m1",
      name: "Kick-off",
      date: "2026-01-10T00:00:00.000Z",
      reachedAt: "2026-01-10T00:00:00.000Z",
    },
    {
      id: "m2",
      name: "Launch",
      date: "2026-06-30T00:00:00.000Z",
      reachedAt: null,
    },
  ],
  prerequisites: [
    {
      id: "p1",
      title: "Provide VPN access",
      dueDate: "2026-02-01T00:00:00.000Z",
      completedAt: null,
    },
  ],
  documents: [
    {
      id: "d1",
      title: "Statement of work",
      url: "https://docs.example/sow",
      kind: "sow",
      description: "Scope and fees",
    },
    {
      id: "d2",
      title: "Script link",
      url: "javascript:alert(1)",
      kind: "other",
      description: null,
    },
  ],
  contacts: [
    {
      kind: "manager",
      role: null,
      name: "Mara Manager",
      email: "mara@example.test",
    },
    {
      kind: "stakeholder",
      role: "Technical lead",
      name: "Sam Stakeholder",
      email: null,
    },
  ],
  contract: {
    startDate: "2026-01-01",
    endDate: "2026-12-31",
    period: {
      state: "active",
      totalDays: 365,
      elapsedDays: 100,
      daysRemaining: 265,
      elapsedPct: 27,
    },
    hours: {
      contractedMinutes: 6000,
      usedMinutes: 1530,
      remainingMinutes: 4470,
      usedPct: 26,
    },
  },
  ...overrides,
});

function wrap(children: ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>{children}</QueryClientProvider>,
  );
}

const scopedHome = {
  actionRequired: { total: 3, cases: 2, approvals: 1 },
  outstanding: 7,
  closedLast30Days: 4,
  averageFirstResponse: { seconds: 5400, sampleSize: 6 },
};

const scopedCase = {
  ref: "SUB-41",
  source: "submission",
  title: "Printer offline in Building 2",
  requestTypeName: "Incident",
  priority: "high",
  customerStatus: "in_progress",
  createdAt: "2026-10-01T09:00:00.000Z",
  updatedAt: "2026-10-02T09:00:00.000Z",
  project: { key: "CON", name: "Contoso rollout" },
  createdBy: { name: null, isYou: true },
  isRequester: true,
  raisedBySupport: false,
  customerVisibility: "private",
  sla: null,
};

/** Project Details as its route renders it: the signed-in customer and the URL's case filters. */
function Details(
  props: Partial<ComponentProps<typeof PortalProjectDetails>> & {
    projectKey: string;
  },
) {
  return (
    <PortalProjectDetails
      portalUserId="customer-a"
      caseFilters={{}}
      onCaseFiltersChange={() => undefined}
      onTabChange={() => undefined}
      {...props}
    />
  );
}

beforeEach(() => {
  navigate.mockReset();
  getPortalProjects.mockReset();
  getPortalProject.mockReset();
  getPortalHome.mockReset();
  getPortalCases.mockReset();
  getPortalWorkList.mockReset();
  getPortalWorkBoard.mockReset();
  // No work shared by default, so the Work tab stays hidden unless a test adds some.
  getPortalWorkList.mockResolvedValue({
    view: "list",
    items: [],
    nextCursor: null,
  });
  getPortalHome.mockResolvedValue(scopedHome);
  getPortalCases.mockResolvedValue({
    cases: [scopedCase],
    page: { nextCursor: null, hasMore: false },
    meta: { total: 1 },
  });
});

describe("PortalProjectsList", () => {
  const projects = [
    option(),
    option({
      key: "OPS",
      name: "Managed operations",
      kind: "managed_service",
      status: "on_hold",
      health: "amber",
      counts: { actionRequired: 0, outstanding: 1 },
    }),
  ];
  // More than five: the type tabs and the search show (CP-11).
  const many = [
    ...projects,
    ...["P1", "P2", "P3", "P4"].map((key) =>
      option({ key, name: `Other project ${key}` }),
    ),
  ];

  it("lists key, name, type, status and both counts, linking each project", async () => {
    getPortalProjects.mockResolvedValue({ data: projects });
    wrap(<PortalProjectsList portalUserId="customer-a" search={{}} />);
    const link = await screen.findByRole("link", { name: "Contoso rollout" });
    expect(link).toHaveAttribute("href", "/projects/CON");
    const row = link.closest("tr") as HTMLElement;
    expect(within(row).getByText("CON")).toBeInTheDocument();
    expect(within(row).getByText("projects.kind.project")).toBeInTheDocument();
    expect(within(row).getByText("projects.status.active")).toBeInTheDocument();
    expect(within(row).getByText("2")).toBeInTheDocument();
    expect(within(row).getByText("5")).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Managed operations" }),
    ).toBeInTheDocument();
  });

  it("hides the type tabs and search, and ignores them in the URL, with five or fewer (CP-11)", async () => {
    getPortalProjects.mockResolvedValue({ data: projects });
    wrap(
      <PortalProjectsList
        portalUserId="customer-a"
        search={{ tab: "services", q: "zzz" }}
      />,
    );
    expect(
      await screen.findByRole("link", { name: "Contoso rollout" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Managed operations" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("tablist")).toBeNull();
    expect(screen.queryByRole("searchbox")).toBeNull();
  });

  it("filters by the tab and the search in the URL", async () => {
    getPortalProjects.mockResolvedValue({ data: many });
    const { unmount } = wrap(
      <PortalProjectsList
        portalUserId="customer-a"
        search={{ tab: "services" }}
      />,
    );
    expect(
      await screen.findByRole("link", { name: "Managed operations" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Contoso rollout" })).toBeNull();
    unmount();
    wrap(
      <PortalProjectsList portalUserId="customer-a" search={{ q: "con" }} />,
    );
    expect(
      await screen.findByRole("link", { name: "Contoso rollout" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("link", { name: "Managed operations" }),
    ).toBeNull();
  });

  it("writes the search to the URL and offers to clear a search with no match", async () => {
    getPortalProjects.mockResolvedValue({ data: many });
    wrap(<PortalProjectsList portalUserId="customer-a" search={{}} />);
    await screen.findByRole("link", { name: "Contoso rollout" });
    fireEvent.change(
      screen.getByRole("searchbox", { name: "projects.search.label" }),
      { target: { value: "zzz" } },
    );
    expect(navigate).toHaveBeenCalledWith(
      expect.objectContaining({ to: "/projects", replace: true }),
    );
    const call = navigate.mock.calls.at(-1)?.[0] as {
      search: (previous: Record<string, unknown>) => Record<string, unknown>;
    };
    expect(call.search({ project: "CON" })).toEqual({
      project: "CON",
      tab: undefined,
      q: "zzz",
    });
    expect(
      await screen.findByText("projects.noMatches.title"),
    ).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "projects.search.clear" }),
    );
    expect(
      await screen.findByRole("link", { name: "Contoso rollout" }),
    ).toBeInTheDocument();
  });

  it("shows an empty state and a retry on failure", async () => {
    getPortalProjects.mockResolvedValue({ data: [] });
    const { unmount } = wrap(
      <PortalProjectsList portalUserId="customer-a" search={{}} />,
    );
    expect(await screen.findByText("projects.empty.title")).toBeInTheDocument();
    unmount();
    getPortalProjects.mockRejectedValueOnce(new Error("down"));
    getPortalProjects.mockResolvedValueOnce({ data: projects });
    wrap(<PortalProjectsList portalUserId="customer-a" search={{}} />);
    fireEvent.click(
      await screen.findByRole("button", { name: "common:actions.tryAgain" }),
    );
    expect(
      await screen.findByRole("link", { name: "Contoso rollout" }),
    ).toBeInTheDocument();
  });

  it("has no serious or critical axe violations (G4)", async () => {
    getPortalProjects.mockResolvedValue({ data: projects });
    const { container } = wrap(
      <PortalProjectsList portalUserId="customer-a" search={{}} />,
    );
    await screen.findByRole("link", { name: "Contoso rollout" });
    await expectNoA11yViolations(container);
  });
});

describe("PortalProjectsCards (Dashboard)", () => {
  const projects = [
    option(),
    option({
      key: "OPS",
      name: "Managed operations",
      kind: "managed_service",
      status: "on_hold",
      health: "amber",
      counts: { actionRequired: 0, outstanding: 1 },
    }),
  ];

  it("shows a card per project with status, health and both counts, linking each project", async () => {
    getPortalProjects.mockResolvedValue({ data: projects });
    wrap(<PortalProjectsCards portalUserId="customer-a" />);
    const link = await screen.findByRole("link", { name: "Contoso rollout" });
    expect(link).toHaveAttribute("href", "/projects/CON");
    const card = link.closest("li") as HTMLElement;
    expect(within(card).getByText("CON")).toBeInTheDocument();
    expect(within(card).getByText("projects.kind.project")).toBeInTheDocument();
    expect(
      within(card).getByText("projects.status.active"),
    ).toBeInTheDocument();
    expect(within(card).getByText("projects.health.green")).toBeInTheDocument();
    expect(within(card).getByText("2")).toBeInTheDocument();
    expect(within(card).getByText("5")).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Managed operations" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "projects.dashboard.viewAll" }),
    ).toHaveAttribute("href", "/projects");
  });

  it("shows only the selected project's card when the dashboard is scoped", async () => {
    getPortalProjects.mockResolvedValue({ data: projects });
    wrap(<PortalProjectsCards portalUserId="customer-a" projectKey="OPS" />);
    expect(
      await screen.findByRole("link", { name: "Managed operations" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Contoso rollout" })).toBeNull();
  });

  it("renders nothing for an organisation with no projects and retries a failed load", async () => {
    getPortalProjects.mockResolvedValue({ data: [] });
    const { container, unmount } = wrap(
      <PortalProjectsCards portalUserId="customer-a" />,
    );
    await vi.waitFor(() => expect(getPortalProjects).toHaveBeenCalled());
    await vi.waitFor(() => expect(container).toBeEmptyDOMElement());
    unmount();
    getPortalProjects.mockRejectedValueOnce(new Error("down"));
    getPortalProjects.mockResolvedValueOnce({ data: projects });
    wrap(<PortalProjectsCards portalUserId="customer-a" />);
    expect(await screen.findByText("projects.loadFailed")).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "common:actions.retry" }),
    );
    expect(
      await screen.findByRole("link", { name: "Contoso rollout" }),
    ).toBeInTheDocument();
  });

  it("has no serious or critical axe violations (G4)", async () => {
    getPortalProjects.mockResolvedValue({ data: projects });
    const { container } = wrap(
      <PortalProjectsCards portalUserId="customer-a" />,
    );
    await screen.findByRole("link", { name: "Contoso rollout" });
    await expectNoA11yViolations(container);
  });
});

describe("PortalProjectDetails", () => {
  it("shows information, contacts, subscription period, hours and the engagement", async () => {
    getPortalProject.mockResolvedValue(detail());
    wrap(<Details projectKey="CON" />);
    expect(
      await screen.findByRole("heading", { level: 1, name: "Contoso rollout" }),
    ).toBeInTheDocument();
    expect(screen.getByText("L2")).toBeInTheDocument();
    expect(screen.getByText("Business hours")).toBeInTheDocument();
    expect(screen.getByText("Jun 30, 2026")).toBeInTheDocument();
    const email = screen.getByRole("link", {
      name: /^projects\.detail\.contacts\.emailLabel\(name=Mara Manager\)/,
    });
    expect(email).toHaveAttribute("href", "mailto:mara@example.test");
    // WCAG 2.5.3: the visible address is part of the accessible name.
    expect(email).toHaveAccessibleName(
      "projects.detail.contacts.emailLabel(name=Mara Manager): mara@example.test",
    );
    expect(screen.getByText("Technical lead")).toBeInTheDocument();
    expect(
      screen.getByText("projects.detail.subscription.remaining(count=265)"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("progressbar", {
        name: "projects.detail.subscription.progressLabel",
      }),
    ).toHaveAttribute("aria-valuenow", "27");
    expect(
      screen.getByText("projects.detail.hours.usedOf(used=25.5,total=100)"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("projects.detail.hours.remaining(hours=74.5)"),
    ).toBeInTheDocument();
    // The summary is reference text: collapsed until opened.
    expect(screen.queryByText("Go live on the new portal")).toBeNull();
    fireEvent.click(screen.getByTestId("portal-project-summary-toggle"));
    expect(
      await screen.findByText("Go live on the new portal"),
    ).toBeInTheDocument();
    expect(screen.queryByText("projects.detail.summary.outOfScope")).toBeNull();
  });

  it("keeps the summary collapsed by default", async () => {
    getPortalProject.mockResolvedValue(detail());
    wrap(<Details projectKey="CON" />);
    const toggle = await screen.findByTestId("portal-project-summary-toggle");
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Migration")).toBeNull();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(await screen.findByText("Migration")).toBeInTheDocument();
  });

  it("labels the objective field Overview and links URLs in the summary", async () => {
    getPortalProject.mockResolvedValue(
      detail({
        summary: {
          objective: "Plan: https://a.example/plan.",
          inScope: "See https://gitlab.com/acme/app/-/issues/42",
          outOfScope: "run javascript:alert(1)",
          successCriteria: null,
        },
      }),
    );
    wrap(<Details projectKey="CON" />);
    fireEvent.click(await screen.findByTestId("portal-project-summary-toggle"));
    expect(
      await screen.findByText("projects.detail.summary.objective"),
    ).toBeInTheDocument();
    const links = screen
      .getAllByRole("link")
      .filter((link) => link.getAttribute("href")?.startsWith("https://"));
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      "https://a.example/plan",
      "https://gitlab.com/acme/app/-/issues/42",
    ]);
    for (const link of links) {
      expect(link).toHaveAttribute("target", "_blank");
      expect(link).toHaveAttribute("rel", "noopener noreferrer");
    }
    // The non-http(s) text stays text; only the sentence's URLs become links.
    expect(screen.getByText(/javascript:alert/)).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /javascript:/ })).toBeNull();
  });

  it("shows at most three upcoming milestones, earliest first, on Overview", async () => {
    const planned = (id: string, name: string, date: string) => ({
      id,
      name,
      date,
      reachedAt: null,
    });
    getPortalProject.mockResolvedValue(
      detail({
        milestones: [
          planned("m5", "Fifth", "2026-09-01T00:00:00.000Z"),
          {
            id: "m0",
            name: "Done already",
            date: "2026-01-10T00:00:00.000Z",
            reachedAt: "2026-01-10T00:00:00.000Z",
          },
          planned("m3", "Third", "2026-07-01T00:00:00.000Z"),
          planned("m1", "First", "2026-05-01T00:00:00.000Z"),
          planned("m4", "Fourth", "2026-08-01T00:00:00.000Z"),
          planned("m2", "Second", "2026-06-01T00:00:00.000Z"),
        ],
      }),
    );
    wrap(<Details projectKey="CON" />);
    const heading = await screen.findByRole("heading", {
      name: "projects.detail.overview.nextMilestones",
    });
    const items = within(
      heading.closest("[data-slot=card]") as HTMLElement,
    ).getAllByRole("listitem");
    expect(items.map((item) => item.textContent)).toEqual([
      expect.stringContaining("First"),
      expect.stringContaining("Second"),
      expect.stringContaining("Third"),
    ]);
  });

  it("lists every milestone on the Milestones tab", async () => {
    getPortalProject.mockResolvedValue(detail());
    wrap(<Details projectKey="CON" tab="milestones" />);
    expect(
      await screen.findByRole("heading", {
        name: "projects.detail.milestones.title",
      }),
    ).toBeInTheDocument();
    // The timeline strip and the dated list each name every milestone the API returned.
    expect(screen.getAllByText("Kick-off")).toHaveLength(2);
    expect(screen.getAllByText("Launch")).toHaveLength(2);
  });

  it("renders the prerequisites under Documents", async () => {
    getPortalProject.mockResolvedValue(detail());
    wrap(<Details projectKey="CON" tab="documents" />);
    expect(await screen.findByText("Provide VPN access")).toBeInTheDocument();
    expect(screen.getByText("Statement of work")).toBeInTheDocument();
    expect(
      screen.getByRole("heading", {
        name: "projects.detail.prerequisites.title",
      }),
    ).toBeInTheDocument();
  });

  it("keeps the prerequisites off Overview", async () => {
    getPortalProject.mockResolvedValue(detail());
    wrap(<Details projectKey="CON" />);
    await screen.findByRole("region", { name: "projects.detail.figures" });
    expect(screen.queryByText("Provide VPN access")).toBeNull();
  });

  it("lists recently updated requests on Overview", async () => {
    getPortalProject.mockResolvedValue(detail());
    wrap(<Details projectKey="CON" />);
    expect(
      await screen.findByText("Printer offline in Building 2"),
    ).toBeInTheDocument();
    expect(getPortalCases).toHaveBeenCalledWith({
      scope: "all",
      project: "CON",
      limit: 5,
    });
    expect(screen.getByRole("link", { name: "cases.viewAll" })).toHaveAttribute(
      "href",
      "/projects/CON?tab=requests&scope=all",
    );
  });

  it("flags requests and approvals waiting on the customer", async () => {
    getPortalProject.mockResolvedValue(detail());
    wrap(<Details projectKey="CON" />);
    const strip = await screen.findByText("projects.detail.overview.attention");
    const container = strip.closest("[data-slot=alert]") as HTMLElement;
    expect(
      within(container).getByRole("link", {
        name: "cases.kpi.actionRequiredCases(cases=2)",
      }),
    ).toHaveAttribute(
      "href",
      "/requests?scope=all&status=need_more_info&project=CON",
    );
    expect(
      within(container).getByRole("link", {
        name: "cases.kpi.actionRequiredApprovals(approvals=1)",
      }),
    ).toHaveAttribute("href", "/approvals?project=CON");
  });

  it("shows only the tabs that have content and asks for another on a click", async () => {
    getPortalProject.mockResolvedValue(
      detail({ milestones: [], prerequisites: [], documents: [] }),
    );
    const onTabChange = vi.fn();
    wrap(<Details projectKey="CON" onTabChange={onTabChange} />);
    await screen.findByRole("heading", { level: 1, name: "Contoso rollout" });
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
      "projects.detail.tabs.overview",
      "projects.detail.tabs.requests",
    ]);
    fireEvent.click(
      screen.getByRole("tab", { name: "projects.detail.tabs.requests" }),
    );
    expect(onTabChange).toHaveBeenCalledWith("requests");
  });

  it("shows the Work tab only when the project has work the customer can read", async () => {
    getPortalProject.mockResolvedValue(detail());
    const { unmount } = wrap(<Details projectKey="CON" />);
    await screen.findByRole("heading", { level: 1, name: "Contoso rollout" });
    expect(
      screen.queryByRole("tab", { name: "projects.detail.tabs.work" }),
    ).toBeNull();
    expect(getPortalWorkList).toHaveBeenCalledWith("CON", undefined);
    unmount();

    getPortalWorkList.mockResolvedValue({
      view: "list",
      items: [
        {
          ref: "CON-7",
          source: "direct",
          title: "Rotate the VPN certificate",
          status: "in_progress",
          priority: null,
          typeName: "Task",
          startDate: null,
          dueDate: null,
          updatedAt: "2026-11-30T09:00:00.000Z",
          createdBy: { name: null, isYou: false },
          raisedBySupport: true,
        },
      ],
      nextCursor: null,
    });
    const onTabChange = vi.fn();
    wrap(<Details projectKey="CON" onTabChange={onTabChange} />);
    fireEvent.click(
      await screen.findByRole("tab", { name: "projects.detail.tabs.work" }),
    );
    expect(onTabChange).toHaveBeenCalledWith("work");
  });

  it("opens the Work tab from the URL and lists the work", async () => {
    getPortalProject.mockResolvedValue(detail());
    getPortalWorkList.mockResolvedValue({
      view: "list",
      items: [
        {
          ref: "CON-7",
          source: "direct",
          title: "Rotate the VPN certificate",
          status: "in_progress",
          priority: null,
          typeName: "Task",
          startDate: null,
          dueDate: null,
          updatedAt: "2026-11-30T09:00:00.000Z",
          createdBy: { name: null, isYou: false },
          raisedBySupport: true,
        },
      ],
      nextCursor: null,
    });
    wrap(<Details projectKey="CON" tab="work" />);
    expect(
      await screen.findByText("Rotate the VPN certificate"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("tab", {
        name: "projects.detail.tabs.work",
        selected: true,
      }),
    ).toBeInTheDocument();
  });

  it("keeps the Work tab and its retry when the first work fetch fails", async () => {
    getPortalProject.mockResolvedValue(detail());
    getPortalWorkList.mockRejectedValue(new Error("boom"));
    wrap(<Details projectKey="CON" tab="work" />);
    expect(
      await screen.findByText("projects.detail.work.loadFailed"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "common:actions.retry" }),
    ).toBeInTheDocument();
  });

  it("shows the timeline strip on the Milestones tab", async () => {
    getPortalProject.mockResolvedValue(detail());
    wrap(<Details projectKey="CON" tab="milestones" />);
    expect(
      await screen.findByRole("list", {
        name: "projects.detail.milestones.timeline",
      }),
    ).toBeInTheDocument();
  });

  it.each(["milestones", "documents", "work"] as const)(
    "falls back to Overview for the hidden %s tab in the URL",
    async (tab) => {
      getPortalProject.mockResolvedValue(
        detail({ milestones: [], prerequisites: [], documents: [] }),
      );
      wrap(<Details projectKey="CON" tab={tab} />);
      expect(
        await screen.findByRole("region", { name: "projects.detail.figures" }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("tab", {
          name: "projects.detail.tabs.overview",
          selected: true,
        }),
      ).toBeInTheDocument();
    },
  );

  it("opens documents safely and never links a non-web URL", async () => {
    getPortalProject.mockResolvedValue(detail());
    wrap(<Details projectKey="CON" tab="documents" />);
    const document = await screen.findByRole("link", {
      name: /Statement of work/u,
    });
    expect(document).toHaveAttribute("href", "https://docs.example/sow");
    expect(document).toHaveAttribute("target", "_blank");
    expect(document).toHaveAttribute("rel", "noopener noreferrer");
    expect(screen.getByText("Script link").closest("a")).toBeNull();
    // U-15: each entry shows its type and description.
    expect(
      screen.getByText("projects.detail.documents.kinds.sow"),
    ).toBeInTheDocument();
    expect(screen.getByText("Scope and fees")).toBeInTheDocument();
  });

  it("states an overdrawn allocation and a missing contract", async () => {
    getPortalProject.mockResolvedValue(
      detail({
        contract: {
          startDate: "2026-01-01",
          endDate: "2026-01-31",
          period: {
            state: "ended",
            totalDays: 31,
            elapsedDays: 31,
            daysRemaining: 0,
            elapsedPct: 100,
          },
          hours: {
            contractedMinutes: 60,
            usedMinutes: 210,
            remainingMinutes: -150,
            usedPct: 350,
          },
        },
      }),
    );
    const { unmount } = wrap(<Details projectKey="CON" />);
    expect(
      await screen.findByText("projects.detail.hours.overdrawn(hours=2.5)"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("projects.detail.subscription.ended(date=Jan 31, 2026)"),
    ).toBeInTheDocument();
    unmount();
    getPortalProject.mockResolvedValue(detail({ contract: null }));
    wrap(<Details projectKey="CON" />);
    expect(
      await screen.findByText("projects.detail.subscription.none"),
    ).toBeInTheDocument();
    expect(screen.getByText("projects.detail.hours.none")).toBeInTheDocument();
  });

  it("shows not found for a project outside the organisation (CP-2)", async () => {
    getPortalProject.mockRejectedValue(new HttpError(404, "Project not found"));
    wrap(<Details projectKey="OTHER" />);
    expect(
      await screen.findByRole("heading", {
        level: 1,
        name: "projects.detail.notFound.title",
      }),
    ).toBeInTheDocument();
    expect(getPortalProject).toHaveBeenCalledTimes(1);
    // Nothing else is asked for a project the customer cannot read.
    expect(getPortalHome).not.toHaveBeenCalled();
    expect(getPortalCases).not.toHaveBeenCalled();
  });

  it("shows the dashboard figures scoped to this project (U-11)", async () => {
    getPortalProject.mockResolvedValue(detail());
    wrap(<Details projectKey="CON" />);
    const figures = await screen.findByRole("region", {
      name: "projects.detail.figures",
    });
    expect(getPortalHome).toHaveBeenCalledWith("CON");
    expect(
      await within(figures).findByText("cases.kpi.actionRequired"),
    ).toBeInTheDocument();
    expect(within(figures).getByText("3")).toBeInTheDocument();
    expect(within(figures).getByText("4")).toBeInTheDocument();
    expect(within(figures).getByText("1.5 hr")).toBeInTheDocument();
    // Every figure opens its list scoped to this project, not the whole organisation.
    expect(
      within(figures).getByRole("link", { name: /cases\.kpi\.outstanding/u }),
    ).toHaveAttribute(
      "href",
      "/requests?scope=all&status=received%2Cneed_more_info%2Cin_progress&project=CON",
    );
    expect(
      within(figures).getByRole("link", {
        name: "cases.kpi.actionRequiredCases(cases=2)",
      }),
    ).toHaveAttribute(
      "href",
      "/requests?scope=all&status=need_more_info&project=CON",
    );
    expect(
      within(figures).getByRole("link", {
        name: "cases.kpi.actionRequiredApprovals(approvals=1)",
      }),
    ).toHaveAttribute("href", "/approvals?project=CON");
  });

  it("lists all of this project's requests with My/All and a scoped View all (U-11)", async () => {
    getPortalProject.mockResolvedValue(detail());
    const onCaseFiltersChange = vi.fn();
    wrap(
      <Details
        projectKey="CON"
        tab="requests"
        caseFilters={{ scope: "all" }}
        onCaseFiltersChange={onCaseFiltersChange}
      />,
    );
    expect(
      await screen.findByText("Printer offline in Building 2"),
    ).toBeInTheDocument();
    // Every status, not only the outstanding ones.
    expect(getPortalCases).toHaveBeenCalledWith({
      scope: "all",
      project: "CON",
      limit: 25,
    });
    expect(screen.getByRole("link", { name: "cases.viewAll" })).toHaveAttribute(
      "href",
      "/requests?scope=all&project=CON",
    );
    fireEvent.click(screen.getByRole("button", { name: "cases.scope.mine" }));
    expect(onCaseFiltersChange).toHaveBeenCalledWith({ scope: undefined });
  });

  it("narrows the Requests tab to the outstanding statuses with a chip and clears it", async () => {
    getPortalProject.mockResolvedValue(detail());
    const onCaseFiltersChange = vi.fn();
    const { unmount } = wrap(
      <Details
        projectKey="CON"
        tab="requests"
        onCaseFiltersChange={onCaseFiltersChange}
      />,
    );
    const chip = await screen.findByRole("button", {
      name: "projects.detail.requests.outstanding",
    });
    expect(chip).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(chip);
    expect(onCaseFiltersChange).toHaveBeenCalledWith({
      status: "received,need_more_info,in_progress",
    });
    unmount();
    wrap(
      <Details
        projectKey="CON"
        tab="requests"
        caseFilters={{ status: "received,need_more_info,in_progress" }}
        onCaseFiltersChange={onCaseFiltersChange}
      />,
    );
    await vi.waitFor(() =>
      expect(getPortalCases).toHaveBeenCalledWith({
        scope: "mine",
        status: "received,need_more_info,in_progress",
        project: "CON",
        limit: 25,
      }),
    );
    const pressed = await screen.findByRole("button", {
      name: "projects.detail.requests.outstanding",
    });
    expect(pressed).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(pressed);
    expect(onCaseFiltersChange).toHaveBeenLastCalledWith({ status: undefined });
  });

  it("has no serious or critical axe violations (G4)", async () => {
    getPortalProject.mockResolvedValue(detail());
    const { container } = wrap(<Details projectKey="CON" />);
    await screen.findByRole("heading", { level: 1, name: "Contoso rollout" });
    await expectNoA11yViolations(container);
  });

  it("keeps one exposed h1 while loading", async () => {
    getPortalProject.mockReturnValue(new Promise(() => {}));
    const { container } = wrap(<Details projectKey="CON" />);
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("CON");
    await expectNoA11yViolations(container);
  });

  it("keeps one exposed h1 on non-404 load errors after retries exhaust", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, retryDelay: 0 } },
    });
    getPortalProject.mockRejectedValue(new HttpError(500, "Server error"));
    const { container } = render(
      <QueryClientProvider client={client}>
        <Details projectKey="CON" />
      </QueryClientProvider>,
    );
    expect(await screen.findByText("projects.detail.loadFailed")).toBeVisible();
    expect(getPortalProject).toHaveBeenCalledTimes(3);
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("CON");
    await expectNoA11yViolations(container);
  });
});

it.each([401, 403, 404])(
  "hides cached detail and title after a %s refusal",
  async (status) => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    getPortalProject.mockResolvedValueOnce(detail());
    render(
      <QueryClientProvider client={client}>
        <Details projectKey="CON" />
      </QueryClientProvider>,
    );
    expect(
      await screen.findByRole("heading", { name: "Contoso rollout" }),
    ).toBeVisible();
    await vi.waitFor(() => expect(document.title).toContain("Contoso rollout"));
    getPortalProject.mockRejectedValueOnce(new HttpError(status, "refused"));
    await client.refetchQueries({
      queryKey: ["portal", "customer-a", "projects", "detail", "CON"],
    });
    await vi.waitFor(() =>
      expect(document.title).not.toContain("Contoso rollout"),
    );
    expect(screen.queryByText("Mara Manager")).toBeNull();
    expect(screen.queryByText("Statement of work")).toBeNull();
  },
);
