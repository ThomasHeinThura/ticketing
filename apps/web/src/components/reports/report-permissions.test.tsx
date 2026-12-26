import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Who is offered what on the report screens (UAT re-audit, 3 Nov): a role without
 * saved_view:create is never offered a save the API refuses, the builder never asks for team
 * audiences without saved_view:share, and with `feature.reports` off no screen asks for report
 * data or offers a way into a second "Reports are off" page.
 */
const state = vi.hoisted(() => ({
  caps: {} as Record<string, boolean>,
  checking: false,
  reportForbidden: false,
  catalogueForbidden: false,
  catalogueLoading: false,
  permissionsFetching: false,
  permissionsError: false,
  permissionsFetchStatus: "idle" as "idle" | "fetching" | "paused",
  memberFetching: false,
  memberFetchStatus: "idle" as "idle" | "fetching" | "paused",
  memberError: false,
  member: { role: "member" } as { role: string } | null | undefined,
  dashboardList: undefined as unknown,
  dashboardResult: undefined as unknown,
  catalogueResult: undefined as unknown,
  workspaceLoading: false,
  memberLoading: false,
  workspace: { id: "workspace-1" } as { id: string } | undefined,
  identityError: false,
  features: [{ key: "feature.reports", enabled: true }] as Array<{
    key: string;
    enabled: boolean;
  }>,
}));
const calls = vi.hoisted(() => ({
  teamAudiences: vi.fn(async () => [{ id: "team-1", name: "Support" }]),
  savedViews: vi.fn(async () => []),
  catalogue: vi.fn(),
  dashboards: vi.fn(),
  dashboard: vi.fn(),
  preview: vi.fn(),
  report: vi.fn(),
}));

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => undefined },
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options && "n" in options ? `${key} ${options.n}/${options.needed}` : key,
  }),
}));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children?: ReactNode }) => <a href="/">{children}</a>,
  useNavigate: () => vi.fn(),
  useRouter: () => ({
    history: { canGoBack: () => true, back: vi.fn() },
    navigate: vi.fn(),
  }),
}));
vi.mock("@/components/page-title", () => ({ default: () => null }));
vi.mock("@/components/providers/auth-provider/hooks/use-auth", () => ({
  default: () => ({ user: { id: "user-1" } }),
}));
vi.mock("@/hooks/queries/workspace/use-active-workspace", () => ({
  default: () => ({ data: state.workspace, isLoading: state.workspaceLoading }),
}));
vi.mock("@/hooks/queries/workspace-users/use-active-workspace-user", () => ({
  useGetActiveWorkspaceUser: () => ({
    data: state.member,
    isFetching: state.memberFetching || state.memberLoading,
    fetchStatus: state.memberFetchStatus,
    isError: state.memberError,
  }),
}));
vi.mock("@/hooks/use-workspace-permission", () => ({
  useWorkspacePermission: () => ({
    isCheckingPermissions: state.checking,
    isActiveMemberLoading: state.memberLoading,
    isPermissionCheckPaused: state.permissionsFetchStatus === "paused",
    isRefetchingPermissions: state.permissionsFetching,
    isPermissionError: state.permissionsError,
    permissionFetchStatus: state.permissionsFetchStatus,
    canCreateSavedViews: () => state.caps.createSavedViews === true,
    canShareSavedViews: () => state.caps.shareSavedViews === true,
    canManageWorkspaceSettings: () =>
      state.caps.manageWorkspaceSettings === true,
    canManageSlaPolicies: () => state.caps.manageSlaPolicies === true,
  }),
}));
vi.mock("@/hooks/use-own-person-id", () => ({
  useOwnPersonId: () => ({
    data: state.identityError ? undefined : "person-viewer",
    isError: state.identityError,
  }),
}));
vi.mock("@/fetchers/feature-flags", () => ({
  getWorkspaceResolvedFeatures: async () => state.features,
}));
vi.mock("@/fetchers/saved-views", () => ({
  createSavedView: vi.fn(),
  updateSavedView: vi.fn(),
  getSavedView: vi.fn(),
  getSavedViews: calls.savedViews,
  getShareableViewTeams: calls.teamAudiences,
}));
vi.mock("@/hooks/queries/custom-field/use-custom-fields", () => ({
  useCustomFields: () => ({ data: { data: [] } }),
}));
const idle = { data: undefined, isLoading: true, isError: false, error: null };
vi.mock("@/hooks/queries/report", () => ({
  reportKeys: { all: (id: string) => ["reports", id] },
  useReportCatalogue: (...args: unknown[]) => {
    calls.catalogue(...args);
    if (state.catalogueResult) return state.catalogueResult;
    return state.catalogueForbidden
      ? {
          ...idle,
          isLoading: false,
          isError: true,
          error: new HttpError(403, "Forbidden"),
        }
      : state.catalogueLoading
        ? idle
        : { ...idle, isLoading: false, data: { data: [], meta: {} } };
  },
  useReport: (...args: unknown[]) => {
    calls.report(...args);
    return state.reportForbidden
      ? {
          ...idle,
          isLoading: false,
          isError: true,
          error: new HttpError(403, "Forbidden"),
        }
      : idle;
  },
  useCustomPreview: (...args: unknown[]) => {
    calls.preview(...args);
    return idle;
  },
  useDashboards: (...args: unknown[]) => {
    calls.dashboards(...args);
    return state.dashboardList ?? idle;
  },
  useDashboard: (...args: unknown[]) => {
    calls.dashboard(...args);
    return state.dashboardResult ?? idle;
  },
}));

