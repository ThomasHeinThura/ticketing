import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { translate } from "@/test/en-translation";
import { NavProjects } from "./nav-projects";

const mocks = vi.hoisted(() => ({
  enhance: false,
  dndContext: vi.fn(),
  sortable: vi.fn(),
  navigate: vi.fn(),
  save: vi.fn(() => true),
  reset: vi.fn(() => true),
  resetGeneration: 0,
  unsent: false,
  preferenceValue: {
    sort: "custom",
    kind: "all",
    pinnedIds: [],
    order: [],
  } as import("@/components/project-list/project-list-order").ProjectListPreferenceValue,
  params: { workspaceId: "workspace-1", projectId: "project-1" } as Record<
    string,
    string
  >,
  workItemKey: undefined as string | undefined,
  details: {} as Record<string, { projectId: string }>,
  projects: [
    {
      id: "project-1",
      slug: "VIS",
      name: "Visible Project",
      workspaceId: "workspace-1",
      kind: "project",
      createdAt: "2026-09-01T00:00:00.000Z",
    },
    {
      id: "project-2",
      slug: "OPS-EU",
      name: "Operations EU",
      workspaceId: "workspace-1",
      kind: "project",
      createdAt: "2026-09-02T00:00:00.000Z",
    },
  ] as Array<Record<string, unknown>>,
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  mocks.enhance = false;
  mocks.save = vi.fn(() => true);
  mocks.reset = vi.fn(() => true);
  mocks.resetGeneration = 0;
  mocks.unsent = false;
  mocks.preferenceValue = {
    sort: "custom",
    kind: "all",
    pinnedIds: [],
    order: [],
  };
  mocks.params = { workspaceId: "workspace-1", projectId: "project-1" };
  mocks.workItemKey = undefined;
  mocks.details = {};
  mocks.projects = [
    {
      id: "project-1",
      slug: "VIS",
      name: "Visible Project",
      workspaceId: "workspace-1",
      kind: "project",
      createdAt: "2026-09-01T00:00:00.000Z",
    },
    {
      id: "project-2",
      slug: "OPS-EU",
      name: "Operations EU",
      workspaceId: "workspace-1",
      kind: "project",
      createdAt: "2026-09-02T00:00:00.000Z",
    },
  ];
});

vi.mock("@dnd-kit/core", () => {
  const passthrough = ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  );
  return {
    closestCenter: vi.fn(),
    DndContext: ({ children }: { children: React.ReactNode }) => {
      mocks.dndContext();
      return <div data-testid="project-dnd-context">{children}</div>;
    },
    DragOverlay: passthrough,
    KeyboardSensor: class KeyboardSensor {},
    MouseSensor: class MouseSensor {},
    TouchSensor: class TouchSensor {},
    useSensor: vi.fn(() => ({})),
    useSensors: vi.fn((...sensors: unknown[]) => sensors),
  };
});

vi.mock("@dnd-kit/modifiers", () => ({
  restrictToFirstScrollableAncestor: vi.fn(),
  restrictToVerticalAxis: vi.fn(),
}));

vi.mock("@dnd-kit/sortable", () => ({
  arrayMove: vi.fn(),
  SortableContext: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="project-sortable-context">{children}</div>
  ),
  sortableKeyboardCoordinates: vi.fn(),
  useSortable: () => {
    mocks.sortable();
    return {
      attributes: {},
      listeners: {},
      setNodeRef: vi.fn(),
      setActivatorNodeRef: vi.fn(),
      transform: null,
      transition: undefined,
      isDragging: false,
    };
  },
  verticalListSortingStrategy: vi.fn(),
}));

vi.mock("@dnd-kit/utilities", () => ({
  CSS: { Transform: { toString: vi.fn(() => undefined) } },
}));

vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
  // Only the work-item detail cache is read here; it is never fetched by the sidebar.
  useQuery: ({ queryKey }: { queryKey: readonly unknown[] }) => ({
    data: mocks.details[String(queryKey[2])],
  }),
}));

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => mocks.navigate,
  useParams: () => mocks.params,
  useMatch: ({ from }: { from: string }) =>
    from === "/_layout/_authenticated/agent/work-items/$key" &&
    mocks.workItemKey
      ? { params: { key: mocks.workItemKey } }
      : undefined,
}));

vi.mock("@/components/common/action-tooltip", () => ({
  ActionTooltip: ({ children }: { children: React.ReactNode }) => children,
}));

vi.mock("@/components/common/namespace-boundary", () => ({
  default: ({ children }: { children: React.ReactNode }) => children,
}));

vi.mock("@/hooks/use-project-list-preference", () => ({
  useProjectListPreference: () => ({
    value: mocks.preferenceValue,
    revision: "1",
    settled: true,
    unsent: mocks.unsent,
    resetGeneration: mocks.resetGeneration,
    error: undefined,
    save: mocks.save,
    reset: mocks.reset,
    trimToProjects: vi.fn(),
  }),
}));

vi.mock("@/hooks/use-deferred-enhancement", () => ({
  useDeferredEnhancement: () => mocks.enhance,
}));

vi.mock("@taskdesk/ui", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@taskdesk/ui")>();
  const ReactRuntime = await vi.importActual<typeof import("react")>("react");
  const PopoverContext = ReactRuntime.createContext<{
    open: boolean;
    onOpenChange: (open: boolean) => void;
  } | null>(null);
  const passthrough = ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  );
  const button = ({
    children,
    onClick,
    ...rest
  }: {
    children: React.ReactNode;
    onClick?: (event: React.MouseEvent) => void;
  }) => (
    // ui-exempt: test double for shared design-system button components.
    <button type="button" onClick={onClick} {...rest}>
      {children}
    </button>
  );
  return {
    ...actual,
    Button: button,
    Collapsible: passthrough,
    CollapsiblePanel: passthrough,
    CollapsibleTrigger: button,
    DropdownMenu: passthrough,
    DropdownMenuContent: passthrough,
    DropdownMenuItem: ({
      children,
      onClick,
      disabled,
    }: {
      children: React.ReactNode;
      onClick?: (event: React.MouseEvent) => void;
      disabled?: boolean;
    }) => (
      // ui-exempt: test double exposing the shared menu item's disabled state.
      <button type="button" disabled={disabled} onClick={onClick}>
        {children}
      </button>
    ),
    DropdownMenuSeparator: () => null,
    DropdownMenuTrigger: ({ children }: { children: React.ReactNode }) => (
      <div>{children}</div>
    ),
    Popover: ({
      children,
      open,
      onOpenChange,
    }: {
      children: React.ReactNode;
      open: boolean;
      onOpenChange: (open: boolean) => void;
    }) => (
      <PopoverContext.Provider value={{ open, onOpenChange }}>
        {children}
      </PopoverContext.Provider>
    ),
    PopoverTrigger: ({
      children,
      render: renderProp,
    }: {
      children: React.ReactNode;
      render?: React.ReactElement;
    }) => {
      const popover = ReactRuntime.useContext(PopoverContext);
      if (!renderProp || !ReactRuntime.isValidElement(renderProp))
        return <div>{children}</div>;
      return ReactRuntime.cloneElement(
        renderProp,
        {
          onClick: () => popover?.onOpenChange(!popover.open),
        } as Record<string, unknown>,
        children,
      );
    },
    PopoverContent: ({ children }: { children: React.ReactNode }) => (
      <div>{children}</div>
    ),
    SidebarGroup: passthrough,
    SidebarGroupAction: ({
      children,
      ...rest
    }: {
      children: React.ReactNode;
    }) => (
      // ui-exempt: test double for the shared sidebar group action.
      <button type="button" {...rest}>
        {children}
      </button>
    ),
    SidebarGroupContent: passthrough,
    SidebarGroupLabel: passthrough,
    SidebarMenu: ({ children }: { children: React.ReactNode }) => (
      <ul>{children}</ul>
    ),
    SidebarMenuButton: ({
      children,
      onClick,
      isActive,
    }: {
      children: React.ReactNode;
      onClick?: () => void;
      isActive?: boolean;
    }) => (
      // ui-exempt: test double exposing the shared sidebar button's active state.
      <button
        type="button"
        onClick={onClick}
        data-active={isActive ? "true" : undefined}
      >
        {children}
      </button>
    ),
    SidebarMenuItem: ({ children }: { children: React.ReactNode }) => (
      <li>{children}</li>
    ),
    useSidebar: () => ({ isMobile: false }),
  };
});

