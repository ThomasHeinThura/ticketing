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
import type { ComponentType } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IntakeQueueSearch } from "@/lib/routes";
import { translate } from "@/test/en-translation";
import { headingLevels } from "@/test/headings";
import { Route } from "./triage";

const mocks = vi.hoisted(() => ({
  search: { state: "new" } as IntakeQueueSearch,
  canTriage: true,
  canManageSettings: false,
  checkingPermissions: false,
  intakeOn: true,
  featuresLoading: false,
  featuresError: false,
  refetchFeatures: vi.fn(),
  queuePanelProps: undefined as Record<string, unknown> | undefined,
  queuePickerProps: undefined as Record<string, unknown> | undefined,
  workItemTypes: [] as Array<{ id: string; name: string }>,
  navigate: vi.fn(),
  getSubmissions: vi.fn(),
  acceptSubmission: vi.fn(),
  askClarification: vi.fn(),
  claimSubmission: vi.fn(),
  declineSubmission: vi.fn(),
  downloadAttachment: vi.fn(),
  getDuplicateSuggestions: vi.fn(),
  getRequestTypes: vi.fn(),
  getSubmission: vi.fn(),
  getSubmissionAttachments: vi.fn(),
  markDuplicate: vi.fn(),
  previewPath: vi.fn(
    (ref: string, id: string) =>
      `/submissions/${encodeURIComponent(ref)}/attachments/${encodeURIComponent(id)}/preview`,
  ),
  downloadPath: vi.fn(
    (ref: string, id: string) =>
      `/submissions/${encodeURIComponent(ref)}/attachments/${encodeURIComponent(id)}`,
  ),
}));

vi.mock("@tanstack/react-router", () => ({
  useRouter: () => ({
    history: { canGoBack: () => true, back: vi.fn() },
    navigate: vi.fn(),
  }),
  createFileRoute: () => (options: Record<string, unknown>) => ({
    ...options,
    useSearch: () => mocks.search,
  }),
  useNavigate: () => mocks.navigate,
  useLocation: (options?: {
    select?: (location: { pathname: string }) => string;
  }) => {
    const location = { pathname: "/agent/triage" };
    return options?.select ? options.select(location) : location;
  },
  Link: ({
    to,
    params,
    children,
    ...props
  }: {
    to: string;
    params?: { key: string };
    children: React.ReactNode;
  }) => (
    <a
      {...props}
      href={to.replace("$key", encodeURIComponent(params?.key ?? ""))}
    >
      {children}
    </a>
  ),
}));

vi.mock("@/hooks/use-workspace-permission", () => ({
  useWorkspacePermission: () => ({
    canTriageIntake: () => mocks.canTriage,
    canManageWorkspaceSettings: () => mocks.canManageSettings,
    canShareSavedViews: () => false,
    isCheckingPermissions: mocks.checkingPermissions,
  }),
}));
vi.mock("@/hooks/queries/feature-flag/use-workspace-features", () => ({
  default: () => ({
    isOn: (key: string) => key === "feature.intake" && mocks.intakeOn,
    isLoading: mocks.featuresLoading,
    isError: mocks.featuresError,
    refetch: mocks.refetchFeatures,
  }),
}));
vi.mock("@/components/intake/queue-picker", () => ({
  IntakeQueuePicker: (props: Record<string, unknown>) => {
    mocks.queuePickerProps = props;
    return null;
  },
}));
vi.mock("@/components/intake/queue-panel", () => ({
  IntakeQueuePanel: (props: Record<string, unknown>) => {
    mocks.queuePanelProps = props;
    return <div data-testid="saved-queue-panel" />;
  },
}));

vi.mock("@/fetchers/intake", () => ({
  acceptSubmission: mocks.acceptSubmission,
  askSubmissionClarification: mocks.askClarification,
  claimSubmission: mocks.claimSubmission,
  declineSubmission: mocks.declineSubmission,
  downloadSubmissionAttachment: mocks.downloadAttachment,
  getDuplicateSuggestions: mocks.getDuplicateSuggestions,
  getRequestTypes: mocks.getRequestTypes,
  getSubmission: mocks.getSubmission,
  getSubmissionAttachments: mocks.getSubmissionAttachments,
  getSubmissions: mocks.getSubmissions,
  markSubmissionDuplicate: mocks.markDuplicate,
  staffSubmissionAttachmentDownloadPath: mocks.downloadPath,
  staffSubmissionAttachmentPreviewPath: mocks.previewPath,
}));

vi.mock("@/hooks/queries/work-item/use-get-work-item-types", () => ({
  default: () => ({ data: mocks.workItemTypes, isLoading: false }),
}));
vi.mock("@/hooks/queries/workspace/use-active-workspace", () => ({
  default: () => ({ data: { id: "workspace-1" }, isLoading: false }),
}));
vi.mock("@/hooks/queries/project/use-get-projects", () => ({
  default: () => ({ data: [], isLoading: false }),
}));
vi.mock("@/components/page-title", () => ({ default: () => null }));
const REAL_ENGLISH_KEYS =
  /^(status|statusFilter|states\..+|attachmentStates\..+|submissionRegion|submissionFallback|loadingDetails|destinationProject|chooseProject|workItemType|chooseWorkItemType|download|ageSuffix\..+|errors\..+|actorTypes\..+|systemReasons\..+|reference|summary|requestType|organisation|submittedAt|convertedWorkItem|claimedAt|defaultFromRequestType|convertHeading)$/u;
