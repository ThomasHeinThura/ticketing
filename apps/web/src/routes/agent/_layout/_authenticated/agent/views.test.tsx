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
import type { ComponentProps, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "@/lib/http-error";
import { translate } from "@/test/en-translation";

const mocks = vi.hoisted(() => ({
  capabilityFailed: false,
  pathname: "/agent/views",
  search: {} as { query?: string },
  navigate: vi.fn(),
  getSavedViews: vi.fn(),
  getShareableViewTeams: vi.fn(),
  countSavedView: vi.fn(),
  createSavedView: vi.fn(),
  toggleSavedViewPin: vi.fn(),
  requestSavedViewDeletion: vi.fn(),
  openPending: vi.fn(),
  canShare: false,
  canCreate: true,
  checking: false,
  personId: "person-1",
  canManage: false,
  audienceProps: undefined as Record<string, unknown> | undefined,
}));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  Link: ({
    children,
    to,
    params,
    search,
  }: {
    children: ReactNode;
    to: string;
    params: { id: string };
    search?: unknown;
  }) => (
    // ui-exempt: test double for the router link
    <a
      href={`${to.replace("$id", params.id)}`}
      data-search={JSON.stringify(search)}
    >
      {children}
    </a>
  ),
  Outlet: () => <div data-testid="outlet" />,
  useLocation: () => ({ pathname: mocks.pathname }),
  useNavigate: () => mocks.navigate,
  useRouter: () => ({
    history: { canGoBack: () => true, back: vi.fn() },
    navigate: vi.fn(),
  }),
}));
vi.mock("react-i18next", () => ({
  useTranslation: (namespace?: string) => ({
    t: (key: string, options?: Record<string, unknown>) =>
      key.includes(":")
        ? translate(key, options)
        : namespace === "common"
          ? translate(`common:${key}`, options)
          : translate(
              `savedViews:${
                typeof options?.count === "number"
                  ? `${key}_${options.count === 1 ? "one" : "other"}`
                  : key
              }`,
              options,
            ),
  }),
}));
vi.mock("@/components/page-title", () => ({ default: () => null }));
vi.mock("@/components/providers/auth-provider/hooks/use-auth", () => ({
  default: () => ({ user: { id: "viewer-1" } }),
}));
vi.mock("@/hooks/queries/workspace/use-active-workspace", () => ({
  default: () => ({ data: { id: "ws-1" }, isLoading: false }),
}));
vi.mock("@/hooks/use-open-pending-action", () => ({
  useOpenPendingAction: () => mocks.openPending,
}));
vi.mock("@/hooks/use-own-person-id", () => ({
  useOwnPersonId: () => ({ data: mocks.personId }),
}));
vi.mock("@/hooks/use-workspace-permission", () => ({
  useWorkspacePermission: () => ({
    canShareSavedViews: () => mocks.canShare,
    canCreateSavedViews: () => mocks.canCreate,
    member: { personId: mocks.personId },
    canManageWorkspaceSettings: () => mocks.canManage,
    isCheckingPermissions: mocks.checking,
  }),
}));
vi.mock("@/components/saved-view/saved-view-audience-fields", () => ({
  SavedViewAudienceFields: (props: Record<string, unknown>) => {
    mocks.audienceProps = props;
    const MockButton = (p: ComponentProps<"button">) => (
      // ui-exempt: test double standing in for the shared design-system button.
      <button type="button" {...p} />
    );
    return (
      <div>
        <MockButton
          onClick={() =>
            (props.onVisibilityChange as (v: string) => void)("team")
          }
        >
          pick-team
        </MockButton>
        <MockButton
          onClick={() => (props.onTeamChange as (v: string) => void)("team-1")}
        >
          pick-team-id
        </MockButton>
      </div>
    );
  },
}));
vi.mock("@/fetchers/saved-views", () => ({
  getSavedViews: (...args: unknown[]) => mocks.getSavedViews(...args),
  getShareableViewTeams: (...args: unknown[]) =>
    mocks.getShareableViewTeams(...args),
  countSavedView: (...args: unknown[]) => mocks.countSavedView(...args),
  createSavedView: (...args: unknown[]) => mocks.createSavedView(...args),
  toggleSavedViewPin: (...args: unknown[]) => mocks.toggleSavedViewPin(...args),
  requestSavedViewDeletion: (...args: unknown[]) =>
    mocks.requestSavedViewDeletion(...args),
}));

import { Route } from "./views";

