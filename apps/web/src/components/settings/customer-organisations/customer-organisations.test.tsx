import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ManagedOrganisation,
  ManagedOrganisationList,
} from "@/fetchers/customer-organisation";
import { HttpError } from "@/lib/http-error";

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  setStatus: vi.fn(),
  canManage: true,
  canInvite: true,
  checking: false,
  toastSuccess: vi.fn(),
  editorProps: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    children,
    to,
    search,
  }: {
    children: React.ReactNode;
    to: string;
    search?: Record<string, string>;
  }) => (
    <a href={search ? `${to}?${new URLSearchParams(search).toString()}` : to}>
      {children}
    </a>
  ),
  useNavigate: () => vi.fn(),
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@/components/common/page-states", () => ({
  NoAccessPage: () => <div>no-access</div>,
}));
vi.mock("@/components/page-title", () => ({ default: () => null }));
vi.mock("@/hooks/queries/workspace/use-active-workspace", () => ({
  default: () => ({ data: { id: "w1" }, isLoading: false }),
}));
vi.mock("@/hooks/use-workspace-permission", () => ({
  useWorkspacePermission: () => ({
    canManageOrganisations: () => mocks.canManage,
    canInviteUsers: () => mocks.canInvite,
    isCheckingPermissions: mocks.checking,
  }),
}));
vi.mock("@/fetchers/customer-organisation", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/fetchers/customer-organisation")
  >()),
  listManageableOrganisations: (...args: unknown[]) => mocks.list(...args),
  setWorkspaceOrganisationStatus: (...args: unknown[]) =>
    mocks.setStatus(...args),
}));
vi.mock("@/components/god-mode/organisation-profile-editor", () => ({
  OrganisationProfileEditor: (props: Record<string, unknown>) => {
    mocks.editorProps(props);
    return <div data-testid="editor">{String(props.mode)}</div>;
  },
}));
vi.mock("@/lib/toast", () => ({
  toast: { success: mocks.toastSuccess, error: vi.fn() },
}));

import { CustomerOrganisations } from "./customer-organisations";

const row = (over: Partial<ManagedOrganisation> = {}): ManagedOrganisation => ({
  id: "o1",
  name: "Acme Ltd",
  key: "acme",
  status: "active",
  defaultCustomerVisibility: "organisation",
  profileEtag: '"e1"',
  portalAccess: true,
  createdByWorkspace: true,
  editable: true,
  identityManaged: false,
  projectCount: 2,
  customerCount: 5,
  ...over,
});
const list = (
  organisations: ManagedOrganisation[],
  createEnabled = true,
): ManagedOrganisationList => ({ organisations, createEnabled });

function renderPage() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <CustomerOrganisations />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  mocks.canManage = true;
  mocks.canInvite = true;
  mocks.checking = false;
});