vi.mock("react-i18next", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-i18next")>()),
  useTranslation: (namespace?: string) => ({
    t: (
      key: string,
      options?: { defaultValue?: string; state?: string; [k: string]: unknown },
    ) => {
      if (namespace === "common") return key;
      if (REAL_ENGLISH_KEYS.test(key))
        return translate(`intake:${key}`, options);
      const value =
        key === "actionError"
          ? "The intake action failed or the submission changed. Reload the queue and try again."
          : key === "loadError"
            ? "The submissions could not be loaded."
            : (options?.defaultValue ?? key);
      return value.replace(/\{\{(\w+)\}\}/gu, (_match, name: string) =>
        String((options as Record<string, unknown> | undefined)?.[name] ?? ""),
      );
    },
  }),
}));

function detail(state: string, claimedAt: string | null, workItemId?: string) {
  return {
    submission: { state, formData: {}, claimedAt, workItemId },
    requestType: { name: "Access request" },
    version: {
      defaultProjectId: "project-1",
      workItemTypeId: "type-opaque-id",
      formSchema: { fields: [] },
    },
    messages: [],
  };
}

const IntakeRoute = (Route as unknown as { component: ComponentType })
  .component;

function renderTriage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <IntakeRoute />
    </QueryClientProvider>,
  );
}

