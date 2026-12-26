import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { headingLevels } from "@/test/headings";

const mocks = vi.hoisted(() => ({
  getProjectOverview: vi.fn(),
  getProjectContract: vi.fn(),
  getResolvedFeatures: vi.fn(),
  listMilestones: vi.fn(),
  archiveProject: vi.fn(),
  unarchiveMutate: vi.fn(),
  navigate: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  canUpdate: true,
  canManage: true,
  canCreate: true,
  // What the server says for this project; unset means it follows the workspace-level answer.
  projectCanCreate: undefined as boolean | undefined,
  checkingPermissions: false,
  permissionTarget: vi.fn(),
  canArchive: true,
  closeCreateDialog: undefined as undefined | (() => void),
  createFinalFocus: undefined as undefined | (() => HTMLElement | false),
  preloadCreateDialog: vi.fn(),
  loadCreateDialog: vi.fn(),
  projectMissing: false,
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children?: React.ReactNode }) => (
    <a href="/">{children}</a>
  ),
  useNavigate: () => mocks.navigate,
}));
vi.mock("@/fetchers/project/archive-project", () => ({
  default: (...args: unknown[]) => mocks.archiveProject(...args),
}));
vi.mock("@/hooks/mutations/project/use-unarchive-project", () => ({
  default: () => ({ mutate: mocks.unarchiveMutate, isPending: false }),
}));
vi.mock("@/lib/toast", () => ({
  toast: {
    error: (...args: unknown[]) => mocks.toastError(...args),
    success: (...args: unknown[]) => mocks.toastSuccess(...args),
  },
}));
// The shared work-item create dialog (the one the work route and board open). Its loader is
// stubbed so the test controls when the dialog code arrives.
vi.mock("@/components/work-item/work-item-create-dialog-shell-loader", () => ({
  loadWorkItemCreateDialogShell: () => mocks.loadCreateDialog(),
  preloadWorkItemCreateDialogShell: () => mocks.preloadCreateDialog(),
}));
vi.mock("@/lib/i18n/after-first-paint", () => ({
  afterFirstPaint: () => Promise.resolve(),
}));
function CreateDialogShellStub({
  projectId,
  workspaceId,
  onClose,
  finalFocus,
}: {
  projectId: string;
  workspaceId?: string;
  onClose: () => void;
  finalFocus: () => HTMLElement | false;
}) {
  mocks.closeCreateDialog = onClose;
  mocks.createFinalFocus = finalFocus;
  return (
    <div data-testid="create-work-item-dialog">
      {projectId}:{workspaceId}
    </div>
  );
}
vi.mock("react-i18next", async () => ({
  ...(await vi.importActual<typeof import("react-i18next")>("react-i18next")),
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options ? `${key} ${JSON.stringify(options)}` : key,
    i18n: { language: "en-US" },
  }),
}));
vi.mock("@/components/page-title", () => ({ default: () => null }));
vi.mock("@/hooks/use-open-pending-action", () => ({
  useOpenPendingAction: () => vi.fn(),
}));
vi.mock("@/hooks/use-workspace-permission", () => ({
  useWorkspacePermission: (
    workspaceId?: string,
    projectId?: string,
    options?: { enabled?: boolean },
  ) => {
    mocks.permissionTarget(workspaceId, projectId, options);
    return {
      canUpdateProjects: () => mocks.canUpdate,
      canManageProjectSettings: () => mocks.canManage,
      // Like /api/capabilities: with a project the work-item flags follow the project's grant.
      canCreateTasks: () =>
        projectId
          ? (mocks.projectCanCreate ?? mocks.canCreate)
          : mocks.canCreate,
      canArchiveProjects: () => mocks.canArchive,
      isCheckingPermissions: mocks.checkingPermissions,
    };
  },
}));
const project = {
  id: "p1",
  workspaceId: "w1",
  slug: "HELP",
  seenOnlyViaWorkspaceRole: false,
  name: "Help desk",
  status: "on_hold",
  objective: "Run first-line support",
  inScope: null,
  outOfScope: null,
  successCriteria: null,
  statusNote: "Waiting for VPN",
  statusNoteAt: "2026-10-30T10:00:00.000Z",
};
const cycleState = vi.hoisted(() => ({
  count: 0,
  enabled: undefined as boolean | undefined,
}));
vi.mock("@/hooks/queries/agile/use-cycle-count", () => ({
  default: (_projectKey: unknown, enabled: boolean) => {
    cycleState.enabled = enabled;
    return cycleState.count;
  },
}));
vi.mock("@/fetchers/agile", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/fetchers/agile")>()),
  getResolvedFeatures: (...args: unknown[]) =>
    mocks.getResolvedFeatures(...args),
}));
vi.mock("@/hooks/queries/agile/use-project-by-key", () => ({
  default: () => ({
    project: mocks.projectMissing ? undefined : project,
    workspaceId: "w1",
    isLoading: false,
  }),
}));
vi.mock("@/hooks/queries/project/use-get-project", () => ({
  default: () => ({ data: mocks.projectMissing ? undefined : project }),
}));
vi.mock("@/fetchers/project/overview-read", async (original) => ({
  ...(await original<typeof import("@/fetchers/project/overview-read")>()),
  getProjectOverview: (...args: unknown[]) => mocks.getProjectOverview(...args),
}));
vi.mock("@/fetchers/project/overview", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/fetchers/project/overview")>()),
  getProjectOverview: (...args: unknown[]) => mocks.getProjectOverview(...args),
  getProjectContract: (...args: unknown[]) => mocks.getProjectContract(...args),
  listMilestones: (...args: unknown[]) => mocks.listMilestones(...args),
}));

