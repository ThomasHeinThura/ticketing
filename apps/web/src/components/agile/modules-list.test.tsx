import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModuleList } from "@/fetchers/agile";
import { headingLevels } from "@/test/headings";

const mocks = vi.hoisted(() => ({
  getModules: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children?: React.ReactNode }) => (
    <a href="/">{children}</a>
  ),
  useParams: () => ({ projectKey: "PROJ" }),
}));
vi.mock("react-i18next", async () => ({
  ...(await vi.importActual<typeof import("react-i18next")>("react-i18next")),
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options ? `${key} ${JSON.stringify(options)}` : key,
    i18n: { language: "en-US" },
  }),
}));
vi.mock("@/components/page-title", () => ({ default: () => null }));
vi.mock("./use-can-manage-project-features", () => ({
  useCanManageProjectFeatures: () => false,
}));
vi.mock("@/fetchers/agile", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/fetchers/agile")>()),
  getModules: (...args: unknown[]) => mocks.getModules(...args),
}));

import { FeatureDisabledError } from "@/fetchers/agile";
import { ModulesList } from "./modules-list";

function listOf(): ModuleList {
  return {
    data: [
      {
        id: "m1",
        workspaceId: "w1",
        projectId: "p1",
        name: "Core Auth",
        description: null,
        state: "started",
        startDate: "2026-10-01",
        targetDate: "2026-10-31",
        leadId: null,
        lead: null,
        version: 1,
        progress: { total: 4, completed: 2, remaining: 2, percent: 50 },
        forecast: { status: "no_history" },
      },
    ] as unknown as ModuleList["data"],
    meta: { canManage: true, leadCandidates: [] },
  };
}

function renderList() {
  return render(
    <QueryClientProvider
      client={
        new QueryClient({
          defaultOptions: { queries: { retry: false, retryDelay: 0 } },
        })
      }
    >
      <ModulesList projectKey="HELP" />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  mocks.getModules.mockReset();
});

describe("ModulesList", () => {
  it("keeps one level-1 heading while loading and when loaded", async () => {
    mocks.getModules.mockReturnValue(new Promise(() => {}));
    const loadingView = renderList();
    expect(
      screen.getByRole("heading", { name: "modules.title", level: 1 }),
    ).toBeTruthy();
    expect(headingLevels()).toEqual([1]);
    loadingView.unmount();

    mocks.getModules.mockResolvedValue(listOf());
    renderList();
    expect(await screen.findByText("Core Auth")).toBeTruthy();
    expect(headingLevels()).toEqual([1]);
  });

  it("shows the off state when the feature is disabled", async () => {
    mocks.getModules.mockRejectedValue(new FeatureDisabledError());
    renderList();
    expect(await screen.findByTestId("feature-off-modules")).toBeTruthy();
    expect(headingLevels()).toEqual([1]);
  });

  it("keeps one level-1 heading when the modules list fails to load", async () => {
    mocks.getModules.mockRejectedValue(new Error("load error"));
    renderList();
    expect(await screen.findByText("modules.loadFailed")).toBeTruthy();
    expect(
      screen.getByRole("heading", { name: "modules.title", level: 1 }),
    ).toBeTruthy();
    expect(headingLevels()).toEqual([1]);
  });
});