import {
  createSavedView,
  getSavedView,
  updateSavedView,
} from "@/fetchers/saved-views";
import { HttpError } from "@/lib/http-error";
import { DashboardView } from "./dashboard-view";
import { ReportBuilder } from "./report-builder";
import { ReportDetail } from "./report-detail";
import { ReportsIndex } from "./reports-index";

function withClient(children: ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

const VIEWER = {};
const MEMBER = { createSavedViews: true };
const LEAD = { createSavedViews: true, shareSavedViews: true };

beforeEach(() => {
  state.dashboardList = undefined;
  state.dashboardResult = undefined;
  state.catalogueResult = undefined;
  state.caps = {};
  state.checking = false;
  state.reportForbidden = false;
  state.catalogueForbidden = false;
  state.catalogueLoading = false;
  state.permissionsFetching = false;
  state.permissionsError = false;
  state.permissionsFetchStatus = "idle";
  state.memberFetching = false;
  state.memberFetchStatus = "idle";
  state.memberError = false;
  state.member = { role: "member" };
  state.workspaceLoading = false;
  state.memberLoading = false;
  state.workspace = { id: "workspace-1" };
  state.identityError = false;
  vi.mocked(getSavedView).mockReset();
  vi.mocked(createSavedView).mockReset();
  vi.mocked(updateSavedView).mockReset();
  state.features = [{ key: "feature.reports", enabled: true }];
  for (const fn of Object.values(calls)) fn.mockClear();
});
afterEach(cleanup);

describe("report builder save row (saved_view:create)", () => {
  it.each([
    ["viewer", VIEWER],
    ["member", MEMBER],
  ])(
    "waits for workspace, membership and capabilities for a %s",
    async (role, caps) => {
      state.workspace = undefined;
      state.workspaceLoading = true;
      state.memberLoading = true;
      const { rerender } = render(withClient(<ReportBuilder search={{}} />));
      await screen.findByText("reports:builder.title");
      const expectUnresolved = () => {
        expect(screen.queryByTestId("report-builder-read-only")).toBeNull();
        expect(
          screen.queryByRole("button", { name: "reports:builder.save" }),
        ).toBeNull();
      };
      expectUnresolved();
      state.workspace = { id: "workspace-1" };
      state.workspaceLoading = false;
      rerender(withClient(<ReportBuilder search={{}} />));
      expectUnresolved();
      state.memberLoading = false;
      state.checking = true;
      rerender(withClient(<ReportBuilder search={{}} />));
      expectUnresolved();
      state.caps = caps;
      state.checking = false;
      rerender(withClient(<ReportBuilder search={{}} />));
      if (role === "member") {
        expect(
          await screen.findByRole("button", { name: "reports:builder.save" }),
        ).toBeInTheDocument();
        expect(screen.queryByTestId("report-builder-read-only")).toBeNull();
      } else {
        expect(
          await screen.findByTestId("report-builder-read-only"),
        ).toBeInTheDocument();
        expect(
          screen.queryByRole("button", { name: "reports:builder.save" }),
        ).toBeNull();
      }
    },
  );

  it("denies saving when the membership read resolves without a member", async () => {
    state.member = undefined;
    state.memberLoading = true;
    const { rerender } = render(withClient(<ReportBuilder search={{}} />));
    await screen.findByText("reports:builder.title");
    expect(screen.queryByTestId("report-builder-read-only")).toBeNull();
    state.memberLoading = false;
    state.member = null;
    state.caps = MEMBER;
    rerender(withClient(<ReportBuilder search={{}} />));
    expect(
      await screen.findByTestId("report-builder-read-only"),
    ).toBeInTheDocument();
  });

  it.each([
    ["member", MEMBER, VIEWER],
    ["viewer", VIEWER, MEMBER],
  ])(
    "hides stale %s decisions during membership and capability refetch",
    async (_role, oldCaps, newCaps) => {
      state.caps = oldCaps;
      const { rerender } = render(withClient(<ReportBuilder search={{}} />));
      await screen.findByText("reports:builder.title");
      if (oldCaps === MEMBER) {
        expect(
          screen.getByRole("button", { name: "reports:builder.save" }),
        ).toBeInTheDocument();
      } else {
        expect(
          screen.getByTestId("report-builder-read-only"),
        ).toBeInTheDocument();
      }
      const expectHidden = () => {
        expect(screen.queryByTestId("report-builder-read-only")).toBeNull();
        expect(
          screen.queryByRole("button", { name: "reports:builder.save" }),
        ).toBeNull();
      };
      state.memberFetching = true;
      rerender(withClient(<ReportBuilder search={{}} />));
      expectHidden();
      state.memberFetching = false;
      state.memberFetchStatus = "paused";
      rerender(withClient(<ReportBuilder search={{}} />));
      expectHidden();
      state.memberFetchStatus = "idle";
      state.permissionsFetching = true;
      rerender(withClient(<ReportBuilder search={{}} />));
      expectHidden();
      state.caps = newCaps;
      state.permissionsFetching = false;
      rerender(withClient(<ReportBuilder search={{}} />));
      if (newCaps === MEMBER) {
        expect(
          screen.getByRole("button", { name: "reports:builder.save" }),
        ).toBeInTheDocument();
        expect(screen.queryByTestId("report-builder-read-only")).toBeNull();
      } else {
        expect(
          screen.getByTestId("report-builder-read-only"),
        ).toBeInTheDocument();
        expect(
          screen.queryByRole("button", { name: "reports:builder.save" }),
        ).toBeNull();
      }
    },
  );

  it.each(["error", "paused"] as const)(
    "hides cached capability decisions when refetch is %s",
    async (condition) => {
      state.caps = MEMBER;
      const { rerender } = render(withClient(<ReportBuilder search={{}} />));
      await screen.findByRole("button", { name: "reports:builder.save" });
      if (condition === "error") state.permissionsError = true;
      else state.permissionsFetchStatus = "paused";
      rerender(withClient(<ReportBuilder search={{}} />));
      expect(
        screen.queryByRole("button", { name: "reports:builder.save" }),
      ).toBeNull();
      expect(screen.queryByTestId("report-builder-read-only")).toBeNull();
      if (condition === "error")
        expect(
          screen.getByTestId("report-builder-permission-error"),
        ).toBeInTheDocument();
      state.permissionsError = false;
      state.permissionsFetchStatus = "idle";
      state.caps = VIEWER;
      rerender(withClient(<ReportBuilder search={{}} />));
      expect(
        screen.getByTestId("report-builder-read-only"),
      ).toBeInTheDocument();
    },
  );

  it("does not claim a role denial when membership fails, including with cached membership", async () => {
    state.caps = MEMBER;
    state.memberError = true;
    render(withClient(<ReportBuilder search={{}} />));
    await screen.findByText("reports:builder.title");
    expect(screen.queryByTestId("report-builder-read-only")).toBeNull();
    expect(
      screen.queryByRole("button", { name: "reports:builder.save" }),
    ).toBeNull();
  });

  it("never offers a viewer a save: it says so instead", async () => {
    state.caps = VIEWER;
    render(withClient(<ReportBuilder search={{}} />));
    expect(
      await screen.findByTestId("report-builder-read-only"),
    ).toHaveTextContent("reports:builder.readOnly");
    expect(
      screen.queryByRole("button", { name: "reports:builder.save" }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: "reports:builder.update" }),
    ).toBeNull();
  });

  it("does not offer opening a saved report for change to a viewer either", async () => {
    state.caps = VIEWER;
    vi.mocked(getSavedView).mockResolvedValue({
      id: "view-1",
      workspaceId: "workspace-1",
      canEdit: false,
      name: "Report",
      visibility: "private",
      sharedWithTeamId: null,
      query: { entity: "work_item" },
    } as unknown as Awaited<ReturnType<typeof getSavedView>>);
    render(withClient(<ReportBuilder search={{ view: "view-1" }} />));
    expect(
      await screen.findByTestId("report-builder-read-only"),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "reports:builder.update" }),
    ).toBeNull();
  });

  it("offers a member the save row", async () => {
    state.caps = MEMBER;
    render(withClient(<ReportBuilder search={{}} />));
    expect(
      await screen.findByRole("button", { name: "reports:builder.save" }),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("report-builder-read-only")).toBeNull();
  });
});

