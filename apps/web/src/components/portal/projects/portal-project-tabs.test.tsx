import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { routes } from "@/lib/portal-route-builders";
import {
  PORTAL_PROJECT_TABS,
  type PortalProjectTab,
  parsePortalProjectDetailSearch,
  parsePortalProjectTabSearch,
} from "@/lib/portal-route-search";
import {
  PortalProjectTabs,
  resolvePortalProjectTab,
} from "./portal-project-tabs";

vi.mock("@/lib/i18n/portal-translation", () => ({
  usePortalTranslation: () => ({ t: (key: string) => key, i18n: {} }),
}));

const all = Object.fromEntries(
  PORTAL_PROJECT_TABS.map((tab) => [tab, true]),
) as Record<PortalProjectTab, boolean>;

describe("portal project tab search", () => {
  it("comes from ?tab= and defaults to overview", () => {
    expect(parsePortalProjectTabSearch({ tab: "work" })).toEqual({
      tab: "work",
    });
    expect(parsePortalProjectTabSearch({})).toEqual({});
    expect(resolvePortalProjectTab(undefined, all)).toBe("overview");
  });

  it("drops an unknown tab", () => {
    expect(parsePortalProjectTabSearch({ tab: "admin" })).toEqual({});
    expect(parsePortalProjectTabSearch({ tab: ["work"] })).toEqual({});
    expect(parsePortalProjectTabSearch(null)).toEqual({});
  });

  it("does not accept the home page's projects and services values", () => {
    expect(parsePortalProjectTabSearch({ tab: "projects" })).toEqual({});
    expect(parsePortalProjectTabSearch({ tab: "services" })).toEqual({});
  });

  it("keeps the case filters and project beside the tab", () => {
    expect(
      parsePortalProjectDetailSearch({
        tab: "requests",
        scope: "all",
        status: "received",
        project: "CON",
      }),
    ).toEqual({
      tab: "requests",
      scope: "all",
      status: "received",
      project: "CON",
    });
  });

  it("writes the tab into the page URL and leaves Overview out", () => {
    expect(routes.portalProject.build({ projectKey: "CON" })).toBe(
      "/projects/CON",
    );
    expect(
      routes.portalProject.build({ projectKey: "CON" }, { tab: "overview" }),
    ).toBe("/projects/CON");
    expect(
      routes.portalProject.build(
        { projectKey: "CON" },
        { tab: "documents", scope: "all" },
      ),
    ).toBe("/projects/CON?scope=all&tab=documents");
  });
});

describe("PortalProjectTabs", () => {
  it("hides a tab with no content and falls back from a hidden one", () => {
    const visible = { ...all, work: false, milestones: false };
    expect(resolvePortalProjectTab("work", visible)).toBe("overview");
    expect(resolvePortalProjectTab("documents", visible)).toBe("documents");
    render(
      <PortalProjectTabs tab="work" onTab={() => undefined} visible={visible}>
        <p>panel</p>
      </PortalProjectTabs>,
    );
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
      "projects.detail.tabs.overview",
      "projects.detail.tabs.requests",
      "projects.detail.tabs.documents",
    ]);
    expect(
      screen.getByRole("tab", {
        name: "projects.detail.tabs.overview",
        selected: true,
      }),
    ).toBeInTheDocument();
    expect(screen.getByText("panel")).toBeInTheDocument();
  });

  it("reports the clicked tab and nothing else", () => {
    const onTab = vi.fn();
    render(
      <PortalProjectTabs tab="overview" onTab={onTab} visible={all}>
        <p>panel</p>
      </PortalProjectTabs>,
    );
    fireEvent.click(
      screen.getByRole("tab", { name: "projects.detail.tabs.milestones" }),
    );
    expect(onTab).toHaveBeenCalledWith("milestones");
  });

  it("moves focus between tabs with the arrow keys", async () => {
    const onTab = vi.fn();
    render(
      <PortalProjectTabs tab="overview" onTab={onTab} visible={all}>
        <p>panel</p>
      </PortalProjectTabs>,
    );
    const overview = screen.getByRole("tab", {
      name: "projects.detail.tabs.overview",
    });
    overview.focus();
    fireEvent.keyDown(overview, { key: "ArrowRight" });
    await waitFor(() =>
      expect(
        screen.getByRole("tab", { name: "projects.detail.tabs.requests" }),
      ).toHaveFocus(),
    );
  });
});
