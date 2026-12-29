import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CycleList } from "@/fetchers/agile";
import { headingLevels } from "@/test/headings";

const mocks = vi.hoisted(() => ({
  getCycles: vi.fn(),
  kind: "project" as "project" | "managed_service",
  getResolvedFeatures: vi.fn(),
  projectId: undefined as string | undefined,
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children?: React.ReactNode }) => (
    <a href="/">{children}</a>
  ),
}));
vi.mock("react-i18next", async () => ({
  ...(await vi.importActual<typeof import("react-i18next")>("react-i18next")),
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options ? `${key} ${JSON.stringify(options)}` : key,
    i18n: { language: "en-US" },
  }),
}));
vi.mock("@/hooks/queries/agile/use-project-by-key", () => ({
  default: () => ({ project: { id: mocks.projectId, kind: mocks.kind } }),
}));
vi.mock("@/components/page-title", () => ({ default: () => null }));
vi.mock("./use-can-manage-project-features", () => ({
  useCanManageProjectFeatures: () => false,
}));
vi.mock("@/fetchers/agile", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/fetchers/agile")>()),
  getCycles: (...args: unknown[]) => mocks.getCycles(...args),
  getResolvedFeatures: (...args: unknown[]) =>
    mocks.getResolvedFeatures(...args),
}));

import { FeatureDisabledError } from "@/fetchers/agile";
import { CyclesList } from "./cycles-list";

const bucket = { count: 0, points: 0 };
function listOf(): CycleList {
  return {
    data: [
      {
        id: "c1",
        workspaceId: "w1",
        projectId: "p1",
        name: "Sprint 4",
        startDate: "2026-10-05",
        endDate: "2026-10-19",
        status: "active",
        completedAt: null,
        version: 1,
        summary: {
          unit: "points",
          total: { count: 3, points: 10 },
          completed: { count: 1, points: 4 },
          inProgress: bucket,
          notStarted: bucket,
          cancelled: bucket,
          unestimated: { count: 1, share: 0.33 },
        },
      },
    ],
    meta: {
      unit: "points",
      velocity: {
        status: "insufficient_data",
        cycles: 1,
        reason: "fewer_than_three",
      },
      incompletePolicy: "backlog",
      canManage: true,
      today: "2026-10-10",
    },
  } as unknown as CycleList;
}

const cyclesFeature = (enabled: boolean) => [
  { key: "feature.cycles", enabled },
];

function renderList(seed?: (client: QueryClient) => void) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, retryDelay: 0 } },
  });
  seed?.(client);
  render(
    <QueryClientProvider client={client}>
      <CyclesList projectKey="HELP" />
    </QueryClientProvider>,
  );
  return client;
}

afterEach(() => {
  cleanup();
  mocks.getCycles.mockReset();
  mocks.kind = "project";
  mocks.getResolvedFeatures.mockReset();
  mocks.projectId = undefined;
});