const base = {
  workspaceId: "ws-1",
  createdBy: "person-1",
  scope: "workspace",
  scopeId: "ws-1",
  sharedWithTeamId: null,
  layout: "list",
  createdAt: "2026-10-01T00:00:00.000Z",
  updatedAt: "2026-10-01T00:00:00.000Z",
};
const views = [
  {
    ...base,
    id: "v-pinned",
    name: "Escalations",
    visibility: "private",
    isPinned: true,
    query: {
      entity: "work_item",
      filter: { field: "priority", op: "eq", value: "urgent" },
    },
  },
  {
    ...base,
    id: "v-open",
    name: "Everything open",
    visibility: "workspace",
    isPinned: false,
    query: { entity: "work_item", groupBy: "state" },
  },
];

function renderIndex() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const Component = Route.options.component as () => React.JSX.Element;
  return render(<Component />, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
}

beforeEach(() => {
  mocks.capabilityFailed = false;
  mocks.pathname = "/agent/views";
  mocks.search = {};
  mocks.canShare = false;
  mocks.canCreate = true;
  mocks.checking = false;
  mocks.personId = "person-1";
  mocks.canManage = false;
  mocks.audienceProps = undefined;
  mocks.navigate.mockReset();
  mocks.openPending.mockReset();
  mocks.getSavedViews.mockResolvedValue(views);
  mocks.getShareableViewTeams.mockResolvedValue([]);
  mocks.countSavedView.mockImplementation(async (id: string) =>
    id === "v-pinned" ? 12 : 3,
  );
  mocks.createSavedView.mockResolvedValue({ ...views[0], id: "v-new" });
  mocks.toggleSavedViewPin.mockResolvedValue({ pinnedViewIds: [] });
  mocks.requestSavedViewDeletion.mockResolvedValue({
    pendingActionId: "pa-1",
  });
  vi.spyOn(Route, "useSearch").mockImplementation(
    (() => mocks.search) as never,
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("saved views index", () => {
  it("does not show no access while the capability check is still loading", async () => {
    mocks.checking = true;
    mocks.getSavedViews.mockRejectedValueOnce(new HttpError(403, "Forbidden"));
    renderIndex();
    expect(
      await screen.findByRole("status", { name: "Checking your access" }),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("settings-access-denied")).toBeNull();
  });
  it("shows no access when the main view read is forbidden", async () => {
    mocks.getSavedViews.mockRejectedValueOnce(new HttpError(403, "Forbidden"));
    renderIndex();
    expect(
      await screen.findByRole("heading", {
        level: 1,
        name: "You don't have access",
      }),
    ).toHaveFocus();
  });
  it("hides create, duplicate and delete from a viewer", async () => {
    mocks.canCreate = false;
    renderIndex();
    await screen.findByText("Escalations");
    expect(
      screen.queryByRole("form", { name: translate("savedViews:createForm") }),
    ).toBeNull();
    expect(screen.queryByRole("button", { name: /duplicate/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /delete/i })).toBeNull();
  });

  it("hides another person's delete action while retaining duplicate", async () => {
    mocks.personId = "person-other";
    renderIndex();
    await screen.findByText("Escalations");
    expect(screen.queryByRole("button", { name: /delete/i })).toBeNull();
    expect(
      screen.getAllByRole("button", { name: /duplicate/i }).length,
    ).toBeGreaterThan(0);
  });
  it("offers no delete to a team lead who may only edit another person's view", async () => {
    mocks.personId = "person-other";
    mocks.getSavedViews.mockResolvedValue([{ ...views[0], canEdit: true }]);
    renderIndex();
    await screen.findByRole("button", { name: /duplicate/i });
    expect(screen.queryByRole("button", { name: /delete/i })).toBeNull();
  });

  it("renders the child route's outlet instead of the index under /agent/views/{id}", () => {
    mocks.pathname = "/agent/views/v-pinned";
    renderIndex();
    expect(screen.getByTestId("outlet")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Saved views" })).toBeNull();
  });

  it("lists the views in the server's order (pinned first) with each viewer-specific count", async () => {
    renderIndex();
    const headings = await screen.findAllByRole("heading", { level: 2 });
    expect(headings.map((heading) => heading.textContent)).toEqual([
      "Escalations",
      "Everything open",
    ]);
    const pinnedSummary = (
      await screen.findByRole("heading", {
        name: "Escalations",
      })
    ).parentElement?.querySelector("p");
    expect(pinnedSummary).toHaveTextContent(
      `Pinned · Visibility: Private · ${translate("savedViews:count_other", { count: 12 })}`,
    );
    const workspaceSummary = (
      await screen.findByRole("heading", {
        name: "Everything open",
      })
    ).parentElement?.querySelector("p");
    expect(workspaceSummary).toHaveTextContent(
      `Visibility: Workspace · ${translate("savedViews:count_other", { count: 3 })}`,
    );
  });

  it("links each view with its whole definition in the URL, so the link can be shared (SV-19)", async () => {
    renderIndex();
    const link = await screen.findByRole("link", { name: "Escalations" });
    expect(link).toHaveAttribute("href", "/agent/views/v-pinned");
    expect(JSON.parse(link.getAttribute("data-search") ?? "{}")).toEqual({
      workspaceId: "ws-1",
      scope: "workspace",
      scopeId: "ws-1",
      layout: "list",
      filter: "priority:urgent",
    });
  });

  it("shows no count for a view the server will not count, without breaking the row", async () => {
    mocks.countSavedView.mockImplementation(async (id: string) => {
      if (id === "v-open") throw new HttpError(422, "unsupported");
      return 12;
    });
    renderIndex();
    const pinnedSummary = (
      await screen.findByRole("heading", {
        name: "Escalations",
      })
    ).parentElement?.querySelector("p");
    expect(pinnedSummary).toHaveTextContent(
      translate("savedViews:count_other", { count: 12 }),
    );
    const row = screen
      .getByRole("heading", { name: "Everything open" })
      .closest("div");
    expect(row?.textContent).not.toMatch(/matching/u);
  });

  it("filters by name from the URL", async () => {
    mocks.search = { query: "every" };
    renderIndex();
    expect(
      await screen.findByRole("heading", { name: "Everything open" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Escalations" })).toBeNull();
  });

  it("says when nothing matches the name and when there are no views", async () => {
    mocks.search = { query: "zzz" };
    renderIndex();
    expect(
      await screen.findByText(translate("savedViews:emptySearch")),
    ).toBeInTheDocument();
    cleanup();
    mocks.search = {};
    mocks.getSavedViews.mockResolvedValue([]);
    renderIndex();
    expect(
      await screen.findByText(translate("savedViews:empty")),
    ).toBeInTheDocument();
  });

  it("offers a retry when the list cannot be loaded", async () => {
    mocks.getSavedViews.mockRejectedValueOnce(new HttpError(500, "x"));
    renderIndex();
    expect(
      await screen.findByText(translate("savedViews:loadError")),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(
      await screen.findByRole("heading", { name: "Escalations" }),
    ).toBeInTheDocument();
  });
});

describe("creating (SV-15, SV-16, SV-18)", () => {
  it("creates a private workspace-scoped list view by default", async () => {
    renderIndex();
    fireEvent.change(screen.getByRole("textbox", { name: "View name" }), {
      target: { value: "  My queue " },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create view" }));
    await waitFor(() => expect(mocks.createSavedView).toHaveBeenCalled());
    expect(mocks.createSavedView).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      name: "My queue",
      scope: "workspace",
      scopeId: "ws-1",
      visibility: "private",
      layout: "list",
      query: { entity: "work_item" },
    });
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalled());
    expect(mocks.navigate.mock.calls[0]?.[0]).toMatchObject({
      to: "/agent/views/$id",
      params: { id: "v-new" },
    });
  });

  it("will not create a view without a name, or a team view without its team", async () => {
    mocks.canShare = true;
    renderIndex();
    expect(screen.getByRole("button", { name: "Create view" })).toBeDisabled();
    fireEvent.change(screen.getByRole("textbox", { name: "View name" }), {
      target: { value: "Team queue" },
    });
    fireEvent.click(screen.getByRole("button", { name: "pick-team" }));
    expect(screen.getByRole("button", { name: "Create view" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "pick-team-id" }));
    expect(screen.getByRole("button", { name: "Create view" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Create view" }));
    await waitFor(() => expect(mocks.createSavedView).toHaveBeenCalled());
    expect(mocks.createSavedView).toHaveBeenCalledWith(
      expect.objectContaining({
        visibility: "team",
        sharedWithTeamId: "team-1",
      }),
    );
  });

  it("hands the audience chooser the caller's real capabilities and nothing more", async () => {
    mocks.canShare = true;
    mocks.canManage = false;
    renderIndex();
    expect(mocks.audienceProps).toMatchObject({
      canShare: true,
      canManageSettings: false,
      visibility: "private",
    });
  });

  it("says why a creation was refused when the server answers 403", async () => {
    mocks.createSavedView.mockRejectedValue(new HttpError(403, "no"));
    renderIndex();
    fireEvent.change(screen.getByRole("textbox", { name: "View name" }), {
      target: { value: "Nope" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create view" }));
    expect(
      await screen.findByText(translate("savedViews:createForbidden")),
    ).toBeInTheDocument();
  });
});

describe("pinning and duplicating (SV-20, SV-21)", () => {
  it("toggles the viewer's own pin", async () => {
    renderIndex();
    fireEvent.click(
      await screen.findByRole("button", { name: "Unpin Escalations" }),
    );
    await waitFor(() => expect(mocks.toggleSavedViewPin).toHaveBeenCalled());
    expect(mocks.toggleSavedViewPin.mock.calls[0]?.[0]).toBe("v-pinned");
  });

  it("says when a pin could not be changed", async () => {
    mocks.toggleSavedViewPin.mockRejectedValue(new HttpError(404, "x"));
    renderIndex();
    fireEvent.click(
      await screen.findByRole("button", { name: "Pin Everything open" }),
    );
    expect(
      await screen.findByText(translate("savedViews:pinError")),
    ).toBeInTheDocument();
  });

  it("duplicates in one click as a private view, copying the stored query verbatim", async () => {
    renderIndex();
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Duplicate Everything open as a private view",
      }),
    );
    await waitFor(() => expect(mocks.createSavedView).toHaveBeenCalled());
    expect(mocks.createSavedView).toHaveBeenCalledWith({
      workspaceId: "ws-1",
      name: "Everything open copy",
      scope: "workspace",
      scopeId: "ws-1",
      visibility: "private",
      layout: "list",
      // A query this screen cannot run is still copied exactly, never rewritten.
      query: { entity: "work_item", groupBy: "state" },
    });
    await waitFor(() => expect(mocks.navigate).toHaveBeenCalled());
  });
});

describe("deletion is a request (pending action)", () => {
  it("opens the pending action for review and deletes nothing itself", async () => {
    renderIndex();
    fireEvent.click(
      await screen.findByRole("button", {
        name: "Request deletion of Escalations",
      }),
    );
    await waitFor(() => expect(mocks.openPending).toHaveBeenCalled());
    expect(mocks.requestSavedViewDeletion.mock.calls[0]?.[0]).toBe("v-pinned");
    expect(mocks.openPending.mock.calls[0]?.[0]).toEqual({
      pendingActionId: "pa-1",
    });
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it.each([
    [403, "deleteForbidden"],
    [409, "deleteAlreadyRequested"],
    [500, "deleteError"],
  ])(
    "explains a %s answer and leaves the list where it is",
    async (status, key) => {
      mocks.requestSavedViewDeletion.mockRejectedValue(
        new HttpError(status, "x"),
      );
      renderIndex();
      fireEvent.click(
        await screen.findByRole("button", {
          name: "Request deletion of Escalations",
        }),
      );
      expect(
        await screen.findByText(translate(`savedViews:${key}`)),
      ).toBeInTheDocument();
      expect(mocks.openPending).not.toHaveBeenCalled();
      const list = screen.getByRole("region", { name: "Saved views" });
      expect(
        within(list).getByRole("heading", { name: "Escalations" }),
      ).toBeInTheDocument();
    },
  );

  it("disables further requests while one is in flight", async () => {
    let resolve: (value: { pendingActionId: string }) => void = () => {};
    mocks.requestSavedViewDeletion.mockReturnValue(
      new Promise((r) => {
        resolve = r;
      }),
    );
    renderIndex();
    const button = await screen.findByRole("button", {
      name: "Request deletion of Escalations",
    });
    fireEvent.click(button);
    await waitFor(() => expect(button).toBeDisabled());
    expect(
      screen.getByRole("button", {
        name: "Request deletion of Everything open",
      }),
    ).toBeDisabled();
    await act(async () => resolve({ pendingActionId: "pa-2" }));
  });
});

vi.mock("@/components/settings/settings-access", async (original) => ({
  ...(await original<typeof import("@/components/settings/settings-access")>()),
  useCapabilityCheckFailed: () => mocks.capabilityFailed,
}));
it.each([false, true])(
  "403 before capabilities keeps one heading (failed=%s)",
  async (failed) => {
    mocks.checking = true;
    mocks.capabilityFailed = failed;
    mocks.getSavedViews.mockRejectedValue(new HttpError(403, "Forbidden"));
    renderIndex();
    if (failed)
      expect(
        await screen.findByTestId("settings-access-error"),
      ).toBeInTheDocument();
    else
      expect(
        await screen.findByRole("status", { name: "Checking your access" }),
      ).toBeInTheDocument();
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(screen.queryByTestId("settings-access-denied")).toBeNull();
  },
);
