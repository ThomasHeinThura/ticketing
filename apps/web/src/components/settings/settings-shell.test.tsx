import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  pathname: "/dashboard/settings/account/information",
  projects: [] as Array<{ id: string; slug: string }>,
  useIsMobile: vi.fn((_breakpoint?: number) => true),
  workspace: { id: "workspace-1" } as { id: string } | undefined,
  workspaceLoading: false,
}));

vi.mock("@tanstack/react-router", () => ({
  useLocation: () => ({ pathname: mocks.pathname }),
  useNavigate: () => mocks.navigate,
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) =>
      ({
        "navigation:page.settingsTitle": "Settings",
        "settings:openSettingsMenu": "translated menu label",
        "navigation:page.backToWorkspace": "Back to Workspace",
        "navigation:page.backToProject": "Back to Project",
        "settings:account": "Account",
        "navigation:page.settingsWorkspaceTab": "Workspace",
        "navigation:projectList.projectSettings": "Project settings",
        "navigation:sidebar.godMode": "God Mode",
        "auth:onboarding.noWorkspace.title":
          "You are not a member of any workspace yet.",
      })[key] ?? key,
  }),
}));
vi.mock("@taskdesk/ui", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@taskdesk/ui")>();
  return { ...actual, useIsMobile: mocks.useIsMobile };
});
vi.mock("@/hooks/queries/workspace/use-active-workspace", () => ({
  default: () => ({ data: mocks.workspace, isLoading: mocks.workspaceLoading }),
}));
vi.mock("@/hooks/queries/project/use-get-projects", () => ({
  default: (
    _args: unknown,
    enabled: boolean,
    select: (projects: Array<{ id: string; slug: string }>) => unknown,
  ) => ({ data: enabled ? select(mocks.projects) : undefined }),
}));

import { type SettingsScope, SettingsShell } from "./settings-shell";