describe("CyclesList", () => {
  it("shows insufficient data, never a velocity from fewer than three cycles", async () => {
    const list = listOf();
    mocks.getCycles.mockResolvedValue({
      ...list,
      meta: {
        unit: "points",
        velocity: {
          status: "insufficient_data",
          cycles: 1,
          reason: "fewer_than_three",
        },
        incompletePolicy: "backlog",
        canManage: true,
        today: "2026-10-10",
      },
    });
    renderList();
    expect(await screen.findByTestId("velocity-insufficient")).toBeTruthy();
    expect(screen.queryByTestId("velocity-value")).toBeNull();
    expect(screen.getByText("cycles.status.active")).toBeTruthy();
    expect(screen.getByText(/summary.unestimated/)).toBeTruthy();
    expect(screen.getByRole("button", { name: /cycles.create/ })).toBeTruthy();
  });

  it("keeps a managed service's cycles visible with a warning and no create button", async () => {
    mocks.kind = "managed_service";
    mocks.getCycles.mockResolvedValue(listOf());
    renderList();
    expect(await screen.findByText("Sprint 4")).toBeTruthy();
    expect(screen.getByTestId("managed-service-unused-notice")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /cycles.create/ })).toBeNull();
  });

  it("explains when the latest-three window includes a late snapshot", async () => {
    const list = listOf();
    mocks.getCycles.mockResolvedValue({
      ...list,
      meta: {
        ...list.meta,
        velocity: {
          status: "insufficient_data",
          cycles: 3,
          reason: "late_snapshot",
        },
      },
    });
    renderList();
    expect(
      await screen.findByText("cycles.velocity.lateSnapshot"),
    ).toBeTruthy();
  });

  it("shows the velocity once three cycles have completed", async () => {
    mocks.getCycles.mockResolvedValue({
      data: [],
      meta: {
        unit: "points",
        velocity: { status: "ok", unit: "points", value: 21.5, cycles: 3 },
        incompletePolicy: "backlog",
        canManage: false,
        today: "2026-10-10",
      },
    });
    renderList();
    expect((await screen.findByTestId("velocity-value")).textContent).toContain(
      "21.5",
    );
    expect(screen.getByTestId("cycles-empty")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /cycles.create/ })).toBeNull();
  });

  it("shows the off state when the feature is disabled", async () => {
    mocks.getCycles.mockRejectedValue(new FeatureDisabledError());
    renderList();
    expect(await screen.findByTestId("feature-off-cycles")).toBeTruthy();
    // The off state is the whole page, so its title is the page's one h1.
    expect(headingLevels()).toEqual([1]);
  });

  it("shows the off state without requesting cycles once the feature read says off", async () => {
    mocks.projectId = "p1";
    // A read already answered (a warm cache) is authoritative: no cycles request at all.
    renderList((client) =>
      client.setQueryData(["agile", "features", "p1"], cyclesFeature(false)),
    );
    expect(await screen.findByTestId("feature-off-cycles")).toBeTruthy();
    expect(mocks.getCycles).not.toHaveBeenCalled();
  });

  it("shows the off state when a cold feature read answers off", async () => {
    mocks.projectId = "p1";
    mocks.getCycles.mockRejectedValue(new FeatureDisabledError());
    mocks.getResolvedFeatures.mockResolvedValue(cyclesFeature(false));
    renderList();
    expect(await screen.findByTestId("feature-off-cycles")).toBeTruthy();
  });

  it("still lists cycles when the feature read fails (real hook, fail open to the cycles request)", async () => {
    mocks.projectId = "p1";
    mocks.getResolvedFeatures.mockRejectedValue(new Error("features down"));
    mocks.getCycles.mockResolvedValue(listOf());
    renderList();
    expect(await screen.findByText("cycles.status.active")).toBeTruthy();
    expect(screen.queryByTestId("feature-off-cycles")).toBeNull();
  });

  it("keeps the list when a background feature refetch fails", async () => {
    mocks.projectId = "p1";
    mocks.getResolvedFeatures.mockResolvedValueOnce(cyclesFeature(true));
    mocks.getCycles.mockResolvedValue(listOf());
    const client = renderList();
    expect(await screen.findByText("cycles.status.active")).toBeTruthy();
    mocks.getResolvedFeatures.mockRejectedValue(new Error("features down"));
    await act(async () => {
      await client.refetchQueries({ queryKey: ["agile", "features"] });
    });
    expect(screen.getByText("cycles.status.active")).toBeTruthy();
    expect(screen.queryByTestId("feature-off-cycles")).toBeNull();
  });

  it("keeps one level-1 heading while the cycles list is loading", () => {
    mocks.getCycles.mockReturnValue(new Promise(() => {}));
    renderList();
    expect(
      screen.getByRole("heading", { name: "cycles.title", level: 1 }),
    ).toBeTruthy();
    expect(headingLevels()).toEqual([1]);
  });

  it("keeps one level-1 heading when the cycles list fails to load", async () => {
    mocks.getCycles.mockRejectedValue(new Error("load error"));
    renderList();
    expect(await screen.findByText("cycles.loadFailed")).toBeTruthy();
    expect(
      screen.getByRole("heading", { name: "cycles.title", level: 1 }),
    ).toBeTruthy();
    expect(headingLevels()).toEqual([1]);
  });
});