describe("intake triage route", () => {
  beforeEach(() => {
    mocks.search = { state: "new" };
    mocks.canTriage = true;
    mocks.canManageSettings = false;
    mocks.checkingPermissions = false;
    mocks.intakeOn = true;
    mocks.featuresLoading = false;
    mocks.featuresError = false;
    mocks.refetchFeatures.mockReset();
    mocks.queuePanelProps = undefined;
    mocks.queuePickerProps = undefined;
    mocks.workItemTypes = [];
    mocks.navigate.mockReset();
    mocks.getRequestTypes.mockReset().mockResolvedValue({
      requestTypes: [
        { id: "rt_1", key: "access", name: "Access request" },
        { id: "rt_2", key: "vpn", name: "VPN" },
      ],
    });
    mocks.getSubmissions
      .mockReset()
      .mockRejectedValueOnce(new Error("temporary failure"))
      .mockResolvedValue({
        submissions: [
          {
            ref: "SUB-7",
            summary: "A new request",
            submission: { state: "new", createdAt: "2026-10-01T00:00:00Z" },
            requestType: { name: "Access request" },
            requester: { displayName: "Ada" },
            organisation: { name: "Northstar" },
          },
        ],
        page: { hasMore: false, nextCursor: null },
      });
  });

  afterEach(() => cleanup());

  it("shows the Intake-off state and fetches nothing when feature.intake is off", async () => {
    mocks.intakeOn = false;
    renderTriage();
    expect(screen.getByTestId("feature-off-intake")).toBeInTheDocument();
    expect(screen.getByText("featureOff.title")).toBeInTheDocument();
    expect(screen.getByText("featureOff.description")).toBeInTheDocument();
    await act(async () => {});
    expect(screen.queryByRole("alert")).toBeNull();
    expect(mocks.getSubmissions).not.toHaveBeenCalled();
    expect(mocks.getRequestTypes).not.toHaveBeenCalled();
    expect(mocks.queuePickerProps).toBeUndefined();
  });

  // UX-1a (DS-01, SR-02): the title stays in Kaneo's header bar on every branch (no second
  // large title in the content), and the shared feature-off state offers the Features link
  // only to someone who can switch Intake on.
  it.each([
    ["the queue", () => undefined, [1]],
    [
      "Intake off",
      () => {
        mocks.intakeOn = false;
      },
      // The header-bar title, then the off state's title under it.
      [1, 2],
    ],
    [
      "no access",
      () => {
        mocks.canTriage = false;
      },
      [1],
    ],
  ])(
    "keeps the page title as the one h1 in the header bar on %s",
    async (label, arrange, outline) => {
      arrange();
      const { container } = renderTriage();
      expect(headingLevels()).toEqual(outline);
      if (label === "no access") {
        const [title] = screen.getAllByRole("heading", { level: 1 });
        expect(title).toHaveTextContent("states.noAccess.title");
        expect(title).toHaveFocus();
      } else {
        const [title] = screen.getAllByRole("heading", { level: 1 });
        expect(title).toHaveTextContent("title");
        expect(title).toHaveClass("sr-only");
        expect(container.querySelector("header")).toHaveTextContent("title");
      }
      expect(container.querySelector("[data-slot=page-header]")).toBeNull();
      await act(async () => {});
    },
  );

  it("offers Turn on in Features with Intake off only to a settings manager", async () => {
    mocks.intakeOn = false;
    renderTriage();
    expect(screen.getByText("featureOff.description")).toBeInTheDocument();
    expect(
      screen.queryByRole("link", { name: "common:featureOff.turnOn" }),
    ).toBeNull();
    cleanup();

    mocks.canManageSettings = true;
    renderTriage();
    expect(
      screen.getByText("featureOff.manageDescription"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "common:featureOff.turnOn" }),
    ).toHaveAttribute("href", "/dashboard/settings/workspace/features");
    await act(async () => {});
  });

  it("offers Retry, not the Intake-off state, when the feature read fails", async () => {
    mocks.intakeOn = false;
    mocks.featuresError = true;
    renderTriage();
    expect(screen.queryByTestId("feature-off-intake")).toBeNull();
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("The submissions could not be loaded.");
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(mocks.refetchFeatures).toHaveBeenCalledTimes(1);
    await act(async () => {});
    expect(mocks.getSubmissions).not.toHaveBeenCalled();
  });

  it("waits for the resolved features before fetching the queue", async () => {
    mocks.intakeOn = false;
    mocks.featuresLoading = true;
    renderTriage();
    expect(await screen.findByRole("status")).toHaveTextContent("loading");
    expect(screen.queryByTestId("feature-off-intake")).toBeNull();
    await act(async () => {});
    expect(mocks.getSubmissions).not.toHaveBeenCalled();
    expect(mocks.getRequestTypes).not.toHaveBeenCalled();
  });

  it("shows the Intake-off state even with a saved queue or submission in the URL", async () => {
    mocks.intakeOn = false;
    mocks.search = { queue: "queue-pair-17", ref: "SUB-7" };
    renderTriage();
    expect(screen.getByTestId("feature-off-intake")).toBeInTheDocument();
    await act(async () => {});
    expect(screen.queryByTestId("saved-queue-panel")).toBeNull();
    expect(mocks.getSubmission).not.toHaveBeenCalled();
  });

  it("opens a saved pair without injecting the ordinary new-state filter or clearing stored queries", async () => {
    mocks.search = { queue: "queue-pair-17" };
    renderTriage();
    await screen.findByTestId("saved-queue-panel");
    expect(mocks.getSubmissions).not.toHaveBeenCalled();
    expect(mocks.queuePanelProps).toMatchObject({
      queueId: "queue-pair-17",
      state: undefined,
    });
    expect(mocks.queuePickerProps?.currentSubmissionQuery).toBeUndefined();
    expect(mocks.queuePickerProps?.currentWorkItemQuery).toBeUndefined();
  });

  it("does not broaden a saved queue when the URL request type cannot be resolved", async () => {
    mocks.search = {
      queue: "queue-pair-17",
      requestType: "removed-request-type",
    };
    renderTriage();
    await waitFor(() => expect(mocks.queuePickerProps?.canCreate).toBe(false));
    expect(screen.queryByTestId("saved-queue-panel")).not.toBeInTheDocument();
    expect(mocks.getSubmissions).not.toHaveBeenCalled();
  });

  it("renders readable duplicate keys as real work-item links on each queue row", async () => {
    mocks.getSubmissions.mockReset().mockResolvedValue({
      submissions: [
        {
          ref: "SUB-7",
          summary: "Customer request",
          submission: { state: "new", createdAt: "2026-10-01T00:00:00Z" },
          requestType: { name: "Help" },
          requester: { displayName: "Ada" },
          organisation: { name: "Northstar" },
          suggestedDuplicates: [
            {
              id: "item-1",
              key: "HELP-17",
              title: "Matching request",
              score: 0.9,
            },
          ],
        },
      ],
      page: { hasMore: false, nextCursor: null },
    });
    renderTriage();
    const row = (await screen.findByRole("link", { name: "HELP-17" })).closest(
      "tr",
    );
    expect(row).not.toBeNull();
    expect(
      within(row as HTMLElement).getByRole("link", { name: "HELP-17" }),
    ).toHaveAttribute("href", "/agent/work-items/HELP-17");
    const duplicateLink = screen.getByRole("link", { name: "HELP-17" });
    expect(duplicateLink).not.toHaveAttribute("title");
    act(() => duplicateLink.focus());
    expect(await screen.findByRole("tooltip")).toHaveTextContent(
      "Matching request",
    );
    expect(mocks.getDuplicateSuggestions).not.toHaveBeenCalled();
  });

  it("keeps the queue picker and table inside the header's 16 px gutter", async () => {
    mocks.getSubmissions.mockReset().mockResolvedValue({
      submissions: [
        {
          ref: "SUB-7",
          summary: "Customer request",
          submission: { state: "new", createdAt: "2026-10-01T00:00:00Z" },
          requestType: { name: "Help" },
          requester: { displayName: "Ada" },
          organisation: { name: "Northstar" },
        },
      ],
      page: { hasMore: false, nextCursor: null },
    });
    renderTriage();
    const table = await screen.findByRole("table", { name: "title" });
    const content = screen.getByTestId("triage-content");
    expect(content).toHaveClass("px-4", "py-3");
    expect(content).toContainElement(table);
  });

  it("shows no-access without fetching when the caller lacks intake:triage (A-04)", async () => {
    mocks.canTriage = false;
    mocks.checkingPermissions = true;
    const view = renderTriage();
    expect(screen.getByRole("status")).toBeInTheDocument();
    expect(screen.queryByText("states.noAccess.title")).toBeNull();

    mocks.checkingPermissions = false;
    view.rerender(
      <QueryClientProvider client={new QueryClient()}>
        <IntakeRoute />
      </QueryClientProvider>,
    );
    expect(
      await screen.findByText("states.noAccess.title"),
    ).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(mocks.queuePickerProps).toBeUndefined();
    expect(mocks.getSubmissions).not.toHaveBeenCalled();
    expect(mocks.getRequestTypes).not.toHaveBeenCalled();
  });

  it("shows no-access instead of a retry when the server refuses the queue (A-04)", async () => {
    const { HttpError } = await import("@/lib/http-error");
    mocks.getSubmissions
      .mockReset()
      .mockRejectedValue(new HttpError(403, "Forbidden"));
    renderTriage();
    expect(
      await screen.findByText("states.noAccess.title"),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("keeps a failed queue distinct from empty and offers retry", async () => {
    renderTriage();

    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(screen.getByRole("alert")).toHaveTextContent(
      "The submissions could not be loaded.",
    );
    expect(
      screen.queryByText("New customer requests will appear here."),
    ).not.toBeInTheDocument();

    fireEvent.click(retry);
    await waitFor(() => expect(mocks.getSubmissions).toHaveBeenCalledTimes(2));
    expect(await screen.findByText("SUB-7")).toBeVisible();
    expect(
      screen.queryByText("New customer requests will appear here."),
    ).not.toBeInTheDocument();
  });

  it("previews a ready PDF with the staff triage route and keeps Office download-only", async () => {
    mocks.search = { state: "new", ref: "SUB-7" };
    mocks.getSubmissions.mockReset().mockResolvedValue({
      submissions: [
        {
          ref: "SUB-7",
          summary: "A new request",
          submission: { state: "new", createdAt: "2026-10-01T00:00:00Z" },
          requestType: { name: "Access request" },
          requester: { displayName: "Ada" },
          organisation: { name: "Northstar" },
        },
      ],
      page: { hasMore: false, nextCursor: null },
    });
    mocks.getSubmission.mockReset().mockResolvedValue(detail("new", null));
    mocks.getSubmissionAttachments.mockReset().mockResolvedValue([
      {
        id: "pdf/1",
        filename: "evidence.pdf",
        mimeType: "application/pdf",
        state: "ready",
      },
      {
        id: "doc-1",
        filename: "notes.docx",
        mimeType:
          "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        state: "ready",
      },
    ]);
    mocks.getDuplicateSuggestions
      .mockReset()
      .mockResolvedValue({ suggestions: [] });
    renderTriage();
    // Cold lazy chunks on this path (the detail sheet body) load slower than the 1 s findBy under host load (#776).
    await vi.dynamicImportSettled();

    const preview = await screen.findByRole("button", {
      name: "workItemExtras:detail.attachments.pdfPreviewOpen",
    });
    expect(
      screen.queryByRole("button", { name: /pdfPreviewOpen.*notes/ }),
    ).not.toBeInTheDocument();
    fireEvent.click(preview);
    expect(
      await screen.findByTitle(
        "workItemExtras:detail.attachments.pdfPreviewTitle",
      ),
    ).toHaveAttribute("src", "/pdf-preview.html");
    expect(mocks.previewPath).toHaveBeenCalledWith("SUB-7", "pdf/1");
    expect(mocks.downloadPath).toHaveBeenCalledWith("SUB-7", "pdf/1");
  });

  it("shows the submission age and asks the server to apply the URL filters", async () => {
    const hoursAgo = (hours: number) =>
      new Date(Date.now() - hours * 3_600_000).toISOString();
    mocks.getSubmissions.mockReset().mockResolvedValue({
      submissions: [
        {
          ref: "SUB-1",
          summary: "Old one",
          submission: {
            state: "new",
            createdAt: hoursAgo(5 * 24),
            claimedBy: null,
          },
          requestType: { id: "rt_1", name: "Access request" },
          requester: { displayName: "Ada" },
          organisation: { name: "Northstar" },
        },
        {
          ref: "SUB-2",
          summary: "Fresh claimed",
          submission: { state: "new", createdAt: hoursAgo(2), claimedBy: "p1" },
          requestType: { id: "rt_2", name: "VPN" },
          requester: { displayName: "Bo" },
          organisation: { name: "Northstar" },
        },
      ],
      page: { hasMore: false, nextCursor: null },
    });
    mocks.search = { state: "new" };
    const first = renderTriage();
    await screen.findByText("SUB-1");
    expect(
      screen.getAllByTestId("triage-row-age").map((cell) => cell.textContent),
    ).toEqual(["5d", "2h"]);
    first.unmount();

    mocks.getSubmissions.mockReset().mockResolvedValue({
      submissions: [
        {
          ref: "SUB-1",
          summary: "Old one",
          submission: {
            state: "new",
            createdAt: hoursAgo(5 * 24),
            claimedBy: null,
          },
          requestType: { id: "rt_1", name: "Access request" },
          requester: { displayName: "Ada" },
          organisation: { name: "Northstar" },
        },
      ],
      page: { hasMore: false, nextCursor: null },
    });
    mocks.search = {
      state: "new",
      assignee: "unclaimed",
      age: "3d",
      requestType: "rt_1",
    };
    renderTriage();
    await screen.findByText("SUB-1");
    // IQ-21: the server applies request type key, assignee and age; not the page.
    await waitFor(() =>
      expect(mocks.getSubmissions).toHaveBeenCalledWith(
        expect.anything(),
        "new",
        undefined,
        { requestTypeKey: "access", assignee: "unclaimed", olderThanDays: 3 },
      ),
    );
    const chips = screen.getByTestId("triage-filter-chips");
    expect(within(chips).getByText("Unclaimed")).toBeVisible();
    fireEvent.click(
      within(chips).getByRole("button", { name: "Remove Age filter" }),
    );
    expect(mocks.navigate).toHaveBeenCalledWith({
      search: expect.objectContaining({ age: undefined, cursor: undefined }),
    });
  });

  it("uses server-side claimed filtering", async () => {
    const now = new Date().toISOString();
    const row = (ref: string, claimedBy: string | null) => ({
      ref,
      summary: `Summary of ${ref}`,
      submission: { state: "new", createdAt: now, claimedBy },
      requestType: { id: "rt_1", name: "Access request" },
      requester: { displayName: "Ada" },
      organisation: { name: "Northstar" },
    });
    mocks.getSubmissions.mockReset().mockResolvedValue({
      submissions: [row("SUB-2", "p1")],
      page: { hasMore: false, nextCursor: null },
    });
    mocks.search = { state: "new", assignee: "claimed" };
    renderTriage();
    await screen.findByText("Summary of SUB-2");
    expect(screen.queryByText("Summary of SUB-1")).not.toBeInTheDocument();
    expect(mocks.getSubmissions).toHaveBeenCalledWith(
      expect.anything(),
      "new",
      undefined,
      { assignee: "claimed" },
    );
  });

  it("offers every request type in the filter menu and navigates with the choice", async () => {
    mocks.getSubmissions.mockReset().mockResolvedValue({
      submissions: [],
      page: { hasMore: false, nextCursor: null },
    });
    renderTriage();
    fireEvent.click(
      await screen.findByRole("button", { name: "Filter queue" }),
    );
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Request type" }),
    );
    fireEvent.click(
      await screen.findByRole("menuitemcheckbox", { name: "VPN" }),
    );
    expect(mocks.navigate).toHaveBeenCalledWith({
      search: expect.objectContaining({ requestType: "rt_2" }),
    });
  });

  it("exposes the selected status filter and the open row to assistive technology", async () => {
    mocks.getSubmissions.mockReset().mockResolvedValue({
      submissions: [
        {
          ref: "SUB-7",
          summary: "A new request",
          submission: { state: "new", createdAt: "2026-10-01T00:00:00Z" },
          requestType: { name: "Access request" },
          requester: { displayName: "Ada" },
          organisation: { name: "Northstar" },
        },
      ],
      page: { hasMore: false, nextCursor: null },
    });
    mocks.search = { state: "new", ref: "SUB-7" };
    mocks.getSubmission.mockResolvedValue(detail("new", null));
    mocks.getSubmissionAttachments.mockResolvedValue([]);
    mocks.getDuplicateSuggestions.mockResolvedValue({ suggestions: [] });
    renderTriage();

    // The open submission's modal sheet hides the page behind it from the accessibility tree.
    await screen.findByRole("dialog", { name: "Submission SUB-7" });
    const filter = screen.getByRole("button", {
      name: "Status: New, Submission status filter",
      hidden: true,
    });
    expect(filter).toHaveTextContent("Status: New");
    const row = await screen.findByRole("button", {
      name: /SUB-7/u,
      hidden: true,
    });
    expect(row).toHaveAttribute("aria-current", "true");
    expect(row.closest("tr")).toHaveAttribute("data-state", "selected");
    const table = screen.getByRole("table", { name: "title", hidden: true });
    expect(
      within(table).getByRole("columnheader", {
        name: "Summary",
        hidden: true,
      }),
    ).toBeInTheDocument();
    expect(
      within(table).getByRole("cell", { name: "A new request", hidden: true }),
    ).toBeInTheDocument();
  });

  it("keeps the open submission when the status filter changes", async () => {
    mocks.getSubmissions.mockReset().mockResolvedValue({
      submissions: [],
      page: { hasMore: false, nextCursor: null },
    });
    mocks.search = { state: "new", ref: "SUB-7" };
    mocks.getSubmission.mockResolvedValue(detail("new", null));
    mocks.getSubmissionAttachments.mockResolvedValue([]);
    mocks.getDuplicateSuggestions.mockResolvedValue({ suggestions: [] });
    renderTriage();
    await screen.findByRole("dialog", { name: "Submission SUB-7" });
    fireEvent.click(
      screen.getByRole("button", {
        name: "Status: New, Submission status filter",
        hidden: true,
      }),
    );
    expect(
      await screen.findByRole("menuitemcheckbox", {
        name: "New",
        hidden: true,
      }),
    ).toHaveAttribute("aria-checked", "true");
    const accepted = screen.getByRole("menuitemcheckbox", {
      name: "Accepted",
      hidden: true,
    });
    expect(accepted).toHaveAttribute("aria-checked", "false");
    fireEvent.click(accepted);
    expect(mocks.navigate).toHaveBeenCalledWith({
      search: { state: "accepted", ref: "SUB-7", cursor: undefined },
    });
  });

  it("opens the same submission sheet over a saved queue", async () => {
    mocks.search = { queue: "queue-pair-17", ref: "SUB-7" };
    mocks.getSubmission.mockReset().mockResolvedValue(detail("new", null));
    mocks.getSubmissionAttachments.mockResolvedValue([]);
    mocks.getDuplicateSuggestions.mockResolvedValue({ suggestions: [] });
    renderTriage();
    const sheet = await screen.findByRole("dialog", {
      name: "Submission SUB-7",
    });
    expect(screen.getByTestId("saved-queue-panel")).toBeInTheDocument();
    expect(mocks.queuePanelProps).toMatchObject({ selectedRef: "SUB-7" });
    expect(
      await within(sheet).findByRole("heading", { name: "Access request" }),
    ).toBeVisible();
    expect(mocks.getSubmission).toHaveBeenCalledWith("SUB-7");
  });

  it("shows the work item type name instead of its id, and claim feedback with focus", async () => {
    mocks.getSubmissions.mockReset().mockResolvedValue({
      submissions: [],
      page: { hasMore: false, nextCursor: null },
    });
    mocks.search = { state: "new", ref: "SUB-7" };
    mocks.workItemTypes = [{ id: "type-opaque-id", name: "Service request" }];
    mocks.getSubmission
      .mockReset()
      .mockResolvedValueOnce(detail("new", null))
      .mockResolvedValue(detail("new", "2026-10-02T10:00:00Z"));
    mocks.getSubmissionAttachments.mockResolvedValue([]);
    mocks.getDuplicateSuggestions.mockResolvedValue({ suggestions: [] });
    mocks.claimSubmission.mockReset().mockResolvedValue({});
    renderTriage();

    expect(
      await screen.findByText("Request type default: Service request"),
    ).toBeVisible();
    expect(screen.queryByText(/type-opaque-id/u)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "claim" }));
    expect(await screen.findByText(/^Claimed /u)).toBeVisible();
    const status = screen.getByRole("status");
    await waitFor(() => expect(document.activeElement).toBe(status));
  });

  it("names the converted work item and keeps focus on the status after Accept", async () => {
    mocks.getSubmissions.mockReset().mockResolvedValue({
      submissions: [],
      page: { hasMore: false, nextCursor: null },
    });
    mocks.search = { state: "new", ref: "SUB-7" };
    mocks.getSubmission
      .mockReset()
      .mockResolvedValueOnce(detail("new", null))
      .mockResolvedValue(detail("accepted", null, "raw-work-item-id"));
    mocks.getSubmissionAttachments.mockResolvedValue([]);
    mocks.getDuplicateSuggestions.mockResolvedValue({ suggestions: [] });
    mocks.acceptSubmission.mockReset().mockResolvedValue({
      state: "accepted",
      workItem: { key: "WI-12", title: "Need account access" },
    });
    renderTriage();

    fireEvent.click(await screen.findByRole("button", { name: "accept" }));
    expect(
      await screen.findByText(
        "Converted Work item: WI-12 · Need account access",
      ),
    ).toBeVisible();
    expect(screen.queryByText(/raw-work-item-id/u)).not.toBeInTheDocument();
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("status")),
    );
  });

  it("accepts into the project the customer chose before the request type's default", async () => {
    mocks.getSubmissions.mockReset().mockResolvedValue({
      submissions: [],
      page: { hasMore: false, nextCursor: null },
    });
    mocks.search = { state: "new", ref: "SUB-7" };
    const free = detail("new", null);
    mocks.getSubmission.mockReset().mockResolvedValue({
      ...free,
      submission: { ...free.submission, projectId: "project-chosen" },
    });
    mocks.getSubmissionAttachments.mockResolvedValue([]);
    mocks.getDuplicateSuggestions.mockResolvedValue({ suggestions: [] });
    mocks.acceptSubmission.mockReset().mockResolvedValue({
      state: "accepted",
      workItem: { key: "WI-13", title: "Something else" },
    });
    renderTriage();

    fireEvent.click(await screen.findByRole("button", { name: "accept" }));
    await waitFor(() =>
      expect(mocks.acceptSubmission).toHaveBeenCalledWith({
        ref: "SUB-7",
        projectId: "project-chosen",
        workItemTypeId: "type-opaque-id",
      }),
    );
  });

  it("renders converted work item key and title on reload from staff submission detail (#681)", async () => {
    mocks.getSubmissions.mockReset().mockResolvedValue({
      submissions: [],
      page: { hasMore: false, nextCursor: null },
    });
    mocks.search = { state: "accepted", ref: "SUB-7" };
    mocks.getSubmission.mockReset().mockResolvedValue({
      ...detail("accepted", null, "raw-work-item-id"),
      workItem: { key: "WI-12", title: "Need account access" },
    });
    mocks.getSubmissionAttachments.mockResolvedValue([]);
    mocks.getDuplicateSuggestions.mockResolvedValue({ suggestions: [] });
    renderTriage();

    expect(
      await screen.findByText(
        "Converted Work item: WI-12 · Need account access",
      ),
    ).toBeVisible();
    expect(screen.queryByText(/raw-work-item-id/u)).not.toBeInTheDocument();
  });

  it("announces the declined state in the status region and moves focus there after Decline", async () => {
    mocks.getSubmissions.mockReset().mockResolvedValue({
      submissions: [],
      page: { hasMore: false, nextCursor: null },
    });
    mocks.search = { state: "new", ref: "SUB-7" };
    mocks.getSubmission
      .mockReset()
      .mockResolvedValueOnce(detail("new", null))
      .mockResolvedValue(detail("declined", null));
    mocks.getSubmissionAttachments.mockResolvedValue([]);
    mocks.getDuplicateSuggestions.mockResolvedValue({ suggestions: [] });
    mocks.declineSubmission.mockReset().mockResolvedValue({});
    renderTriage();

    const reason = await screen.findByLabelText("declineReason");
    expect(screen.getByRole("status")).toHaveTextContent("Status: New");
    fireEvent.change(reason, { target: { value: "Out of scope" } });
    const declineButton = screen.getByRole("button", { name: "decline" });
    declineButton.focus();
    fireEvent.click(declineButton);

    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent("Status: Declined"),
    );
    expect(screen.queryByLabelText("declineReason")).not.toBeInTheDocument();
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("status")),
    );
  });

  it("announces the clarifying state in the status region and moves focus there after a question", async () => {
    mocks.getSubmissions.mockReset().mockResolvedValue({
      submissions: [],
      page: { hasMore: false, nextCursor: null },
    });
    mocks.search = { state: "new", ref: "SUB-7" };
    mocks.getSubmission
      .mockReset()
      .mockResolvedValueOnce(detail("new", null))
      .mockResolvedValue(detail("clarifying", null));
    mocks.getSubmissionAttachments.mockResolvedValue([]);
    mocks.getDuplicateSuggestions.mockResolvedValue({ suggestions: [] });
    mocks.askClarification.mockReset().mockResolvedValue({});
    renderTriage();

    fireEvent.change(await screen.findByLabelText("clarificationMessage"), {
      target: { value: "Which account?" },
    });
    fireEvent.click(screen.getByRole("button", { name: "clarify" }));

    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(
        "Status: Clarifying",
      ),
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("status")),
    );
  });

  it("lets the destination selects shrink inside a narrow detail panel", async () => {
    mocks.getSubmissions.mockReset().mockResolvedValue({
      submissions: [],
      page: { hasMore: false, nextCursor: null },
    });
    mocks.search = { state: "new", ref: "SUB-7" };
    mocks.getSubmission.mockReset().mockResolvedValue(detail("new", null));
    mocks.getSubmissionAttachments.mockResolvedValue([]);
    mocks.getDuplicateSuggestions.mockResolvedValue({ suggestions: [] });
    renderTriage();
    // jsdom has no layout: assert the class contract measured in Chromium at
    // 375 px (a flex child with min-width:auto would grow to its select text).
    for (const name of ["Destination project", "Work item type"]) {
      const trigger = await screen.findByRole("button", {
        name: new RegExp(`^${name}(:|$)`),
      });
      const wrapper = trigger.closest("div.flex-col") as HTMLElement;
      expect(wrapper.className).toContain("min-w-0");
      expect(wrapper.className).toContain("max-w-full");
      // The visible label names the picker it sits above.
      expect(
        document.querySelector(`label[for="${trigger.id}"]`),
      ).toHaveTextContent(name);
    }
    const convert = screen.getByRole("region", {
      name: "Convert to Work item",
    });
    expect(
      within(convert).getByRole("button", { name: "accept" }),
    ).toBeVisible();
    expect(
      within(convert).getByRole("button", { name: "claim" }),
    ).toBeVisible();
  });

  describe("submission sheet", () => {
    const queueRow = {
      ref: "SUB-7",
      summary: "A new request",
      submission: { state: "new", createdAt: "2026-10-01T00:00:00Z" },
      requestType: { name: "Access request" },
      requester: { displayName: "Ada" },
      organisation: { name: "Northstar" },
    };
    function openSheet(ref: string) {
      mocks.getSubmissions.mockReset().mockResolvedValue({
        submissions: [queueRow, { ...queueRow, ref: "SUB-8" }],
        page: { hasMore: false, nextCursor: null },
      });
      mocks.search = { state: "new", ref };
      mocks.getSubmission.mockReset().mockResolvedValue(detail("new", null));
      mocks.getSubmissionAttachments.mockResolvedValue([]);
      mocks.getDuplicateSuggestions.mockResolvedValue({ suggestions: [] });
    }

    it("opens from ?ref= as a labelled side sheet with the reference, request type and state", async () => {
      openSheet("SUB-7");
      renderTriage();
      const sheet = await screen.findByRole("dialog", {
        name: "Submission SUB-7",
      });
      expect(within(sheet).getByText("SUB-7")).toBeVisible();
      expect(
        await within(sheet).findByRole("heading", { name: "Access request" }),
      ).toBeVisible();
      expect(within(sheet).getByText("New")).toBeVisible();
    });

    it("clears ?ref= on Escape and on the close button, keeping the rest of the URL", async () => {
      openSheet("SUB-7");
      renderTriage();
      const sheet = await screen.findByRole("dialog", {
        name: "Submission SUB-7",
      });
      fireEvent.keyDown(sheet, { key: "Escape" });
      await waitFor(() =>
        expect(mocks.navigate).toHaveBeenCalledWith({
          search: expect.objectContaining({ state: "new", ref: undefined }),
        }),
      );
      mocks.navigate.mockReset();
      fireEvent.click(
        await within(
          within(sheet).getByTestId("submission-detail-sheet"),
        ).findByRole("button", { name: "common:actions.close" }),
      );
      expect(mocks.navigate).toHaveBeenCalledWith({
        search: expect.objectContaining({ state: "new", ref: undefined }),
      });
    });

    it("returns focus to the submission's row when the sheet closes after a deep link", async () => {
      openSheet("SUB-7");
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const tree = () => (
        <QueryClientProvider client={queryClient}>
          <IntakeRoute />
        </QueryClientProvider>
      );
      const view = render(tree());
      await screen.findByRole("dialog", { name: "Submission SUB-7" });
      mocks.search = { state: "new" };
      view.rerender(tree());
      await waitFor(() =>
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
      );
      await waitFor(() =>
        expect(document.activeElement).toBe(
          screen.getByRole("button", { name: "SUB-7" }),
        ),
      );
    });

    it("swaps the open submission in place when ?ref= changes", async () => {
      openSheet("SUB-7");
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const tree = () => (
        <QueryClientProvider client={queryClient}>
          <IntakeRoute />
        </QueryClientProvider>
      );
      const view = render(tree());
      await screen.findByRole("dialog", { name: "Submission SUB-7" });
      mocks.search = { state: "new", ref: "SUB-8" };
      view.rerender(tree());
      const sheet = await screen.findByRole("dialog", {
        name: "Submission SUB-8",
      });
      expect(await within(sheet).findByText("SUB-8")).toBeVisible();
      await waitFor(() =>
        expect(mocks.getSubmission).toHaveBeenCalledWith("SUB-8"),
      );
    });
  });

  describe("P2R1 review fixes", () => {
    function openDetail(ref: string) {
      mocks.getSubmissions.mockReset().mockResolvedValue({
        submissions: [],
        page: { hasMore: false, nextCursor: null },
      });
      mocks.search = { state: "new", ref };
      mocks.getSubmissionAttachments.mockResolvedValue([]);
      mocks.getDuplicateSuggestions.mockResolvedValue({ suggestions: [] });
      mocks.acceptSubmission.mockReset();
    }

    it("P2R1-02: a typed decline reason and an error never follow the user to another submission", async () => {
      openDetail("SUB-1");
      mocks.getSubmission.mockReset().mockResolvedValue(detail("new", null));
      mocks.claimSubmission
        .mockReset()
        .mockRejectedValue(new Error("network down"));
      mocks.declineSubmission.mockReset().mockResolvedValue({});
      const view = renderTriage();
      const reason = await screen.findByLabelText("declineReason");
      fireEvent.change(reason, { target: { value: "Reason for SUB-1" } });
      fireEvent.change(screen.getByLabelText("clarificationMessage"), {
        target: { value: "Question for SUB-1" },
      });
      fireEvent.click(screen.getByRole("button", { name: "claim" }));
      expect(await screen.findByRole("alert")).toBeVisible();

      mocks.search = { state: "new", ref: "SUB-2" };
      view.rerender(
        <QueryClientProvider client={new QueryClient()}>
          <IntakeRoute />
        </QueryClientProvider>,
      );
      const next = await screen.findByLabelText("declineReason");
      await waitFor(() => expect(next).toHaveValue(""));
      expect(screen.getByLabelText("clarificationMessage")).toHaveValue("");
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "decline" })).toBeDisabled();
      fireEvent.change(next, { target: { value: "Reason for SUB-2" } });
      fireEvent.click(screen.getByRole("button", { name: "decline" }));
      await waitFor(() =>
        expect(mocks.declineSubmission).toHaveBeenCalledWith({
          ref: "SUB-2",
          reason: "Reason for SUB-2",
        }),
      );
      expect(mocks.declineSubmission).toHaveBeenCalledTimes(1);
    });

    it("P2R1-02: the reset also applies when the panel stays mounted under one client", async () => {
      openDetail("SUB-1");
      mocks.getSubmission.mockReset().mockResolvedValue(detail("new", null));
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const tree = () => (
        <QueryClientProvider client={queryClient}>
          <IntakeRoute />
        </QueryClientProvider>
      );
      const view = render(tree());
      fireEvent.change(await screen.findByLabelText("declineReason"), {
        target: { value: "Typed on SUB-1" },
      });
      mocks.search = { state: "new", ref: "SUB-2" };
      view.rerender(tree());
      await waitFor(() =>
        expect(screen.getByLabelText("declineReason")).toHaveValue(""),
      );
    });

    it("P2R1-12: a lost accept race names the error and links the winner's work item, and refreshes", async () => {
      openDetail("SUB-7");
      mocks.getSubmission.mockReset().mockResolvedValue(detail("new", null));
      mocks.acceptSubmission.mockReset().mockRejectedValue(
        new Error(
          JSON.stringify({
            error: "submission_already_converted",
            message: "Submission is no longer open",
            workItem: { id: "wi_1", key: "ACME-9" },
          }),
        ),
      );
      renderTriage();
      fireEvent.click(await screen.findByRole("button", { name: "accept" }));
      expect(
        await screen.findByText(/^Another triager already accepted this/u),
      ).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "Open ACME-9" }));
      expect(mocks.navigate).toHaveBeenCalledWith(
        expect.objectContaining({ params: { key: "ACME-9" } }),
      );
      // The 409 invalidated the detail query, so it was fetched again.
      await waitFor(() =>
        expect(mocks.getSubmission.mock.calls.length).toBeGreaterThanOrEqual(2),
      );
    });

    it("P2R1-12 / P2R1-13: translates a missing destination and other coded refusals", async () => {
      openDetail("SUB-7");
      mocks.getSubmission.mockReset().mockResolvedValue({
        ...detail("new", null),
        version: { formSchema: { fields: [] } },
      });
      renderTriage();
      fireEvent.click(await screen.findByRole("button", { name: "accept" }));
      expect(
        await screen.findByText(
          "Choose a destination project and confirm the work item type before accepting.",
        ),
      ).toBeVisible();
      expect(mocks.acceptSubmission).not.toHaveBeenCalled();
    });

    it("S2: shows an Accept error inside the convert footer, next to the buttons, not in the scrolled body", async () => {
      openDetail("SUB-7");
      mocks.getSubmission.mockReset().mockResolvedValue({
        ...detail("new", null),
        version: { formSchema: { fields: [] } },
      });
      renderTriage();
      fireEvent.click(await screen.findByRole("button", { name: "accept" }));
      const footer = screen.getByRole("region", {
        name: "Convert to Work item",
      });
      const alert = await within(footer).findByRole("alert");
      expect(alert).toHaveTextContent(
        "Choose a destination project and confirm the work item type before accepting.",
      );
      // The alert precedes the buttons in the footer and appears only once.
      expect(
        alert.compareDocumentPosition(
          within(footer).getByRole("button", { name: "accept" }),
        ) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(screen.getAllByRole("alert")).toHaveLength(1);
    });

    it("S2: keeps a lost race's error and the winner's link after the refresh closes the submission", async () => {
      openDetail("SUB-7");
      mocks.getSubmission
        .mockReset()
        .mockResolvedValueOnce(detail("new", null))
        .mockResolvedValue(detail("accepted", null, "wi_1"));
      mocks.acceptSubmission.mockReset().mockRejectedValue(
        new Error(
          JSON.stringify({
            error: "submission_already_converted",
            message: "Submission is no longer open",
            workItem: { id: "wi_1", key: "ACME-9" },
          }),
        ),
      );
      renderTriage();
      fireEvent.click(await screen.findByRole("button", { name: "accept" }));
      // The refreshed detail is accepted, so the convert controls go away.
      await waitFor(() =>
        expect(
          screen.queryByRole("button", { name: "accept" }),
        ).not.toBeInTheDocument(),
      );
      const alert = screen.getByRole("alert");
      expect(alert).toHaveTextContent(
        /^Another triager already accepted this/u,
      );
      fireEvent.click(
        within(alert).getByRole("button", { name: "Open ACME-9" }),
      );
      expect(mocks.navigate).toHaveBeenCalledWith(
        expect.objectContaining({ params: { key: "ACME-9" } }),
      );
    });

    it("P2R1-05 / P2R1-13: shows translated actor types and the coded system message", async () => {
      openDetail("SUB-7");
      mocks.getSubmission.mockReset().mockResolvedValue({
        ...detail("declined", null),
        messages: [
          {
            id: "m1",
            actorType: "triager",
            body: "Which version?",
            createdAt: "2026-10-01T00:00:00Z",
          },
          {
            id: "m2",
            actorType: "system",
            body: "English fallback",
            reasonCode: "clarification_window_expired",
            reasonParams: { days: 14 },
            createdAt: "2026-10-15T00:00:00Z",
          },
        ],
      });
      renderTriage();
      expect(
        await screen.findByText(
          "Closed automatically: no reply within 14 days of the clarification request.",
        ),
      ).toBeVisible();
      expect(screen.getByText(/^Staff/u)).toBeVisible();
      expect(screen.getByText(/^System/u)).toBeVisible();
      expect(screen.queryByText("English fallback")).not.toBeInTheDocument();
    });
  });
});
