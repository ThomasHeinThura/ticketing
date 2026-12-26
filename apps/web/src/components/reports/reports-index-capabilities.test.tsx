import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ReportsIndex } from "@/components/reports/reports-index";

const state = vi.hoisted(() => ({
  member: { role: "owner" } as { role: string } | undefined,
  memberLoading: false,
  capabilitiesResponse: vi.fn(),
  report: vi.fn(),
  catalogue: {
    data: {
      data: [
        {
          key: "sla_attainment",
          title: "SLA attainment",
          category: "promises",
          tier: 1,
          live: false,
          available: true,
          options: [],
        },
      ],
      meta: {},
    },
    isLoading: false,
    isError: false,
    isSuccess: true,
    error: null,
    refetch: vi.fn(),
  },
}));

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => undefined },
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children?: ReactNode }) => <a href="/">{children}</a>,
  useNavigate: () => vi.fn(),
  useRouter: () => ({
    history: { canGoBack: () => true, back: vi.fn() },
    navigate: vi.fn(),
  }),
}));
vi.mock("@taskdesk/libs", () => ({
  client: {
    capabilities: {
      $get: (...args: unknown[]) => state.capabilitiesResponse(...args),
    },
  },
}));
vi.mock("@/components/page-title", () => ({ default: () => null }));
vi.mock("@/components/providers/auth-provider/hooks/use-auth", () => ({
  default: () => ({ user: { id: "user-1" } }),
}));
vi.mock("@/hooks/queries/workspace/use-active-workspace", () => ({
  default: () => ({ data: { id: "workspace-1" }, isLoading: false }),
}));
vi.mock("@/hooks/queries/workspace-users/use-active-workspace-user", () => ({
  useGetActiveWorkspaceUser: () => ({
    data: state.member,
    isLoading: state.memberLoading,
    isFetching: state.memberLoading,
    fetchStatus: state.memberLoading ? "fetching" : "idle",
    isError: false,
  }),
}));
vi.mock("@/fetchers/feature-flags", () => ({
  getWorkspaceResolvedFeatures: async () => [
    { key: "feature.reports", enabled: true },
  ],
}));
vi.mock("@/fetchers/saved-views", () => ({
  getSavedViews: vi.fn(async () => []),
}));
vi.mock("@/hooks/queries/report", () => ({
  reportKeys: { all: (id: string) => ["reports", id] },
  useReportCatalogue: () => state.catalogue,
  useReport: (...args: unknown[]) => {
    state.report(...args);
    return {
      data: undefined,
      isLoading: false,
      isSuccess: true,
      isError: false,
      error: null,
    };
  },
}));

const clients: QueryClient[] = [];

function createClient() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, retryDelay: 0 } },
  });
  clients.push(client);
  return client;
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  state.member = { role: "owner" };
  state.memberLoading = false;
  state.capabilitiesResponse.mockResolvedValue(
    jsonResponse({ createSavedViews: true }),
  );
});

afterEach(() => {
  cleanup();
  while (clients.length > 0) {
    clients.pop()?.clear();
  }
});