beforeEach(() => {
  mocks.navigate.mockReset();
  mocks.workspace = { id: "workspace-1" };
  mocks.workspaceLoading = false;
  // The skip link's SidebarProvider reads the viewport through matchMedia (absent in jsdom).
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({
      matches: false,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderSettings(pathname: string, scope?: SettingsScope) {
  mocks.pathname = pathname;
  render(
    <SettingsShell scope={scope}>
      <div>Settings content</div>
    </SettingsShell>,
  );
}

describe("SettingsShell scoped heading", () => {
  const scopes: Array<[string, SettingsScope | undefined, string]> = [
    ["/dashboard/settings/account/information", undefined, "Account"],
    ["/dashboard/settings/workspace/general", undefined, "Workspace"],
    [
      "/dashboard/settings/projects/project-1/general",
      undefined,
      "Project settings",
    ],
    ["/dashboard/settings/account/pending-actions", undefined, "Account"],
    ["/dashboard/settings/workspace/request-types", undefined, "Workspace"],
    ["/god-mode", "instance", "God Mode"],
    ["/god-mode/users", undefined, "God Mode"],
    ["/dashboard/settings/workspace/request-types", "account", "Account"],
  ];

  it.each(scopes)("shows only the %s scope", (pathname, scope, title) => {
    renderSettings(pathname, scope);
    expect(screen.getAllByText(title).length).toBeGreaterThan(0);
    expect(screen.queryByRole("tablist")).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Open settings menu" }),
    ).toBeNull();
    expect(
      screen.getByRole("button", { name: "translated menu label" }),
    ).toBeInTheDocument();
  });
});

describe("SettingsShell headings (UAT re-audit: one h1 per page)", () => {
  it("leaves the page's h1 to the settings page itself", () => {
    renderSettings("/dashboard/settings/projects/project-1/general");
    // The shell names the settings area but is not a heading, so a page's own
    // "General Settings" h1 is the only one (axe page-has-heading-one / one-h1 rule).
    expect(screen.queryAllByRole("heading", { level: 1 })).toHaveLength(0);
    expect(screen.getAllByText("Project settings").length).toBeGreaterThan(0);
  });
});

describe("SettingsShell back link (L-03)", () => {
  it("returns project settings to that project's board", () => {
    mocks.projects = [{ id: "project-1", slug: "SUP" }];
    renderSettings("/dashboard/settings/projects/project-1/general");
    fireEvent.click(screen.getByRole("button", { name: "Back to Project" }));
    expect(mocks.navigate).toHaveBeenCalledWith({
      href: "/agent/projects/SUP/work?layout=board&sort=position&dir=asc",
    });
  });

  it("returns the other scopes to the workspace", () => {
    mocks.projects = [{ id: "project-1", slug: "SUP" }];
    renderSettings("/dashboard/settings/workspace/general");
    fireEvent.click(screen.getByRole("button", { name: "Back to Workspace" }));
    expect(mocks.navigate).toHaveBeenCalledWith({ to: "/agent" });
  });

  it("disables Back to Workspace with an explanatory tooltip wrapper when no workspace exists", () => {
    mocks.workspace = undefined;
    renderSettings("/god-mode", "instance");
    const button = screen.getByRole("button", { name: "Back to Workspace" });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute(
      "aria-description",
      "You are not a member of any workspace yet.",
    );
    expect(
      button.closest(
        'span.hidden.lg\\:inline-flex[data-slot="tooltip-trigger"]',
      ),
    ).not.toBeNull();
  });

  it("omits the no-workspace tooltip while active workspace membership is still loading", () => {
    mocks.workspace = undefined;
    mocks.workspaceLoading = true;
    renderSettings("/god-mode", "instance");
    const button = screen.getByRole("button", { name: "Back to Workspace" });
    expect(button).toBeDisabled();
    expect(button).not.toHaveAttribute("aria-description");
    expect(button.closest('[data-slot="tooltip-trigger"]')).toBeNull();
  });
});

describe("SettingsShell landmarks (a11y #11, #13)", () => {
  it.each([
    ["/dashboard/settings/workspace/general", undefined],
    ["/god-mode/organisations", "instance" as const],
  ])("starts %s with a skip link to its one main", (pathname, scope) => {
    renderSettings(pathname, scope);
    const skipLink = screen.getByRole("link", {
      name: "common:a11y.skipToContent",
    });
    const banner = screen.getByRole("banner");
    expect(banner).toContainElement(skipLink);
    const mains = screen.getAllByRole("main");
    expect(mains).toHaveLength(1);
    // It targets the frame's content column past the settings menu; this test's frame has
    // none, so the click falls back to the shell's one main.
    expect(skipLink).toHaveAttribute("href", "#settings-content");
    expect(mains[0]).toHaveTextContent("Settings content");

    // First Tab stop: nothing focusable precedes the skip link.
    const focusables = document.querySelectorAll<HTMLElement>(
      "a[href], button:not([disabled]), [tabindex]:not([tabindex='-1'])",
    );
    expect(focusables[0]).toBe(skipLink);

    fireEvent.click(skipLink);
    expect(document.activeElement).toBe(mains[0]);
  });

  it("keeps the area title inside the banner landmark", () => {
    renderSettings("/god-mode/organisations", "instance");
    const banner = screen.getByRole("banner");
    expect(banner).toHaveTextContent("God Mode");
    expect(banner).toContainElement(
      screen.getByRole("button", { name: "translated menu label" }),
    );
  });
});

// UX-10: at a 768 px tablet the settings menu column took 280 px beside the page.
describe("SettingsShell below lg", () => {
  it("uses the compact settings menu below lg (1024 px)", () => {
    renderSettings("/dashboard/settings/workspace/members");
    expect(mocks.useIsMobile).toHaveBeenCalledWith(1024);
    const menuButton = screen.getByRole("button", {
      name: "translated menu label",
    });
    expect(menuButton).toHaveClass("lg:hidden");
    expect(menuButton).not.toHaveClass("md:hidden");
    expect(
      screen.getByRole("button", { name: "Back to Workspace" }),
    ).toHaveClass("hidden", "lg:inline-flex");
  });
});
