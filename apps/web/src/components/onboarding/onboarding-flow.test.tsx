import { Button } from "@taskdesk/ui";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "@/lib/http-error";
import { Route as InvitationsRoute } from "@/routes/agent/_layout/_authenticated/invitations";
import { translate } from "@/test/en-translation";
import { OnboardingFlow } from "./onboarding-flow";

const mocks = vi.hoisted(() => ({
  navigate: vi.fn(),
  createWorkspace: vi.fn(),
  patchSettings: vi.fn(),
  hasWorkspaces: false,
  canCreate: false,
  isLoading: false,
  workspaces: [] as { id: string }[],
  workspaceError: null as Error | null,
  workspacesLoading: false,
  workspacesFetching: false,
  savedTimezone: "UTC",
}));

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => mocks.navigate,
  createFileRoute: () => (options: unknown) => ({ options }),
  Navigate: ({ to }: { to: string }) => <div data-testid="redirect">{to}</div>,
}));
vi.mock("@tanstack/react-query", () => ({
  useMutation: ({
    mutationFn,
  }: {
    mutationFn: (input: unknown) => Promise<unknown>;
  }) => ({ mutateAsync: mutationFn }),
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
  useQuery: () => ({
    data: {
      hasWorkspaces: mocks.hasWorkspaces,
      updatedAt: "2026-01-01T00:00:00.000Z",
      settings: { timezone: mocks.savedTimezone },
    },
    isPending: false,
    error: null,
    refetch: vi.fn(),
  }),
}));
vi.mock("react-i18next", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-i18next")>()),
  useTranslation: () => ({ t: translate }),
  Trans: ({ i18nKey }: { i18nKey: string }) => i18nKey,
}));
vi.mock("@/lib/timezone-options", () => ({
  timezoneOptions: (current: string) => [current, "UTC"],
}));
vi.mock("@/fetchers/god-mode/instance-settings", () => ({
  getInstanceSettings: vi.fn(),
  patchInstanceSettings: mocks.patchSettings,
}));
vi.mock("@/components/common/logo", () => ({ Logo: () => null }));
vi.mock("@/components/page-title", () => ({ default: () => null }));
vi.mock("@/components/providers/auth-provider/hooks/use-auth", () => ({
  default: () => ({
    user: { id: "u-1", name: "Admin" },
    isLoading: mocks.isLoading,
  }),
}));
vi.mock("@/lib/format", () => ({ formatDateMedium: () => "date" }));
vi.mock("@/hooks/queries/invitation/use-pending-invitations", () => ({
  usePendingInvitations: () => ({ data: [], isLoading: false }),
}));
vi.mock("@/hooks/mutations/workspace-user/use-accept-invitation", () => ({
  default: () => ({ mutateAsync: vi.fn() }),
}));
vi.mock("@/hooks/mutations/workspace-user/use-reject-invitation", () => ({
  default: () => ({ mutateAsync: vi.fn() }),
}));
vi.mock("@/hooks/queries/workspace/use-get-workspaces", () => ({
  default: () => ({
    data: mocks.workspaces,
    error: mocks.workspaceError,
    isLoading: mocks.workspacesLoading,
    isFetching: mocks.workspacesFetching,
    refetch: vi.fn(),
  }),
}));
vi.mock("@/hooks/use-can-create-workspace", () => ({
  default: () => mocks.canCreate,
}));
vi.mock("@/hooks/queries/workspace/use-create-workspace", () => ({
  default: () => ({ mutateAsync: mocks.createWorkspace, isPending: false }),
}));
vi.mock("@/components/workspace/workspace-owner-picker", () => ({
  WorkspaceOwnerPicker: ({ onChange }: { onChange: (id: string) => void }) => (
    <Button
      type="button"
      data-testid="owner-picker"
      onClick={() => onChange("u-1")}
    />
  ),
}));
vi.mock("@/fetchers/workspace/activate-workspace", () => ({
  default: vi.fn(),
}));

beforeEach(() => {
  vi.stubEnv("TZ", "Europe/London");
});

afterEach(() => {
  vi.unstubAllEnvs();
  mocks.savedTimezone = "UTC";
  cleanup();
  mocks.navigate.mockClear();
  mocks.canCreate = false;
  mocks.hasWorkspaces = false;
  mocks.createWorkspace.mockReset();
  mocks.patchSettings.mockReset();
  mocks.isLoading = false;
  mocks.workspaces = [];
  mocks.workspaceError = null;
  mocks.workspacesLoading = false;
  mocks.workspacesFetching = false;
});

