import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({ preview: vi.fn() }));

vi.mock("react-i18next", () => ({
  initReactI18next: { type: "3rdParty", init: () => undefined },
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options && "label" in options
        ? `${key} ${options.label}`
        : options && "filter" in options
          ? `${key} ${options.filter}`
          : key,
  }),
}));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children?: ReactNode }) => <a href="/">{children}</a>,
  useNavigate: () => vi.fn(),
}));
vi.mock("@/components/page-title", () => ({ default: () => null }));
vi.mock("@/components/reports/reports-feature-gate", () => ({
  ReportsFeatureGate: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/components/providers/auth-provider/hooks/use-auth", () => ({
  default: () => ({ user: { id: "user-1" } }),
}));
vi.mock("@/hooks/queries/workspace/use-active-workspace", () => ({
  default: () => ({ data: { id: "workspace-1" } }),
}));
vi.mock("@/hooks/queries/workspace-users/use-active-workspace-user", () => ({
  useGetActiveWorkspaceUser: () => ({
    data: { role: "member" },
    isFetching: false,
    fetchStatus: "idle",
    isError: false,
  }),
}));
vi.mock("@/hooks/use-workspace-permission", () => ({
  useWorkspacePermission: () => ({
    permissionFetchStatus: "idle",
    canCreateSavedViews: () => true,
    canShareSavedViews: () => false,
    canManageWorkspaceSettings: () => false,
  }),
}));
vi.mock("@/hooks/use-own-person-id", () => ({
  useOwnPersonId: () => ({ data: "person-1", isError: false }),
}));
vi.mock("@/hooks/queries/custom-field/use-custom-fields", () => ({
  useCustomFields: () => ({ data: undefined }),
}));
vi.mock("@/hooks/queries/project/use-get-projects", () => ({
  default: () => ({ data: [] }),
}));
vi.mock("@/hooks/queries/project/use-get-project-states", () => ({
  default: () => ({ data: undefined }),
}));
vi.mock("@/hooks/queries/report", () => ({
  reportKeys: { all: (id: string) => ["reports", id] },
  useReportCatalogue: () => ({ data: { data: [], meta: {} } }),
  useCustomPreview: (...args: unknown[]) => {
    calls.preview(...args);
    return { data: undefined, isLoading: true, isError: false, error: null };
  },
}));
vi.mock("@/fetchers/saved-views", () => ({
  createSavedView: vi.fn(),
  updateSavedView: vi.fn(),
  getSavedView: vi.fn(),
  getShareableViewTeams: vi.fn(async () => []),
}));

import { getSavedView, updateSavedView } from "@/fetchers/saved-views";
import { ReportBuilder } from "./report-builder";

type Query = { filter: Record<string, string>; groupBy?: string };
const previewed = () =>
  calls.preview.mock.calls.at(-1)?.[1] as { query: Query } | null | undefined;

async function open(query: Record<string, unknown>) {
  vi.mocked(getSavedView).mockResolvedValue({
    id: "view-1",
    name: "Stored",
    workspaceId: "workspace-1",
    createdBy: "person-1",
    canEdit: true,
    visibility: "private",
    sharedWithTeamId: null,
    query,
  } as unknown as Awaited<ReturnType<typeof getSavedView>>);
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <ReportBuilder search={{ view: "view-1" }} />
    </QueryClientProvider>,
  );
  return screen.findByRole("button", { name: "reports:builder.update" });
}

async function savedQuery(update: HTMLElement) {
  vi.mocked(updateSavedView).mockClear();
  await waitFor(() => expect(update).toBeEnabled());
  fireEvent.click(update);
  await waitFor(() => expect(updateSavedView).toHaveBeenCalled());
  return vi.mocked(updateSavedView).mock.calls[0]?.[0].query as Query;
}

const chip = (label: string) =>
  screen.queryByRole("button", {
    name: `reports:filters.removeFilter ${label}`,
  });
const preserved = (name: string) =>
  `reports:builder.filters.preservedFilter reports:filters.${name}`;

beforeEach(() => vi.clearAllMocks());
afterEach(cleanup);