import { milestoneStates } from "./milestones-panel";
import { isPastDay, localToday } from "./overview-shared";
import { isPrerequisiteOverdue } from "./prerequisites-page";
import { ProjectOverviewPage } from "./project-overview-page";

function overview(kind: "project" | "managed_service" = "project") {
  return {
    projectId: "p1",
    kind,
    status: "on_hold",
    health: "amber",
    archived: false,
    counts: {
      open: 4,
      breached: 2,
      inProgress: 1,
      waiting: 1,
      done: 2,
      total: 6,
      blockingPrerequisitesOutstanding: 1,
      prerequisites: 3,
      closedLast30Days: 2,
    },
    averageFirstResponse: { seconds: 5400, sampleSize: 4 },
    slaEnabled: true,
    currentMilestone: null,
    overdueMilestoneIds: [],
    compositionWarnings: [],
    facts: {
      customerName: "Acme",
      managerName: "Mia",
      defaultAssigneeName: null,
      supportLevel: kind === "managed_service" ? "L2" : null,
      serviceCalendarName: "Business hours",
      startDate: "2026-01-01",
      endDate: null,
    },
    serviceLevels: {
      policyName: "Gold",
      source: "project",
      goals: [
        {
          metric: "first_response",
          workItemTypeName: "Incident",
          priority: "urgent",
          targetMinutes: 15,
        },
      ],
    },
  };
}

/** Mirrors the app-wide defaults (apps/web/src/query-client) that made the Overview stale. */
function appQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        refetchOnMount: false,
        refetchOnWindowFocus: false,
      },
    },
  });
}

function renderPage(client = appQueryClient()) {
  return render(
    <QueryClientProvider client={client}>
      <ProjectOverviewPage projectKey="HELP" />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  project.seenOnlyViaWorkspaceRole = false;
  mocks.projectMissing = false;
  mocks.canUpdate = true;
  mocks.canManage = true;
  mocks.canCreate = true;
  mocks.projectCanCreate = undefined;
  mocks.checkingPermissions = false;
  mocks.permissionTarget.mockReset();
  mocks.canArchive = true;
  mocks.archiveProject.mockReset();
  mocks.unarchiveMutate.mockReset();
  mocks.toastError.mockReset();
  mocks.toastSuccess.mockReset();
  mocks.getProjectOverview.mockReset();
  mocks.getProjectContract.mockReset();
  mocks.getResolvedFeatures.mockReset();
  mocks.getResolvedFeatures.mockResolvedValue([
    { key: "feature.cycles", enabled: true },
  ]);
  mocks.closeCreateDialog = undefined;
  mocks.createFinalFocus = undefined;
  mocks.preloadCreateDialog.mockReset();
  mocks.loadCreateDialog.mockReset();
  mocks.loadCreateDialog.mockResolvedValue({ default: CreateDialogShellStub });
  mocks.navigate.mockReset();
  mocks.getProjectOverview.mockResolvedValue(overview());
  mocks.getProjectContract.mockResolvedValue({
    projectId: "p1",
    contract: null,
    state: "none",
    daysRemaining: null,
    hourBank: null,
    recentEntries: [],
    recentEntriesVisible: true,
  });
  mocks.listMilestones.mockResolvedValue([]);
});
afterEach(() => cleanup());

