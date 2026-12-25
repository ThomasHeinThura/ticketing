import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "@/lib/http-error";
import { recordServerDate, resetServerClock } from "@/lib/server-clock";

// S3 write paths on the Overview milestones panel and the Prerequisites, Team and Documents
// tabs: the right fetcher body on success, the refusal shown on failure, no write controls
// without `project:update`, and the confirmed (never one-click) stakeholder stand-down.

const mocks = vi.hoisted(() => ({
  canUpdate: true,
  listMilestones: vi.fn(),
  createMilestone: vi.fn(),
  updateMilestone: vi.fn(),
  deleteMilestone: vi.fn(),
  listPrerequisites: vi.fn(),
  createPrerequisite: vi.fn(),
  updatePrerequisite: vi.fn(),
  deletePrerequisite: vi.fn(),
  listStakeholders: vi.fn(),
  addStakeholder: vi.fn(),
  standDownStakeholder: vi.fn(),
  getProjectRoster: vi.fn(),
  getProjectContract: vi.fn(),
  listDocumentLinks: vi.fn(),
  addDocumentLink: vi.fn(),
  deleteDocumentLink: vi.fn(),
  updateDocumentLink: vi.fn(),
  openPendingAction: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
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
vi.mock("@/components/page-title", () => ({ default: () => null }));
vi.mock("@/lib/toast", () => ({
  toast: { error: mocks.toastError, success: mocks.toastSuccess },
}));
vi.mock("@/hooks/use-open-pending-action", () => ({
  useOpenPendingAction: () => mocks.openPendingAction,
}));
vi.mock("@/hooks/use-workspace-permission", () => ({
  useWorkspacePermission: () => ({
    canUpdateProjects: () => mocks.canUpdate,
  }),
}));
vi.mock("@/hooks/queries/agile/use-project-by-key", () => ({
  default: () => ({
    project: { id: "p1", name: "Help desk", slug: "HELP" },
    isLoading: false,
  }),
}));
vi.mock("@/hooks/queries/feature-flag/use-project-pages-feature", () => ({
  default: () => false,
}));
// The library date field opens a calendar popover; a plain library Input stands in for it.
vi.mock("@/components/common/date-field", async () => {
  const { Input } =
    await vi.importActual<typeof import("@taskdesk/ui")>("@taskdesk/ui");
  return {
    DateField: ({
      id,
      value,
      onChange,
      label,
    }: {
      id: string;
      value: string;
      onChange: (value: string) => void;
      label: string;
    }) => (
      <Input
        id={id}
        aria-label={label}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    ),
  };
});
vi.mock("@/fetchers/project/overview", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/fetchers/project/overview")>();
  const pass =
    (fn: (...args: unknown[]) => unknown) =>
    (...args: unknown[]) =>
      fn(...args);
  return {
    ...actual,
    listMilestones: pass(mocks.listMilestones),
    createMilestone: pass(mocks.createMilestone),
    updateMilestone: pass(mocks.updateMilestone),
    deleteMilestone: pass(mocks.deleteMilestone),
    listPrerequisites: pass(mocks.listPrerequisites),
    createPrerequisite: pass(mocks.createPrerequisite),
    updatePrerequisite: pass(mocks.updatePrerequisite),
    deletePrerequisite: pass(mocks.deletePrerequisite),
    listStakeholders: pass(mocks.listStakeholders),
    addStakeholder: pass(mocks.addStakeholder),
    standDownStakeholder: pass(mocks.standDownStakeholder),
    getProjectRoster: pass(mocks.getProjectRoster),
    getProjectContract: pass(mocks.getProjectContract),
    listDocumentLinks: pass(mocks.listDocumentLinks),
    addDocumentLink: pass(mocks.addDocumentLink),
    deleteDocumentLink: pass(mocks.deleteDocumentLink),
    updateDocumentLink: pass(mocks.updateDocumentLink),
  };
});

import { ContractPanel } from "./contract-panel";
import { DocumentsPage } from "./documents-page";
import { MilestonesPanel } from "./milestones-panel";
import { PrerequisitesPage } from "./prerequisites-page";
import { TeamPage } from "./team-page";

function renderWith(node: React.ReactNode) {
  return render(
    <QueryClientProvider
      client={
        new QueryClient({
          defaultOptions: { queries: { retry: false } },
        })
      }
    >
      {node}
    </QueryClientProvider>,
  );
}

function type(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

const goLive = {
  id: "m1",
  projectId: "p1",
  name: "Go-live",
  date: "2099-03-01T00:00:00.000Z",
  reachedAt: null,
  customerVisible: true,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};
const vpn = {
  id: "r1",
  projectId: "p1",
  title: "Customer VPN access",
  ownerSide: "customer",
  dueDate: "2099-11-15T00:00:00.000Z",
  isBlocking: true,
  completedAt: null,
  createdAt: "2026-10-01T00:00:00.000Z",
  updatedAt: "2026-10-01T00:00:00.000Z",
};
const mia = {
  id: "s1",
  projectId: "p1",
  personId: "person-1",
  role: "Project manager",
  escalationOrder: 1,
  escalationWaitMinutes: 30,
  displayName: "Mia Manager",
  active: true,
  createdAt: "2026-10-01T00:00:00.000Z",
  updatedAt: "2026-10-01T00:00:00.000Z",
};
const roster = {
  members: [
    {
      personId: "person-2",
      displayName: "Sam Support",
      active: true,
      jobTitle: null,
      roleId: "role-member",
      roleKey: "member",
      roleName: "Member",
      roleRank: 2,
      source: "direct",
      inheritedFrom: null,
      overridesInherited: null,
      managedExternally: false,
      removable: true,
    },
  ],
  roles: [],
  callerRank: 3,
};
const sow = {
  id: "d1",
  projectId: "p1",
  url: "https://docs.example.test/sow",
  title: "Statement of work",
  kind: "sow" as const,
  description: "Signed in March",
  customerVisible: true,
  createdAt: "2026-10-01T00:00:00.000Z",
  updatedAt: "2026-10-01T00:00:00.000Z",
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.canUpdate = true;
  mocks.listMilestones.mockResolvedValue([goLive]);
  mocks.listPrerequisites.mockResolvedValue([vpn]);
  mocks.listStakeholders.mockResolvedValue([mia]);
  mocks.getProjectRoster.mockResolvedValue(roster);
  mocks.getProjectContract.mockResolvedValue({
    projectId: "p1",
    contract: null,
    state: "none",
    daysRemaining: null,
    hourBank: null,
    recentEntries: [],
    recentEntriesVisible: true,
  });
  mocks.listDocumentLinks.mockResolvedValue([sow]);
  resetServerClock();
});
afterEach(() => {
  cleanup();
  resetServerClock();
});

describe("MilestonesPanel writes", () => {
  it("adds a private milestone with the name and a midnight-UTC date by default", async () => {
    mocks.createMilestone.mockResolvedValue({ ...goLive, id: "m2" });
    renderWith(<MilestonesPanel projectId="p1" canUpdate />);
    fireEvent.click(
      await screen.findByRole("button", { name: "milestones.add" }),
    );
    type("milestones.name", "  Hand-over  ");
    type("milestones.date", "2099-05-01");
    fireEvent.click(screen.getByRole("button", { name: "common.save" }));
    await waitFor(() =>
      expect(mocks.createMilestone).toHaveBeenCalledWith("p1", {
        name: "Hand-over",
        date: "2099-05-01T00:00:00.000Z",
        customerVisible: false,
      }),
    );
    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith("milestones.saved"),
    );
  });

  it("adds a customer-visible milestone when the switch is enabled", async () => {
    mocks.createMilestone.mockResolvedValue({ ...goLive, id: "m2" });
    renderWith(<MilestonesPanel projectId="p1" canUpdate />);
    fireEvent.click(
      await screen.findByRole("button", { name: "milestones.add" }),
    );
    type("milestones.name", "  Hand-over  ");
    type("milestones.date", "2099-05-01");
    fireEvent.click(
      screen.getByRole("switch", { name: "milestones.customerVisible" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "common.save" }));
    await waitFor(() =>
      expect(mocks.createMilestone).toHaveBeenCalledWith("p1", {
        name: "Hand-over",
        date: "2099-05-01T00:00:00.000Z",
        customerVisible: true,
      }),
    );
  });

  it("hides a milestone from customers with the switch, and flags a hidden one in the list", async () => {
    mocks.listMilestones.mockResolvedValue([
      goLive,
      {
        ...goLive,
        id: "m2",
        name: "Internal rehearsal",
        customerVisible: false,
      },
    ]);
    mocks.updateMilestone.mockResolvedValue({
      ...goLive,
      customerVisible: false,
    });
    renderWith(<MilestonesPanel projectId="p1" canUpdate />);
    const row = (await screen.findByText("Internal rehearsal")).closest("li");
    expect(
      within(row as HTMLElement).getByText("milestones.hiddenFromCustomer"),
    ).toBeTruthy();
    expect(
      within(
        (await screen.findByText("Go-live")).closest("li") as HTMLElement,
      ).queryByText("milestones.hiddenFromCustomer"),
    ).toBeNull();

    fireEvent.click(
      screen.getByRole("button", {
        name: 'common.actionsFor {"name":"Go-live"}',
      }),
    );
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "common.edit" }),
    );
    const dialog = await screen.findByRole("dialog");
    const toggle = within(dialog).getByRole("switch", {
      name: "milestones.customerVisible",
    });
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(toggle);
    fireEvent.click(
      within(dialog).getByRole("button", { name: "common.save" }),
    );
    await waitFor(() =>
      expect(mocks.updateMilestone).toHaveBeenCalledWith("p1", "m1", {
        name: "Go-live",
        date: "2099-03-01T00:00:00.000Z",
        customerVisible: false,
      }),
    );
  });

  it("keeps the dialog open and shows the refusal when the save fails", async () => {
    mocks.createMilestone.mockRejectedValue(new HttpError(403, "Forbidden"));
    renderWith(<MilestonesPanel projectId="p1" canUpdate />);
    fireEvent.click(
      await screen.findByRole("button", { name: "milestones.add" }),
    );
    type("milestones.name", "Hand-over");
    type("milestones.date", "2099-05-01");
    fireEvent.click(screen.getByRole("button", { name: "common.save" }));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByText("common.forbidden")).toBeTruthy();
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
  });

  it("marks a milestone reached from its row menu", async () => {
    mocks.updateMilestone.mockResolvedValue({ ...goLive, reachedAt: "x" });
    renderWith(<MilestonesPanel projectId="p1" canUpdate />);
    fireEvent.click(
      await screen.findByRole("button", {
        name: 'common.actionsFor {"name":"Go-live"}',
      }),
    );
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "milestones.markReached" }),
    );
    await waitFor(() =>
      expect(mocks.updateMilestone).toHaveBeenCalledWith("p1", "m1", {
        reached: true,
      }),
    );
  });

  it("offers no write control without project:update", async () => {
    renderWith(<MilestonesPanel projectId="p1" canUpdate={false} />);
    await screen.findByText("Go-live");
    expect(screen.queryByRole("button", { name: "milestones.add" })).toBeNull();
    expect(
      screen.queryByRole("button", {
        name: 'common.actionsFor {"name":"Go-live"}',
      }),
    ).toBeNull();
  });
});

