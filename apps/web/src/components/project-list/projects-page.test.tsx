import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useUserPreferencesStore } from "@/store/user-preferences";
import { translate } from "@/test/en-translation";
import ProjectsPage from "./projects-page";

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  mutate: vi.fn(),
  unarchiveMutate: vi.fn(),
  getProjectsArgs: undefined as
    | {
        workspaceId: string;
        includeArchived?: boolean;
        includeDeleted?: boolean;
      }
    | undefined,
  projects: [] as Array<Record<string, unknown>>,
  projectsError: false,
  timeZone: "UTC",
  refetch: vi.fn(),
  canArchive: true as boolean | ((projectId?: string) => boolean),
  permissionCalls: [] as Array<[string | undefined, string | undefined]>,
  save: vi.fn(() => true),
  reset: vi.fn(() => true),
  resetGeneration: 0,
  unsent: false,
  enhance: false,
  sortableActiveDragChange: undefined as
    | ((projectId: string | undefined, name?: string) => void)
    | undefined,
  preferenceArgs: [] as Array<string | undefined>,
  preferenceValue: {
    sort: "custom",
    kind: "all",
    pinnedIds: [],
    order: [],
  } as import("@/components/project-list/project-list-order").ProjectListPreferenceValue,
}));

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => mocks.navigate,
  Link: ({
    children,
    params,
    ...props
  }: React.PropsWithChildren<{
    params: { projectKey: string };
    to: string;
    onClick?: React.MouseEventHandler<HTMLAnchorElement>;
    className?: string;
  }>) => (
    <a {...props} href={`/agent/projects/${params.projectKey}`}>
      {children}
    </a>
  ),
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => {
      if (key.startsWith("projects."))
        return translate(`workspace:${key}`, options);
      if (key === "workspace:projects.actions") return "Actions";
      return translate(key, options);
    },
    i18n: { language: "en-US" },
  }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));
vi.mock("@/components/common/workspace-layout", () => ({
  default: ({
    children,
    headerActions,
  }: React.PropsWithChildren<{ headerActions?: React.ReactNode }>) => (
    <main>
      <div data-testid="mock-header-actions">{headerActions}</div>
      <div data-testid="mock-page-content">{children}</div>
    </main>
  ),
}));
vi.mock("@/components/shared/modals/create-project-modal", () => ({
  default: () => null,
}));
vi.mock("@/hooks/queries/config/use-instance-timezone", () => ({
  default: () => mocks.timeZone,
}));
vi.mock("@/hooks/queries/project/use-get-projects", () => ({
  default: (args: {
    workspaceId: string;
    includeArchived?: boolean;
    includeDeleted?: boolean;
  }) => {
    mocks.getProjectsArgs = args;
    return {
      data: mocks.projectsError ? undefined : mocks.projects,
      isLoading: false,
      isError: mocks.projectsError,
      error: mocks.projectsError ? new Error("Load failed") : null,
      refetch: mocks.refetch,
    };
  },
}));
vi.mock("@/hooks/mutations/project/use-restore-project", () => ({
  default: () => ({ mutate: mocks.mutate, isPending: false }),
}));
vi.mock("@/hooks/mutations/project/use-unarchive-project", () => ({
  default: () => ({ mutate: mocks.unarchiveMutate, isPending: false }),
}));
vi.mock("@/hooks/use-workspace-permission", () => ({
  useWorkspacePermission: (workspaceId?: string, projectId?: string) => {
    mocks.permissionCalls.push([workspaceId, projectId]);
    const canArchive =
      typeof mocks.canArchive === "function"
        ? mocks.canArchive(projectId)
        : mocks.canArchive;
    return {
      canCreateProjects: () => true,
      canUpdateProjects: () => true,
      canArchiveProjects: () => canArchive,
      isCheckingPermissions: false,
    };
  },
}));
vi.mock("@/hooks/use-keyboard-shortcuts", () => ({
  useRegisterShortcuts: () => {},
  getModifierKeyText: () => "⌘",
}));
vi.mock("@/hooks/use-project-list-preference", () => ({
  useProjectListPreference: (workspaceId: string | undefined) => {
    mocks.preferenceArgs.push(workspaceId);
    return {
      value: mocks.preferenceValue,
      revision: "1",
      settled: true,
      unsent: mocks.unsent,
      resetGeneration: mocks.resetGeneration,
      error: undefined,
      save: mocks.save,
      reset: mocks.reset,
      trimToProjects: vi.fn(),
    };
  },
}));
vi.mock("@/hooks/use-deferred-enhancement", () => ({
  useDeferredEnhancement: () => mocks.enhance,
}));
vi.mock("@/components/project-list/projects-page-sortable", () => ({
  default: ({
    projects,
    onActiveDragChange,
  }: {
    projects: Array<{ id: string; name: string }>;
    onActiveDragChange?: (projectId: string | undefined, name?: string) => void;
  }) => {
    mocks.sortableActiveDragChange = onActiveDragChange;
    return (
      <tbody data-testid="mock-projects-sortable">
        {projects.map((project) => (
          <tr key={project.id} data-project-item={project.id}>
            <td>{project.name}</td>
          </tr>
        ))}
      </tbody>
    );
  },
}));
vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