vi.mock("react-i18next", async () => ({
  ...(await vi.importActual<typeof import("react-i18next")>("react-i18next")),
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      translate(key, options),
    i18n: { language: "en-US" },
  }),
}));

vi.mock("lucide-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("lucide-react")>();
  const Icon = () => null;
  return {
    ...actual,
    ArrowDown: Icon,
    ArrowUp: Icon,
    ChevronRight: Icon,
    ChevronsUpDownIcon: Icon,
    Folder: Icon,
    Forward: Icon,
    GripVertical: Icon,
    MoreHorizontal: Icon,
    Pin: Icon,
    PinOff: Icon,
    Settings: Icon,
    SlidersHorizontal: Icon,
    Trash2: Icon,
  };
});

vi.mock("@/lib/i18n/agent-translation", () => ({
  useAgentTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      translate(key, options),
    i18n: { language: "en-US" },
  }),
  getDefaultAgentTerm: () => "Projects",
}));

vi.mock("@/hooks/mutations/project/use-delete-project", () => ({
  default: () => ({ mutateAsync: vi.fn() }),
}));

vi.mock("@/hooks/queries/project/use-get-projects", () => ({
  default: () => ({ data: mocks.projects }),
}));

vi.mock("@/hooks/queries/workspace/use-active-workspace", () => ({
  default: () => ({ data: { id: "workspace-1" } }),
}));

vi.mock("@/hooks/use-workspace-permission", () => ({
  useWorkspacePermission: () => ({
    canCreateProjects: () => false,
    canDeleteProjects: () => false,
  }),
}));

vi.mock("@/lib/toast", () => ({
  toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() },
}));

vi.mock("./shared/modals/create-project-modal", () => ({
  default: () => null,
}));

const pinToTop = translate("navigation:projectList.pinToTop");
const unpinLabel = translate("navigation:projectList.unpin");
const moveUpLabel = translate("navigation:projectList.moveUp");
const moveDownLabel = translate("navigation:projectList.moveDown");

describe("NavProjects navigation and highlighting", () => {
  it("opens the project's Overview (/agent/projects/$projectKey) when a project is clicked", () => {
    render(<NavProjects />);
    screen.getByText("Visible Project").click();
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: "/agent/projects/$projectKey",
      params: { projectKey: "VIS" },
    });
  });

  const active = () =>
    screen
      .getAllByRole("button")
      .filter((button) => button.dataset.active === "true")
      .map((button) => button.textContent);

  it("highlights the work item's project from its key before the detail loads", () => {
    mocks.params = { key: "OPS-EU-12" };
    mocks.workItemKey = "OPS-EU-12";
    render(<NavProjects />);
    expect(active()).toEqual(["Operations EU"]);
  });

  it("prefers the loaded work item's project over the key prefix", () => {
    mocks.params = { key: "VIS-3" };
    mocks.workItemKey = "VIS-3";
    mocks.details = { "VIS-3": { projectId: "project-2" } };
    render(<NavProjects />);
    expect(active()).toEqual(["Operations EU"]);
  });

  it("does not treat a report's $key as a project", () => {
    mocks.params = { key: "VIS-3" };
    render(<NavProjects />);
    expect(active()).toEqual([]);
  });
});

