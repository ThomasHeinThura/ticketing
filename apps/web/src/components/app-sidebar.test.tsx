import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import jaJP from "@i18n/ja-JP.json";
import { SidebarProvider } from "@taskdesk/ui";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppSidebar } from "./app-sidebar";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => {
      if (key === "common:a11y.resizeSidebar")
        return jaJP.common.a11y.resizeSidebar;
      if (key === "common:sidebar.title") return jaJP.common.sidebar.title;
      if (key === "common:sidebar.mobileDescription")
        return jaJP.common.sidebar.mobileDescription;
      if (key === "common:actions.close") return jaJP.common.actions.close;
      return key;
    },
  }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));
vi.mock("@/components/nav-main", () => ({ NavMain: () => null }));
vi.mock("@/components/nav-projects", () => ({ NavProjects: () => null }));
vi.mock("@/components/theme-toggle-dropdown", () => ({
  ThemeToggleDropdown: () => null,
}));
vi.mock("@/components/version-display", () => ({
  VersionDisplay: () => null,
}));
vi.mock("@/components/workspace-switcher", () => ({
  WorkspaceSwitcher: () => null,
}));
vi.mock("./search", () => ({ default: () => null }));
vi.mock("@/hooks/use-keyboard-shortcuts", () => ({
  useRegisterShortcuts: () => {},
  getModifierKeyText: () => "⌘",
}));
vi.mock("@/lib/sidebar-shown", () => ({ markSidebarShown: () => {} }));

beforeEach(() => {
  vi.stubGlobal(
    "matchMedia",
    (query: string) =>
      ({
        matches: false,
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
      }) as unknown as MediaQueryList,
  );
  vi.stubGlobal("cookieStore", { set: vi.fn().mockResolvedValue(undefined) });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("AppSidebar resize accessibility label", () => {
  it("uses the dedicated localized resizeSidebar label in Japanese", () => {
    render(
      <SidebarProvider defaultOpen>
        <AppSidebar onResizePreview={() => {}} />
      </SidebarProvider>,
    );

    const rail = screen.getByTestId("sidebar-resize");
    expect(rail).toHaveAttribute("aria-label", jaJP.common.a11y.resizeSidebar);
    expect(rail.getAttribute("aria-label")).not.toMatch(/Resize|column/i);
  });

  it("localizes resizeColumn and resizeSidebar across all non-English locales", () => {
    const i18nDir = path.resolve(process.cwd(), "../../i18n");
    const files = readdirSync(i18nDir).filter(
      (file) =>
        file.endsWith(".json") &&
        file !== "schema.json" &&
        file !== "en-US.json",
    );
    expect(files).toHaveLength(18);

    for (const file of files) {
      const catalog = JSON.parse(
        readFileSync(path.join(i18nDir, file), "utf8"),
      ) as {
        common: { a11y: { resizeColumn: string; resizeSidebar: string } };
        workItems: { list: { resizeColumn: string } };
      };
      expect(catalog.common.a11y.resizeColumn).toContain("{{column}}");
      expect(catalog.common.a11y.resizeColumn).not.toBe(
        "Resize {{column}} column",
      );
      expect(
        catalog.common.a11y.resizeColumn.replace("{{column}}", ""),
      ).not.toMatch(/\bResize\b|\bcolumn\b/i);
      expect(catalog.common.a11y.resizeSidebar).not.toBe("Resize sidebar");
      expect(catalog.common.a11y.resizeSidebar).not.toMatch(
        /\bResize\b|\bcolumn\b/i,
      );
      expect(catalog.workItems.list.resizeColumn).toContain("{{column}}");
      expect(catalog.workItems.list.resizeColumn).not.toBe(
        "Resize {{column}} column",
      );
      expect(
        catalog.workItems.list.resizeColumn.replace("{{column}}", ""),
      ).not.toMatch(/\bResize\b|\bcolumn\b/i);
    }
  });
});
