import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkspaceSettingsFrame } from "./workspace-settings-frame";

const permissions = vi.hoisted(() => ({
  requestTypes: false,
  settings: false,
  calendars: false,
  roles: false,
  webhooks: false,
  organisations: false,
  fields: false,
  invite: false,
  rates: false,
  workflows: false,
  logTime: true,
}));

const reads = vi.hoisted(() => ({
  workspace: { isSuccess: true, isError: false, error: null as unknown },
  workflow: { isSuccess: true, isError: false, error: null as unknown },
  calendar: { isSuccess: true, isError: false, error: null as unknown },
}));
vi.mock("@tanstack/react-query", () => ({ useQuery: () => reads.workflow }));
vi.mock("@/hooks/queries/workspace/use-workspace-roles", () => ({
  default: () => reads.workspace,
}));
vi.mock("@/hooks/queries/service-calendar/use-service-calendars", () => ({
  useServiceCalendars: () => reads.calendar,
}));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ to, children }: { to: string; children?: React.ReactNode }) => (
    <a href={to}>{children}</a>
  ),
  useLocation: () => ({ pathname: "/dashboard/settings/workspace/general" }),
  useNavigate: () => vi.fn(),
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string }) =>
      options?.defaultValue ?? key,
  }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));
vi.mock("@/components/SettingsSidebar", () => ({
  useSettingsSidebarFilter: () => "",
  default: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
// P4R2-M1: the SLA areas follow the workspace's resolved `feature.sla`.
const workspaceFeatureState = vi.hoisted(() => ({ sla: true, loading: false }));
vi.mock("@/hooks/queries/feature-flag/use-workspace-features", () => ({
  default: () => ({
    isOn: (key: string) => key === "feature.sla" && workspaceFeatureState.sla,
    isLoading: workspaceFeatureState.loading,
  }),
}));
vi.mock("@/hooks/use-workspace-permission", () => ({
  useWorkspacePermission: () => ({
    workspace: { id: "w1", name: "Acme" },
    role: "member",
    canManageWorkspaceSettings: () => permissions.settings,
    canManageServiceCalendars: () => permissions.calendars,
    canManageRequestTypes: () => permissions.requestTypes,
    canManageRoles: () => permissions.roles,
    canManageWebhooks: () => permissions.webhooks,
    canManageOrganisations: () => permissions.organisations,
    canManageCustomFields: () => permissions.fields,
    canInviteUsers: () => permissions.invite,
    canManageRates: () => permissions.rates,
    canManageWorkflows: () => permissions.workflows,
    canLogTime: () => permissions.logTime,
  }),
}));

afterEach(() => {
  cleanup();
  workspaceFeatureState.sla = true;
  workspaceFeatureState.loading = false;
  Object.assign(permissions, {
    requestTypes: false,
    settings: false,
    calendars: false,
    roles: false,
    webhooks: false,
    organisations: false,
    fields: false,
    invite: false,
    rates: false,
    workflows: false,
    logTime: true,
  });
  for (const read of Object.values(reads))
    Object.assign(read, { isSuccess: true, isError: false, error: null });
});

describe("WorkspaceSettingsFrame", () => {
  it("makes the scrolling content a focusable, named region", () => {
    render(<WorkspaceSettingsFrame>body</WorkspaceSettingsFrame>);
    const region = screen.getByRole("region", {
      name: "navigation:page.settingsWorkspaceTab",
    });
    expect(region).toHaveAttribute("tabindex", "0");
    expect(region).toHaveClass("overflow-y-auto");
    expect(region).toHaveTextContent("body");
  });

  it("shows a plain member only the entries they can open (C6)", () => {
    permissions.settings = false;
    permissions.calendars = false;
    render(<WorkspaceSettingsFrame>body</WorkspaceSettingsFrame>);
    const hrefs = screen
      .getAllByRole("link")
      .map((a) => a.getAttribute("href"));
    expect(hrefs).toEqual([
      "/dashboard/settings/workspace/general",
      "/dashboard/settings/workspace/labels",
      "/dashboard/settings/workspace/custom-fields",
      "/dashboard/settings/workspace/members",
      "/dashboard/settings/workspace/teams",
      "/dashboard/settings/workspace/roles",
      "/dashboard/settings/workspace/sla-policies",
      "/dashboard/settings/workspace/calendars",
      "/dashboard/settings/workspace/workflows",
      "/dashboard/settings/workspace/time-activities",
    ]);
  });

  it("shows every configuration entry to someone who can manage settings", () => {
    permissions.settings = true;
    permissions.requestTypes = true;
    permissions.calendars = true;
    permissions.roles = true;
    permissions.webhooks = true;
    permissions.organisations = true;
    permissions.fields = true;
    permissions.invite = true;
    permissions.rates = true;
    permissions.workflows = true;
    render(<WorkspaceSettingsFrame>body</WorkspaceSettingsFrame>);
    const hrefs = screen
      .getAllByRole("link")
      .map((a) => a.getAttribute("href"));
    expect(hrefs).toContain("/dashboard/settings/workspace/automations");
    expect(hrefs).toContain(
      "/dashboard/settings/workspace/customer-invitations",
    );
    expect(hrefs).toContain("/dashboard/settings/workspace/webhooks");
    expect(hrefs).toContain("/dashboard/settings/workspace/roles");
    expect(hrefs).toContain("/dashboard/settings/workspace/sla-policies");
    expect(hrefs).toContain("/dashboard/settings/workspace/time-activities");
    expect(hrefs).toContain("/dashboard/settings/workspace/rates");
    // General, labels, members and the 14 gated entries: roles, canned responses, templates, calendars,
    // SLA policies, request types, workflows, teams, time activities, rates, custom fields,
    // customer invitations, automations and webhooks.
    expect(hrefs).toContain("/dashboard/settings/workspace/features");
    expect(hrefs).toContain("/dashboard/settings/workspace/terminology");
    expect(hrefs).toContain("/dashboard/settings/workspace/states");
    expect(hrefs).toContain("/dashboard/settings/workspace/members");
    expect(hrefs.indexOf("/dashboard/settings/workspace/states")).toBeLessThan(
      hrefs.indexOf("/dashboard/settings/workspace/workflows"),
    );
    expect(hrefs).toHaveLength(21);
  });

  it("gates Roles, Webhooks and Custom fields on the capability their API enforces (M9)", () => {
    // Settings rights alone do not open them.
    permissions.settings = true;
    render(<WorkspaceSettingsFrame>body</WorkspaceSettingsFrame>);
    let hrefs = screen.getAllByRole("link").map((a) => a.getAttribute("href"));
    expect(hrefs).not.toContain("/dashboard/settings/workspace/request-types");
    expect(hrefs).toContain("/dashboard/settings/workspace/roles");
    expect(hrefs).not.toContain("/dashboard/settings/workspace/webhooks");
    expect(hrefs).toContain("/dashboard/settings/workspace/custom-fields");
    // Customer invitations follow member:invite, not workspace settings.
    expect(hrefs).not.toContain(
      "/dashboard/settings/workspace/customer-invitations",
    );
    cleanup();

    // A webhook:manage holder without workspace settings still gets the entry.
    permissions.settings = false;
    permissions.webhooks = true;
    render(<WorkspaceSettingsFrame>body</WorkspaceSettingsFrame>);
    hrefs = screen.getAllByRole("link").map((a) => a.getAttribute("href"));
    expect(hrefs).toContain("/dashboard/settings/workspace/webhooks");
    expect(hrefs).toContain("/dashboard/settings/workspace/custom-fields");
    cleanup();

    // A member:invite holder without workspace settings gets only the invitations entry.
    permissions.webhooks = false;
    permissions.invite = true;
    render(<WorkspaceSettingsFrame>body</WorkspaceSettingsFrame>);
    hrefs = screen.getAllByRole("link").map((a) => a.getAttribute("href"));
    expect(hrefs).toContain(
      "/dashboard/settings/workspace/customer-invitations",
    );
    expect(hrefs).not.toContain("/dashboard/settings/workspace/webhooks");
  });

  it("shows Customer organisations only with organisation:manage", () => {
    permissions.invite = true;
    permissions.settings = true;
    render(<WorkspaceSettingsFrame>body</WorkspaceSettingsFrame>);
    expect(
      screen.getAllByRole("link").map((a) => a.getAttribute("href")),
    ).not.toContain("/dashboard/settings/workspace/customer-organisations");
    cleanup();
    permissions.organisations = true;
    permissions.invite = false;
    permissions.settings = false;
    render(<WorkspaceSettingsFrame>body</WorkspaceSettingsFrame>);
    expect(
      screen.getAllByRole("link").map((a) => a.getAttribute("href")),
    ).toContain("/dashboard/settings/workspace/customer-organisations");
  });

  it("hides read surfaces while access is pending or forbidden", () => {
    reads.workspace.isSuccess = false;
    reads.workflow.isSuccess = false;
    reads.calendar.isSuccess = false;
    render(<WorkspaceSettingsFrame>body</WorkspaceSettingsFrame>);
    expect(screen.queryByRole("link", { name: "Roles" })).toBeNull();
    expect(
      screen.queryByRole("link", { name: "settings:workflows.title" }),
    ).toBeNull();
    cleanup();
    for (const read of Object.values(reads))
      Object.assign(read, { isError: true, error: { status: 403 } });
    render(<WorkspaceSettingsFrame>body</WorkspaceSettingsFrame>);
    expect(screen.queryByRole("link", { name: "Roles" })).toBeNull();
    expect(
      screen.queryByRole("link", { name: "settings:workflows.title" }),
    ).toBeNull();
  });

  it("shows Request Types based on its own manage capability", () => {
    permissions.requestTypes = true;
    render(<WorkspaceSettingsFrame>body</WorkspaceSettingsFrame>);
    const hrefs = screen
      .getAllByRole("link")
      .map((a) => a.getAttribute("href"));
    expect(hrefs).toContain("/dashboard/settings/workspace/request-types");
    expect(hrefs).not.toContain("/dashboard/settings/workspace/terminology");
  });

  it("shows each P5 entry exactly to the holder of the capability its API enforces (R5-03)", () => {
    const hrefsFor = () =>
      screen.getAllByRole("link").map((a) => a.getAttribute("href"));
    // Settings rights alone open neither Rates nor Workflows.
    permissions.settings = true;
    render(<WorkspaceSettingsFrame>body</WorkspaceSettingsFrame>);
    expect(hrefsFor()).toContain(
      "/dashboard/settings/workspace/time-activities",
    );
    expect(hrefsFor()).not.toContain("/dashboard/settings/workspace/rates");
    expect(hrefsFor()).toContain("/dashboard/settings/workspace/workflows");
    cleanup();

    // A finance role with manage_rates but no settings rights reaches Rates only.
    permissions.settings = false;
    permissions.logTime = false;
    permissions.rates = true;
    render(<WorkspaceSettingsFrame>body</WorkspaceSettingsFrame>);
    expect(hrefsFor()).toContain("/dashboard/settings/workspace/rates");
    expect(hrefsFor()).not.toContain(
      "/dashboard/settings/workspace/time-activities",
    );
    expect(hrefsFor()).toContain("/dashboard/settings/workspace/workflows");
    cleanup();

    // workflow:manage alone opens Workflows (and the CAB template on it) only.
    permissions.rates = false;
    permissions.workflows = true;
    render(<WorkspaceSettingsFrame>body</WorkspaceSettingsFrame>);
    expect(hrefsFor()).toContain("/dashboard/settings/workspace/workflows");
    expect(hrefsFor()).not.toContain("/dashboard/settings/workspace/rates");
    expect(hrefsFor()).not.toContain(
      "/dashboard/settings/workspace/time-activities",
    );
  });

  it("hides Service calendars and SLA policies while feature.sla is off or loading (P4R2-M1)", () => {
    permissions.requestTypes = true;
    permissions.settings = true;
    permissions.calendars = true;
    workspaceFeatureState.sla = false;
    render(<WorkspaceSettingsFrame>body</WorkspaceSettingsFrame>);
    let hrefs = screen.getAllByRole("link").map((a) => a.getAttribute("href"));
    expect(hrefs).not.toContain("/dashboard/settings/workspace/sla-policies");
    expect(hrefs).not.toContain("/dashboard/settings/workspace/calendars");
    expect(hrefs).toContain("/dashboard/settings/workspace/request-types");
    cleanup();

    workspaceFeatureState.sla = true;
    render(<WorkspaceSettingsFrame>body</WorkspaceSettingsFrame>);
    hrefs = screen.getAllByRole("link").map((a) => a.getAttribute("href"));
    expect(hrefs).toContain("/dashboard/settings/workspace/sla-policies");
    expect(hrefs).toContain("/dashboard/settings/workspace/calendars");
  });

  it("puts the settings menu in a named navigation landmark (UAT re-audit)", () => {
    render(<WorkspaceSettingsFrame>body</WorkspaceSettingsFrame>);
    const nav = screen.getByRole("navigation", {
      name: "navigation:page.settingsWorkspaceTab",
    });
    expect(within(nav).getAllByRole("link").length).toBe(
      screen.getAllByRole("link").length,
    );
  });
});
