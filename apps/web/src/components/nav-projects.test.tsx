import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { translate } from "@/test/en-translation";
import { NavProjects } from "./nav-projects";

const mocks = vi.hoisted(() => ({
  enhance: false,
  deferredEnhancementEnabled: undefined as boolean | undefined,
  canDeleteProject: false,
  deleteProject: vi.fn(),
  openPendingAction: vi.fn(),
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
  holdOptionsImport: undefined as Promise<void> | undefined,
  optionsImportError: null as Error | null,
  popoverInitialFocus: undefined as unknown,
  popoverFinalFocus: undefined as unknown,
  holdItemMenuImport: undefined as Promise<void> | undefined,
  itemMenuImportError: null as Error | null,
  sortableImportError: null as Error | null,
  sortableImportAttempts: 0,
  whenNamespacesLoaded: vi.fn(() => Promise.resolve()),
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
  ] as Array<Record<string, unknown>> | undefined,
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  mocks.enhance = false;
  mocks.deferredEnhancementEnabled = undefined;
  mocks.canDeleteProject = false;
  mocks.deleteProject = vi.fn();
  mocks.openPendingAction = vi.fn();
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
  mocks.holdOptionsImport = undefined;
  mocks.optionsImportError = null;
  mocks.popoverInitialFocus = undefined;
  mocks.popoverFinalFocus = undefined;
  mocks.holdItemMenuImport = undefined;
  mocks.itemMenuImportError = null;
  mocks.sortableImportError = null;
  mocks.sortableImportAttempts = 0;
  mocks.whenNamespacesLoaded.mockReset();
  mocks.whenNamespacesLoaded.mockResolvedValue(undefined);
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

vi.mock("@/lib/i18n", () => ({
  whenAllNamespacesLoaded: () => mocks.whenNamespacesLoaded(),
}));

vi.mock("@/lib/lazy-retry", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/lazy-retry")>();
  const importWithRetry = async <T,>(
    load: () => Promise<T>,
    delaysMs?: readonly number[],
  ): Promise<T> => {
    try {
      return await actual.importWithRetry(load, delaysMs);
    } catch (error) {
      if (error instanceof Error && "cause" in error) throw error.cause;
      throw error;
    }
  };
  return { ...actual, importWithRetry };
});

vi.mock("./nav-projects-options-popover", async (importOriginal) => {
  if (mocks.holdOptionsImport) await mocks.holdOptionsImport;
  if (mocks.optionsImportError) throw mocks.optionsImportError;
  return await importOriginal();
});

vi.mock("./nav-projects-item-menu", async (importOriginal) => {
  if (mocks.holdItemMenuImport) await mocks.holdItemMenuImport;
  if (mocks.itemMenuImportError) throw mocks.itemMenuImportError;
  return await importOriginal();
});

vi.mock("./nav-projects-sortable", async (importOriginal) => {
  if (mocks.sortableImportError) {
    mocks.sortableImportAttempts += 1;
    throw mocks.sortableImportError;
  }
  return await importOriginal();
});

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
  useDeferredEnhancement: (_ref: unknown, enabled: boolean) => {
    mocks.deferredEnhancementEnabled = enabled;
    return mocks.enhance;
  },
}));