describe("OnboardingFlow (D-A, 12 Nov 2026)", () => {
  it("does not read computed styles while rendering the motion transition", () => {
    mocks.canCreate = true;
    const computedStyle = vi.spyOn(window, "getComputedStyle");
    try {
      render(<OnboardingFlow />);
      expect(computedStyle).not.toHaveBeenCalled();
    } finally {
      computedStyle.mockRestore();
    }
  });
  it("shows the no-workspace screen, and no create form, to a person who may not create workspaces", () => {
    render(<OnboardingFlow />);

    expect(screen.getByTestId("no-workspace-empty")).toBeVisible();
    expect(
      screen.getByText("Ask an administrator for an invitation."),
    ).toBeVisible();
    expect(screen.queryByTestId("owner-picker")).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Create workspace" }),
    ).toBeNull();
  });

  it("redirects an existing member from onboarding, including after invitation continuation", () => {
    mocks.workspaces = [{ id: "workspace-1" }];
    render(<OnboardingFlow />);
    expect(screen.getByTestId("redirect")).toHaveTextContent("/agent");
    expect(screen.queryByTestId("no-workspace-empty")).toBeNull();
  });

  it("continues from invitations to onboarding and redirects an existing member", () => {
    mocks.workspaces = [{ id: "workspace-1" }];
    const InvitationsPage = InvitationsRoute.options.component;
    if (!InvitationsPage) throw new Error("Invitations component missing");
    const { unmount } = render(<InvitationsPage />);
    fireEvent.click(screen.getByRole("button", { name: "Continue to Setup" }));
    expect(mocks.navigate).toHaveBeenCalledWith({ to: "/onboarding" });
    unmount();
    render(<OnboardingFlow />);
    expect(screen.getByTestId("redirect")).toHaveTextContent("/agent");
    expect(screen.queryByTestId("no-workspace-empty")).toBeNull();
  });

  it("does not claim no membership while discovery is pending or failed", () => {
    mocks.workspacesLoading = true;
    const { rerender } = render(<OnboardingFlow />);
    expect(screen.queryByTestId("no-workspace-empty")).toBeNull();
    mocks.workspacesLoading = false;
    mocks.workspacesFetching = true;
    rerender(<OnboardingFlow />);
    expect(screen.queryByTestId("no-workspace-empty")).toBeNull();
    mocks.workspacesFetching = false;
    mocks.workspaceError = new Error("failed");
    rerender(<OnboardingFlow />);
    expect(screen.queryByTestId("no-workspace-empty")).toBeNull();
  });

  it("shows the create form with an owner picker and God Mode link to an instance admin", () => {
    mocks.canCreate = true;
    render(<OnboardingFlow />);

    expect(screen.queryByTestId("no-workspace-empty")).toBeNull();
    // The form fades in (opacity 0 first), so assert presence rather than visibility.
    expect(screen.getByTestId("owner-picker")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Create workspace" }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "God Mode" }));
    expect(mocks.navigate).toHaveBeenCalledWith({ to: "/god-mode" });
  });

  it("shows timezone only for the first workspace and saves it before creation", async () => {
    mocks.canCreate = true;
    mocks.patchSettings.mockResolvedValue({});
    mocks.createWorkspace.mockRejectedValue(new Error("stop after save"));
    render(<OnboardingFlow />);
    expect(screen.getByLabelText("Time zone")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Workspace name"), {
      target: { value: "Operations" },
    });
    fireEvent.click(screen.getByTestId("owner-picker"));
    fireEvent.click(screen.getByRole("button", { name: "Create workspace" }));
    await waitFor(() => expect(mocks.patchSettings).toHaveBeenCalled());
    await waitFor(() => expect(mocks.createWorkspace).toHaveBeenCalled());
    expect(mocks.patchSettings.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.createWorkspace.mock.invocationCallOrder[0],
    );
  });

  it("keeps a saved instance timezone instead of the browser zone", async () => {
    mocks.canCreate = true;
    mocks.savedTimezone = "Asia/Yangon";
    mocks.createWorkspace.mockRejectedValue(new Error("stop after create"));
    render(<OnboardingFlow />);
    expect(screen.getByLabelText("Time zone")).toHaveTextContent("Asia/Yangon");
    fireEvent.change(screen.getByLabelText("Workspace name"), {
      target: { value: "Operations" },
    });
    fireEvent.click(screen.getByTestId("owner-picker"));
    fireEvent.click(screen.getByRole("button", { name: "Create workspace" }));
    await waitFor(() => expect(mocks.createWorkspace).toHaveBeenCalled());
    expect(mocks.patchSettings).not.toHaveBeenCalled();
  });

  it("preselects the browser zone while the saved zone is UTC", () => {
    mocks.canCreate = true;
    render(<OnboardingFlow />);
    expect(screen.getByLabelText("Time zone")).toHaveTextContent(
      "Europe/London",
    );
  });

  it("keeps the form and stops workspace creation when the timezone save conflicts", async () => {
    mocks.canCreate = true;
    mocks.patchSettings.mockRejectedValue(
      new HttpError(409, "version_conflict"),
    );
    render(<OnboardingFlow />);
    const name = screen.getByLabelText("Workspace name");
    fireEvent.change(name, { target: { value: "Operations" } });
    fireEvent.click(screen.getByTestId("owner-picker"));
    const zoneBefore = screen.getByLabelText("Time zone").textContent;
    fireEvent.click(screen.getByRole("button", { name: "Create workspace" }));
    await waitFor(() => expect(mocks.patchSettings).toHaveBeenCalled());
    expect(mocks.createWorkspace).not.toHaveBeenCalled();
    expect(name).toHaveValue("Operations");
    expect(screen.getByLabelText("Time zone").textContent).toBe(zoneBefore);
  });

  it("does not show the timezone picker when an instance workspace already exists", () => {
    mocks.canCreate = true;
    mocks.hasWorkspaces = true;
    render(<OnboardingFlow />);
    expect(screen.queryByLabelText("Time zone")).toBeNull();
  });

  it("shows neither screen while the signed-in role is still loading", () => {
    mocks.isLoading = true;
    render(<OnboardingFlow />);

    expect(screen.queryByTestId("no-workspace-empty")).toBeNull();
    expect(screen.queryByTestId("owner-picker")).toBeNull();
  });
});