describe("overview server clock", () => {
  const browserNoon = new Date(2026, 5, 10, 12, 0, 0);
  const serverNoon = new Date(2026, 5, 15, 12, 0, 0);

  it("keeps a milestone current on the browser day, then overdue on the server day", async () => {
    const dateNow = vi
      .spyOn(Date, "now")
      .mockReturnValue(browserNoon.getTime());
    mocks.listMilestones.mockResolvedValue([
      { ...goLive, date: "2026-06-12T00:00:00.000Z" },
    ]);
    try {
      renderWith(<MilestonesPanel projectId="p1" canUpdate />);
      await screen.findByText("Go-live");
      expect(screen.getByText("milestones.state.current")).toBeTruthy();
      expect(screen.queryByText("milestones.state.overdue")).toBeNull();

      act(() => {
        recordServerDate({
          headers: new Headers({ date: serverNoon.toUTCString() }),
        });
      });
      await waitFor(() => {
        expect(screen.getByText("milestones.state.overdue")).toBeTruthy();
      });
      expect(screen.queryByText("milestones.state.current")).toBeNull();
    } finally {
      dateNow.mockRestore();
    }
  });

  it("defaults a new contract start to the browser day before a server Date is read", async () => {
    const dateNow = vi
      .spyOn(Date, "now")
      .mockReturnValue(browserNoon.getTime());
    try {
      renderWith(<ContractPanel projectId="p1" canManage />);
      fireEvent.click(await screen.findByTestId("project-contract-edit"));
      expect(await screen.findByLabelText("contract.dialog.start")).toHaveValue(
        "2026-06-10",
      );
    } finally {
      dateNow.mockRestore();
    }
  });

  it("defaults a new contract start to the server day once a server Date is read", async () => {
    const dateNow = vi
      .spyOn(Date, "now")
      .mockReturnValue(browserNoon.getTime());
    try {
      act(() => {
        recordServerDate({
          headers: new Headers({ date: serverNoon.toUTCString() }),
        });
      });
      renderWith(<ContractPanel projectId="p1" canManage />);
      fireEvent.click(await screen.findByTestId("project-contract-edit"));
      expect(await screen.findByLabelText("contract.dialog.start")).toHaveValue(
        "2026-06-15",
      );
    } finally {
      dateNow.mockRestore();
    }
  });
});

