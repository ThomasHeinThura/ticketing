import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SETTINGS_CONTENT_ID } from "@/components/settings/settings-content-id";
import { headingLevels } from "@/test/headings";
import { Route } from "./god-mode";

const mocks = vi.hoisted(() => ({
  admin: false,
  navigate: vi.fn(),
  pathname: "/god-mode/users",
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: { component: React.ComponentType }) => ({
    options,
  }),
  Outlet: () => <div data-testid="god-mode-outlet">Outlet</div>,
  useLocation: () => ({ pathname: mocks.pathname }),
  useNavigate: () => mocks.navigate,
}));
vi.mock("react-i18next", async (importOriginal) => {
  const { translate } = await import("@/test/en-translation");
  return {
    ...(await importOriginal<typeof import("react-i18next")>()),
    useTranslation: (namespace?: string) => ({
      t: (key: string, options?: Record<string, unknown>) =>
        translate(
          key.includes(":") || !namespace ? key : `${namespace}:${key}`,
          options,
        ),
    }),
  };
});
vi.mock("@taskdesk/ui", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@taskdesk/ui")>();
  return { ...actual, useIsMobile: () => true };
});
vi.mock("@/hooks/use-instance-admin-signal", () => ({
  useInstanceAdminSignal: () => mocks.admin,
}));
vi.mock("@/hooks/queries/workspace/use-active-workspace", () => ({
  default: () => ({ data: { id: "ws-1" }, isLoading: false }),
}));
vi.mock("@/hooks/queries/project/use-get-projects", () => ({
  default: () => ({ data: undefined }),
}));
vi.mock("@/components/settings/instance-settings-frame", () => ({
  InstanceSettingsFrame: ({ children }: { children: ReactNode }) => (
    <div id={SETTINGS_CONTENT_ID}>{children}</div>
  ),
}));

const Component = (
  Route as unknown as { options: { component: React.ComponentType } }
).options.component;

beforeEach(() => {
  mocks.admin = false;
  mocks.navigate.mockReset();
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

describe("God Mode parent route denied state", () => {
  it("focuses #settings-content, exposes one h1, and omits the dead mobile menu button when denied", () => {
    render(<Component />);

    const skipLink = screen.getByRole("link", {
      name: "Skip to main content",
    });
    expect(screen.getByRole("banner")).toContainElement(skipLink);
    expect(skipLink).toHaveAttribute("href", `#${SETTINGS_CONTENT_ID}`);

    const deniedHeading = screen.getByRole("heading", {
      name: "Access denied",
      level: 1,
    });
    expect(headingLevels()).toEqual([1]);

    const contentTarget = document.getElementById(SETTINGS_CONTENT_ID);
    expect(contentTarget).not.toBeNull();
    expect(contentTarget).toContainElement(deniedHeading);
    expect(screen.queryByRole("button", { name: "Settings menu" })).toBeNull();
    expect(screen.queryByTestId("god-mode-outlet")).toBeNull();

    fireEvent.click(skipLink);
    expect(document.activeElement).toBe(contentTarget);
  });
});
