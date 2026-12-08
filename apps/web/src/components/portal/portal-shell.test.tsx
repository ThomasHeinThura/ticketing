import en from "@i18n/en-US.json";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expectNoA11yViolations } from "@taskdesk/ui/test/a11y";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { createInstance } from "i18next";
import type { ReactNode } from "react";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useUserPreferencesStore } from "@/store/user-preferences";
import PortalLayout from "./portal-layout";
import { portalLazyContent } from "./portal-lazy-content";

const human = vi.hoisted(() => ({
  translate: undefined as undefined | ((key: string) => string),
}));
const location = vi.hoisted(() => ({ pathname: "/", search: {} }));
const navigate = vi.hoisted(() => vi.fn());
const signOut = vi.hoisted(() => vi.fn());
const getPortalProjects = vi.hoisted(() => vi.fn());
const getPortalAnnouncements = vi.hoisted(() => vi.fn());
const getPortalCases = vi.hoisted(() =>
  vi.fn().mockResolvedValue({
    cases: [],
    page: { nextCursor: null, hasMore: false },
    meta: { total: 0 },
  }),
);

vi.mock("@tanstack/react-router", async () => {
  const React = await vi.importActual<typeof import("react")>("react");
  return {
    useLocation: (options?: {
      select?: (value: typeof location) => unknown;
    }) => (options?.select ? options.select(location) : location),
    useNavigate: () => navigate,
    Link: React.forwardRef<
      HTMLAnchorElement,
      React.AnchorHTMLAttributes<HTMLAnchorElement> & { to: string }
    >(({ children, to, ...props }, ref) => (
      <a href={to} ref={ref} {...props}>
        {children}
      </a>
    )),
  };
});

vi.mock("@/lib/i18n/portal-translation", () => ({
  usePortalTranslation: () => ({
    t: (key: string, options?: { name?: string }) =>
      human.translate?.(key) ??
      (options?.name ? `${key} ${options.name}` : key),
    i18n: {},
  }),
  getDefaultPortalTerm: () => "Requests",
}));

vi.mock("@/fetchers/kb/portal", () => ({
  getPortalKb: vi.fn().mockResolvedValue({ data: [], total: 1 }),
}));
vi.mock("@/fetchers/portal/cases", () => ({ getPortalCases }));
vi.mock("@/fetchers/intake", () => ({
  getPortalCatalogue: vi.fn().mockResolvedValue({ requestTypes: [] }),
}));
vi.mock("@/fetchers/portal/announcements", () => ({
  getPortalAnnouncements,
}));
vi.mock("@/fetchers/portal/projects", () => ({
  getPortalProjects,
  portalProjectKeys: {
    list: (id: string) => ["portal", id, "projects", "list"],
  },
}));
vi.mock("@/fetchers/portal-notifications", () => ({
  getPortalNotifications: vi.fn().mockResolvedValue({
    data: [],
    unreadCount: 0,
    hasMore: false,
    nextCursor: null,
  }),
}));
vi.mock("@/hooks/use-portal-notification-websocket", () => ({
  usePortalNotificationWebSocket: () => undefined,
}));
vi.mock("@/lib/portal-auth-client", () => ({
  portalAuthClient: { signOut },
}));

function setViewport(width: number) {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    value: width,
  });
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({
      matches: query.includes("max-width") && width < 768,
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  );
}