describe("ProjectOverviewPage", () => {
  it("keeps the shared placeholder until the overview read finishes", async () => {
    let finish!: (value: ReturnType<typeof overview>) => void;
    mocks.getProjectOverview.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    renderPage();
    expect(await screen.findByTestId("page-loading")).toHaveAttribute(
      "aria-busy",
      "true",
    );
    expect(headingLevels()).toEqual([1]);
    await act(async () => finish(overview()));
    expect(await screen.findByTestId("project-overview-page")).toBeVisible();
  });

  it("shows the see-all hint only for projects identified by the server", async () => {
    project.seenOnlyViaWorkspaceRole = true;
    const page = renderPage();
    await screen.findByTestId("project-overview-page");
    expect(screen.getByText("projects.notMember")).toBeVisible();
    page.unmount();
    project.seenOnlyViaWorkspaceRole = false;
    renderPage();
    await screen.findByTestId("project-overview-page");
    expect(screen.queryByText("projects.notMember")).toBeNull();
  });
  it("shows the header line, KPIs, attention banner and summary", async () => {
    renderPage();
    const header = await screen.findByTestId("project-overview-header-line");
    expect(header).toHaveTextContent("Acme");
    expect(header).toHaveTextContent("HELP");
    expect(header).toHaveTextContent("kind.project");
    expect(header).toHaveTextContent("status.on_hold");
    expect(header).toHaveTextContent("health.amber");
    expect(header).toHaveTextContent('header.open {"count":4}');
    expect(header).toHaveTextContent('header.breached {"count":2}');
    expect(screen.getByTestId("project-kpi-work")).toHaveTextContent("2/6");
    expect(screen.getByTestId("project-kpi-work")).toHaveTextContent(
      'kpi.workBreakdown {"inProgress":1,"waiting":1}',
    );
    // U-11: the portal home's closed-in-30-days and first-response figures, for staff.
    expect(screen.getByTestId("project-kpi-closed")).toHaveTextContent(
      "kpi.closed2kpi.closedHint",
    );
    expect(screen.getByTestId("project-kpi-first-response")).toHaveTextContent(
      "kpi.firstResponse1.5 hrkpi.firstResponseHint",
    );
    expect(screen.getByTestId("project-overview-attention")).toBeVisible();
    expect(screen.getByTestId("project-summary-panel")).toHaveTextContent(
      "Run first-line support",
    );
    // G4: every dt/dd group is a direct child div of the summary dl.
    const summaryList = screen
      .getByTestId("project-summary-panel")
      .querySelector("dl");
    for (const group of [...(summaryList?.children ?? [])]) {
      expect(group.tagName).toBe("DIV");
      expect([...group.children].map((child) => child.tagName)).toEqual([
        "DT",
        "DD",
      ]);
    }
    // Delivery projects have no service-levels panel.
    expect(screen.queryByTestId("project-service-levels-panel")).toBeNull();
  });

  it("labels the first summary field Overview and links URLs in the summary and status note", async () => {
    const objective = project.objective;
    const statusNote = project.statusNote;
    project.objective =
      "Board pack: https://contoso.sharepoint.com/:f:/g/sites/delivery/EaBc?e=xYz1 and https://gitlab.com/acme/app/-/issues/42";
    project.statusNote = "Waiting on https://status.example/incident.";
    try {
      renderPage();
      const panel = await screen.findByTestId("project-summary-panel");
      const objectiveRow = within(panel)
        .getByText("summary.objective")
        .closest("div");
      expect(objectiveRow?.querySelector("dt")).toHaveTextContent(
        "summary.objective",
      );
      const links = within(panel).getAllByRole("link");
      expect(links.map((link) => link.getAttribute("href"))).toEqual([
        "https://contoso.sharepoint.com/:f:/g/sites/delivery/EaBc?e=xYz1",
        "https://gitlab.com/acme/app/-/issues/42",
        "https://status.example/incident",
      ]);
      for (const link of links) {
        expect(link).toHaveAttribute("target", "_blank");
        expect(link).toHaveAttribute("rel", "noopener noreferrer");
      }
      // Sentence punctuation after the note's URL stays text, outside the link.
      const statusLink = links.at(-1) as HTMLElement;
      expect(statusLink.textContent?.endsWith(".")).toBe(false);
      expect(statusLink.parentElement?.textContent?.endsWith(".")).toBe(true);
    } finally {
      project.objective = objective;
      project.statusNote = statusNote;
    }
  });

  it("states that there was no first response in the last 30 days", async () => {
    mocks.getProjectOverview.mockResolvedValue({
      ...overview(),
      averageFirstResponse: null,
    });
    renderPage();
    expect(
      await screen.findByTestId("project-kpi-first-response"),
    ).toHaveTextContent("kpi.firstResponse—kpi.firstResponseNone");
  });

  it("says SLA tracking is off rather than that nothing was answered", async () => {
    // U-11 review: the API returns no average while feature.sla is off, even when items were
    // answered, so the tile must not claim there was no first response.
    mocks.getProjectOverview.mockResolvedValue({
      ...overview(),
      averageFirstResponse: null,
      slaEnabled: false,
    });
    renderPage();
    const tile = await screen.findByTestId("project-kpi-first-response");
    expect(tile).toHaveTextContent("kpi.firstResponse—kpi.firstResponseOff");
    expect(tile).not.toHaveTextContent("kpi.firstResponseNone");
  });

  it("offers the edit controls to staff who may change them", async () => {
    renderPage();
    await screen.findByTestId("project-overview-page");
    expect(screen.getByTestId("project-overview-edit-summary")).toBeVisible();
    expect(screen.getByTestId("project-overview-new-item")).toBeVisible();
    expect(screen.getByTestId("project-overview-more")).toBeVisible();
    expect(await screen.findByTestId("project-contract-edit")).toBeVisible();
    expect(
      within(screen.getByTestId("project-milestones-panel")).getByRole(
        "button",
        { name: /milestones.add/ },
      ),
    ).toBeVisible();
  });

  it("stacks the contract facts on a phone and lets dates wrap instead of truncating", async () => {
    mocks.getProjectContract.mockResolvedValue({
      projectId: "p1",
      contract: {
        startDate: "2026-10-01",
        endDate: "2027-09-30",
        coverage: "business_hours",
        kickoffStatus: "completed",
        kickoffDate: "2026-10-05",
      },
      state: "active",
      daysRemaining: 300,
      hourBank: {
        contractedMinutes: 6000,
        usedMinutes: 600,
        remainingMinutes: 5400,
        usedPct: 10,
      },
      recentEntries: [],
      recentEntriesVisible: false,
    });
    renderPage();
    const period = await screen.findByText("contract.period");
    const facts = period.closest("dl");
    expect(facts).toHaveClass("grid-cols-1", "sm:grid-cols-2");
    for (const value of facts?.querySelectorAll("dd") ?? []) {
      expect(value).not.toHaveClass("truncate");
      expect(value).toHaveClass("break-words");
    }
  });

  it("hides every edit control for a viewer", async () => {
    mocks.canUpdate = false;
    mocks.canManage = false;
    mocks.canCreate = false;
    mocks.canArchive = false;
    renderPage();
    await screen.findByTestId("project-overview-page");
    await screen.findByText("contract.none");
    expect(screen.queryByTestId("project-overview-actions")).toBeNull();
    expect(screen.queryByTestId("project-overview-edit-summary")).toBeNull();
    expect(screen.queryByTestId("project-overview-new-item")).toBeNull();
    expect(screen.queryByTestId("project-overview-more")).toBeNull();
    expect(screen.queryByTestId("project-contract-edit")).toBeNull();
    expect(
      within(screen.getByTestId("project-milestones-panel")).queryByRole(
        "button",
      ),
    ).toBeNull();
  });

  it("reads permissions for this project, not the workspace at large", async () => {
    renderPage();
    await screen.findByTestId("project-overview-page");

    expect(mocks.permissionTarget).toHaveBeenCalledWith("w1", "p1", {
      enabled: true,
    });
    expect(mocks.permissionTarget).not.toHaveBeenCalledWith(
      undefined,
      undefined,
      expect.anything(),
    );
  });

  it("hides Create when the workspace allows it but this project's role denies it", async () => {
    mocks.canCreate = true;
    mocks.projectCanCreate = false;
    renderPage();

    await screen.findByTestId("project-overview-page");
    expect(
      await screen.findByTestId("project-overview-edit-summary"),
    ).toBeVisible();
    expect(screen.queryByTestId("project-overview-new-item")).toBeNull();
    // Nor is the dialog code fetched for someone who cannot open it.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mocks.preloadCreateDialog).not.toHaveBeenCalled();
  });

  it("holds Create back until this project's scoped check has finished", async () => {
    mocks.checkingPermissions = true;
    const view = renderPage();
    await screen.findByTestId("project-overview-page");
    expect(screen.queryByTestId("project-overview-new-item")).toBeNull();

    mocks.checkingPermissions = false;
    view.rerender(
      <QueryClientProvider client={appQueryClient()}>
        <ProjectOverviewPage projectKey="HELP" />
      </QueryClientProvider>,
    );
    expect(
      await screen.findByTestId("project-overview-new-item"),
    ).toBeVisible();
  });

  it("opens the shared work-item create dialog for this project from Create", async () => {
    renderPage();
    (await screen.findByTestId("project-overview-new-item")).click();
    // The same dialog the work route opens: this project and its workspace, no status preset.
    expect(
      await screen.findByTestId("create-work-item-dialog"),
    ).toHaveTextContent("p1:w1");
  });

  it("warms the dialog code after the page paints, only for someone who can create", async () => {
    renderPage();
    await screen.findByTestId("project-overview-new-item");
    await waitFor(() => expect(mocks.preloadCreateDialog).toHaveBeenCalled());
    cleanup();

    mocks.preloadCreateDialog.mockReset();
    mocks.canCreate = false;
    renderPage();
    await screen.findByTestId("project-overview-page");
    expect(mocks.preloadCreateDialog).not.toHaveBeenCalled();
  });

  it("shows Create working until the dialog code arrives", async () => {
    let arrive: (module: { default: unknown }) => void = () => {};
    mocks.loadCreateDialog.mockReturnValue(
      new Promise((resolve) => {
        arrive = resolve;
      }),
    );
    renderPage();
    const button = await screen.findByTestId("project-overview-new-item");
    expect(button).not.toHaveAttribute("aria-busy");

    button.click();
    await waitFor(() => expect(button).toHaveAttribute("aria-busy", "true"));
    expect(screen.queryByTestId("create-work-item-dialog")).toBeNull();

    await act(async () => arrive({ default: CreateDialogShellStub }));
    await screen.findByTestId("create-work-item-dialog");
    expect(button).not.toHaveAttribute("aria-busy");
  });

  it("returns focus to the Create button when the dialog closes", async () => {
    renderPage();
    const button = await screen.findByTestId("project-overview-new-item");
    button.focus();
    button.click();
    await screen.findByTestId("create-work-item-dialog");

    expect(mocks.createFinalFocus?.()).toBe(button);
    act(() => mocks.closeCreateDialog?.());
    expect(screen.queryByTestId("create-work-item-dialog")).toBeNull();
  });

  it("refreshes the counts when the create dialog opened from the Overview closes", async () => {
    renderPage();
    const header = await screen.findByTestId("project-overview-header-line");
    expect(header).toHaveTextContent('header.open {"count":4}');
    expect(mocks.getProjectOverview).toHaveBeenCalledTimes(1);
    mocks.getProjectOverview.mockResolvedValue({
      ...overview(),
      counts: { ...overview().counts, open: 5, total: 7 },
    });
    screen.getByTestId("project-overview-new-item").click();
    await screen.findByTestId("create-work-item-dialog");
    act(() => mocks.closeCreateDialog?.());
    await waitFor(() =>
      expect(mocks.getProjectOverview).toHaveBeenCalledTimes(2),
    );
    expect(
      await screen.findByText('header.open {"count":5}', { exact: false }),
    ).toBeVisible();
    expect(screen.getByTestId("project-kpi-work")).toHaveTextContent("2/7");
  });

  it("refetches the overview and contract on every visit despite the app-wide cache defaults", async () => {
    const client = appQueryClient();
    const first = renderPage(client);
    await screen.findByTestId("project-overview-header-line");
    await screen.findByText("contract.none");
    expect(mocks.getProjectOverview).toHaveBeenCalledTimes(1);
    expect(mocks.getProjectContract).toHaveBeenCalledTimes(1);
    // Leave for another tab (Work, time logging) and come back.
    first.unmount();
    renderPage(client);
    await waitFor(() => {
      expect(mocks.getProjectOverview).toHaveBeenCalledTimes(2);
      expect(mocks.getProjectContract).toHaveBeenCalledTimes(2);
    });
  });

  it("reuses the route's completed overview read on mount", async () => {
    const client = appQueryClient();
    const { projectOverviewOptions } = await import(
      "@/hooks/queries/project/project-overview-options"
    );
    await client.prefetchQuery(projectOverviewOptions("p1"));
    render(
      <QueryClientProvider client={client}>
        <ProjectOverviewPage projectKey="HELP" prefetched />
      </QueryClientProvider>,
    );
    await screen.findByTestId("project-overview-header-line");
    expect(mocks.getProjectOverview).toHaveBeenCalledTimes(1);
  });

  it("refetches a prefetched overview on mount when invalidated", async () => {
    const client = appQueryClient();
    const { projectOverviewOptions } = await import(
      "@/hooks/queries/project/project-overview-options"
    );
    await client.prefetchQuery(projectOverviewOptions("p1"));
    await client.invalidateQueries({
      queryKey: projectOverviewOptions("p1").queryKey,
    });
    render(
      <QueryClientProvider client={client}>
        <ProjectOverviewPage projectKey="HELP" prefetched />
      </QueryClientProvider>,
    );
    await screen.findByTestId("project-overview-header-line");
    await waitFor(() =>
      expect(mocks.getProjectOverview).toHaveBeenCalledTimes(2),
    );
  });

  it("offers New item without Archive to a member who may only create", async () => {
    mocks.canUpdate = false;
    mocks.canManage = false;
    mocks.canArchive = false;
    renderPage();
    expect(
      await screen.findByTestId("project-overview-new-item"),
    ).toBeVisible();
    expect(screen.queryByTestId("project-overview-edit-summary")).toBeNull();
    expect(screen.queryByTestId("project-overview-more")).toBeNull();
  });

  it("offers no Archive to a caller with project update but not project:archive (a lead, A8-2)", async () => {
    mocks.canArchive = false;
    renderPage();
    expect(
      await screen.findByTestId("project-overview-edit-summary"),
    ).toBeVisible();
    expect(screen.queryByTestId("project-overview-more")).toBeNull();
    expect(screen.queryByTestId("project-overview-archive")).toBeNull();
  });

  it("renders an archived project read-only: banner with Unarchive, no write actions", async () => {
    mocks.getProjectOverview.mockResolvedValue({
      ...overview(),
      archived: true,
    });
    renderPage();
    await screen.findByTestId("project-overview-page");
    expect(
      screen.getByTestId("project-overview-archived-banner"),
    ).toBeInTheDocument();
    // Read-only: no action row at all (Edit summary, New item, More).
    expect(screen.queryByTestId("project-overview-actions")).toBeNull();
    expect(screen.queryByTestId("project-overview-edit-summary")).toBeNull();
    expect(screen.queryByTestId("project-overview-new-item")).toBeNull();
    expect(screen.queryByTestId("project-overview-more")).toBeNull();
  });

  it("unarchives in place from the banner (project:archive, A8-2)", async () => {
    mocks.getProjectOverview.mockResolvedValue({
      ...overview(),
      archived: true,
    });
    renderPage();
    const button = await screen.findByTestId("project-overview-unarchive");
    fireEvent.click(button);
    expect(mocks.unarchiveMutate).toHaveBeenCalledWith(
      { id: "p1" },
      expect.objectContaining({
        onSuccess: expect.any(Function),
        onError: expect.any(Function),
      }),
    );
  });

  it("reports the parent-archived conflict when unarchive returns 409", async () => {
    mocks.getProjectOverview.mockResolvedValue({
      ...overview(),
      archived: true,
    });
    renderPage();
    fireEvent.click(await screen.findByTestId("project-overview-unarchive"));
    const [, options] = mocks.unarchiveMutate.mock.calls[0];
    const { HttpError } = await import("@/lib/http-error");
    options.onError(new HttpError(409, "conflict"));
    expect(mocks.toastError).toHaveBeenCalledWith(
      "header.unarchiveParentArchived",
    );
    mocks.toastError.mockClear();
    options.onError(new HttpError(500, "boom"));
    expect(mocks.toastError).not.toHaveBeenCalledWith(
      "header.unarchiveParentArchived",
    );
  });

  it("hides the banner's Unarchive without project:archive", async () => {
    mocks.canArchive = false;
    mocks.getProjectOverview.mockResolvedValue({
      ...overview(),
      archived: true,
    });
    renderPage();
    expect(
      await screen.findByTestId("project-overview-archived-banner"),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("project-overview-unarchive")).toBeNull();
  });

  it("shows a managed service as running continuously, and warns only when it keeps an end date or cycles", async () => {
    const data = overview("managed_service");
    mocks.getProjectOverview.mockResolvedValue(data);
    const { unmount } = renderPage();
    const facts = await screen.findByTestId("project-facts-panel");
    expect(facts).toHaveTextContent("facts.runsContinuously");
    expect(screen.queryByTestId("managed-service-unused-notice")).toBeNull();
    unmount();

    cycleState.count = 2;
    mocks.getProjectOverview.mockResolvedValue({
      ...data,
      facts: { ...data.facts, endDate: "2026-12-31" },
    });
    renderPage();
    expect(
      await screen.findByTestId("managed-service-unused-notice"),
    ).toBeVisible();
    cycleState.count = 0;
  });

  it("counts a managed service's cycles only after the feature read resolves on or errors", async () => {
    const managed = project as { kind?: string };
    managed.kind = "managed_service";
    try {
      mocks.getProjectOverview.mockResolvedValue(overview("managed_service"));
      let rejectFeatures!: (reason: Error) => void;
      mocks.getResolvedFeatures.mockReturnValue(
        new Promise((_resolve, reject) => {
          rejectFeatures = reject;
        }),
      );
      // Wait while the feature flag read is still loading so cycles-off projects avoid a 404.
      const failed = renderPage();
      await screen.findByTestId("project-facts-panel");
      await waitFor(() => expect(mocks.getResolvedFeatures).toHaveBeenCalled());
      expect(cycleState.enabled).toBe(false);
      // A failed read must not hide the notice; the server still enforces the switch.
      await act(async () => {
        rejectFeatures(new Error("features down"));
      });
      await waitFor(() => expect(cycleState.enabled).toBe(true));
      failed.unmount();

      mocks.getResolvedFeatures.mockResolvedValue([
        { key: "feature.cycles", enabled: false },
      ]);
      renderPage();
      await waitFor(() => expect(cycleState.enabled).toBe(false));
    } finally {
      delete managed.kind;
    }
  });

  it("shows read-only service levels for a managed service", async () => {
    mocks.getProjectOverview.mockResolvedValue(overview("managed_service"));
    renderPage();
    const panel = await screen.findByTestId("project-service-levels-panel");
    expect(panel).toHaveTextContent("Incident");
    expect(panel).toHaveTextContent('serviceLevels.minutes {"count":15}');
    expect(within(panel).queryByRole("button")).toBeNull();
    // G4 (axe definition-list / dlitem): one dt/dd group per priority, each a direct
    // child of its dl, and every dd names its own column for assistive technology.
    const group = within(panel).getByTestId("project-service-level-type");
    expect(group).toHaveTextContent("Incident");
    const list = group.querySelector("dl");
    expect(list).not.toBeNull();
    const rows = [...(list?.children ?? [])];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.tagName).toBe("DIV");
    expect([...(rows[0]?.children ?? [])].map((cell) => cell.tagName)).toEqual([
      "DT",
      "DD",
      "DD",
    ]);
    expect(rows[0]?.querySelector("dt")).toHaveTextContent(
      "serviceLevels.priorities.urgent",
    );
    expect(rows[0]?.querySelectorAll("dd")[0]).toHaveTextContent(
      'serviceLevels.firstResponse serviceLevels.minutes {"count":15}',
    );
  });

  it("offers Retry when a contract or milestone panel could not load, and reloads only that panel", async () => {
    mocks.getProjectContract.mockRejectedValueOnce(new Error("dropped"));
    mocks.listMilestones.mockRejectedValueOnce(new Error("dropped"));
    renderPage();
    const contract = await screen.findByTestId("project-contract-panel");
    await within(contract).findByText("contract.loadFailed");
    fireEvent.click(
      within(contract).getByRole("button", { name: "common.retry" }),
    );
    await within(contract).findByText("contract.none");

    const milestones = screen.getByTestId("project-milestones-panel");
    await within(milestones).findByText("milestones.loadFailed");
    fireEvent.click(
      within(milestones).getByRole("button", { name: "common.retry" }),
    );
    await within(milestones).findByText("milestones.empty");
    expect(mocks.getProjectOverview).toHaveBeenCalledTimes(1);
  });

  it("shows the hour bank of a contract", async () => {
    mocks.getProjectContract.mockResolvedValue({
      projectId: "p1",
      contract: {
        startDate: "2026-01-01",
        endDate: "2026-12-31",
        contractedMinutes: 600,
        coverage: "24x7",
        kickoffStatus: "completed",
        kickoffDate: null,
        updatedAt: "2026-10-01T00:00:00.000Z",
      },
      state: "active",
      daysRemaining: 61,
      hourBank: {
        contractedMinutes: 600,
        usedMinutes: 210,
        remainingMinutes: 390,
        usedPct: 35,
      },
      recentEntries: [
        { id: "e1", date: "2026-10-20", minutes: 90, workItemKey: "HELP-3" },
      ],
      recentEntriesVisible: true,
    });
    renderPage();
    const panel = await screen.findByTestId("project-contract-panel");
    await within(panel).findByText("contract.state.active");
    expect(panel).toHaveTextContent(
      'contract.usedOf {"used":"3.5","contracted":"10"}',
    );
    expect(panel).toHaveTextContent('contract.remaining {"hours":"6.5"}');
    expect(panel).toHaveTextContent("HELP-3");
  });

  it("leaves out the recent entries when the API withholds them (no time_entry:read_any)", async () => {
    mocks.getProjectContract.mockResolvedValue({
      projectId: "p1",
      contract: {
        startDate: "2026-09-01",
        endDate: "2026-12-31",
        contractedMinutes: 600,
        coverage: "24x7",
        kickoffStatus: "completed",
        kickoffDate: null,
        updatedAt: "2026-10-01T00:00:00.000Z",
      },
      state: "active",
      daysRemaining: 61,
      hourBank: {
        contractedMinutes: 600,
        usedMinutes: 210,
        remainingMinutes: 390,
        usedPct: 35,
      },
      recentEntries: [],
      recentEntriesVisible: false,
    });
    renderPage();
    const panel = await screen.findByTestId("project-contract-panel");
    await within(panel).findByText("contract.state.active");
    expect(panel).toHaveTextContent(
      'contract.usedOf {"used":"3.5","contracted":"10"}',
    );
    expect(panel).not.toHaveTextContent("contract.recent");
    expect(panel).not.toHaveTextContent("contract.noRecent");
  });

  it("keeps one level-1 heading when the overview fails to load or the project is missing", async () => {
    mocks.getProjectOverview.mockRejectedValueOnce(new Error("boom"));
    const { unmount } = renderPage();
    expect(await screen.findByText("loadFailed")).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "Help desk", level: 1 }),
    ).toBeInTheDocument();
    expect(headingLevels()).toEqual([1]);
    unmount();

    mocks.projectMissing = true;
    renderPage();
    expect(await screen.findByText("notFound")).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "HELP", level: 1 }),
    ).toBeInTheDocument();
    expect(headingLevels()).toEqual([1]);
  });
});