describe("reports index permission loading", () => {
  it.each(["403", "500"] as const)(
    "keeps the directory usable after capabilities return %s",
    async () => {
      state.checking = true;
      state.permissionsError = true;
      state.caps = {};
      render(withClient(<ReportsIndex search={{}} onSearchChange={vi.fn()} />));

      expect(
        await screen.findByRole("link", { name: "reports:index.dashboards" }),
      ).toBeInTheDocument();
      expect(
        screen.queryByRole("link", { name: "reports:index.newCustom" }),
      ).toBeNull();
      expect(
        screen.getByRole("heading", { name: "reports:index.saved" }),
      ).toBeInTheDocument();
    },
  );

  it("holds header actions until delayed membership and capabilities settle", async () => {
    state.memberLoading = true;
    const view = render(
      withClient(<ReportsIndex search={{}} onSearchChange={vi.fn()} />),
    );
    expect(
      screen.queryByRole("link", { name: "reports:index.dashboards" }),
    ).toBeNull();

    state.memberLoading = false;
    state.checking = true;
    view.rerender(
      withClient(<ReportsIndex search={{}} onSearchChange={vi.fn()} />),
    );
    expect(
      screen.queryByRole("link", { name: "reports:index.dashboards" }),
    ).toBeNull();

    state.checking = false;
    view.rerender(
      withClient(<ReportsIndex search={{}} onSearchChange={vi.fn()} />),
    );
    expect(
      await screen.findByRole("link", { name: "reports:index.dashboards" }),
    ).toBeInTheDocument();
  });
});