vi.mock("@taskdesk/ui", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@taskdesk/ui")>();
  const ReactRuntime = await vi.importActual<typeof import("react")>("react");
  const DropdownMenuContext = ReactRuntime.createContext<{
    open: boolean;
    onOpenChange: (open: boolean) => void;
  } | null>(null);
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
    DropdownMenu: ({
      children,
      open,
      onOpenChange,
    }: {
      children: React.ReactNode;
      open: boolean;
      onOpenChange: (open: boolean) => void;
    }) => {
      ReactRuntime.useEffect(() => {
        if (!open) return undefined;
        const keydown = (event: KeyboardEvent) => {
          if (event.key === "Escape") onOpenChange(false);
        };
        const pointerdown = (event: PointerEvent) => {
          if (
            event.target instanceof Element &&
            event.target.closest("[data-project-item]")
          )
            return;
          onOpenChange(false);
        };
        document.addEventListener("keydown", keydown, true);
        document.addEventListener("pointerdown", pointerdown, true);
        return () => {
          document.removeEventListener("keydown", keydown, true);
          document.removeEventListener("pointerdown", pointerdown, true);
        };
      }, [open, onOpenChange]);
      return (
        <DropdownMenuContext.Provider value={{ open, onOpenChange }}>
          {children}
        </DropdownMenuContext.Provider>
      );
    },
    DropdownMenuContent: ({ children }: { children: React.ReactNode }) => {
      const menu = ReactRuntime.useContext(DropdownMenuContext);
      return menu?.open ? <div>{children}</div> : null;
    },
    DropdownMenuItem: ({
      children,
      onClick,
      disabled,
    }: {
      children: React.ReactNode;
      onClick?: (event: React.MouseEvent) => void;
      disabled?: boolean;
    }) => {
      const menu = ReactRuntime.useContext(DropdownMenuContext);
      return (
        // ui-exempt: test double exposing the shared menu item's disabled state.
        <button
          type="button"
          disabled={disabled}
          onClick={(event) => {
            onClick?.(event);
            if (!event.defaultPrevented) menu?.onOpenChange(false);
          }}
        >
          {children}
        </button>
      );
    },
    DropdownMenuSeparator: () => null,
    DropdownMenuTrigger: ({
      children,
      render: renderProp,
    }: {
      children: React.ReactNode;
      render?: React.ReactElement;
    }) => {
      const menu = ReactRuntime.useContext(DropdownMenuContext);
      if (!renderProp || !ReactRuntime.isValidElement(renderProp))
        return <div>{children}</div>;
      return ReactRuntime.cloneElement(
        renderProp,
        {
          "aria-expanded": menu?.open ?? false,
          onClick: () => menu?.onOpenChange(!menu.open),
        } as Record<string, unknown>,
        children,
      );
    },
    Popover: ({
      children,
      open,
      onOpenChange,
    }: {
      children: React.ReactNode;
      open: boolean;
      onOpenChange: (open: boolean) => void;
    }) => {
      ReactRuntime.useEffect(() => {
        if (!open) return undefined;
        const keydown = (event: KeyboardEvent) => {
          if (event.key === "Escape") onOpenChange(false);
        };
        const pointerdown = (event: PointerEvent) => {
          if (
            event.target instanceof Element &&
            event.target.closest(
              "[data-popover-trigger], [data-popover-content]",
            )
          )
            return;
          onOpenChange(false);
        };
        const focusin = (event: FocusEvent) => {
          if (
            event.target instanceof Element &&
            event.target.closest(
              "[data-popover-trigger], [data-popover-content]",
            )
          )
            return;
          onOpenChange(false);
        };
        document.addEventListener("keydown", keydown, true);
        document.addEventListener("pointerdown", pointerdown, true);
        document.addEventListener("focusin", focusin, true);
        return () => {
          document.removeEventListener("keydown", keydown, true);
          document.removeEventListener("pointerdown", pointerdown, true);
          document.removeEventListener("focusin", focusin, true);
        };
      }, [open, onOpenChange]);
      return (
        <PopoverContext.Provider value={{ open, onOpenChange }}>
          {children}
        </PopoverContext.Provider>
      );
    },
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
          "aria-haspopup": "dialog",
          "aria-expanded": popover?.open ?? false,
          "data-popover-trigger": "true",
          onClick: () => popover?.onOpenChange(!popover.open),
        } as Record<string, unknown>,
        children,
      );
    },
    PopoverContent: ({
      children,
      "aria-label": ariaLabel,
      initialFocus,
      finalFocus,
    }: {
      children: React.ReactNode;
      "aria-label"?: string;
      initialFocus?: unknown;
      finalFocus?: unknown;
    }) => {
      mocks.popoverInitialFocus = initialFocus;
      mocks.popoverFinalFocus = finalFocus;
      const popover = ReactRuntime.useContext(PopoverContext);
      return popover?.open ? (
        <div role="dialog" aria-label={ariaLabel} data-popover-content="true">
          {children}
        </div>
      ) : null;
    },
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
  default: () => ({ mutateAsync: mocks.deleteProject }),
}));