describe("milestoneStates", () => {
  it("marks reached, overdue, the current and upcoming milestones", () => {
    const now = new Date("2026-06-01T00:00:00Z");
    const states = milestoneStates(
      [
        {
          id: "a",
          date: "2026-01-01T00:00:00Z",
          reachedAt: "2026-01-02T00:00:00Z",
        },
        { id: "b", date: "2026-05-01T00:00:00Z", reachedAt: null },
        { id: "c", date: "2026-07-01T00:00:00Z", reachedAt: null },
        { id: "d", date: "2026-08-01T00:00:00Z", reachedAt: null },
      ] as never,
      now,
    );
    expect(Object.fromEntries(states)).toEqual({
      a: "reached",
      b: "overdue",
      c: "upcoming",
      d: "upcoming",
    });
    const future = milestoneStates(
      [{ id: "c", date: "2026-07-01T00:00:00Z", reachedAt: null }] as never,
      now,
    );
    expect(future.get("c")).toBe("current");
  });

  it("keeps a milestone due today current for the whole local day", () => {
    // 20:00 local on 5 Nov; the due day is stored as midnight UTC, which is already past
    // as an instant in every zone west of UTC (and, at 20:00, in most zones).
    const evening = new Date(2026, 10, 5, 20, 0);
    const states = milestoneStates(
      [{ id: "m", date: "2026-11-05T00:00:00.000Z", reachedAt: null }] as never,
      evening,
    );
    expect(states.get("m")).toBe("current");
    const nextMorning = new Date(2026, 10, 6, 0, 1);
    expect(
      milestoneStates(
        [
          { id: "m", date: "2026-11-05T00:00:00.000Z", reachedAt: null },
        ] as never,
        nextMorning,
      ).get("m"),
    ).toBe("overdue");
  });
});