describe("report builder audiences (saved_view:share)", () => {
  it("never asks for team audiences, nor offers a team, without saved_view:share", async () => {
    state.caps = MEMBER;
    render(withClient(<ReportBuilder search={{}} />));
    await screen.findByRole("button", { name: "reports:builder.save" });
    screen.getByRole("button", { name: "reports:builder.visibility" }).click();
    expect(
      await screen.findByRole("button", {
        name: "reports:builder.visibilities.private",
      }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", {
        name: "reports:builder.visibilities.team",
      }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", {
        name: "reports:builder.visibilities.workspace",
      }),
    ).toBeNull();
    expect(calls.teamAudiences).not.toHaveBeenCalled();
  });

  it("locks the audience of another person's report and does not send it (SV-17)", async () => {
    state.caps = MEMBER;
    vi.mocked(getSavedView).mockResolvedValue({
      id: "view-1",
      workspaceId: "workspace-1",
      canEdit: true,
      createdBy: "person-owner",
      name: "Team report",
      visibility: "team",
      sharedWithTeamId: "team-1",
      query: { entity: "work_item" },
    } as unknown as Awaited<ReturnType<typeof getSavedView>>);
    render(withClient(<ReportBuilder search={{ view: "view-1" }} />));
    const update = await screen.findByRole("button", {
      name: "reports:builder.update",
    });
    await waitFor(() => expect(update).toBeEnabled());
    expect(
      screen.getByRole("button", { name: /reports:builder.visibility/ }),
    ).toBeDisabled();
    expect(
      screen.queryByRole("button", { name: /reports:builder.team/ }),
    ).toBeNull();
    update.click();
    await waitFor(() => expect(updateSavedView).toHaveBeenCalled());
    const sent = vi.mocked(updateSavedView).mock.calls[0]?.[0];
    expect(sent).toMatchObject({ id: "view-1", name: "Team report" });
    expect(sent).not.toHaveProperty("visibility");
    expect(sent).not.toHaveProperty("sharedWithTeamId");
  });

  it("does not offer Update when the loaded report is not editable", async () => {
    state.caps = MEMBER;
    vi.mocked(getSavedView).mockResolvedValue({
      id: "view-1",
      workspaceId: "workspace-1",
      canEdit: false,
      name: "Report",
      visibility: "private",
      sharedWithTeamId: null,
      query: { entity: "work_item" },
    } as unknown as Awaited<ReturnType<typeof getSavedView>>);
    render(withClient(<ReportBuilder search={{ view: "view-1" }} />));
    await screen.findByTestId("report-builder-read-only");
    expect(
      screen.queryByRole("button", { name: "reports:builder.update" }),
    ).toBeNull();
    expect(createSavedView).not.toHaveBeenCalled();
  });

  it("never creates when an edit URL cannot load its report", async () => {
    state.caps = MEMBER;
    vi.mocked(getSavedView).mockRejectedValue(new Error("unavailable"));
    render(withClient(<ReportBuilder search={{ view: "view-1" }} />));
    await screen.findByTestId("report-builder-load-error");
    expect(
      screen.queryByRole("button", { name: "reports:builder.update" }),
    ).toBeNull();
    expect(createSavedView).not.toHaveBeenCalled();
  });

  it("never offers save while an edit URL is loading", async () => {
    state.caps = MEMBER;
    vi.mocked(getSavedView).mockImplementation(() => new Promise(() => {}));
    render(withClient(<ReportBuilder search={{ view: "view-1" }} />));
    const name = await screen.findByLabelText("reports:builder.name");
    fireEvent.change(name, { target: { value: "Draft" } });
    expect(
      screen.queryByRole("button", { name: "reports:builder.update" }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: "reports:builder.save" }),
    ).toBeNull();
    expect(createSavedView).not.toHaveBeenCalled();
  });

  it("does not apply active workspace manager rights to another workspace", async () => {
    state.caps = { ...LEAD, manageWorkspaceSettings: true };
    vi.mocked(getSavedView).mockResolvedValue({
      id: "view-1",
      workspaceId: "other-workspace",
      canEdit: true,
      createdBy: "person-owner",
      name: "Report",
      visibility: "team",
      sharedWithTeamId: "team-1",
      query: { entity: "work_item" },
    } as unknown as Awaited<ReturnType<typeof getSavedView>>);
    render(withClient(<ReportBuilder search={{ view: "view-1" }} />));
    expect(
      await screen.findByRole("button", { name: "reports:builder.update" }),
    ).toBeDisabled();
    expect(
      screen.getByTestId("report-builder-workspace-mismatch"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /reports:builder.visibility/ }),
    ).toBeDisabled();
    expect(calls.teamAudiences).not.toHaveBeenCalled();
  });

  it("explains an identity error and keeps the audience locked", async () => {
    state.caps = MEMBER;
    state.identityError = true;
    vi.mocked(getSavedView).mockResolvedValue({
      id: "view-1",
      workspaceId: "workspace-1",
      canEdit: true,
      createdBy: "person-viewer",
      name: "Report",
      visibility: "private",
      sharedWithTeamId: null,
      query: { entity: "work_item" },
    } as unknown as Awaited<ReturnType<typeof getSavedView>>);
    render(withClient(<ReportBuilder search={{ view: "view-1" }} />));
    expect(
      await screen.findByTestId("report-builder-identity-error"),
    ).toHaveTextContent("settings:accessDenied.loadErrorDescription");
    expect(
      screen.getByRole("button", { name: /reports:builder.visibility/ }),
    ).toBeDisabled();
  });

  it("asks for team audiences only once a lead picks a team", async () => {
    state.caps = LEAD;
    render(withClient(<ReportBuilder search={{}} />));
    await screen.findByRole("button", { name: "reports:builder.save" });
    expect(calls.teamAudiences).not.toHaveBeenCalled();
    screen.getByRole("button", { name: "reports:builder.visibility" }).click();
    (
      await screen.findByRole("button", {
        name: "reports:builder.visibilities.team",
      })
    ).click();
    await waitFor(() => expect(calls.teamAudiences).toHaveBeenCalledTimes(1));
  });
});

