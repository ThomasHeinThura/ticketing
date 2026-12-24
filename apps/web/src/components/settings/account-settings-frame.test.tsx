import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccountSettingsFrame } from "./account-settings-frame";

const state = vi.hoisted(() => ({
  pathname: "/dashboard/settings/account/information",
  filter: "",
}));
const location = state;

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    to,
    children,
    ...props
  }: React.ComponentProps<"a"> & { to: string }) => (
    <a href={to} {...props}>
      {children}
    </a>
  ),
  useLocation: () => location,
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));
vi.mock("@/components/SettingsSidebar", () => ({
  useSettingsSidebarFilter: () => state.filter.toLocaleLowerCase(),
  default: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock("@/components/providers/auth-provider/hooks/use-auth", () => ({
  default: () => ({
    user: { name: "Ada Lovelace", email: "ada@example.test" },
  }),
}));

afterEach(() => {
  cleanup();
  location.pathname = "/dashboard/settings/account/information";
  state.filter = "";
});

describe("AccountSettingsFrame (L-03)", () => {
  it("lists every account page, including Security and Pending actions", () => {
    render(<AccountSettingsFrame>content</AccountSettingsFrame>);

    const links = screen
      .getAllByRole("link")
      .map((link) => [link.textContent, link.getAttribute("href")]);
    expect(links).toEqual([
      ["settings:information", "/dashboard/settings/account/information"],
      ["settings:notifications", "/dashboard/settings/account/notifications"],
      ["settings:preferences", "/dashboard/settings/account/preferences"],
      ["settings:security", "/dashboard/settings/account/security"],
      [
        "navigation:sidebar.pendingActions",
        "/dashboard/settings/account/pending-actions",
      ],
      ["settings:apiKeys", "/dashboard/settings/account/developer"],
    ]);
  });

  it("filters the API keys item and hides the Developer heading when it does not match", () => {
    state.filter = "no-match";
    render(<AccountSettingsFrame>content</AccountSettingsFrame>);
    expect(screen.queryByRole("link", { name: "settings:apiKeys" })).toBeNull();
    expect(screen.queryByText("settings:developer")).toBeNull();
  });

  it("makes the scrolling content a focusable, named region", () => {
    render(<AccountSettingsFrame>content</AccountSettingsFrame>);
    const region = screen.getByRole("region", { name: "settings:account" });
    expect(region).toHaveAttribute("tabindex", "0");
    expect(region).toHaveClass("overflow-y-auto");
    expect(region).toHaveTextContent("content");
  });

  it("marks Security as the current page on the security URL", () => {
    location.pathname = "/dashboard/settings/account/security";
    render(<AccountSettingsFrame>content</AccountSettingsFrame>);

    expect(
      screen.getByRole("link", {
        name: "settings:security",
      }).className,
    ).toContain("bg-sidebar-accent");
    expect(
      screen.getByRole("link", {
        name: "settings:information",
      }).className,
    ).not.toContain("bg-sidebar-accent");
  });

  it("puts the settings menu in a named navigation landmark (UAT re-audit)", () => {
    render(<AccountSettingsFrame>content</AccountSettingsFrame>);
    const nav = screen.getByRole("navigation", { name: "settings:account" });
    expect(within(nav).getAllByRole("link")).toHaveLength(6);
  });
});