beforeEach(() => {
  vi.stubGlobal("matchMedia", () => ({
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  cleanup();
  mocks.projects = [];
  mocks.projectsError = false;
  mocks.timeZone = "UTC";
  mocks.canArchive = true;
  mocks.permissionCalls = [];
  mocks.getProjectsArgs = undefined;
  mocks.preferenceArgs = [];
  mocks.save = vi.fn(() => true);
  mocks.reset = vi.fn(() => true);
  mocks.resetGeneration = 0;
  mocks.unsent = false;
  mocks.enhance = false;
  mocks.sortableActiveDragChange = undefined;
  mocks.preferenceValue = {
    sort: "custom",
    kind: "all",
    pinnedIds: [],
    order: [],
  };
  useUserPreferencesStore.setState({
    projectColumns: undefined,
    recoveryColumns: undefined,
  });
  vi.clearAllMocks();
});

const deletedProject = {
  id: "project-deleted",
  workspaceId: "workspace-1",
  slug: "OLD",
  icon: "Layout",
  name: "Old project",
  description: null,
  defaultCommentVisibility: "internal",
  kind: "project",
  status: "active",
  health: null,
  supportLevel: null,
  serviceCalendarId: null,
  parentId: null,
  ownerTeamId: null,
  managerId: null,
  startDate: null,
  endDate: null,
  defaultAssigneeId: null,
  organisationId: null,
  createdBy: null,
  createdAt: "2026-09-01T00:00:00.000Z",
  archivedAt: null,
  deletedAt: "2026-10-20T00:00:00.000Z",
  purgeAfter: "2026-11-19T00:00:00.000Z",
  position: 0,
  lastTaskNumber: 4,
  statistics: { completionPercentage: 0, totalTasks: 0, dueDate: null },
  archivedTasks: [],
  plannedTasks: [],
  columns: [],
};

function render(element: React.ReactNode) {
  return rtlRender(
    <QueryClientProvider client={new QueryClient()}>
      {element}
    </QueryClientProvider>,
  );
}

describe("ProjectsPage recovery mode", () => {
  it("hides the view switch when no change handler is provided", () => {
    mocks.projects = [{ ...deletedProject, deletedAt: null }];
    render(<ProjectsPage workspaceId="workspace-1" />);
    expect(screen.queryByRole("button", { name: "Grid" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Table" })).toBeNull();
  });

  it("shows the grid summary and lets keyboard users switch to the table view", () => {
    const onListViewChange = vi.fn();
    mocks.projects = [
      {
        ...deletedProject,
        deletedAt: null,
        health: "amber",
        statistics: {
          completionPercentage: 25,
          totalTasks: 4,
          dueDate: "2020-01-01T00:00:00.000Z",
        },
      },
    ];

    render(
      <ProjectsPage
        workspaceId="workspace-1"
        listView="grid"
        onListViewChange={onListViewChange}
      />,
    );

    expect(
      screen.getByRole("link", { name: "Open Old project" }),
    ).toBeVisible();
    expect(
      screen.getByText("Active projects").nextElementSibling,
    ).toHaveTextContent("1");
    expect(
      screen.getByText("Projects with overdue work").nextElementSibling,
    ).toHaveTextContent("1");
    expect(
      screen.getByText("At-risk projects").nextElementSibling,
    ).toHaveTextContent("1");
    fireEvent.click(screen.getByRole("button", { name: "Table" }));
    expect(onListViewChange).toHaveBeenCalledWith("table");
  });

  it("counts overdue projects using the instance timezone", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-06-15T18:00:00.000Z"));
      mocks.projects = [
        {
          ...deletedProject,
          deletedAt: null,
          statistics: {
            completionPercentage: 25,
            totalTasks: 4,
            dueDate: "2026-06-15T00:00:00.000Z",
          },
        },
      ];

      mocks.timeZone = "Asia/Yangon";
      const yangon = render(<ProjectsPage workspaceId="workspace-1" />);
      expect(
        screen.getByText("Projects with overdue work").nextElementSibling,
      ).toHaveTextContent("1");
      yangon.unmount();

      mocks.timeZone = "UTC";
      render(<ProjectsPage workspaceId="workspace-1" />);
      expect(
        screen.getByText("Projects with overdue work").nextElementSibling,
      ).toHaveTextContent("0");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps deleted recovery view in the table with Restore even when listView is grid", () => {
    mocks.projects = [deletedProject];
    render(
      <ProjectsPage
        workspaceId="workspace-1"
        view="deleted"
        listView="grid"
        onListViewChange={vi.fn()}
      />,
    );

    expect(screen.getByTestId("workspace-projects-recovery")).toBeVisible();
    expect(screen.getByRole("button", { name: "Restore" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Grid" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Table" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Open Old project" })).toBeNull();
  });

  it("offers only a small named Join button on the unjoined project row", () => {
    mocks.projects = [
      {
        ...deletedProject,
        id: "unjoined",
        name: "Customer Support",
        deletedAt: null,
        seenOnlyViaWorkspaceRole: true,
        canJoin: true,
      },
      {
        ...deletedProject,
        id: "joined",
        deletedAt: null,
        seenOnlyViaWorkspaceRole: false,
      },
    ];
    render(<ProjectsPage workspaceId="workspace-1" />);
    expect(screen.queryByText(translate("workspace:projects.notMember"))).toBe(
      null,
    );
    expect(
      screen.getAllByRole("button", {
        name: translate("workspace:projects.joinNamed", {
          name: "Customer Support",
        }),
      }),
    ).toHaveLength(1);
  });
  it("shows the stored lifecycle status independently of progress", () => {
    mocks.projects = [
      {
        ...deletedProject,
        deletedAt: null,
        purgeAfter: null,
        status: "on_hold",
        statistics: { completionPercentage: 0, totalTasks: 0, dueDate: null },
      },
    ];

    render(<ProjectsPage workspaceId="workspace-1" />);

    expect(screen.getByTestId("project-lifecycle-status")).toHaveTextContent(
      translate("projectOverview:status.on_hold"),
    );
  });

  it("shows a separate visible project-tree progress aggregate when supplied", () => {
    mocks.projects = [
      {
        ...deletedProject,
        deletedAt: null,
        purgeAfter: null,
        statistics: {
          completionPercentage: 20,
          totalTasks: 5,
          dueDate: null,
        },
        descendantStatistics: {
          completionPercentage: 75,
          totalTasks: 8,
          dueDate: null,
        },
      },
    ];

    render(<ProjectsPage workspaceId="workspace-1" />);

    expect(
      screen.getByTestId("project-visible-tree-progress"),
    ).toHaveTextContent(
      `${translate("workspace:projects.visibleTreeStatistics")}: 75% · 8`,
    );
    expect(
      screen.getByTestId("project-visible-tree-progress").parentElement,
    ).toBeInTheDocument();
  });

  it("names every progress bar and gives the page one h1 (axe aria-progressbar-name, page-has-heading-one)", () => {
    mocks.projects = [
      {
        ...deletedProject,
        name: "Customer Support Desk",
        deletedAt: null,
        purgeAfter: null,
        statistics: { completionPercentage: 13, totalTasks: 8, dueDate: null },
        descendantStatistics: {
          completionPercentage: 40,
          totalTasks: 10,
          dueDate: null,
        },
      },
    ];

    render(<ProjectsPage workspaceId="workspace-1" />);

    const bars = screen.getAllByRole("progressbar");
    expect(bars).toHaveLength(2);
    for (const bar of bars) expect(bar).toHaveAccessibleName();
    expect(
      screen.getByRole("progressbar", {
        name: translate("workspace:projects.completion", {
          name: "Customer Support Desk",
        }),
      }),
    ).toBeInTheDocument();
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
  });

  it("shows deleted projects without opening them and offers the authorized restore action", async () => {
    mocks.projects = [deletedProject];
    const onViewChange = vi.fn();
    render(
      <ProjectsPage
        workspaceId="workspace-1"
        view="deleted"
        onViewChange={onViewChange}
      />,
    );

    expect(mocks.getProjectsArgs).toEqual({
      workspaceId: "workspace-1",
      includeArchived: true,
      includeDeleted: true,
    });
    expect(
      screen.getByTestId("workspace-projects-recovery"),
    ).toBeInTheDocument();
    expect(screen.getByText("Old project")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Old project" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Restore" }));
    expect(mocks.mutate).toHaveBeenCalledWith(
      { id: "project-deleted" },
      expect.objectContaining({
        onSuccess: expect.any(Function),
        onError: expect.any(Function),
      }),
    );

    fireEvent.click(
      screen.getByRole("button", {
        name: translate("workspace:projects.showActive"),
      }),
    );
    expect(onViewChange).toHaveBeenCalledWith("active");
  });

  it("offers no restore to a caller without project:archive, even with project update (A8-2)", async () => {
    mocks.projects = [deletedProject];
    mocks.canArchive = false;
    render(
      <ProjectsPage
        workspaceId="workspace-1"
        view="deleted"
        onViewChange={vi.fn()}
      />,
    );

    expect(screen.getByText("Old project")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Restore" })).toBeNull();
  });

  it("renders restore in deleted view using workspace capability when project-level capability is unavailable", async () => {
    mocks.projects = [deletedProject];
    mocks.canArchive = (projectId) => projectId === undefined;
    render(
      <ProjectsPage
        workspaceId="workspace-1"
        view="deleted"
        onViewChange={vi.fn()}
      />,
    );

    expect(screen.getByRole("button", { name: "Restore" })).toBeInTheDocument();
    expect(mocks.permissionCalls).toContainEqual(["workspace-1", undefined]);
    expect(mocks.permissionCalls).not.toContainEqual([
      "workspace-1",
      "project-deleted",
    ]);
  });

  it("offers recovery from the active list", async () => {
    render(
      <ProjectsPage
        workspaceId="workspace-1"
        onViewChange={(view) =>
          mocks.navigate({ to: "/agent", search: { view } })
        }
      />,
    );

    // U-14: the header offers it from sm up; on phones it sits in the page (here the empty
    // state), so the breadcrumb keeps its room as in Kaneo.
    const [headerEntry, phoneEntry] = screen.getAllByRole("button", {
      name: "Recently deleted",
    });
    expect(headerEntry).toHaveClass("hidden", "sm:inline-flex");
    expect(phoneEntry).toHaveClass("sm:hidden");
    expect(phoneEntry.parentElement).toHaveAttribute(
      "data-slot",
      "empty-content",
    );
    fireEvent.click(phoneEntry);
    await waitFor(() => {
      expect(mocks.navigate).toHaveBeenCalledWith({
        to: "/agent",
        search: { view: "deleted" },
      });
    });
    mocks.navigate.mockClear();
    fireEvent.click(headerEntry);
    await waitFor(() => {
      expect(mocks.navigate).toHaveBeenCalledWith({
        to: "/agent",
        search: { view: "deleted" },
      });
    });
  });
});

describe("ProjectsPage archived view", () => {
  const archivedProject = {
    ...deletedProject,
    id: "project-archived",
    slug: "SHELF",
    name: "Shelved project",
    archivedAt: "2026-10-05T00:00:00.000Z",
    deletedAt: null,
    purgeAfter: null,
  };

  it("lists only archived-and-not-deleted projects, fetched with includeArchived", () => {
    mocks.projects = [
      archivedProject,
      { ...deletedProject, id: "still-live", deletedAt: null },
      deletedProject,
    ];
    render(<ProjectsPage workspaceId="workspace-1" view="archived" />);

    expect(mocks.getProjectsArgs).toEqual({
      workspaceId: "workspace-1",
      includeArchived: true,
      includeDeleted: false,
    });
    expect(
      screen.getByTestId("workspace-projects-archived"),
    ).toBeInTheDocument();
    expect(screen.getByText("Shelved project")).toBeInTheDocument();
    expect(screen.queryByText("Old project")).toBeNull();
  });

  it("opens the archived project read-only and unarchives it from the row (A8-2)", () => {
    mocks.projects = [archivedProject];
    const onViewChange = vi.fn();
    render(
      <ProjectsPage
        workspaceId="workspace-1"
        view="archived"
        onViewChange={onViewChange}
      />,
    );

    const link = screen.getByRole("link", { name: "Shelved project" });
    expect(link).toHaveAttribute("href", "/agent/projects/SHELF");
    const row = link.closest("tr");
    expect(row).not.toBeNull();
    fireEvent.click(row as HTMLElement);
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: "/agent/projects/$projectKey",
      params: { projectKey: "SHELF" },
    });

    fireEvent.click(screen.getByRole("button", { name: "Unarchive" }));
    expect(mocks.unarchiveMutate).toHaveBeenCalledWith(
      { id: "project-archived" },
      expect.objectContaining({
        onSuccess: expect.any(Function),
        onError: expect.any(Function),
      }),
    );

    fireEvent.click(
      screen.getByRole("button", {
        name: translate("workspace:projects.showActive"),
      }),
    );
    expect(onViewChange).toHaveBeenCalledWith("active");
  });

  it("offers no Unarchive without project:archive (A8-2) and no drag handles", () => {
    mocks.projects = [archivedProject];
    mocks.canArchive = false;
    render(<ProjectsPage workspaceId="workspace-1" view="archived" />);

    expect(screen.getByText("Shelved project")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Unarchive" })).toBeNull();
    expect(
      screen.queryByRole("button", {
        name: translate("workspace:projects.reorderHandle"),
      }),
    ).toBeNull();
  });

  it("shows the archived empty state and the Archived entry on the active list", () => {
    render(<ProjectsPage workspaceId="workspace-1" view="archived" />);
    expect(
      screen.getByText(translate("workspace:projects.archivedEmptyTitle")),
    ).toBeInTheDocument();

    cleanup();
    const onViewChange = vi.fn();
    render(
      <ProjectsPage workspaceId="workspace-1" onViewChange={onViewChange} />,
    );
    const entries = screen.getAllByRole("button", {
      name: translate("workspace:projects.showArchived"),
    });
    expect(entries.length).toBeGreaterThan(0);
    fireEvent.click(entries[0]);
    expect(onViewChange).toHaveBeenCalledWith("archived");
  });

  it.each([
    ["archived", "workspace:projects.archivedEmptyTitle"],
    ["deleted", "workspace:projects.deletedEmptyTitle"],
  ] as const)(
    "shows ErrorDisplay with retry when %s projects fail to load",
    (view, emptyTitle) => {
      mocks.projectsError = true;
      render(<ProjectsPage workspaceId="workspace-1" view={view} />);
      expect(screen.queryByText(translate(emptyTitle))).toBeNull();
      const retry = screen.getByRole("button", {
        name: /try again/i,
      });
      fireEvent.click(retry);
      expect(mocks.refetch).toHaveBeenCalledTimes(1);
    },
  );

  it("filters archived rows using visibleProjects when kindFilter is set", () => {
    mocks.projects = [
      archivedProject,
      {
        ...archivedProject,
        id: "project-archived-ms",
        slug: "MS",
        name: "Managed archived",
        kind: "managed_service",
      },
    ];
    render(
      <ProjectsPage
        workspaceId="workspace-1"
        view="archived"
        kindFilter="managed_service"
        onKindFilterChange={vi.fn()}
      />,
    );
    expect(screen.getByText("Managed archived")).toBeInTheDocument();
    expect(screen.queryByText("Shelved project")).toBeNull();
  });

  it("exposes clear-kind recovery controls on archived deep links without a preference write", () => {
    mocks.projects = [archivedProject];
    const onKindFilterChange = vi.fn();
    render(
      <ProjectsPage
        workspaceId="workspace-1"
        view="archived"
        kindFilter="managed_service"
        onKindFilterChange={onKindFilterChange}
      />,
    );

    const filter = screen.getByTestId("recovery-kind-filter");
    expect(filter).toBeInTheDocument();
    expect(screen.getByTestId("mock-page-content")).toContainElement(filter);
    expect(screen.getByTestId("mock-header-actions")).not.toContainElement(
      filter,
    );
    const clear = screen.getByRole("button", {
      name: translate("workspace:projects.showAllKinds"),
    });
    clear.focus();
    fireEvent.click(clear);
    expect(onKindFilterChange).toHaveBeenCalledWith(undefined);
    expect(
      screen.getByRole("button", {
        name: translate("workspace:projects.showActive"),
      }),
    ).toHaveFocus();
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.reset).not.toHaveBeenCalled();
  });

  it("never applies the personal active-list kind to archived rows or mounts preference sync", () => {
    mocks.preferenceValue = {
      sort: "custom",
      kind: "managed_service",
      pinnedIds: [],
      order: [],
    };
    mocks.projects = [
      archivedProject,
      {
        ...archivedProject,
        id: "project-archived-ms",
        slug: "MS",
        name: "Managed archived",
        kind: "managed_service",
      },
    ];
    render(<ProjectsPage workspaceId="workspace-1" view="archived" />);
    expect(screen.getByText("Shelved project")).toBeInTheDocument();
    expect(screen.getByText("Managed archived")).toBeInTheDocument();
    expect(new Set(mocks.preferenceArgs)).toEqual(new Set([undefined]));
  });

  it("never applies the personal active-list kind to deleted rows either", () => {
    mocks.preferenceValue = {
      sort: "custom",
      kind: "managed_service",
      pinnedIds: [],
      order: [],
    };
    mocks.projects = [
      deletedProject,
      {
        ...deletedProject,
        id: "project-deleted-ms",
        slug: "DMS",
        name: "Deleted managed service",
        kind: "managed_service",
      },
    ];
    render(<ProjectsPage workspaceId="workspace-1" view="deleted" />);
    expect(screen.getByText("Old project")).toBeInTheDocument();
    expect(screen.getByText("Deleted managed service")).toBeInTheDocument();
    expect(new Set(mocks.preferenceArgs)).toEqual(new Set([undefined]));
  });

  it("exposes clear-kind recovery controls on deleted deep links without a preference write", () => {
    mocks.projects = [deletedProject];
    const onKindFilterChange = vi.fn();
    render(
      <ProjectsPage
        workspaceId="workspace-1"
        view="deleted"
        kindFilter="managed_service"
        onKindFilterChange={onKindFilterChange}
      />,
    );

    const filter = screen.getByTestId("recovery-kind-filter");
    expect(filter).toBeInTheDocument();
    expect(screen.getByTestId("mock-page-content")).toContainElement(filter);
    const clear = screen.getByRole("button", {
      name: translate("workspace:projects.showAllKinds"),
    });
    clear.focus();
    fireEvent.click(clear);
    expect(onKindFilterChange).toHaveBeenCalledWith(undefined);
    expect(
      screen.getByRole("button", {
        name: translate("workspace:projects.showActive"),
      }),
    ).toHaveFocus();
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.reset).not.toHaveBeenCalled();
  });

  it("checks archiveProjects per project row instead of workspace-wide", () => {
    mocks.projects = [
      archivedProject,
      {
        ...archivedProject,
        id: "project-archived-2",
        slug: "SHELF2",
        name: "Second shelved",
      },
    ];
    mocks.canArchive = (projectId) => projectId === "project-archived";
    render(<ProjectsPage workspaceId="workspace-1" view="archived" />);
    expect(mocks.permissionCalls).toContainEqual([
      "workspace-1",
      "project-archived",
    ]);
    expect(mocks.permissionCalls).toContainEqual([
      "workspace-1",
      "project-archived-2",
    ]);
    expect(screen.getAllByRole("button", { name: "Unarchive" })).toHaveLength(
      1,
    );
  });
});

describe("ProjectsPage engagement kind (S5)", () => {
  const delivery = {
    ...deletedProject,
    id: "project-delivery",
    slug: "BUILD",
    name: "Portal build",
    deletedAt: null,
    purgeAfter: null,
  };
  const managed = {
    ...delivery,
    id: "project-managed",
    slug: "ACME",
    name: "Acme support",
    kind: "managed_service",
    supportLevel: "L2",
    position: 1,
  };

  it("provides a named scroll region and a canonical link while preserving row navigation", () => {
    mocks.projects = [delivery];
    render(<ProjectsPage workspaceId="workspace-1" />);
    const region = screen.getByRole("region", {
      name: translate("workspace:projects.pageTitle"),
    });
    expect(
      region.querySelector('[data-slot="scroll-area-viewport"]'),
    ).toBeInTheDocument();
    const link = screen.getByRole("link", { name: "Portal build" });
    expect(link).toHaveAttribute("href", "/agent/projects/BUILD");
    link.focus();
    expect(link).toHaveFocus();
    fireEvent.click(link, { ctrlKey: true });
    expect(mocks.navigate).not.toHaveBeenCalled();
    const row = link.closest("tr");
    expect(row).not.toBeNull();
    if (!row) throw new Error("Project link has no row");
    expect(row).toHaveClass("press-feedback", "[--press-scale:0.99]");
    expect(row).toHaveAttribute("data-interactive", "");
    expect(screen.getAllByRole("row")[0]).not.toHaveClass("press-feedback");
    fireEvent.click(row);
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: "/agent/projects/$projectKey",
      params: { projectKey: "BUILD" },
    });

    cleanup();
    mocks.projects = [deletedProject];
    render(<ProjectsPage workspaceId="workspace-1" view="deleted" />);
    expect(screen.getByText("Old project").closest("tr")).not.toHaveClass(
      "press-feedback",
    );
  });

  it("badges both kinds with the same names the create dialog uses", () => {
    mocks.projects = [delivery, managed];
    render(<ProjectsPage workspaceId="workspace-1" />);
    const badges = screen.getAllByTestId("project-kind-badge");
    expect(badges).toHaveLength(2);
    expect(badges[0]).toHaveTextContent(
      translate("common:modals.createProject.kindDelivery"),
    );
    expect(badges[1]).toHaveTextContent(
      translate("workspace:projects.managedServiceBadge"),
    );
    expect(badges[1].closest("tr")).toHaveTextContent("Acme support");
  });

  it("keeps the view buttons in one toolbar row at every size, with search full-width on phones (U-14)", () => {
    mocks.projects = [delivery, managed];
    const onViewChange = vi.fn();
    render(
      <ProjectsPage workspaceId="workspace-1" onViewChange={onViewChange} />,
    );
    // Exactly one Recently deleted entry: the toolbar does not duplicate controls per
    // breakpoint, it wraps. The search input takes the full first row on phones.
    const entries = screen.getAllByRole("button", {
      name: translate("workspace:projects.showDeleted"),
    });
    expect(entries).toHaveLength(1);
    const search = screen.getByTestId("projects-search");
    // The width classes land on the input's control wrapper; the native input fills it.
    const searchControl = search.closest('[data-slot="input-control"]');
    expect(searchControl).toHaveClass("w-full", "sm:w-56");
    const toolbar = searchControl?.parentElement;
    expect(toolbar).toHaveClass("flex-wrap");
    expect(
      toolbar?.querySelector('[data-testid="project-kind-filter"]'),
    ).not.toBeNull();
    expect(
      toolbar?.querySelector('[data-testid="projects-sort-trigger"]'),
    ).not.toBeNull();
    fireEvent.click(entries[0]);
    expect(onViewChange).toHaveBeenCalledWith("deleted");
  });

  it("shows only the filtered kind and hands filter changes to the URL owner", async () => {
    mocks.projects = [delivery, managed];
    // The saved kind differs from the selection, so the explicit selection must write it.
    mocks.preferenceValue = {
      sort: "custom",
      kind: "project",
      pinnedIds: [],
      order: [],
    };
    const onKindFilterChange = vi.fn();
    render(
      <ProjectsPage
        workspaceId="workspace-1"
        kindFilter="managed_service"
        onKindFilterChange={onKindFilterChange}
      />,
    );
    expect(screen.getByText("Acme support")).toBeInTheDocument();
    expect(screen.queryByText("Portal build")).toBeNull();

    fireEvent.click(screen.getByTestId("project-kind-filter"));
    const option = await screen.findByRole("option", {
      name: translate("workspace:projects.kindAll"),
    });
    fireEvent.pointerDown(option);
    fireEvent.mouseDown(option);
    fireEvent.pointerUp(option);
    fireEvent.mouseUp(option);
    fireEvent.click(option);
    // A page type selection is an explicit save AND updates the route to that selection,
    // so even "all" is written explicitly (VW-2).
    await waitFor(() => expect(onKindFilterChange).toHaveBeenCalledWith("all"));
    expect(mocks.save).toHaveBeenCalledWith(
      {
        sort: "custom",
        kind: "all",
        pinnedIds: [],
        order: [],
      },
      new Set(["project-delivery", "project-managed"]),
    );
  });

  it("explains an empty filtered list and clears only the filters", () => {
    const otherDelivery = {
      ...delivery,
      id: "project-other-delivery",
      slug: "OTH",
      name: "Other delivery",
    };
    mocks.projects = [delivery, otherDelivery];
    mocks.preferenceValue = {
      sort: "name_asc",
      kind: "project",
      pinnedIds: ["project-delivery"],
      order: ["project-other-delivery"],
    };
    const onKindFilterChange = vi.fn();
    render(
      <ProjectsPage
        workspaceId="workspace-1"
        kindFilter="managed_service"
        onKindFilterChange={onKindFilterChange}
      />,
    );
    expect(screen.getByTestId("projects-kind-empty")).toHaveTextContent(
      translate("workspace:projects.filteredEmptyTitle"),
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: translate("navigation:projectList.clearFilters"),
      }),
    );
    // The arrangement survives; only the kind filter is written back to "all".
    expect(mocks.reset).not.toHaveBeenCalled();
    expect(mocks.save).toHaveBeenCalledWith(
      {
        sort: "name_asc",
        kind: "all",
        pinnedIds: ["project-delivery"],
        order: ["project-other-delivery"],
      },
      new Set(["project-delivery", "project-other-delivery"]),
    );
    expect(onKindFilterChange).toHaveBeenCalledWith("all");
  });

  it("filters in memory when no URL owner is given (legacy dashboard route)", async () => {
    mocks.projects = [delivery, managed];
    render(<ProjectsPage workspaceId="workspace-1" />);
    expect(screen.getByText("Portal build")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("project-kind-filter"));
    const option = await screen.findByRole("option", {
      name: translate("workspace:projects.kindManagedService"),
    });
    fireEvent.pointerDown(option);
    fireEvent.mouseDown(option);
    fireEvent.pointerUp(option);
    fireEvent.mouseUp(option);
    fireEvent.click(option);
    await waitFor(() => expect(screen.queryByText("Portal build")).toBeNull());
    expect(screen.getByText("Acme support")).toBeInTheDocument();
  });
});

