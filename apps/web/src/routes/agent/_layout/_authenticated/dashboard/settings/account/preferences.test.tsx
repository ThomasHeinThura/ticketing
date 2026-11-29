import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ComponentType } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthContext } from "@/components/providers/auth-provider";
import { UserPreferencesEffects } from "@/components/providers/user-preferences-effects";
import { useUserPreferencesStore } from "@/store/user-preferences";
import { Route } from "./preferences";

const patchUserSettings = vi.hoisted(() => vi.fn());
vi.mock("@/fetchers/user-settings/user-settings", () => ({
  getUserSettings: vi.fn(),
  patchUserSettings,
}));
vi.mock("@/components/settings/settings-history", () => ({
  SettingsHistory: ({ target }: { target: { section: string } }) => (
    <div data-testid="preferences-history">{target.section}</div>
  ),
}));
vi.mock("@/lib/auth-client", () => ({
  authClient: {
    useSession: () => ({
      data: { user: { id: "user-1" }, session: { id: "session-1" } },
    }),
    getSession: async () => ({
      data: { user: { id: "user-1" }, session: { id: "session-1" } },
      error: null,
    }),
  },
}));
vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: Record<string, unknown>) => options,
}));
const localeState = vi.hoisted(() => ({
  locale: "en-US",
  setLocale: vi.fn(),
}));
vi.mock("@/hooks/use-locale", () => ({
  useLocale: () => localeState,
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const PreferencesPage = (Route as unknown as { component: ComponentType })
  .component;

function pick(option: HTMLElement) {
  fireEvent.pointerDown(option);
  fireEvent.mouseDown(option);
  fireEvent.pointerUp(option);
  fireEvent.mouseUp(option);
  fireEvent.click(option);
}

describe("preferences page density setter (#673)", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValue(new Error("offline test")),
    );
    localStorage.clear();
    patchUserSettings.mockReset();
    patchUserSettings.mockResolvedValue({});
    useUserPreferencesStore.setState({ compactMode: false });
    document.documentElement.classList.remove("compact-mode");
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    useUserPreferencesStore.setState({ compactMode: false });
  });

  it("switches density to compact and back, toggling html.compact-mode", async () => {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <AuthContext.Provider
          value={{
            user: { id: "user-1" } as never,
            isLoading: false,
            refetchUser: async () => {},
          }}
        >
          <UserPreferencesEffects />
          <PreferencesPage />
        </AuthContext.Provider>
      </QueryClientProvider>,
    );
    expect(document.documentElement).not.toHaveClass("compact-mode");
    expect(await screen.findByTestId("preferences-history")).toHaveTextContent(
      "preferences",
    );
    expect(document.title).toContain("settings:preferencesPage.title");

    for (const label of [
      "theme",
      "language",
      "firstDayOfWeek",
      "defaultView",
      "density",
    ]) {
      expect(
        screen.getByRole("combobox", {
          name: `settings:preferencesPage.${label}`,
        }),
      ).toBeInTheDocument();
    }
    for (const label of [
      "sidebarDefault",
      "taskNumbers",
      "assignees",
      "dueDates",
      "labels",
      "priority",
    ]) {
      expect(
        screen.getByRole("switch", {
          name: `settings:preferencesPage.${label}`,
        }),
      ).toBeInTheDocument();
    }

    fireEvent.click(
      screen.getByRole("combobox", { name: "settings:preferencesPage.theme" }),
    );
    pick(
      await screen.findByRole("option", {
        name: "settings:preferencesPage.themeLight",
      }),
    );
    expect(patchUserSettings).not.toHaveBeenCalled();

    fireEvent.click(
      screen.getByRole("switch", {
        name: "settings:preferencesPage.sidebarDefault",
      }),
    );
    expect(patchUserSettings).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("density-select"));
    pick(
      await screen.findByRole("option", {
        name: "settings:preferencesPage.densityCompact",
      }),
    );
    await waitFor(() =>
      expect(useUserPreferencesStore.getState().compactMode).toBe(true),
    );
    expect(document.documentElement).toHaveClass("compact-mode");
    // VW-6: the change is also persisted server-side.
    await waitFor(() =>
      expect(patchUserSettings).toHaveBeenCalledWith({ density: "compact" }),
    );

    fireEvent.click(screen.getByTestId("density-select"));
    pick(
      await screen.findByRole("option", {
        name: "settings:preferencesPage.densityComfortable",
      }),
    );
    await waitFor(() =>
      expect(useUserPreferencesStore.getState().compactMode).toBe(false),
    );
    expect(document.documentElement).not.toHaveClass("compact-mode");
  });
});

describe("preferences language picker (#1325)", () => {
  function renderPicker() {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <AuthContext.Provider
          value={{
            user: { id: "user-1" } as never,
            isLoading: false,
            refetchUser: async () => {},
          }}
        >
          <UserPreferencesEffects />
          <PreferencesPage />
        </AuthContext.Provider>
      </QueryClientProvider>,
    );
    const trigger = screen.getByRole("combobox", {
      name: "settings:preferencesPage.language",
    });
    fireEvent.click(trigger);
    return trigger;
  }

  afterEach(() => {
    cleanup();
    localeState.locale = "en-US";
    localeState.setLocale.mockReset();
  });

  it("lists only certified locales and switches to en-US", async () => {
    renderPicker();
    const options = await screen.findAllByRole("option", { name: /English/ });
    expect(options).toHaveLength(1);
    expect(screen.queryByRole("option", { name: /Deutsch/ })).toBeNull();
    pick(options[0]);
    await waitFor(() =>
      expect(localeState.setLocale).toHaveBeenCalledWith("en-US"),
    );
  });

  it("shows a saved hidden locale as the current value", async () => {
    localeState.locale = "de-DE";
    const trigger = renderPicker();
    expect(trigger).toHaveTextContent("Deutsch");
    expect(await screen.findAllByRole("option")).toHaveLength(2);
  });
});