describe("PrerequisitesPage writes", () => {
  it("adds a blocking customer prerequisite with its due date", async () => {
    mocks.createPrerequisite.mockResolvedValue({ ...vpn, id: "r2" });
    renderWith(<PrerequisitesPage projectKey="HELP" />);
    fireEvent.click(
      await screen.findByRole("button", { name: "prerequisites.add" }),
    );
    type("prerequisites.fieldTitle", "Firewall rule");
    type("prerequisites.fieldDue", "2099-12-01");
    const dialog = screen.getByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: "prerequisites.add" }),
    );
    await waitFor(() =>
      expect(mocks.createPrerequisite).toHaveBeenCalledWith("p1", {
        title: "Firewall rule",
        ownerSide: "customer",
        dueDate: "2099-12-01T00:00:00.000Z",
        isBlocking: true,
      }),
    );
  });

  it("ticks a prerequisite done, and shows the error when the tick is refused", async () => {
    mocks.updatePrerequisite.mockResolvedValueOnce({
      ...vpn,
      completedAt: "2026-11-01T00:00:00.000Z",
    });
    renderWith(<PrerequisitesPage projectKey="HELP" />);
    const box = await screen.findByRole("checkbox", {
      name: 'prerequisites.markDone {"title":"Customer VPN access"}',
    });
    fireEvent.click(box);
    await waitFor(() =>
      expect(mocks.updatePrerequisite).toHaveBeenCalledWith(
        "p1",
        "r1",
        { completed: true },
        vpn.updatedAt,
      ),
    );

    mocks.updatePrerequisite.mockRejectedValueOnce(new HttpError(500, "boom"));
    await waitFor(() => expect(box).not.toHaveAttribute("aria-disabled"));
    fireEvent.click(box);
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith("common.failed"),
    );
  });

  it("refreshes a stale prerequisite after 409 without retrying the write", async () => {
    const refreshed = { ...vpn, updatedAt: "2026-11-02T00:00:00.000Z" };
    mocks.listPrerequisites
      .mockResolvedValueOnce([vpn])
      .mockResolvedValueOnce([refreshed]);
    mocks.updatePrerequisite
      .mockRejectedValueOnce(new HttpError(409, "Prerequisite changed"))
      .mockResolvedValueOnce({
        ...refreshed,
        completedAt: "2026-11-03T00:00:00.000Z",
      });
    renderWith(<PrerequisitesPage projectKey="HELP" />);

    fireEvent.click(
      await screen.findByRole("checkbox", {
        name: 'prerequisites.markDone {"title":"Customer VPN access"}',
      }),
    );
    await waitFor(() =>
      expect(mocks.listPrerequisites).toHaveBeenCalledTimes(2),
    );
    expect(mocks.updatePrerequisite).toHaveBeenCalledTimes(1);
    expect(mocks.toastError).toHaveBeenCalled();

    fireEvent.click(
      await screen.findByRole("checkbox", {
        name: 'prerequisites.markDone {"title":"Customer VPN access"}',
      }),
    );
    await waitFor(() =>
      expect(mocks.updatePrerequisite).toHaveBeenCalledWith(
        "p1",
        "r1",
        { completed: true },
        refreshed.updatedAt,
      ),
    );
    expect(mocks.updatePrerequisite).toHaveBeenCalledTimes(2);
  });

  it("shows status icons, not checkboxes or menus, without project:update", async () => {
    mocks.canUpdate = false;
    renderWith(<PrerequisitesPage projectKey="HELP" />);
    await screen.findByText("Customer VPN access");
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(
      screen.queryByRole("button", { name: "prerequisites.add" }),
    ).toBeNull();
    expect(
      screen.getByRole("img", { name: "prerequisites.statusOpen" }),
    ).toBeTruthy();
  });

  it("evaluates overdue status against the server clock instead of the browser clock", async () => {
    mocks.listPrerequisites.mockResolvedValue([
      { ...vpn, dueDate: "2026-12-15T00:00:00.000Z" },
    ]);
    try {
      recordServerDate({
        headers: new Headers({ date: "Wed, 21 Oct 2026 12:00:00 GMT" }),
      });
      renderWith(<PrerequisitesPage projectKey="HELP" />);
      await screen.findByText("Customer VPN access");
      expect(screen.getByText(/prerequisites\.due/)).toBeTruthy();
      expect(screen.queryByText(/prerequisites\.overdue/)).toBeNull();

      recordServerDate({
        headers: new Headers({ date: "Wed, 16 Dec 2026 12:00:00 GMT" }),
      });
      await waitFor(() => {
        expect(screen.getByText(/prerequisites\.overdue/)).toBeTruthy();
      });
      expect(screen.queryByText(/prerequisites\.due/)).toBeNull();
    } finally {
      resetServerClock();
    }
  });
});

