import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  canEdit: true,
  defaults: {
    workspaceId: "ws-1",
    defaultSlaPolicyId: null as string | null,
    defaultServiceCalendarId: null as string | null,
    enabledStateTemplateIds: [],
    version: 3,
  },
  getCalendars: vi.fn(async () => ({
    data: [{ id: "cal-1", name: "Support hours" }],
    page: { nextCursor: null },
  })),
  getPolicies: vi.fn(async () => ({
    data: [{ id: "sla-1", name: "Standard" }],
    page: { nextCursor: null },
  })),
  patchSettings: vi.fn(),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@/hooks/use-workspace-permission", () => ({
  useWorkspacePermission: () => ({
    canManageWorkspaceSettings: () => mocks.canEdit,
    isCheckingPermissions: false,
  }),
}));
vi.mock("@/fetchers/project-settings-inheritance", () => ({
  getWorkspaceProjectSettings: vi.fn(async () => mocks.defaults),
  patchWorkspaceProjectSettings: mocks.patchSettings,
  WorkspaceSettingsError: class extends Error {
    status: number;
    constructor(status: number) {
      super();
      this.status = status;
    }
  },
}));
vi.mock("@/fetchers/service-calendar", () => ({
  getServiceCalendars: mocks.getCalendars,
}));
vi.mock("@/fetchers/sla-policy", () => ({ getSlaPolicies: mocks.getPolicies }));
// P4R2-M1: the SLA areas follow the workspace's resolved `feature.sla`.
const workspaceFeatureState = vi.hoisted(() => ({ sla: true, loading: false }));
vi.mock("@/hooks/queries/feature-flag/use-workspace-features", () => ({
  default: () => ({
    isOn: (key: string) => key === "feature.sla" && workspaceFeatureState.sla,
    isLoading: workspaceFeatureState.loading,
  }),
}));

import { WorkspaceProjectDefaultsPanel } from "./workspace-project-defaults-panel";

function renderPanel() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <WorkspaceProjectDefaultsPanel workspaceId="ws-1" />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  mocks.canEdit = true;
  Object.assign(mocks.defaults, {
    defaultSlaPolicyId: null,
    defaultServiceCalendarId: null,
  });
  workspaceFeatureState.sla = true;
  workspaceFeatureState.loading = false;
  mocks.getPolicies.mockClear();
  mocks.getCalendars.mockClear();
  mocks.patchSettings.mockReset();
});

describe("WorkspaceProjectDefaultsPanel", () => {
  it("loads actual SLA/calendar choices and renders the saved defaults", async () => {
    renderPanel();
    expect(
      await screen.findByTestId("workspace-project-defaults"),
    ).toBeInTheDocument();
    expect(
      screen.getByLabelText(
        "settings:workspaceProjectDefaults.defaultSlaPolicy",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByLabelText(
        "settings:workspaceProjectDefaults.defaultServiceCalendar",
      ),
    ).toBeInTheDocument();
    expect(mocks.getPolicies).toHaveBeenCalledWith("ws-1", undefined);
    expect(mocks.getCalendars).toHaveBeenCalledWith("ws-1", undefined);
  });

  it("is not offered and makes no requests without the workspace settings capability", async () => {
    const { getWorkspaceProjectSettings } = await import(
      "@/fetchers/project-settings-inheritance"
    );
    vi.mocked(getWorkspaceProjectSettings).mockClear();
    mocks.canEdit = false;
    const { container } = renderPanel();
    await Promise.resolve();
    expect(container).toBeEmptyDOMElement();
    expect(getWorkspaceProjectSettings).not.toHaveBeenCalled();
    expect(mocks.getPolicies).not.toHaveBeenCalled();
    expect(mocks.getCalendars).not.toHaveBeenCalled();
  });

  it("keeps calendar defaults usable while SLA is off and preserves the stored SLA policy", async () => {
    workspaceFeatureState.sla = false;
    Object.assign(mocks.defaults, {
      defaultSlaPolicyId: "sla-1",
      defaultServiceCalendarId: null,
    });
    mocks.patchSettings.mockResolvedValue({
      ...mocks.defaults,
      defaultServiceCalendarId: "cal-1",
      version: 4,
    });

    renderPanel();
    expect(
      await screen.findByTestId("workspace-project-defaults"),
    ).toBeInTheDocument();
    expect(
      screen.queryByLabelText(
        "settings:workspaceProjectDefaults.defaultSlaPolicy",
      ),
    ).toBeNull();
    const calendar = screen.getByLabelText(
      "settings:workspaceProjectDefaults.defaultServiceCalendar",
    );
    expect(calendar).toBeInTheDocument();
    await waitFor(() =>
      expect(mocks.getCalendars).toHaveBeenCalledWith("ws-1", undefined),
    );
    expect(mocks.getPolicies).not.toHaveBeenCalled();

    fireEvent.click(calendar);
    const option = await screen.findByRole("option", { name: "Support hours" });
    fireEvent.pointerDown(option);
    fireEvent.mouseDown(option);
    fireEvent.pointerUp(option);
    fireEvent.mouseUp(option);
    fireEvent.click(option);
    fireEvent.click(
      screen.getByRole("button", {
        name: "settings:workspaceProjectDefaults.save",
      }),
    );
    await waitFor(() =>
      expect(mocks.patchSettings).toHaveBeenCalledWith("ws-1", {
        expectedVersion: 3,
        defaultServiceCalendarId: "cal-1",
      }),
    );
  });

  it("does not request hidden SLA policies when retrying calendar settings", async () => {
    workspaceFeatureState.sla = false;
    mocks.getCalendars.mockRejectedValueOnce(
      new Error("temporary calendar error"),
    );
    renderPanel();

    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(mocks.getPolicies).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole("button", {
        name: "settings:workspaceProjectDefaults.retry",
      }),
    );

    await waitFor(() => expect(mocks.getCalendars).toHaveBeenCalledTimes(2));
    expect(
      await screen.findByLabelText(
        "settings:workspaceProjectDefaults.defaultServiceCalendar",
      ),
    ).toBeInTheDocument();
    expect(mocks.getPolicies).not.toHaveBeenCalled();
  });
});