describe("report builder keeps what it has no picker for", () => {
  const filter = {
    window: "30",
    organisationId: "org-1",
    teamId: "team-1",
    typeId: "type-1",
  };

  it("previews and saves stored organisation, team and type filters", async () => {
    const update = await open({ entity: "work_item", filter });
    await waitFor(() => expect(previewed()?.query.filter).toEqual(filter));
    for (const name of ["organisation", "team", "type"])
      expect(chip(preserved(name))).toBeInTheDocument();
    expect((await savedQuery(update)).filter).toEqual(filter);
  });

  it("removes only the filter whose chip is pressed", async () => {
    const update = await open({ entity: "time_entry", filter });
    await waitFor(() => expect(chip(preserved("team"))).not.toBeNull());
    fireEvent.click(chip(preserved("team")) as HTMLElement);
    const { teamId: _teamId, ...kept } = filter;
    expect(previewed()?.query.filter).toEqual(kept);
    expect(chip(preserved("team"))).toBeNull();
    expect((await savedQuery(update)).filter).toEqual(kept);
  });

  const savedPriority =
    "reports:builder.filters.preservedFilter reports:filters.priority · reports:priorities.high";
  const timeQuery = {
    entity: "time_entry",
    filter: { window: "30", priority: "high" },
  };

  it("keeps a stored time entry priority through save and reopen", async () => {
    const update = await open(timeQuery);
    await waitFor(() =>
      expect(previewed()?.query.filter).toEqual(timeQuery.filter),
    );
    expect(chip(savedPriority)).toBeInTheDocument();
    const saved = await savedQuery(update);
    expect(saved.filter).toEqual(timeQuery.filter);
    cleanup();
    await open(saved);
    await waitFor(() => expect(chip(savedPriority)).toBeInTheDocument());
    expect(previewed()?.query.filter).toEqual(timeQuery.filter);
  });

  it("removes a stored time entry priority from its chip", async () => {
    const update = await open(timeQuery);
    await waitFor(() => expect(chip(savedPriority)).not.toBeNull());
    fireEvent.click(chip(savedPriority) as HTMLElement);
    expect(chip(savedPriority)).toBeNull();
    expect(previewed()?.query.filter).toEqual({ window: "30" });
    expect((await savedQuery(update)).filter).toEqual({ window: "30" });
  });

  it("drops the item priority when the entity is switched to time entries", async () => {
    await open({ ...timeQuery, entity: "work_item" });
    await waitFor(() =>
      expect(previewed()?.query.filter).toEqual(timeQuery.filter),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "reports:builder.entity" }),
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: "reports:builder.entities.time_entry",
      }),
    );
    expect(previewed()?.query.filter).toEqual({ window: "30" });
    expect(chip(savedPriority)).toBeNull();
  });

  it("keeps a stored time entry priority when Time entries is reselected", async () => {
    const update = await open(timeQuery);
    await waitFor(() =>
      expect(previewed()?.query.filter).toEqual(timeQuery.filter),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "reports:builder.entity" }),
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: "reports:builder.entities.time_entry",
      }),
    );
    expect(chip(savedPriority)).toBeInTheDocument();
    expect(previewed()?.query.filter).toEqual(timeQuery.filter);
    expect((await savedQuery(update)).filter).toEqual(timeQuery.filter);
  });

  it("keeps a stored state when All projects is reselected", async () => {
    const update = await open({
      entity: "work_item",
      filter: { window: "30", stateId: "state-9" },
    });
    await waitFor(() =>
      expect(chip("reports:builder.filters.savedState")).not.toBeNull(),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "reports:filters.project" }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "reports:filters.allProjects" }),
    );
    expect(chip("reports:builder.filters.savedState")).toBeInTheDocument();
    expect(previewed()?.query.filter).toMatchObject({
      window: "30",
      stateId: "state-9",
    });
    expect((await savedQuery(update)).filter).toEqual({
      window: "30",
      stateId: "state-9",
    });
  });

  it("shows a stored state without a project and lets it be removed", async () => {
    const update = await open({
      entity: "work_item",
      filter: { window: "30", stateId: "state-9" },
    });
    await waitFor(() =>
      expect(chip("reports:builder.filters.savedState")).not.toBeNull(),
    );
    expect(previewed()?.query.filter).toMatchObject({ stateId: "state-9" });
    fireEvent.click(chip("reports:builder.filters.savedState") as HTMLElement);
    expect(previewed()?.query.filter).toEqual({ window: "30" });
    expect((await savedQuery(update)).filter).toEqual({ window: "30" });
  });

  it("keeps a stored custom field grouping while fields are not loaded", async () => {
    const update = await open({
      entity: "work_item",
      filter: { window: "30" },
      groupBy: "field:field-1",
    });
    await waitFor(() =>
      expect(previewed()?.query.groupBy).toBe("field:field-1"),
    );
    expect(screen.getByText("reports:builder.groups.savedField")).toBeVisible();
    expect((await savedQuery(update)).groupBy).toBe("field:field-1");
  });

  it.each([
    ["2026-10-31", "2026-10-01", "window_order"],
    ["2025-01-01", "2026-01-02", "window_too_long"],
  ])(
    "refuses %s to %s before asking the server or saving",
    async (from, to, problem) => {
      const update = await open({
        entity: "work_item",
        filter: { window: "custom", from, to },
      });
      const alert = await screen.findByText(
        `reports:builder.windowErrors.${problem}`,
      );
      expect(alert.closest('[role="alert"]')).not.toBeNull();
      expect(previewed()).toBeNull();
      expect(update).toBeDisabled();
      // The dates stay as entered.
      expect(
        screen.queryByTestId("report-builder-choose-dates"),
      ).not.toBeInTheDocument();
    },
  );
});