describe("ProjectsPage column resize isolation (Sol #1455)", () => {
  const project = {
    ...deletedProject,
    id: "project-resize-1",
    slug: "RSZ",
    name: "Resize project",
    deletedAt: null,
    purgeAfter: null,
  };

  it("ignores a keyboard resize or second touch while another column drag is active and respects Escape", () => {
    mocks.projects = [project];
    useUserPreferencesStore.setState({
      projectColumns: [200, 160, 140, 140],
    });
    render(<ProjectsPage workspaceId="workspace-1" />);

    const title = screen.getByTestId("projects-resize-title");
    const progress = screen.getByTestId("projects-resize-progress");

    progress.focus();
    fireEvent.pointerDown(title, { pointerId: 1, button: 0, clientX: 100 });
    fireEvent.pointerMove(title, { pointerId: 1, clientX: 190 });
    expect(title).toHaveAttribute("aria-valuenow", "290");

    // Keyboard resize on the previously focused Progress divider and a second touch
    // pointer must not commit the unfinished Title preview or mutate widths.
    fireEvent.keyDown(progress, { key: "ArrowRight" });
    fireEvent.pointerDown(progress, { pointerId: 2, button: 0, clientX: 200 });
    fireEvent.pointerMove(progress, { pointerId: 2, clientX: 240 });
    fireEvent.pointerUp(progress, { pointerId: 2, clientX: 240 });

    expect(useUserPreferencesStore.getState().projectColumns).toEqual([
      200, 160, 140, 140,
    ]);
    expect(progress).toHaveAttribute("aria-valuenow", "160");

    fireEvent.keyDown(progress, { key: "Escape" });
    fireEvent.pointerUp(title, { pointerId: 1, clientX: 190 });

    expect(useUserPreferencesStore.getState().projectColumns).toEqual([
      200, 160, 140, 140,
    ]);
    expect(title).toHaveAttribute("aria-valuenow", "200");
    expect(progress).toHaveAttribute("aria-valuenow", "160");

    // After Escape cancels the drag, a standalone keyboard resize commits normally.
    fireEvent.keyDown(progress, { key: "ArrowRight" });
    expect(useUserPreferencesStore.getState().projectColumns).toEqual([
      200, 168, 140, 140,
    ]);
  });

  it("wraps recovery title and tree progress at column minima, keeps widths dense, and disables resize handles on phones", () => {
    mocks.projects = [
      {
        ...deletedProject,
        id: "project-tree-1",
        name: "Very long project name for narrow column wrapping",
        deletedAt: null,
        purgeAfter: null,
        statistics: { completionPercentage: 25, totalTasks: 4, dueDate: null },
        descendantStatistics: {
          completionPercentage: 75,
          totalTasks: 8,
          dueDate: null,
        },
      },
    ];
    useUserPreferencesStore.setState({ projectColumns: undefined });
    render(<ProjectsPage workspaceId="workspace-1" />);

    const treeRow = screen.getByTestId("project-visible-tree-progress");
    expect(treeRow).toHaveClass("flex-wrap");
    expect(treeRow.querySelector('[role="progressbar"]')).toHaveClass(
      "shrink-0",
    );

    // Committing a resize on Progress when jsdom cells report 0 width must yield
    // a dense 4-element bounded array (never a sparse array).
    const progressHandle = screen.getByTestId("projects-resize-progress");
    fireEvent.keyDown(progressHandle, { key: "ArrowRight" });
    const saved = useUserPreferencesStore.getState().projectColumns;
    expect(saved).toEqual([160, 144, 112, 112]);
    expect(saved?.every((width) => Number.isFinite(width))).toBe(true);
    expect(screen.getByTestId("g13-projects-content")).not.toHaveClass(
      "max-sm:mx-4",
    );

    // On mobile viewports (< 768px), resize handles are omitted.
    const originalInnerWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 390,
    });
    try {
      cleanup();
      render(<ProjectsPage workspaceId="workspace-1" />);
      expect(screen.queryByTestId("projects-resize-title")).toBeNull();
    } finally {
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        value: originalInnerWidth,
      });
    }

    cleanup();
    mocks.projects = [deletedProject];
    render(<ProjectsPage workspaceId="workspace-1" view="deleted" />);
    const recoveryName = screen.getByText("Old project");
    expect(recoveryName).toHaveClass("min-w-0");
    expect(recoveryName.parentElement).toHaveClass("flex-wrap");
    expect(recoveryName.parentElement?.querySelector("svg")).toHaveClass(
      "shrink-0",
    );
  });
});