vi.mock("@/hooks/use-open-pending-action", () => ({
  useOpenPendingAction: () => mocks.openPendingAction,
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
    canDeleteProjects: () => mocks.canDeleteProject,
  }),
}));

vi.mock("@/lib/toast", () => ({
  toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() },
}));

vi.mock("./shared/modals/create-project-modal", () => ({
  default: () => null,
}));

const pinToTop = translate("workspace:projects.pinToTop");
const unpinLabel = translate("workspace:projects.unpin");
const moveUpLabel = translate("workspace:projects.moveUp");
const moveDownLabel = translate("workspace:projects.moveDown");
const viewProjectLabel = translate("navigation:projectList.viewProject");
const moreLabel = translate("navigation:sidebar.more");
const optionsLabel = translate("navigation:projectList.options");
const searchLabel = translate("workspace:projects.searchLabel");
const retryLabel = translate("common:actions.retry");
const tryAgainLabel = translate("common:actions.tryAgain");
const chunkImportError = () =>
  new TypeError(
    "Failed to fetch dynamically imported module: https://app.example/assets/nav-projects-options-popover-abc.js",
  );

function mockWindowReload() {
  const originalLocation = window.location;
  const reload = vi.fn();
  Object.defineProperty(window, "location", {
    configurable: true,
    value: { ...originalLocation, reload },
  });
  return {
    reload,
    restore: () => {
      Object.defineProperty(window, "location", {
        configurable: true,
        value: originalLocation,
      });
    },
  };
}

async function openProjectMenu(projectName: string) {
  fireEvent.click(
    screen.getByRole("button", { name: `${moreLabel} ${projectName}` }),
  );
  await screen.findByRole("button", { name: viewProjectLabel });
}

async function clickProjectMenuItem(projectName: string, itemName: string) {
  await openProjectMenu(projectName);
  fireEvent.click(screen.getByRole("button", { name: itemName }));
}

async function renderFreshNavProjects(
  wrap?: (Component: typeof NavProjects) => React.ReactElement,
) {
  vi.resetModules();
  vi.doMock("./nav-projects-options-popover", async (importOriginal) => {
    if (mocks.holdOptionsImport) await mocks.holdOptionsImport;
    if (mocks.optionsImportError) throw mocks.optionsImportError;
    return await importOriginal();
  });
  vi.doMock("./nav-projects-item-menu", async (importOriginal) => {
    if (mocks.holdItemMenuImport) await mocks.holdItemMenuImport;
    if (mocks.itemMenuImportError) throw mocks.itemMenuImportError;
    return await importOriginal();
  });
  vi.doMock("./nav-projects-sortable", async (importOriginal) => {
    if (mocks.sortableImportError) {
      mocks.sortableImportAttempts += 1;
      throw mocks.sortableImportError;
    }
    return await importOriginal();
  });
  const module = await import("./nav-projects");
  const element = wrap ? wrap(module.NavProjects) : <module.NavProjects />;
  return {
    Component: module.NavProjects,
    view: render(element),
  };
}