describe("due-day helpers", () => {
  it("builds today from the local calendar, not UTC", () => {
    expect(localToday(new Date(2026, 0, 2, 23, 59))).toBe("2026-01-02");
    expect(localToday(new Date(2026, 11, 31, 0, 0))).toBe("2026-12-31");
  });

  it("treats only days before today as past", () => {
    const now = new Date(2026, 10, 5, 9, 0);
    expect(isPastDay("2026-11-05T00:00:00.000Z", now)).toBe(false);
    expect(isPastDay("2026-11-04T00:00:00.000Z", now)).toBe(true);
    expect(isPastDay("2026-11-06", now)).toBe(false);
  });

  it("marks a prerequisite overdue only after its due day, and never once done", () => {
    const now = new Date(2026, 10, 5, 23, 30);
    const due = (dueDate: string | null, completedAt: string | null = null) =>
      isPrerequisiteOverdue({ dueDate, completedAt } as never, now);
    expect(due("2026-11-05T00:00:00.000Z")).toBe(false);
    expect(due("2026-11-04T00:00:00.000Z")).toBe(true);
    expect(due("2026-11-04T00:00:00.000Z", "2026-11-04T10:00:00.000Z")).toBe(
      false,
    );
    expect(due(null)).toBe(false);
  });
});