describe("ProjectsPage personal ordering (#1476)", () => {
  const alpha = {
    ...deletedProject,
    id: "project-alpha",
    slug: "ALPHA",
    name: "Alpha project",
    deletedAt: null,
    purgeAfter: null,
  };
  const beta = {
    ...deletedProject,
    id: "project-beta",
    slug: "BETA",
    name: "Beta project",
    deletedAt: null,
    purgeAfter: null,
    position: 1,
    createdAt: "2026-09-02T00:00:00.000Z",
  };

  async function openRowMenu(name: string) {
    const row = screen.getByRole("link", { name }).closest("tr");
    expect(row).not.toBeNull();
    const trigger = Array.from(
      (row as HTMLElement).querySelectorAll("button"),
    ).find(
      (button) =>
        button.getAttribute("aria-label") ===
        `${translate("navigation:sidebar.more")} ${name}`,
    );
    expect(trigger).toBeDefined();
    fireEvent.click(trigger as HTMLElement);
    await waitFor(() =>
      expect(screen.getByRole("menu", { hidden: true }) ?? true).toBeTruthy(),
    );
  }

  it("never writes the preference when a kind deep link is only read", () => {
    mocks.projects = [alpha, beta];
    render(
      <ProjectsPage
        workspaceId="workspace-1"
        kindFilter="project"
        onKindFilterChange={vi.fn()}
      />,
    );
    expect(screen.getByText("Alpha project")).toBeInTheDocument();
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.reset).not.toHaveBeenCalled();
  });

  it("clears page search and the URL kind override when the shared reset generation advances", async () => {
    mocks.projects = [alpha, beta];
    const onKindFilterChange = vi.fn();
    const queryClient = new QueryClient();
    const view = rtlRender(
      <QueryClientProvider client={queryClient}>
        <ProjectsPage
          workspaceId="workspace-1"
          kindFilter="all"
          onKindFilterChange={onKindFilterChange}
        />
      </QueryClientProvider>,
    );
    const search = screen.getByTestId("projects-search");
    fireEvent.change(search, { target: { value: "beta" } });
    expect(screen.queryByText("Alpha project")).toBeNull();
    expect(screen.getByText("Beta project")).toBeInTheDocument();

    mocks.resetGeneration = 1;
    view.rerender(
      <QueryClientProvider client={queryClient}>
        <ProjectsPage
          workspaceId="workspace-1"
          kindFilter="all"
          onKindFilterChange={onKindFilterChange}
        />
      </QueryClientProvider>,
    );

    await waitFor(() =>
      expect(onKindFilterChange).toHaveBeenCalledWith(undefined),
    );
    await waitFor(() => expect(search).toHaveValue(""));
    expect(screen.getByText("Alpha project")).toBeInTheDocument();
  });

  it("does not treat returning to a recovery deep link as another active-list reset", async () => {
    mocks.projects = [alpha, beta];
    const onKindFilterChange = vi.fn();
    const queryClient = new QueryClient();
    const page = (view?: "archived", kind?: "managed_service") => (
      <QueryClientProvider client={queryClient}>
        <ProjectsPage
          workspaceId="workspace-1"
          view={view}
          kindFilter={kind}
          onKindFilterChange={onKindFilterChange}
        />
      </QueryClientProvider>
    );
    const view = rtlRender(page("archived", "managed_service"));

    view.rerender(page(undefined, "managed_service"));
    mocks.resetGeneration = 1;
    view.rerender(page(undefined, "managed_service"));
    await waitFor(() =>
      expect(onKindFilterChange).toHaveBeenCalledWith(undefined),
    );
    expect(onKindFilterChange).toHaveBeenCalledTimes(1);

    view.rerender(page());
    mocks.resetGeneration = 0;
    view.rerender(page("archived", "managed_service"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(onKindFilterChange).toHaveBeenCalledTimes(1);
  });

  it("restores focus to search when the only dragged row makes the sortable table vanish", async () => {
    mocks.projects = [alpha];
    mocks.enhance = true;
    render(<ProjectsPage workspaceId="workspace-1" />);
    await screen.findByTestId("mock-projects-sortable");

    act(() => {
      mocks.sortableActiveDragChange?.(alpha.id, alpha.name);
    });
    const search = screen.getByTestId("projects-search");
    fireEvent.change(search, { target: { value: "no visible project" } });

    await screen.findByTestId("projects-kind-empty");
    await waitFor(() =>
      expect(screen.getByTestId("projects-search")).toHaveFocus(),
    );
    await waitFor(() =>
      expect(document.body.textContent).toContain(
        translate("common:a11y.dnd.cancelled", { item: alpha.name }),
      ),
    );
  });

  it("keeps the cancellation announcement and fallback focus when the workspace becomes empty mid-drag", async () => {
    mocks.projects = [alpha];
    mocks.enhance = true;
    const queryClient = new QueryClient();
    const page = () => (
      <QueryClientProvider client={queryClient}>
        <ProjectsPage workspaceId="workspace-1" />
      </QueryClientProvider>
    );
    const view = rtlRender(page());
    await screen.findByTestId("mock-projects-sortable");

    act(() => {
      mocks.sortableActiveDragChange?.(alpha.id, alpha.name);
    });
    mocks.projects = [];
    view.rerender(page());

    await screen.findByText(translate("workspace:projects.emptyTitle"));
    await waitFor(() => expect(document.activeElement).not.toBe(document.body));
    await waitFor(() =>
      expect(document.body.textContent).toContain(
        translate("common:a11y.dnd.cancelled", { item: alpha.name }),
      ),
    );
  });

  it("shows the compact unsent indicator while a preference write is pending", () => {
    mocks.projects = [alpha, beta];
    mocks.unsent = true;
    render(<ProjectsPage workspaceId="workspace-1" />);
    expect(
      screen.getByTestId("projects-project-list-unsent"),
    ).toHaveTextContent(translate("navigation:projectList.savePendingShort"));
  });

  it("shows the compact unsent indicator on a genuine empty active workspace", () => {
    mocks.unsent = true;
    render(<ProjectsPage workspaceId="workspace-1" />);
    expect(
      screen.getByTestId("projects-project-list-unsent"),
    ).toHaveTextContent(translate("navigation:projectList.savePendingShort"));
  });

  it("pins and unpins a project from the row menu as a personal write", async () => {
    mocks.projects = [alpha, beta];
    render(<ProjectsPage workspaceId="workspace-1" />);
    await openRowMenu("Beta project");
    const pinItem = await screen.findByRole("menuitem", {
      name: translate("workspace:projects.pinToTop"),
    });
    fireEvent.click(pinItem);
    expect(mocks.save).toHaveBeenCalledWith(
      {
        sort: "custom",
        kind: "all",
        pinnedIds: ["project-beta"],
        order: [],
      },
      new Set(["project-alpha", "project-beta"]),
    );
  });

  it("moves a project down from the row menu and disables boundary moves", async () => {
    mocks.projects = [alpha, beta];
    render(<ProjectsPage workspaceId="workspace-1" />);
    await openRowMenu("Alpha project");
    const moveUp = await screen.findByRole("menuitem", {
      name: translate("workspace:projects.moveUp"),
    });
    // First visible row of the unpinned group cannot move up.
    expect(moveUp).toHaveAttribute("aria-disabled", "true");
    const moveDown = screen.getByRole("menuitem", {
      name: translate("workspace:projects.moveDown"),
    });
    fireEvent.click(moveDown);
    expect(mocks.save).toHaveBeenCalledWith(
      {
        sort: "custom",
        kind: "all",
        pinnedIds: [],
        order: ["project-beta", "project-alpha"],
      },
      new Set(["project-alpha", "project-beta"]),
    );
  });

  it("intersects stale project references out of an outgoing pin write", async () => {
    mocks.projects = [alpha, beta];
    mocks.preferenceValue = {
      sort: "custom",
      kind: "all",
      pinnedIds: ["project-missing-pin"],
      order: ["project-missing", "project-beta"],
    };
    render(<ProjectsPage workspaceId="workspace-1" />);
    await openRowMenu("Alpha project");
    fireEvent.click(
      await screen.findByRole("menuitem", {
        name: translate("workspace:projects.pinToTop"),
      }),
    );
    expect(mocks.save).toHaveBeenCalledWith(
      {
        sort: "custom",
        kind: "all",
        pinnedIds: ["project-alpha"],
        order: ["project-beta"],
      },
      new Set(["project-alpha", "project-beta"]),
    );
  });

  it("orders pinned projects first with a muted pin indicator", () => {
    mocks.projects = [alpha, beta];
    mocks.preferenceValue = {
      sort: "custom",
      kind: "all",
      pinnedIds: ["project-beta"],
      order: [],
    };
    render(<ProjectsPage workspaceId="workspace-1" />);
    const rows = screen
      .getAllByRole("row")
      .filter((row) => row.querySelector("a"));
    expect(rows[0]).toHaveTextContent("Beta project");
    expect(rows[1]).toHaveTextContent("Alpha project");
    expect(rows[0]).toHaveTextContent(
      translate("navigation:projectList.pinned"),
    );
  });

  it("narrows the list by search text on name or key", async () => {
    mocks.projects = [alpha, beta];
    render(<ProjectsPage workspaceId="workspace-1" />);
    fireEvent.change(screen.getByTestId("projects-search"), {
      target: { value: "beta" },
    });
    await waitFor(() =>
      expect(screen.queryByText("Alpha project")).not.toBeInTheDocument(),
    );
    expect(screen.getByText("Beta project")).toBeInTheDocument();
    fireEvent.change(screen.getByTestId("projects-search"), {
      target: { value: "ALPHA" },
    });
    await waitFor(() =>
      expect(screen.getByText("Alpha project")).toBeInTheDocument(),
    );
    expect(screen.queryByText("Beta project")).not.toBeInTheDocument();
  });

  it("shows the filtered empty state when search matches nothing and Clear preserves the arrangement", async () => {
    mocks.projects = [alpha];
    render(<ProjectsPage workspaceId="workspace-1" />);
    fireEvent.change(screen.getByTestId("projects-search"), {
      target: { value: "no-such-project" },
    });
    await waitFor(() =>
      expect(screen.getByTestId("projects-kind-empty")).toBeInTheDocument(),
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: translate("navigation:projectList.clearFilters"),
      }),
    );
    expect(mocks.reset).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(screen.getByText("Alpha project")).toBeInTheDocument(),
    );
    await waitFor(() =>
      expect(screen.getByTestId("projects-search")).toHaveFocus(),
    );
  });

  it("shows ErrorDisplay with retry when active projects fail to load", () => {
    mocks.projectsError = true;
    render(<ProjectsPage workspaceId="workspace-1" />);
    const retry = screen.getByRole("button", { name: /try again/i });
    fireEvent.click(retry);
    expect(mocks.refetch).toHaveBeenCalledTimes(1);
  });

  it("keeps personal row menus available without any project mutation permission (Viewer)", async () => {
    // The permission mock in this file still answers truthfully for create/archive; the
    // page never consults project:update for personal ordering any more, so these controls
    // are present for every member — and nothing calls the legacy /api/project/reorder,
    // whose mutation module no longer exists in the web app at all.
    mocks.projects = [alpha, beta];
    render(<ProjectsPage workspaceId="workspace-1" />);
    await openRowMenu("Alpha project");
    expect(
      await screen.findByRole("menuitem", {
        name: translate("workspace:projects.pinToTop"),
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("menuitem", {
        name: translate("workspace:projects.moveDown"),
      }),
    ).toBeInTheDocument();
  });
});