describe("reports index entry points", () => {
  it("shows a saved-view denial while the catalogue placeholder is retained", async () => {
    state.catalogueLoading = true;
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const tree = () => (
      <QueryClientProvider client={client}>
        <ReportsIndex search={{}} onSearchChange={vi.fn()} />
      </QueryClientProvider>
    );
    const view = render(tree());
    vi.useFakeTimers();
    try {
      act(() => vi.advanceTimersByTime(200));
      calls.savedViews.mockRejectedValueOnce(new HttpError(403, "Denied"));
      state.catalogueResult = {
        data: { data: [] },
        isLoading: false,
        isError: false,
        isSuccess: true,
      };
      view.rerender(tree());
      await act(async () => {
        await vi.advanceTimersByTimeAsync(20);
      });
      expect(
        screen.getByText("reports:errors.forbidden.title"),
      ).toBeInTheDocument();
      expect(screen.queryByText("reports:index.savedEmpty")).toBeNull();
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });
  it("waits for the main permission-bearing read without showing no access", async () => {
    state.catalogueLoading = true;
    render(withClient(<ReportsIndex search={{}} onSearchChange={vi.fn()} />));
    expect(
      await screen.findByRole("status", {
        name: "common:pageLoading",
      }),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("settings-access-denied")).toBeNull();
  });
  it("shows the no-access page on a forbidden catalogue read", async () => {
    state.catalogueForbidden = true;
    render(withClient(<ReportsIndex search={{}} onSearchChange={vi.fn()} />));
    expect(
      await screen.findByRole("heading", {
        level: 1,
        name: "states.noAccess.title",
      }),
    ).toHaveFocus();
  });

  it("shows the no-access page on a forbidden report read", async () => {
    state.reportForbidden = true;
    render(
      withClient(
        <ReportDetail
          reportKey="throughput"
          search={{}}
          onSearchChange={vi.fn()}
        />,
      ),
    );
    expect(
      await screen.findByRole("heading", {
        level: 1,
        name: "states.noAccess.title",
      }),
    ).toHaveFocus();
  });
  it("hides 'New custom report' from a role that cannot save one", async () => {
    state.caps = VIEWER;
    render(withClient(<ReportsIndex search={{}} onSearchChange={vi.fn()} />));
    await waitFor(() => expect(calls.catalogue).toHaveBeenCalled());
    expect(screen.queryByText("reports:index.newCustom")).toBeNull();
  });

  it("shows 'New custom report' to a member", async () => {
    state.caps = MEMBER;
    render(withClient(<ReportsIndex search={{}} onSearchChange={vi.fn()} />));
    expect(
      await screen.findByText("reports:index.newCustom"),
    ).toBeInTheDocument();
  });
});

describe("feature.reports off", () => {
  it.each([
    [
      "reports index",
      () => <ReportsIndex search={{}} onSearchChange={vi.fn()} />,
      "reports:index.newCustom",
    ],
    [
      "dashboard",
      () => <DashboardView search={{}} onSearchChange={vi.fn()} />,
      "reports:dashboard.manage",
    ],
    ["builder", () => <ReportBuilder search={{}} />, "reports:builder.save"],
  ])(
    "%s shows the notice, asks for no report data and offers no way in",
    async (_name, screenOf, entryPoint) => {
      state.caps = LEAD;
      state.features = [{ key: "feature.reports", enabled: false }];
      render(withClient(screenOf()));
      expect(
        await screen.findByText("reports:errors.disabled.title"),
      ).toBeInTheDocument();
      expect(screen.queryByText(entryPoint)).toBeNull();
      expect(screen.queryByText("reports:dashboard.edit")).toBeNull();
      for (const fn of [
        calls.catalogue,
        calls.dashboards,
        calls.dashboard,
        calls.preview,
        calls.report,
        calls.savedViews,
      ])
        expect(fn).not.toHaveBeenCalled();
    },
  );

  it("never flashes the notice while the flag is still being read", () => {
    state.caps = LEAD;
    render(withClient(<DashboardView search={{}} onSearchChange={vi.fn()} />));
    expect(screen.getByTestId("reports-feature-loading")).toBeInTheDocument();
    expect(screen.queryByText("reports:errors.disabled.title")).toBeNull();
    expect(calls.dashboards).not.toHaveBeenCalled();
  });
});

it("shows a chosen dashboard denial immediately during retained list loading", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const tree = () => (
    <QueryClientProvider client={client}>
      <DashboardView search={{}} onSearchChange={vi.fn()} />
    </QueryClientProvider>
  );
  const view = render(tree());
  await screen.findByText("reports:dashboard.manage");
  vi.useFakeTimers();
  try {
    act(() => vi.advanceTimersByTime(200));
    state.dashboardList = {
      data: { data: [{ id: "d", name: "D", isDefault: true }] },
      isLoading: false,
      isError: false,
    };
    view.rerender(tree());
    act(() => vi.advanceTimersByTime(20));
    state.dashboardResult = {
      isLoading: false,
      isError: true,
      error: new HttpError(403, "Denied"),
    };
    view.rerender(tree());
    expect(screen.getByText("states.noAccess.title")).toBeInTheDocument();
    expect(view.container.querySelector('[data-slot="skeleton"]')).toBeNull();
    view.unmount();
  } finally {
    vi.useRealTimers();
  }
});