describe("NavProjects personal ordering (#1476)", () => {
  it("offers pin and move controls to every member, including Viewers without project:update", () => {
    // The permission mock above grants neither update nor delete: personal ordering is
    // per-person state, never the shared workspace ordering, so nothing here is gated.
    render(<NavProjects />);
    expect(
      screen.getAllByRole("button", { name: pinToTop }).length,
    ).toBeGreaterThanOrEqual(2);
    expect(
      screen.getAllByRole("button", { name: moveUpLabel }).length,
    ).toBeGreaterThanOrEqual(2);
    expect(
      screen.getAllByRole("button", { name: moveDownLabel }).length,
    ).toBeGreaterThanOrEqual(2);
  });

  it("pins a project to the top of the pin group and drops it from the unpinned order", () => {
    mocks.preferenceValue = {
      sort: "custom",
      kind: "all",
      pinnedIds: [],
      order: ["project-1", "project-2"],
    };
    render(<NavProjects />);
    const pinButtons = screen.getAllByRole("button", { name: pinToTop });
    fireEvent.click(pinButtons[1]);
    expect(mocks.save).toHaveBeenCalledWith(
      {
        sort: "custom",
        kind: "all",
        pinnedIds: ["project-2"],
        order: ["project-1"],
      },
      new Set(["project-1", "project-2"]),
    );
  });

  it("unpins a pinned project back into the unpinned group", () => {
    mocks.preferenceValue = {
      sort: "custom",
      kind: "all",
      pinnedIds: ["project-1"],
      order: [],
    };
    render(<NavProjects />);
    fireEvent.click(screen.getByRole("button", { name: unpinLabel }));
    expect(mocks.save).toHaveBeenCalledWith(
      {
        sort: "custom",
        kind: "all",
        pinnedIds: [],
        order: [],
      },
      new Set(["project-1", "project-2"]),
    );
  });

  it("disables move up/down at the visible group boundaries", () => {
    render(<NavProjects />);
    const ups = screen.getAllByRole("button", { name: moveUpLabel });
    const downs = screen.getAllByRole("button", { name: moveDownLabel });
    // First row cannot move up; last row cannot move down.
    expect(ups[0]).toBeDisabled();
    expect(downs[downs.length - 1]).toBeDisabled();
    expect(ups[1]).not.toBeDisabled();
    expect(downs[0]).not.toBeDisabled();
  });

  it("moves a project down through the menu and saves the custom order", () => {
    render(<NavProjects />);
    const downs = screen.getAllByRole("button", { name: moveDownLabel });
    fireEvent.click(downs[0]);
    expect(mocks.save).toHaveBeenCalledWith(
      {
        sort: "custom",
        kind: "all",
        pinnedIds: [],
        order: ["project-2", "project-1"],
      },
      new Set(["project-1", "project-2"]),
    );
  });

  it("snapshots the effective order and switches to custom when moving under a named sort", () => {
    mocks.preferenceValue = {
      sort: "name_asc",
      kind: "all",
      pinnedIds: [],
      order: [],
    };
    render(<NavProjects />);
    // name_asc orders Operations EU before Visible Project; moving Operations down once
    // captures the whole effective pre-filter order and flips the sort in the same write.
    const operationsRow = screen.getByText("Operations EU").closest("li");
    expect(operationsRow).not.toBeNull();
    const moveDown = Array.from(
      (operationsRow as HTMLElement).querySelectorAll("button"),
    ).find((button) => button.textContent?.includes(moveDownLabel));
    expect(moveDown).toBeDefined();
    fireEvent.click(moveDown as HTMLElement);
    expect(mocks.save).toHaveBeenCalledWith(
      {
        sort: "custom",
        kind: "all",
        pinnedIds: [],
        order: ["project-1", "project-2"],
      },
      new Set(["project-1", "project-2"]),
    );
  });

  it("intersects stale project references out of an outgoing pin write", () => {
    mocks.preferenceValue = {
      sort: "custom",
      kind: "all",
      pinnedIds: ["project-missing-pin"],
      order: ["project-missing", "project-2"],
    };
    render(<NavProjects />);
    const row = screen.getByText("Visible Project").closest("li");
    expect(row).not.toBeNull();
    const pin = Array.from(
      (row as HTMLElement).querySelectorAll("button"),
    ).find((button) =>
      button.textContent?.includes(
        translate("navigation:projectList.pinToTop"),
      ),
    );
    expect(pin).toBeDefined();
    fireEvent.click(pin as HTMLElement);
    expect(mocks.save).toHaveBeenCalledWith(
      {
        sort: "custom",
        kind: "all",
        pinnedIds: ["project-1"],
        order: ["project-2"],
      },
      new Set(["project-1", "project-2"]),
    );
  });

  it("renders pinned projects above unpinned ones with a muted pin indicator", () => {
    mocks.preferenceValue = {
      sort: "custom",
      kind: "all",
      pinnedIds: ["project-2"],
      order: [],
    };
    render(<NavProjects />);
    const rows = screen.getAllByRole("listitem");
    expect(rows[0]).toHaveTextContent("Operations EU");
    expect(rows[1]).toHaveTextContent("Visible Project");
    expect(rows[0]).toHaveTextContent(
      translate("navigation:projectList.pinned"),
    );
  });

  it("exposes the project list options trigger with an accessible name", () => {
    render(<NavProjects />);
    expect(
      screen.getByRole("button", {
        name: translate("navigation:projectList.options"),
      }),
    ).toBeInTheDocument();
  });

  it("loads sortable infrastructure for every member after the enhancement gate opens", async () => {
    mocks.enhance = true;
    render(<NavProjects />);
    expect(
      await screen.findByTestId("project-dnd-context"),
    ).toBeInTheDocument();
    expect(screen.getByTestId("project-sortable-context")).toBeInTheDocument();
    // One sortable row per visible project.
    expect(mocks.sortable).toHaveBeenCalledTimes(2);
  });

  it("keeps rows static before the enhancement gate opens", () => {
    render(<NavProjects />);
    expect(screen.getByText("Visible Project")).toBeInTheDocument();
    expect(screen.queryByTestId("project-dnd-context")).not.toBeInTheDocument();
  });

  it("hides filtered-out projects behind search and shows the compact indicator", async () => {
    mocks.enhance = false;
    render(<NavProjects />);
    fireEvent.click(
      screen.getByRole("button", {
        name: translate("navigation:projectList.options"),
      }),
    );
    const search = await screen.findByLabelText(
      translate("workspace:projects.searchLabel"),
    );
    fireEvent.change(search, { target: { value: "Operations" } });
    expect(screen.queryByText("Visible Project")).not.toBeInTheDocument();
    expect(screen.getByText("Operations EU")).toBeInTheDocument();
    expect(
      screen.getByText(translate("navigation:projectList.filtersHideItems")),
    ).toBeInTheDocument();
  });

  it("clears transient search when the shared reset generation advances", async () => {
    const view = render(<NavProjects />);
    fireEvent.click(
      screen.getByRole("button", {
        name: translate("navigation:projectList.options"),
      }),
    );
    const search = await screen.findByLabelText(
      translate("workspace:projects.searchLabel"),
    );
    fireEvent.change(search, { target: { value: "Operations" } });
    expect(screen.queryByText("Visible Project")).not.toBeInTheDocument();

    mocks.resetGeneration = 1;
    view.rerender(<NavProjects />);

    await screen.findByText("Visible Project");
    expect((search as HTMLInputElement).value).toBe("");
  });

  it("shows the compact unsent indicator while a preference write is pending", () => {
    mocks.unsent = true;
    render(<NavProjects />);
    expect(screen.getByTestId("sidebar-project-list-unsent")).toHaveTextContent(
      translate("navigation:projectList.savePendingShort"),
    );
  });
});