describe("ReportsIndex with real useWorkspacePermission", () => {
  it.each([500, 403] as const)(
    "renders a usable directory without New custom report when capabilities returns %i",
    async (status) => {
      state.capabilitiesResponse.mockResolvedValue(
        jsonResponse({ message: "Unavailable" }, status),
      );
      render(
        <QueryClientProvider client={createClient()}>
          <ReportsIndex search={{}} onSearchChange={vi.fn()} />
        </QueryClientProvider>,
      );

      expect(
        await screen.findByRole("link", { name: "reports:index.dashboards" }),
      ).toBeInTheDocument();
      expect(
        screen.queryByRole("link", { name: "reports:index.newCustom" }),
      ).toBeNull();
      expect(
        screen.getByRole("heading", { name: "reports:index.saved" }),
      ).toBeInTheDocument();
      expect(
        screen.getAllByText("reports:catalogue.sla_attainment.title").length,
      ).toBeGreaterThanOrEqual(1);
      expect(screen.queryByRole("status")).toBeNull();
    },
  );

  it("renders both Dashboards and New custom report when capabilities grants saved_view:create", async () => {
    state.capabilitiesResponse.mockResolvedValue(
      jsonResponse({ createSavedViews: true }),
    );
    render(
      <QueryClientProvider client={createClient()}>
        <ReportsIndex search={{}} onSearchChange={vi.fn()} />
      </QueryClientProvider>,
    );

    expect(
      await screen.findByRole("link", { name: "reports:index.dashboards" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "reports:index.newCustom" }),
    ).toBeInTheDocument();
    expect(
      screen.getAllByText("reports:catalogue.sla_attainment.title").length,
    ).toBeGreaterThanOrEqual(1);
  });

  it("holds header actions until delayed membership and capabilities settle", async () => {
    let resolveCapabilities!: (response: Response) => void;
    state.capabilitiesResponse.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveCapabilities = resolve;
        }),
    );
    state.member = undefined;
    state.memberLoading = true;
    const client = createClient();
    const view = render(
      <QueryClientProvider client={client}>
        <ReportsIndex search={{}} onSearchChange={vi.fn()} />
      </QueryClientProvider>,
    );

    expect(
      screen.queryByRole("link", { name: "reports:index.dashboards" }),
    ).toBeNull();
    expect(
      screen.queryByRole("link", { name: "reports:index.newCustom" }),
    ).toBeNull();

    state.member = { role: "owner" };
    state.memberLoading = false;
    view.rerender(
      <QueryClientProvider client={client}>
        <ReportsIndex search={{}} onSearchChange={vi.fn()} />
      </QueryClientProvider>,
    );
    await waitFor(() =>
      expect(state.capabilitiesResponse).toHaveBeenCalledTimes(1),
    );
    expect(
      screen.queryByRole("link", { name: "reports:index.dashboards" }),
    ).toBeNull();
    expect(
      screen.queryByRole("link", { name: "reports:index.newCustom" }),
    ).toBeNull();

    await act(async () => {
      resolveCapabilities(jsonResponse({ createSavedViews: true }));
    });
    expect(
      await screen.findByRole("link", { name: "reports:index.dashboards" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "reports:index.newCustom" }),
    ).toBeInTheDocument();
  });

  it.each([403, 500] as const)(
    "suppresses New custom report when a capabilities refresh fails with %i after a cached grant",
    async (status) => {
      const client = createClient();
      state.capabilitiesResponse.mockResolvedValueOnce(
        jsonResponse({ createSavedViews: true }),
      );
      render(
        <QueryClientProvider client={client}>
          <ReportsIndex search={{}} onSearchChange={vi.fn()} />
        </QueryClientProvider>,
      );

      expect(
        await screen.findByRole("link", { name: "reports:index.newCustom" }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("link", { name: "reports:index.dashboards" }),
      ).toBeInTheDocument();

      state.capabilitiesResponse.mockResolvedValueOnce(
        jsonResponse({ message: "Unavailable" }, status),
      );
      await act(async () => {
        await client.invalidateQueries({
          queryKey: ["workspace-capabilities", "workspace-1"],
        });
      });

      await waitFor(() =>
        expect(
          screen.queryByRole("link", { name: "reports:index.newCustom" }),
        ).toBeNull(),
      );
      expect(
        screen.getByRole("link", { name: "reports:index.dashboards" }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("heading", { name: "reports:index.saved" }),
      ).toBeInTheDocument();
    },
  );
});

describe("ReportsIndex KPI tiles follow the catalogue's switches", () => {
  const show = () =>
    render(
      <QueryClientProvider client={createClient()}>
        <ReportsIndex search={{}} onSearchChange={vi.fn()} />
      </QueryClientProvider>,
    );
  /** The keys a `useReport` call would actually fetch (its fourth argument is `enabled`). */
  const fetched = () =>
    state.report.mock.calls.flatMap((call) =>
      call[3] === false ? [] : [call[1]],
    );

  it("asks only for the reports the catalogue marks available", async () => {
    show();
    await screen.findByRole("link", { name: "reports:index.dashboards" });
    expect(new Set(fetched())).toEqual(new Set(["sla_attainment"]));
  });

  it("shows SLA as off and makes no SLA request when SLA is unavailable", async () => {
    const entry = state.catalogue.data.data[0] as { available: boolean };
    entry.available = false;
    try {
      show();
      await screen.findByRole("link", { name: "reports:index.dashboards" });
      expect(fetched()).toEqual([]);
      // Four KPI tiles and the SLA catalogue card.
      expect(screen.getAllByText("reports:badges.featureOff")).toHaveLength(5);
    } finally {
      entry.available = true;
    }
  });
});