function renderShell(children: ReactNode = <h1>Page</h1>) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <PortalLayout
        portalUserId="customer-a"
        user={{
          name: "Ada Customer",
          email: "ada@example.test",
          image: null,
        }}
      >
        <div>{children}</div>
      </PortalLayout>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  location.pathname = "/";
  location.search = {};
  navigate.mockReset();
  signOut.mockReset();
  getPortalProjects.mockReset();
  getPortalAnnouncements.mockReset();
  getPortalAnnouncements.mockResolvedValue({ data: [], nextCursor: null });
  window.sessionStorage.clear();
  setViewport(1280);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("portal shell", () => {
  it("lists the customer sections with Support's children and Announcements", async () => {
    renderShell();
    const nav = await screen.findByRole("link", {
      name: "navigation.dashboard",
    });
    expect(nav).toHaveAttribute("href", "/");
    for (const [name, href] of [
      ["navigation.support", "/requests"],
      ["navigation.requests", "/requests"],
      ["navigation.catalogue", "/catalogue"],
      ["navigation.approvals", "/approvals"],
      ["navigation.knowledgeBase", "/kb"],
      // Each entry reads like the heading of the page it opens.
      ["notifications.title", "/notifications"],
      ["projects.title", "/projects"],
      ["navigation.announcements", "/announcements"],
      ["navigation.settings", "/account"],
    ])
      expect(await screen.findByRole("link", { name })).toHaveAttribute(
        "href",
        href,
      );
  });

  it("keeps Announcements active on the release notes tab", async () => {
    location.pathname = "/releases";
    renderShell();
    const announcements = await screen.findByRole("link", {
      name: "navigation.announcements",
    });
    expect(announcements).toHaveAttribute("data-active", "true");
    expect(announcements).not.toHaveAttribute("aria-current");
  });

  it("shows an active incident banner and dismisses it for the session", async () => {
    getPortalAnnouncements.mockResolvedValue({
      data: [
        {
          id: "announcement-1",
          title: "Payments degraded",
          body: "",
          severity: "incident",
          startsAt: "2030-01-01T00:00:00.000Z",
          endsAt: null,
          publishedAt: "2030-01-01T00:00:00.000Z",
        },
      ],
      nextCursor: null,
    });
    renderShell();
    const link = await screen.findByRole("link", {
      name: "Payments degraded",
    });
    expect(link).toHaveAttribute("href", "/announcements/$id");
    expect(getPortalAnnouncements).toHaveBeenCalledWith({
      limit: 3,
      severities: ["incident", "maintenance"],
    });
    fireEvent.click(
      screen.getByRole("button", {
        name: "portal:announcements.banner.dismiss",
      }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("link", { name: "Payments degraded" }),
      ).toBeNull(),
    );
    expect(
      window.sessionStorage.getItem("taskdesk.portal.dismissedAnnouncements"),
    ).toContain("announcement-1");
  });

  it("shows no banner when announcements do not answer", async () => {
    getPortalAnnouncements.mockRejectedValue(new Error("feature off"));
    renderShell();
    await screen.findByRole("link", { name: "navigation.settings" });
    await waitFor(() => expect(getPortalAnnouncements).toHaveBeenCalled());
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps Support active on a request detail without claiming the page", async () => {
    location.pathname = "/submissions/SUB-7";
    renderShell();
    const support = await screen.findByRole("link", {
      name: "navigation.support",
    });
    expect(support).toHaveAttribute("data-active", "true");
    expect(support).not.toHaveAttribute("aria-current");
    expect(
      screen.getByRole("link", { name: "navigation.requests" }),
    ).toHaveAttribute("data-active", "true");
    expect(
      screen.getByRole("link", { name: "navigation.dashboard" }),
    ).not.toHaveAttribute("data-active", "true");
  });

  it("marks the exact page current", async () => {
    location.pathname = "/approvals";
    renderShell();
    expect(
      await screen.findByRole("link", { name: "navigation.approvals" }),
    ).toHaveAttribute("aria-current", "page");
  });

  it("opens the combined help results from the top-bar search and offers Get help", async () => {
    renderShell();
    const search = await screen.findByRole("searchbox", {
      name: "shell.search.label",
    });
    expect(screen.getByRole("link", { name: "shell.getHelp" })).toHaveAttribute(
      "href",
      "/catalogue",
    );
    const themeSwitch = screen.getByRole("switch", { name: "shell.theme" });
    expect(themeSwitch).toBeInTheDocument();
    expect(themeSwitch).toHaveAttribute(
      "aria-description",
      useUserPreferencesStore.getState().theme === "light"
        ? "commandPalette.lightTheme"
        : "commandPalette.darkTheme",
    );
    fireEvent.change(search, { target: { value: "  vpn access " } });
    fireEvent.submit(search.closest("form") as HTMLFormElement);
    // Not the request-type filter alone: articles, request types and the customer's requests.
    const dialog = await screen.findByRole("dialog", {
      name: "shell.search.label",
    });
    expect(
      within(dialog).getByRole("combobox", { name: "shell.search.label" }),
    ).toHaveValue("vpn access");
    await waitFor(() =>
      expect(getPortalCases).toHaveBeenCalledWith({
        scope: "mine",
        q: "vpn access",
        limit: 5,
      }),
    );
    expect(navigate).not.toHaveBeenCalledWith(
      expect.objectContaining({ to: "/catalogue" }),
    );
  });

  it("shows the project selector only when the organisation has two or more projects", async () => {
    const project = (key: string, name: string) => ({
      key,
      name,
      kind: "project",
      status: "active",
      health: null,
      counts: { actionRequired: 0, outstanding: 0 },
    });
    getPortalProjects.mockResolvedValue({ data: [project("CON", "Contoso")] });
    const single = renderShell();
    await screen.findByRole("link", { name: "shell.getHelp" });
    await waitFor(() => expect(getPortalProjects).toHaveBeenCalled());
    expect(
      screen.queryByRole("button", { name: /shell\.projectSelector\.label/ }),
    ).toBeNull();
    single.unmount();
    getPortalProjects.mockResolvedValue({
      data: [project("CON", "Contoso"), project("OPS", "Operations")],
    });
    renderShell();
    expect(
      await screen.findByRole("button", {
        name: /shell\.projectSelector\.label/,
      }),
    ).toBeInTheDocument();
  });

  it("shows the customer in the avatar menu and reports a refused sign-out", async () => {
    signOut.mockResolvedValue({ data: null, error: { status: 500 } });
    renderShell();
    fireEvent.click(
      await screen.findByRole("button", {
        name: /shell\.userMenu\.label Ada Customer$/,
      }),
    );
    const menu = await screen.findByRole("menu");
    // WCAG 2.5.3: the avatar shows "AC", so the trigger name starts with it.
    expect(
      screen.getByRole("button", { name: /^AC shell\.userMenu\.label/ }),
    ).toBeInTheDocument();
    expect(within(menu).getByText("Ada Customer")).toBeInTheDocument();
    expect(within(menu).getByText("ada@example.test")).toBeInTheDocument();
    fireEvent.click(
      within(menu).getByRole("menuitem", { name: "navigation.settings" }),
    );
    expect(navigate).toHaveBeenCalledWith({ to: "/account" });
  });

  it("keeps Get help a quiet secondary beside the page's primary action (CP-9)", async () => {
    renderShell();
    const help = await screen.findByRole("link", { name: "shell.getHelp" });
    expect(help.className).not.toMatch(/(^|\s)bg-primary(\s|$)/);
    // Secondary actions are tonal (outline variant), not bordered boxes (27 Nov 2026).
    expect(help.className).toMatch(/(^|\s)bg-secondary(\s|$)/);
    // From sm up the theme switch stays in the top bar and the avatar menu has no theme item.
    const themeSwitch = screen.getByRole("switch", { name: "shell.theme" });
    expect(themeSwitch).toBeInTheDocument();
    expect(themeSwitch).toHaveAttribute(
      "aria-description",
      useUserPreferencesStore.getState().theme === "light"
        ? "commandPalette.lightTheme"
        : "commandPalette.darkTheme",
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: /shell\.userMenu\.label Ada Customer$/,
      }),
    );
    await screen.findByRole("menu");
    expect(screen.queryByRole("menuitem", { name: "shell.theme" })).toBeNull();
  });

  it("moves the theme switch into the avatar menu on a phone and names the help icon (P6)", async () => {
    setViewport(390);
    useUserPreferencesStore.getState().setTheme("dark");
    renderShell();
    const help = await screen.findByRole("link", { name: "shell.getHelp" });
    expect(within(help).getByText("shell.getHelp")).toHaveClass(
      "max-sm:sr-only",
    );
    await waitFor(() =>
      expect(screen.queryByRole("switch", { name: "shell.theme" })).toBeNull(),
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: /shell\.userMenu\.label Ada Customer$/,
      }),
    );
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "shell.theme" }),
    );
    expect(useUserPreferencesStore.getState().theme).toBe("light");
  });

  it("signs out from the avatar menu and keeps the failure visible", async () => {
    signOut.mockResolvedValue({ data: null, error: { status: 500 } });
    renderShell();
    fireEvent.click(
      await screen.findByRole("button", {
        name: /shell\.userMenu\.label Ada Customer$/,
      }),
    );
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "navigation.signOut" }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "navigation.signOutFailed",
    );
    expect(navigate).not.toHaveBeenCalled();
  });

  it("collapses the navigation into a closed sheet on mobile", async () => {
    setViewport(375);
    renderShell();
    await screen.findByRole("link", { name: "shell.getHelp" });
    expect(
      screen.queryByRole("link", { name: "navigation.dashboard" }),
    ).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: "common:a11y.toggleSidebar" }),
    );
    expect(
      await screen.findByRole("link", { name: "navigation.dashboard" }),
    ).toBeVisible();
  });

  it("starts with a skip link to the shell's one main and names the navigation", async () => {
    renderShell();
    await screen.findByRole("link", { name: "navigation.dashboard" });
    // WCAG 2.4.1: the first focusable element bypasses the sidebar.
    const skip = screen.getByRole("link", {
      name: "common:a11y.skipToContent",
    });
    const firstFocusable = document.querySelector<HTMLElement>(
      "a[href], button:not([disabled]), [tabindex]:not([tabindex='-1'])",
    );
    expect(firstFocusable).toBe(skip);
    // Pages render inside the inset, so the shell's inset is the page's only main.
    expect(screen.getAllByRole("main")).toHaveLength(1);
    const main = screen.getByRole("main");
    skip.focus();
    fireEvent.click(skip);
    expect(main).toHaveFocus();
    expect(screen.getAllByRole("navigation").length).toBeGreaterThan(0);
  });

  it("has no serious or critical axe violations (G4)", async () => {
    const { container } = renderShell();
    await screen.findByRole("link", { name: "navigation.announcements" });
    await screen.findByRole("link", { name: "shell.getHelp" });
    // G4 with the shared @taskdesk/ui axe helper; `baseElement` would add portalled menus.
    await expectNoA11yViolations(container, { impact: "serious-or-critical" });
    // The check is live: an unnamed link in the same document fails it.
    const probe = document.createElement("div");
    probe.append(Object.assign(document.createElement("a"), { href: "/x" }));
    document.body.append(probe);
    await expect(expectNoA11yViolations(probe)).rejects.toThrow();
    probe.remove();
  });
});