describe("TeamPage writes", () => {
  async function openStandDown() {
    fireEvent.click(
      await screen.findByRole("button", {
        name: 'common.actionsFor {"name":"Mia Manager"}',
      }),
    );
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "team.standDown" }),
    );
    return screen.findByRole("alertdialog");
  }

  it("asks before standing a stakeholder down, and Cancel changes nothing", async () => {
    renderWith(<TeamPage projectKey="HELP" />);
    const confirm = await openStandDown();
    expect(confirm).toHaveTextContent(
      'team.standDownTitle {"name":"Mia Manager"}',
    );
    expect(confirm).toHaveTextContent(
      'team.standDownDescription {"name":"Mia Manager"}',
    );
    expect(mocks.standDownStakeholder).not.toHaveBeenCalled();
    fireEvent.click(
      within(confirm).getByRole("button", { name: "common.cancel" }),
    );
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(mocks.standDownStakeholder).not.toHaveBeenCalled();
  });

  it("PR-12: stands the stakeholder down only on confirm", async () => {
    mocks.standDownStakeholder.mockResolvedValue({ ...mia, active: false });
    renderWith(<TeamPage projectKey="HELP" />);
    const confirm = await openStandDown();
    fireEvent.click(
      within(confirm).getByRole("button", { name: "team.standDownConfirm" }),
    );
    await waitFor(() =>
      expect(mocks.standDownStakeholder).toHaveBeenCalledWith("p1", "s1"),
    );
    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith("team.stoodDownToast"),
    );
  });

  it("shows the refusal when the stand-down fails", async () => {
    mocks.standDownStakeholder.mockRejectedValue(new HttpError(403, "no"));
    renderWith(<TeamPage projectKey="HELP" />);
    const confirm = await openStandDown();
    fireEvent.click(
      within(confirm).getByRole("button", { name: "team.standDownConfirm" }),
    );
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith("common.forbidden"),
    );
    expect(mocks.toastSuccess).not.toHaveBeenCalled();
  });

  it("adds a stakeholder from the roster at the next escalation order", async () => {
    mocks.addStakeholder.mockResolvedValue({ ...mia, id: "s2" });
    renderWith(<TeamPage projectKey="HELP" />);
    fireEvent.click(await screen.findByRole("button", { name: "team.add" }));
    type("team.role", "Service owner");
    const dialog = screen.getByRole("dialog");
    await waitFor(() =>
      expect(
        within(dialog).getByRole("button", { name: "team.add" }),
      ).not.toBeDisabled(),
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "team.add" }));
    await waitFor(() =>
      expect(mocks.addStakeholder).toHaveBeenCalledWith("p1", {
        personId: "person-2",
        role: "Service owner",
        escalationOrder: 2,
        escalationWaitMinutes: 0,
      }),
    );
  });

  it("offers no add or stand-down control without project:update", async () => {
    mocks.canUpdate = false;
    renderWith(<TeamPage projectKey="HELP" />);
    await screen.findByText("Mia Manager");
    expect(screen.queryByRole("button", { name: "team.add" })).toBeNull();
    expect(
      screen.queryByRole("button", {
        name: 'common.actionsFor {"name":"Mia Manager"}',
      }),
    ).toBeNull();
  });
});