describe("report builder opening a saved report", () => {
  const saved = (query: Record<string, unknown>) =>
    ({
      id: "view-1",
      name: "Clocks",
      workspaceId: "workspace-1",
      createdBy: "person-viewer",
      canEdit: true,
      visibility: "private",
      sharedWithTeamId: null,
      query,
    }) as unknown as Awaited<ReturnType<typeof getSavedView>>;
  const previewed = () => calls.preview.mock.calls.at(-1)?.[1];

  it("restores every stored field into the previewed query", async () => {
    state.caps = MEMBER;
    const query = {
      entity: "sla_event",
      filter: {
        window: "custom",
        from: "2026-10-01",
        to: "2026-10-31",
        projectId: "project-1",
        priority: "high",
        stateGroup: "started",
        stateId: "state-1",
      },
      groupBy: "metric",
      aggregate: { fn: "count" },
    };
    vi.mocked(getSavedView).mockResolvedValue(saved(query));
    render(withClient(<ReportBuilder search={{ view: "view-1" }} />));
    await waitFor(() => expect(previewed()?.query).toEqual(query));
  });

  it("asks for both days before it previews a custom window", async () => {
    state.caps = MEMBER;
    vi.mocked(getSavedView).mockResolvedValue(
      saved({ entity: "work_item", filter: { from: "2026-10-01" } }),
    );
    render(withClient(<ReportBuilder search={{ view: "view-1" }} />));
    expect(
      await screen.findByTestId("report-builder-choose-dates"),
    ).toBeInTheDocument();
    expect(previewed()).toBeNull();
    expect(
      screen.getByRole("button", { name: "reports:builder.update" }),
    ).toBeDisabled();
  });
});