describe("NavProjects lazy resilience", () => {
  it("keeps the options trigger direction-qualified beside the Projects label", () => {
    render(<NavProjects />);

    const trigger = screen.getByRole("button", {
      name: translate("navigation:projectList.options"),
    });
    expect(trigger).toHaveClass("right-auto");
    expect(trigger).toHaveClass("ltr:end-6");
    expect(trigger).toHaveClass("rtl:end-6");
  });

  it("waits for every namespace before mounting the sortable project list", async () => {
    let releaseNamespaces!: () => void;
    const namespaces = new Promise<void>((resolve) => {
      releaseNamespaces = resolve;
    });
    mocks.whenNamespacesLoaded.mockReturnValue(namespaces);
    mocks.enhance = true;

    await renderFreshNavProjects();
    expect(screen.getByText("Visible Project")).toBeInTheDocument();
    await waitFor(() => expect(mocks.whenNamespacesLoaded).toHaveBeenCalled());
    expect(screen.queryByTestId("project-dnd-context")).toBeNull();

    await act(async () => {
      releaseNamespaces();
      await namespaces;
    });
    expect(
      await screen.findByTestId("project-dnd-context"),
    ).toBeInTheDocument();
  });

  it("closes a pending options popover with Escape before its chunk arrives", async () => {
    let releaseChunk!: () => void;
    const chunk = new Promise<void>((resolve) => {
      releaseChunk = resolve;
    });
    mocks.holdOptionsImport = chunk;

    await renderFreshNavProjects();
    const trigger = screen.getByRole("button", { name: optionsLabel });
    trigger.focus();
    await act(async () => {
      fireEvent.click(trigger);
    });
    expect(trigger).toHaveAttribute("aria-expanded", "true");

    fireEvent.keyDown(trigger, { key: "Escape" });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    expect(trigger).toHaveFocus();

    await act(async () => {
      releaseChunk();
      await chunk;
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.queryByLabelText(searchLabel)).toBeNull();
  });

  it("closes a pending options popover on an outside press before its chunk arrives", async () => {
    let releaseChunk!: () => void;
    const chunk = new Promise<void>((resolve) => {
      releaseChunk = resolve;
    });
    mocks.holdOptionsImport = chunk;

    await renderFreshNavProjects();
    const trigger = screen.getByRole("button", { name: optionsLabel });
    await act(async () => {
      fireEvent.click(trigger);
    });
    expect(trigger).toHaveAttribute("aria-expanded", "true");

    fireEvent.pointerDown(document.body);
    expect(trigger).toHaveAttribute("aria-expanded", "false");

    await act(async () => {
      releaseChunk();
      await chunk;
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.queryByLabelText(searchLabel)).toBeNull();
  });

  it("closes a pending options popover when focus leaves the trigger before its chunk arrives", async () => {
    let releaseChunk!: () => void;
    const chunk = new Promise<void>((resolve) => {
      releaseChunk = resolve;
    });
    mocks.holdOptionsImport = chunk;

    await renderFreshNavProjects();
    const trigger = screen.getByRole("button", { name: optionsLabel });
    trigger.focus();
    await act(async () => {
      fireEvent.click(trigger);
    });
    expect(trigger).toHaveAttribute("aria-expanded", "true");

    fireEvent.focusIn(screen.getByRole("button", { name: "Visible Project" }));
    expect(trigger).toHaveAttribute("aria-expanded", "false");

    await act(async () => {
      releaseChunk();
      await chunk;
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.queryByLabelText(searchLabel)).toBeNull();
  });

  it("toggles a pending options popover closed from its trigger without reopening", async () => {
    let releaseChunk!: () => void;
    const chunk = new Promise<void>((resolve) => {
      releaseChunk = resolve;
    });
    mocks.holdOptionsImport = chunk;

    await renderFreshNavProjects();
    const trigger = screen.getByRole("button", { name: optionsLabel });
    await act(async () => {
      fireEvent.click(trigger);
    });
    expect(trigger).toHaveAttribute("aria-expanded", "true");

    fireEvent.pointerDown(trigger);
    await act(async () => {
      fireEvent.click(trigger);
    });
    expect(trigger).toHaveAttribute("aria-expanded", "false");

    await act(async () => {
      releaseChunk();
      await chunk;
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.queryByLabelText(searchLabel)).toBeNull();
  });

  it("closes a pending project menu with Escape before its chunk arrives", async () => {
    let releaseChunk!: () => void;
    const chunk = new Promise<void>((resolve) => {
      releaseChunk = resolve;
    });
    mocks.holdItemMenuImport = chunk;

    await renderFreshNavProjects();
    const trigger = screen.getByRole("button", {
      name: `${moreLabel} Visible Project`,
    });
    await act(async () => {
      fireEvent.click(trigger);
    });
    expect(trigger).toHaveAttribute("aria-expanded", "true");

    fireEvent.keyDown(trigger, { key: "Escape" });
    expect(trigger).toHaveAttribute("aria-expanded", "false");

    await act(async () => {
      releaseChunk();
      await chunk;
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.queryByRole("button", { name: viewProjectLabel })).toBeNull();
  });

  it("closes a pending project menu on an outside press before its chunk arrives", async () => {
    let releaseChunk!: () => void;
    const chunk = new Promise<void>((resolve) => {
      releaseChunk = resolve;
    });
    mocks.holdItemMenuImport = chunk;

    await renderFreshNavProjects();
    const trigger = screen.getByRole("button", {
      name: `${moreLabel} Visible Project`,
    });
    await act(async () => {
      fireEvent.click(trigger);
    });
    expect(trigger).toHaveAttribute("aria-expanded", "true");

    fireEvent.pointerDown(document.body);
    expect(trigger).toHaveAttribute("aria-expanded", "false");

    await act(async () => {
      releaseChunk();
      await chunk;
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.queryByRole("button", { name: viewProjectLabel })).toBeNull();
  });

  it("handles speculative focus and pointer preload rejections without unhandled rejections", async () => {
    mocks.optionsImportError = chunkImportError();
    mocks.itemMenuImportError = chunkImportError();
    const unhandled: unknown[] = [];
    const listener = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", listener);
    try {
      await renderFreshNavProjects();
      const optionsTrigger = screen.getByRole("button", {
        name: optionsLabel,
      });
      const menuTrigger = screen.getByRole("button", {
        name: `${moreLabel} Visible Project`,
      });

      fireEvent.focus(optionsTrigger);
      fireEvent.pointerDown(optionsTrigger);
      fireEvent.focus(menuTrigger);
      fireEvent.pointerDown(menuTrigger);
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 1_300));
      });

      expect(unhandled).toEqual([]);
      expect(screen.queryByRole("alert")).toBeNull();
    } finally {
      process.off("unhandledRejection", listener);
    }
  });

  it("closes options after a chunk failure and uses Try again to reload", async () => {
    mocks.optionsImportError = chunkImportError();
    const location = mockWindowReload();
    try {
      await renderFreshNavProjects();
      const trigger = screen.getByRole("button", { name: optionsLabel });
      await act(async () => {
        fireEvent.click(trigger);
      });

      const alert = await screen.findByRole("alert", {}, { timeout: 4_000 });
      expect(trigger).toHaveAttribute("aria-expanded", "false");
      expect(alert).toHaveTextContent(
        translate("common:error.messages.chunkLoad"),
      );
      expect(screen.getByText("Visible Project")).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: tryAgainLabel }));
      expect(location.reload).toHaveBeenCalledTimes(1);
    } finally {
      location.restore();
    }
  });

  it("keeps the work page mounted after a row-menu chunk failure and uses Try again to reload", async () => {
    mocks.itemMenuImportError = chunkImportError();
    const location = mockWindowReload();
    try {
      await renderFreshNavProjects((Component) => (
        <>
          <div data-testid="work-page-shell">Work page shell</div>
          <Component />
        </>
      ));
      const trigger = screen.getByRole("button", {
        name: `${moreLabel} Visible Project`,
      });
      await act(async () => {
        fireEvent.click(trigger);
      });

      const alert = await screen.findByRole("alert", {}, { timeout: 4_000 });
      expect(screen.getByTestId("work-page-shell")).toBeInTheDocument();
      expect(trigger).toHaveAttribute("aria-expanded", "false");
      expect(alert).toHaveTextContent(
        translate("common:error.messages.chunkLoad"),
      );

      fireEvent.click(screen.getByRole("button", { name: tryAgainLabel }));
      expect(location.reload).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("work-page-shell")).toBeInTheDocument();
    } finally {
      location.restore();
    }
  });

  it("restores trigger focus and Search initial focus after keyboard Retry", async () => {
    mocks.optionsImportError = new Error("offline");
    const location = mockWindowReload();
    try {
      await renderFreshNavProjects();
      const trigger = screen.getByRole("button", { name: optionsLabel });
      fireEvent.keyDown(trigger, { key: "Enter" });
      await act(async () => {
        fireEvent.click(trigger);
      });

      const alert = await screen.findByRole("alert", {}, { timeout: 3_000 });
      expect(trigger).toHaveAttribute("aria-expanded", "false");
      expect(alert).toHaveTextContent(
        translate("common:error.messages.unknown"),
      );

      mocks.optionsImportError = null;
      const retryButton = screen.getByRole("button", { name: retryLabel });
      retryButton.focus();
      fireEvent.keyDown(retryButton, { key: "Enter" });
      fireEvent.click(retryButton);

      const search = await screen.findByLabelText(
        searchLabel,
        {},
        { timeout: 3_000 },
      );
      expect(trigger).toHaveAttribute("aria-expanded", "true");
      expect(trigger).toHaveFocus();
      expect(document.body).not.toHaveFocus();
      expect(
        (mocks.popoverInitialFocus as { current: Element | null }).current,
      ).toBe(search);
      expect(screen.queryByRole("alert")).toBeNull();
      expect(location.reload).not.toHaveBeenCalled();
    } finally {
      location.restore();
    }
  });

  it("restores trigger focus without Search initial focus after pointer Retry", async () => {
    mocks.optionsImportError = new Error("offline");
    const location = mockWindowReload();
    try {
      await renderFreshNavProjects();
      const trigger = screen.getByRole("button", { name: optionsLabel });
      fireEvent.pointerDown(trigger);
      await act(async () => {
        fireEvent.click(trigger);
      });

      const alert = await screen.findByRole("alert", {}, { timeout: 3_000 });
      expect(trigger).toHaveAttribute("aria-expanded", "false");
      expect(alert).toHaveTextContent(
        translate("common:error.messages.unknown"),
      );

      mocks.optionsImportError = null;
      const retryButton = screen.getByRole("button", { name: retryLabel });
      fireEvent.pointerDown(retryButton);
      fireEvent.click(retryButton);

      const search = await screen.findByLabelText(
        searchLabel,
        {},
        { timeout: 3_000 },
      );
      expect(trigger).toHaveAttribute("aria-expanded", "true");
      expect(trigger).toHaveFocus();
      expect(document.body).not.toHaveFocus();
      expect(search).not.toHaveFocus();
      expect(mocks.popoverInitialFocus).toBe(false);
      expect(screen.queryByRole("alert")).toBeNull();
      expect(location.reload).not.toHaveBeenCalled();
    } finally {
      location.restore();
    }
  });

  it("recovers a non-chunk row-menu import failure in place with Retry", async () => {
    mocks.itemMenuImportError = new Error("offline");
    const location = mockWindowReload();
    try {
      await renderFreshNavProjects();
      const trigger = screen.getByRole("button", {
        name: `${moreLabel} Visible Project`,
      });
      await act(async () => {
        fireEvent.click(trigger);
      });

      const alert = await screen.findByRole("alert", {}, { timeout: 3_000 });
      expect(trigger).toHaveAttribute("aria-expanded", "false");
      expect(alert).toHaveTextContent(
        translate("common:error.messages.unknown"),
      );

      mocks.itemMenuImportError = null;
      fireEvent.click(screen.getByRole("button", { name: retryLabel }));
      expect(
        await screen.findByRole("button", { name: viewProjectLabel }),
      ).toBeInTheDocument();
      expect(trigger).toHaveAttribute("aria-expanded", "true");
      expect(screen.queryByRole("alert")).toBeNull();
      expect(location.reload).not.toHaveBeenCalled();
    } finally {
      location.restore();
    }
  });

  it("keeps static project rows when the sortable chunk fails and retries on count changes", async () => {
    mocks.sortableImportError = chunkImportError();
    mocks.enhance = true;
    const { Component: FreshNavProjects, view } =
      await renderFreshNavProjects();

    await waitFor(() => expect(mocks.sortableImportAttempts).toBe(1), {
      timeout: 3_000,
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(mocks.sortable).not.toHaveBeenCalled();
    expect(screen.getByText("Visible Project")).toBeInTheDocument();
    expect(screen.getByText("Operations EU")).toBeInTheDocument();
    expect(screen.queryByTestId("project-dnd-context")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();

    mocks.sortableImportError = null;
    mocks.projects = [
      ...(mocks.projects ?? []),
      {
        id: "project-3",
        slug: "NEW",
        name: "New Project",
        workspaceId: "workspace-1",
        kind: "project",
        createdAt: "2026-09-03T00:00:00.000Z",
      },
    ];
    view.rerender(<FreshNavProjects />);
    expect(
      await screen.findByTestId("project-dnd-context", undefined, {
        timeout: 3_000,
      }),
    ).toBeInTheDocument();
  });
});

describe("NavProjects navigation and highlighting", () => {
  it("opens the project's Overview (/agent/projects/$projectKey) when a project is clicked", () => {
    render(<NavProjects />);
    screen.getByText("Visible Project").click();
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: "/agent/projects/$projectKey",
      params: { projectKey: "VIS" },
    });
  });

  it("opens the project overview from the lazy row menu", async () => {
    render(<NavProjects />);
    await clickProjectMenuItem("Visible Project", viewProjectLabel);
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: "/agent/projects/$projectKey",
      params: { projectKey: "VIS" },
    });
  });

  it("opens project settings from the lazy row menu", async () => {
    render(<NavProjects />);
    await clickProjectMenuItem(
      "Visible Project",
      translate("navigation:projectList.projectSettings"),
    );
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: "/dashboard/settings/projects/$projectId/general",
      params: { projectId: "project-1" },
    });
  });

  it("copies the project link from the lazy row menu", async () => {
    const originalClipboard = navigator.clipboard;
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    try {
      render(<NavProjects />);
      await clickProjectMenuItem(
        "Visible Project",
        translate("navigation:projectList.shareProject"),
      );
      expect(writeText).toHaveBeenCalledWith(
        `${window.location.origin}/agent/projects/VIS`,
      );
    } finally {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: originalClipboard,
      });
    }
  });

  it("requests project deletion from the lazy row menu when permitted", async () => {
    mocks.canDeleteProject = true;
    mocks.deleteProject.mockResolvedValue({ pendingActionId: "pending-1" });
    render(<NavProjects />);
    await clickProjectMenuItem(
      "Visible Project",
      translate("navigation:projectList.deleteProject"),
    );
    await waitFor(() => {
      expect(mocks.openPendingAction).toHaveBeenCalledWith({
        pendingActionId: "pending-1",
      });
    });
    expect(mocks.deleteProject).toHaveBeenCalledWith({ id: "project-1" });
  });

  it("omits project deletion from the lazy row menu without permission", async () => {
    render(<NavProjects />);
    await openProjectMenu("Visible Project");
    expect(
      screen.queryByRole("button", {
        name: translate("navigation:projectList.deleteProject"),
      }),
    ).not.toBeInTheDocument();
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
  it("offers pin and move controls to every member, including Viewers without project:update", async () => {
    // The permission mock above grants neither update nor delete: personal ordering is
    // per-person state, never the shared workspace ordering, so nothing here is gated.
    render(<NavProjects />);
    for (const projectName of ["Visible Project", "Operations EU"]) {
      await openProjectMenu(projectName);
      expect(
        screen.getByRole("button", { name: pinToTop }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: moveUpLabel }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: moveDownLabel }),
      ).toBeInTheDocument();
    }
  });

  it("pins a project to the top of the pin group and drops it from the unpinned order", async () => {
    mocks.preferenceValue = {
      sort: "custom",
      kind: "all",
      pinnedIds: [],
      order: ["project-1", "project-2"],
    };
    render(<NavProjects />);
    await clickProjectMenuItem("Operations EU", pinToTop);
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

  it("does not reopen a row menu when its project reappears", async () => {
    const allProjects = mocks.projects;
    const view = render(<NavProjects />);
    await openProjectMenu("Visible Project");
    expect(
      screen.getByRole("button", { name: viewProjectLabel }),
    ).toBeInTheDocument();

    mocks.projects = (allProjects ?? []).filter(
      (project) => project.id !== "project-1",
    );
    view.rerender(<NavProjects />);
    await waitFor(() => {
      expect(screen.queryByText("Visible Project")).not.toBeInTheDocument();
    });

    mocks.projects = allProjects;
    view.rerender(<NavProjects />);
    await screen.findByText("Visible Project");
    expect(
      screen.queryByRole("button", { name: viewProjectLabel }),
    ).not.toBeInTheDocument();
  });

  it("unpins a pinned project back into the unpinned group", async () => {
    mocks.preferenceValue = {
      sort: "custom",
      kind: "all",
      pinnedIds: ["project-1"],
      order: [],
    };
    render(<NavProjects />);
    await clickProjectMenuItem("Visible Project", unpinLabel);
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

  it("disables move up/down at the visible group boundaries", async () => {
    render(<NavProjects />);
    await openProjectMenu("Visible Project");
    expect(screen.getByRole("button", { name: moveUpLabel })).toBeDisabled();
    expect(
      screen.getByRole("button", { name: moveDownLabel }),
    ).not.toBeDisabled();

    await openProjectMenu("Operations EU");
    expect(
      screen.getByRole("button", { name: moveUpLabel }),
    ).not.toBeDisabled();
    expect(screen.getByRole("button", { name: moveDownLabel })).toBeDisabled();
  });

  it("moves a project down through the menu and saves the custom order", async () => {
    render(<NavProjects />);
    await clickProjectMenuItem("Visible Project", moveDownLabel);
    expect(mocks.save).toHaveBeenCalledWith(
      {
        sort: "custom",
        kind: "all",
        pinnedIds: [],
        order: ["project-2", "project-1"],
      },
      new Set(["project-1", "project-2"]),
    );
    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent(
        translate("workspace:projects.movedToPosition", {
          name: "Visible Project",
          position: 2,
          total: 2,
        }),
      );
    });
  });

  it("snapshots the effective order and switches to custom when moving under a named sort", async () => {
    mocks.preferenceValue = {
      sort: "name_asc",
      kind: "all",
      pinnedIds: [],
      order: [],
    };
    render(<NavProjects />);
    // name_asc orders Operations EU before Visible Project; moving Operations down once
    // captures the whole effective pre-filter order and flips the sort in the same write.
    await clickProjectMenuItem("Operations EU", moveDownLabel);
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

  it("intersects stale project references out of an outgoing pin write", async () => {
    mocks.preferenceValue = {
      sort: "custom",
      kind: "all",
      pinnedIds: ["project-missing-pin"],
      order: ["project-missing", "project-2"],
    };
    render(<NavProjects />);
    await clickProjectMenuItem("Visible Project", pinToTop);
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

  it("exposes the project list options trigger with an accessible name and popup state", () => {
    render(<NavProjects />);
    const trigger = screen.getByRole("button", {
      name: translate("navigation:projectList.options"),
    });
    expect(trigger).toBeInTheDocument();
    expect(trigger).toHaveAttribute("aria-haspopup", "dialog");
    expect(trigger).toHaveAttribute("aria-expanded", "false");
  });

  it("closes an open options popover from its registered trigger", async () => {
    render(<NavProjects />);
    const trigger = screen.getByRole("button", {
      name: translate("navigation:projectList.options"),
    });
    fireEvent.click(trigger);
    await screen.findByLabelText(translate("workspace:projects.searchLabel"));
    expect(trigger).toHaveAttribute("aria-expanded", "true");

    fireEvent.click(trigger);
    await waitFor(() => {
      expect(
        screen.queryByLabelText(translate("workspace:projects.searchLabel")),
      ).not.toBeInTheDocument();
    });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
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
    expect(mocks.deferredEnhancementEnabled).toBe(true);
  });

  it("does not enable the sortable enhancement before projects load", () => {
    mocks.projects = undefined;
    const view = render(<NavProjects />);
    expect(mocks.deferredEnhancementEnabled).toBe(false);

    mocks.projects = [];
    view.rerender(<NavProjects />);
    expect(mocks.deferredEnhancementEnabled).toBe(false);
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