describe("DocumentsPage writes", () => {
  it("adds a staff-only link by default, trimmed", async () => {
    mocks.addDocumentLink.mockResolvedValue({ ...sow, id: "d2" });
    renderWith(<DocumentsPage projectKey="HELP" />);
    fireEvent.click(
      await screen.findByRole("button", { name: "documents.add" }),
    );
    type("documents.fieldTitle", " Runbook ");
    type("documents.fieldUrl", " https://docs.example.test/runbook ");
    const dialog = screen.getByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: "documents.add" }),
    );
    await waitFor(() =>
      expect(mocks.addDocumentLink).toHaveBeenCalledWith("p1", {
        title: "Runbook",
        url: "https://docs.example.test/runbook",
        kind: "other",
        description: null,
        customerVisible: false,
      }),
    );
  });

  it("shows each entry's type, description and visibility", async () => {
    renderWith(<DocumentsPage projectKey="HELP" />);
    expect(await screen.findByText("documents.kinds.sow")).toBeTruthy();
    expect(screen.getByText("Signed in March")).toBeTruthy();
    expect(screen.getByText("documents.customerVisible")).toBeTruthy();
  });

  it("explains Documents and Pages when the register is empty", async () => {
    mocks.listDocumentLinks.mockResolvedValue([]);
    renderWith(<DocumentsPage projectKey="HELP" />);
    expect(await screen.findByText("documents.emptyTitle")).toBeTruthy();
    expect(screen.getByText("documents.emptyDescription")).toBeTruthy();
  });

  it("does not tell a reader without project:update to add documents", async () => {
    mocks.canUpdate = false;
    mocks.listDocumentLinks.mockResolvedValue([]);
    renderWith(<DocumentsPage projectKey="HELP" />);
    expect(await screen.findByText("documents.emptyTitle")).toBeTruthy();
    expect(screen.getByText("documents.emptyDescriptionReadOnly")).toBeTruthy();
    expect(screen.queryByText("documents.emptyDescription")).toBeNull();
    expect(screen.queryByRole("button", { name: "documents.add" })).toBeNull();
  });

  it("edits an entry with its current values prefilled", async () => {
    mocks.updateDocumentLink.mockResolvedValue({ ...sow, title: "SOW v2" });
    renderWith(<DocumentsPage projectKey="HELP" />);
    fireEvent.click(
      await screen.findByRole("button", {
        name: 'common.actionsFor {"name":"Statement of work"}',
      }),
    );
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "common.edit" }),
    );
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByLabelText("documents.fieldTitle")).toHaveValue(
      "Statement of work",
    );
    expect(
      within(dialog).getByLabelText("documents.fieldDescription"),
    ).toHaveValue("Signed in March");
    type("documents.fieldTitle", "SOW v2");
    type("documents.fieldDescription", "  ");
    fireEvent.click(
      within(dialog).getByRole("button", { name: "common.save" }),
    );
    await waitFor(() =>
      expect(mocks.updateDocumentLink).toHaveBeenCalledWith("p1", "d1", {
        title: "SOW v2",
        url: "https://docs.example.test/sow",
        kind: "sow",
        description: null,
        customerVisible: true,
      }),
    );
    expect(mocks.addDocumentLink).not.toHaveBeenCalled();
  });

  it("refuses a URL that is not http(s) before sending anything", async () => {
    renderWith(<DocumentsPage projectKey="HELP" />);
    fireEvent.click(
      await screen.findByRole("button", { name: "documents.add" }),
    );
    type("documents.fieldTitle", "Runbook");
    type("documents.fieldUrl", "javascript:alert(1)");
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("alert")).toHaveTextContent(
      "documents.urlInvalid",
    );
    expect(
      within(dialog).getByRole("button", { name: "documents.add" }),
    ).toBeDisabled();
    expect(mocks.addDocumentLink).not.toHaveBeenCalled();
  });

  it("shows the server's refusal in the dialog", async () => {
    mocks.addDocumentLink.mockRejectedValue(
      new HttpError(422, "url_not_allowed"),
    );
    renderWith(<DocumentsPage projectKey="HELP" />);
    fireEvent.click(
      await screen.findByRole("button", { name: "documents.add" }),
    );
    type("documents.fieldTitle", "Runbook");
    type("documents.fieldUrl", "https://docs.example.test/runbook");
    const dialog = screen.getByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: "documents.add" }),
    );
    expect(await within(dialog).findByText("url_not_allowed")).toBeTruthy();
  });

  it("deletes through a pending action", async () => {
    const pending = { id: "pa1" };
    mocks.deleteDocumentLink.mockResolvedValue(pending);
    renderWith(<DocumentsPage projectKey="HELP" />);
    fireEvent.click(
      await screen.findByRole("button", {
        name: 'common.actionsFor {"name":"Statement of work"}',
      }),
    );
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "common.delete" }),
    );
    await waitFor(() =>
      expect(mocks.deleteDocumentLink).toHaveBeenCalledWith("p1", "d1"),
    );
    await waitFor(() =>
      expect(mocks.openPendingAction).toHaveBeenCalledWith(pending),
    );
  });

  it("offers no add or delete control without project:update", async () => {
    mocks.canUpdate = false;
    renderWith(<DocumentsPage projectKey="HELP" />);
    await screen.findByText("Statement of work");
    expect(screen.queryByRole("button", { name: "documents.add" })).toBeNull();
    expect(
      screen.queryByRole("button", {
        name: 'common.actionsFor {"name":"Statement of work"}',
      }),
    ).toBeNull();
  });

  // A link to a Page opens only on the agent host, so a customer cannot open it. The dialog
  // keeps Page links staff-only when an existing entry is saved.
  it("forces a customer-visible page link to staff-only on save", async () => {
    const pageUrl = `${window.location.origin}/agent/projects/HELP/pages/pg1`;
    mocks.listDocumentLinks.mockResolvedValue([
      { ...sow, title: "Runbook", url: pageUrl, kind: "other" },
    ]);
    mocks.updateDocumentLink.mockResolvedValue({ ...sow, title: "Runbook v2" });
    renderWith(<DocumentsPage projectKey="HELP" />);
    fireEvent.click(
      await screen.findByRole("button", {
        name: 'common.actionsFor {"name":"Runbook"}',
      }),
    );
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "common.edit" }),
    );
    const dialog = await screen.findByRole("dialog");
    expect(
      within(dialog).getByTestId("document-staff-only-note"),
    ).toHaveTextContent("documents.pageStaffOnly");
    expect(
      within(dialog).queryByRole("switch", {
        name: "documents.fieldCustomerVisible",
      }),
    ).toBeNull();
    type("documents.fieldTitle", "Runbook v2");
    fireEvent.click(
      within(dialog).getByRole("button", { name: "common.save" }),
    );
    await waitFor(() =>
      expect(mocks.updateDocumentLink).toHaveBeenCalledWith("p1", "d1", {
        title: "Runbook v2",
        url: pageUrl,
        kind: "other",
        description: "Signed in March",
        customerVisible: false,
      }),
    );
  });

  it("shows no page-link note for an external document", async () => {
    renderWith(<DocumentsPage projectKey="HELP" />);
    fireEvent.click(
      await screen.findByRole("button", {
        name: 'common.actionsFor {"name":"Statement of work"}',
      }),
    );
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "common.edit" }),
    );
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).queryByTestId("document-staff-only-note")).toBeNull();
    expect(
      within(dialog).getByRole("switch", {
        name: "documents.fieldCustomerVisible",
      }),
    ).toHaveAccessibleDescription("documents.customerVisibleHint");
  });

  it("hides the visibility switch when adding a page link", async () => {
    renderWith(<DocumentsPage projectKey="HELP" />);
    fireEvent.click(
      await screen.findByRole("button", { name: "documents.add" }),
    );
    const dialog = screen.getByRole("dialog");
    type(
      "documents.fieldUrl",
      `${window.location.origin}/agent/projects/HELP/pages/pg1`,
    );
    expect(
      within(dialog).queryByRole("switch", {
        name: "documents.fieldCustomerVisible",
      }),
    ).toBeNull();
  });

  // Kaneo headers keep the primary action on the right: the text block takes the
  // remaining width so the button does not wrap under the description on desktop.
  it("lets the header text grow so the add action stays on the right", async () => {
    renderWith(<DocumentsPage projectKey="HELP" />);
    const heading = await screen.findByRole("heading", {
      level: 1,
      name: "documents.title",
    });
    expect(heading.parentElement).toHaveClass("min-w-0", "flex-1");
  });

  it("shows the note when a page link is typed into a new entry", async () => {
    renderWith(<DocumentsPage projectKey="HELP" />);
    fireEvent.click(
      await screen.findByRole("button", { name: "documents.add" }),
    );
    const dialog = screen.getByRole("dialog");
    type(
      "documents.fieldUrl",
      "https://elsewhere.example.test/agent/projects/HELP/pages/pg1",
    );
    expect(within(dialog).queryByTestId("document-staff-only-note")).toBeNull();
    type(
      "documents.fieldUrl",
      `${window.location.origin}/agent/projects/HELP/pages/pg1`,
    );
    expect(
      within(dialog).getByTestId("document-staff-only-note"),
    ).toBeVisible();
    expect(
      within(dialog).queryByRole("switch", {
        name: "documents.fieldCustomerVisible",
      }),
    ).toBeNull();
  });

  // The dialog and the badge use the API's own classifier, so they cannot disagree with it.
  it.each([
    ["/AGENT/projects/HELP/PAGES/pg1", true],
    ["/agent/projects/HELP//pages/pg1", true],
    ["/agent/projects/HELP/x%2f..%2fpages/pg1", true],
    ["/agent/projects/HELP/pages/%zz", true],
    [
      `https://localhost.:${window.location.port}/agent/projects/HELP/pages/pg1`,
      true,
    ],
    ["https://files.example.org/r%E9sum%E9.pdf", false],
    ["https://files.example.org/100%/x.pdf", false],
  ])("treats %s as a page link: %s", async (path, isPage) => {
    const url = path.startsWith("/")
      ? `${window.location.origin}${path}`
      : path;
    mocks.listDocumentLinks.mockResolvedValue([
      { ...sow, title: "Runbook", url, kind: "other" },
    ]);
    renderWith(<DocumentsPage projectKey="HELP" />);
    // A stored flag on a Page link does not reach the portal, so the badge does not claim it.
    expect(
      await screen.findByText(
        isPage ? "documents.staffOnly" : "documents.customerVisible",
      ),
    ).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", {
        name: 'common.actionsFor {"name":"Runbook"}',
      }),
    );
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "common.edit" }),
    );
    const dialog = await screen.findByRole("dialog");
    expect(
      within(dialog).queryByTestId("document-staff-only-note") !== null,
    ).toBe(isPage);
    expect(
      within(dialog).queryByRole("switch", {
        name: "documents.fieldCustomerVisible",
      }) === null,
    ).toBe(isPage);
  });
});