it("loads the deferred portal layout and renders translated navigation", async () => {
  const instance = createInstance();
  await instance.init({
    lng: "en-US",
    resources: { "en-US": en },
    defaultNS: "portal",
  });
  human.translate = (key) => instance.t(key);
  try {
    const module = await import("./portal-layout");
    expect(module.default).toBe(PortalLayout);
    renderShell();
    expect(await screen.findByText("Projects")).toBeVisible();
    expect(document.body.textContent).not.toMatch(/portal:[\w.]+/);
  } finally {
    human.translate = undefined;
  }
});

it.each([
  "sidebar",
  "topbar",
  "announcements",
  "feature-off",
  "project-selector",
  "search-dialog",
] as const)(
  "recovers the real %s content locally after its network load fails",
  async (piece) => {
    const instance = createInstance();
    await instance.init({
      lng: "en-US",
      resources: { "en-US": en },
      defaultNS: "common",
    });
    let offline = true;
    let reject!: (error: Error) => void;
    const actual = async () => {
      if (piece === "project-selector") {
        const { default: Child } = await import("./portal-project-selector");
        return {
          default: () => (
            <div data-testid="recovered-content">
              <Child portalUserId="customer-a" />
            </div>
          ),
        };
      }
      if (piece === "search-dialog") {
        const { default: Child } = await import("./portal-search-dialog");
        return {
          default: () => (
            <div data-testid="recovered-content">
              <Child open={false} initialQuery="" onOpenChange={() => {}} />
            </div>
          ),
        };
      }
      const user = { name: "Ada", email: "ada@example.test", image: null };
      if (piece === "sidebar") {
        const { default: Child } = await import("./portal-sidebar");
        return {
          default: () => (
            <div data-testid="recovered-content">
              <Child />
            </div>
          ),
        };
      }
      if (piece === "topbar") {
        const { default: Child } = await import("./portal-topbar");
        return {
          default: () => (
            <div data-testid="recovered-content">
              <Child user={user} portalUserId="customer-a" />
            </div>
          ),
        };
      }
      if (piece === "announcements") {
        const { default: Child } = await import(
          "./announcements/portal-announcement-banner"
        );
        return {
          default: () => (
            <div data-testid="recovered-content">
              <Child />
            </div>
          ),
        };
      }
      const { PortalFeatureOff: Child } = await import("./portal-feature-off");
      return {
        default: () => (
          <div data-testid="recovered-content">
            <Child state="disabled" />
          </div>
        ),
      };
    };
    const load = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((_yes, no) => {
            reject = no;
          }),
      )
      .mockImplementation(() =>
        offline ? Promise.reject(new Error("offline")) : actual(),
      );
    const Content = portalLazyContent(load, <p>Loading content</p>);
    renderShell(
      <I18nextProvider i18n={instance}>
        <Content />
      </I18nextProvider>,
    );
    expect(screen.getByText("Loading content")).toBeVisible();
    reject(new Error("offline"));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      en.common.error.messages.unknown,
    );
    expect(screen.getByRole("main")).toBeVisible();
    offline = false;
    fireEvent.click(
      screen.getByRole("button", { name: en.common.actions.retry }),
    );
    expect(await screen.findByTestId("recovered-content")).toBeVisible();
  },
);