describe("customer organisations page", () => {
  it("renders name, key, status, project and customer counts and the row actions", async () => {
    mocks.list.mockResolvedValue(list([row()]));
    renderPage();
    const cells = await screen.findByText("Acme Ltd");
    const tableRow = cells.closest("tr") as HTMLElement;
    expect(within(tableRow).getByText("acme")).toBeTruthy();
    expect(
      within(tableRow).getByText("customerOrganisations:status.active"),
    ).toBeTruthy();
    expect(within(tableRow).getByText("2")).toBeTruthy();
    expect(within(tableRow).getByText("5")).toBeTruthy();
    for (const action of ["edit", "suspend", "invite", "openProjects"])
      expect(
        within(tableRow).getByText(`customerOrganisations:actions.${action}`),
      ).toBeTruthy();
    expect(mocks.list).toHaveBeenCalledWith("w1");
  });

  it("deep links Invite customers with ?organisation=<id> and hides it without member:invite", async () => {
    mocks.list.mockResolvedValue(list([row({ id: "org-9" })]));
    renderPage();
    const invite = await screen.findByText(
      "customerOrganisations:actions.invite",
    );
    expect(invite.closest("a")?.getAttribute("href")).toBe(
      "/dashboard/settings/workspace/customer-invitations?organisation=org-9",
    );
    cleanup();
    mocks.canInvite = false;
    renderPage();
    await screen.findByText("Acme Ltd");
    expect(
      screen.queryByText("customerOrganisations:actions.invite"),
    ).toBeNull();
  });

  it("shows a non-editable row read-only as managed by an instance admin, with no Delete anywhere", async () => {
    mocks.list.mockResolvedValue(
      list([row({ editable: false, createdByWorkspace: false })]),
    );
    renderPage();
    await screen.findByText("Acme Ltd");
    expect(
      screen.getByText("customerOrganisations:managedByAdmin"),
    ).toBeTruthy();
    expect(screen.queryByText("customerOrganisations:actions.edit")).toBeNull();
    expect(
      screen.queryByText("customerOrganisations:actions.suspend"),
    ).toBeNull();
    expect(screen.queryByText(/delete/i, { selector: "button" })).toBeNull();
    expect(screen.getByText("customerOrganisations:deleteNote")).toBeTruthy();
  });

  it("shows the waiting-for-admin line while portal access is off", async () => {
    mocks.list.mockResolvedValue(list([row({ portalAccess: false })]));
    renderPage();
    expect(
      await screen.findByText("customerOrganisations:waitingForAdmin"),
    ).toBeTruthy();
    cleanup();
    mocks.list.mockResolvedValue(list([row({ portalAccess: true })]));
    renderPage();
    await screen.findByText("Acme Ltd");
    expect(
      screen.queryByText("customerOrganisations:waitingForAdmin"),
    ).toBeNull();
  });

  it("shows the single sign-on line when identity is managed", async () => {
    mocks.list.mockResolvedValue(list([row({ identityManaged: true })]));
    renderPage();
    expect(
      await screen.findByText("customerOrganisations:ssoManaged"),
    ).toBeTruthy();
  });

  it("offers Create only while the instance switch is on", async () => {
    mocks.list.mockResolvedValue(list([row()], true));
    renderPage();
    await screen.findByText("Acme Ltd");
    expect(screen.getByText("customerOrganisations:create")).toBeTruthy();
    cleanup();
    mocks.list.mockResolvedValue(list([row()], false));
    renderPage();
    await screen.findByText("Acme Ltd");
    expect(screen.queryByText("customerOrganisations:create")).toBeNull();
    expect(
      screen.getByText("customerOrganisations:createDisabled"),
    ).toBeTruthy();
  });

  it("opens the editor in workspace mode for Create and Edit", async () => {
    mocks.list.mockResolvedValue(list([row()]));
    renderPage();
    fireEvent.click(await screen.findByText("customerOrganisations:create"));
    expect(await screen.findByTestId("editor")).toHaveTextContent("workspace");
    expect(mocks.editorProps).toHaveBeenLastCalledWith(
      expect.objectContaining({
        mode: "workspace",
        workspaceId: "w1",
        organisation: null,
      }),
    );
    cleanup();
    renderPage();
    fireEvent.click(
      await screen.findByText("customerOrganisations:actions.edit"),
    );
    await screen.findByTestId("editor");
    expect(mocks.editorProps).toHaveBeenLastCalledWith(
      expect.objectContaining({
        organisation: expect.objectContaining({
          id: "o1",
          profileEtag: '"e1"',
          active: true,
        }),
      }),
    );
  });

  it("confirms, then suspends with the row's ETag and refreshes", async () => {
    mocks.list.mockResolvedValue(list([row()]));
    mocks.setStatus.mockResolvedValue({ active: false });
    renderPage();
    fireEvent.click(
      await screen.findByText("customerOrganisations:actions.suspend"),
    );
    expect(mocks.setStatus).not.toHaveBeenCalled();
    fireEvent.click(
      await screen.findByText("godModeOrganisations:suspendConfirm"),
    );
    await waitFor(() =>
      expect(mocks.setStatus).toHaveBeenCalledWith(
        "w1",
        "o1",
        "suspend",
        '"e1"',
      ),
    );
    await waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(2));
  });

  it("reactivates a suspended organisation", async () => {
    mocks.list.mockResolvedValue(list([row({ status: "suspended" })]));
    mocks.setStatus.mockResolvedValue({ active: true });
    renderPage();
    fireEvent.click(
      await screen.findByText("customerOrganisations:actions.unsuspend"),
    );
    fireEvent.click(
      await screen.findByText("godModeOrganisations:unsuspendConfirm"),
    );
    await waitFor(() =>
      expect(mocks.setStatus).toHaveBeenCalledWith(
        "w1",
        "o1",
        "unsuspend",
        '"e1"',
      ),
    );
  });

  it("explains a stale ETag on suspend and reloads the list", async () => {
    mocks.list.mockResolvedValue(list([row()]));
    mocks.setStatus.mockRejectedValue(
      new HttpError(409, "organisation_profile_conflict"),
    );
    renderPage();
    fireEvent.click(
      await screen.findByText("customerOrganisations:actions.suspend"),
    );
    fireEvent.click(
      await screen.findByText("godModeOrganisations:suspendConfirm"),
    );
    expect(
      await screen.findByText("godModeOrganisations:profileConflict"),
    ).toBeTruthy();
    await waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(2));
  });

  it("empty state says to create with the switch on and to ask an admin with it off", async () => {
    mocks.list.mockResolvedValue(list([], true));
    renderPage();
    expect(
      await screen.findByText("customerOrganisations:emptyCreate"),
    ).toBeTruthy();
    cleanup();
    mocks.list.mockResolvedValue(list([], false));
    renderPage();
    expect(
      await screen.findByText("customerOrganisations:emptyAskAdmin"),
    ).toBeTruthy();
  });

  it("shows a denial and loads nothing without organisation:manage", async () => {
    mocks.canManage = false;
    renderPage();
    await waitFor(() => expect(mocks.list).not.toHaveBeenCalled());
    expect(screen.queryByText("customerOrganisations:create")).toBeNull();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("a 403 from the read shows the no-access page", async () => {
    mocks.list.mockRejectedValue(new HttpError(403, "Forbidden"));
    renderPage();
    expect(await screen.findByText("no-access")).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
  });
});
