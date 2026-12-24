import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SidebarProvider } from "@taskdesk/ui";
import { expectNoA11yViolations } from "@taskdesk/ui/test/a11y";
import { cleanup, render, screen } from "@testing-library/react";
import type { ComponentType, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Route as DashboardInvitationsRoute } from "./dashboard/invitations";
import { Route as StandaloneInvitationsRoute } from "./invitations";

const mocks = vi.hoisted(() => ({
  invitations: [] as Array<{
    id: string;
    organizationId: string;
    workspaceId: string;
    workspaceName: string;
    inviterName: string;
    expiresAt: string;
  }>,
  isLoading: false,
  isSuccess: true,
  isError: false,
  refetch: vi.fn(),
  navigate: vi.fn(),
  accept: vi.fn(),
  reject: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: Record<string, unknown>) => options,
  useNavigate: () => mocks.navigate,
}));

vi.mock("react-i18next", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-i18next")>();
  return {
    ...actual,
    useTranslation: () => ({
      t: (key: string, options?: Record<string, unknown>) =>
        options?.workspace ? `${key}(${String(options.workspace)})` : key,
    }),
  };
});

vi.mock("@/components/common/layout", () => {
  function MockLayout({ children }: { children?: ReactNode }) {
    return <div>{children}</div>;
  }
  MockLayout.Header = ({ children }: { children?: ReactNode }) => (
    <header>{children}</header>
  );
  MockLayout.Content = ({ children }: { children?: ReactNode }) => (
    <main>{children}</main>
  );
  return { default: MockLayout };
});

vi.mock("@/components/page-title", () => ({ default: () => null }));
vi.mock("@/components/providers/auth-provider/hooks/use-auth", () => ({
  default: () => ({ user: { id: "user-1", name: "Ada" } }),
}));
vi.mock("@/hooks/queries/invitation/use-pending-invitations", () => ({
  usePendingInvitations: () => ({
    data: mocks.invitations,
    isLoading: mocks.isLoading,
    isSuccess: mocks.isSuccess,
    isError: mocks.isError,
    refetch: mocks.refetch,
  }),
}));
vi.mock("@/hooks/mutations/workspace-user/use-accept-invitation", () => ({
  default: () => ({ mutateAsync: mocks.accept }),
}));
vi.mock("@/hooks/mutations/workspace-user/use-reject-invitation", () => ({
  default: () => ({ mutateAsync: mocks.reject }),
}));

const StandaloneInvitations = (
  StandaloneInvitationsRoute as unknown as { component: ComponentType }
).component;
const DashboardInvitations = (
  DashboardInvitationsRoute as unknown as { component: ComponentType }
).component;

function renderWithQuery(node: ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <SidebarProvider>{node}</SidebarProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: () => ({
      matches: false,
      media: "",
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }),
  });
  mocks.invitations = [];
  mocks.isLoading = false;
  mocks.isSuccess = true;
  mocks.isError = false;
  mocks.refetch.mockReset();
});
afterEach(cleanup);

describe("invitations routes accessibility", () => {
  it("wraps /invitations in <main> and uses h2 after h1 in empty state", async () => {
    const { container } = renderWithQuery(<StandaloneInvitations />);
    expect(screen.getByRole("main")).toHaveAttribute("id", "main-content");
    expect(
      screen.getByRole("heading", {
        level: 1,
        name: "invitations:pendingInvitations",
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", {
        level: 2,
        name: "invitations:noPendingTitle",
      }),
    ).toBeInTheDocument();
    await expectNoA11yViolations(container);
  });

  it.each([
    ["/invitations", StandaloneInvitations],
    ["/dashboard/invitations", DashboardInvitations],
  ])(
    "%s labels its Actions column and row Accept/Reject buttons",
    async (_label, Component) => {
      mocks.invitations = [
        {
          id: "inv-1",
          organizationId: "ws-1",
          workspaceId: "ws-1",
          workspaceName: "Acme Support",
          inviterName: "Sam",
          expiresAt: "2030-01-01T00:00:00.000Z",
        },
      ];
      const { container } = renderWithQuery(<Component />);
      expect(
        screen.getByRole("columnheader", {
          name: "team:membersTable.columns.actions",
        }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("button", {
          name: "invitations:actions.acceptFor(Acme Support)",
        }),
      ).toBeEnabled();
      expect(
        screen.getByRole("button", {
          name: "invitations:actions.rejectFor(Acme Support)",
        }),
      ).toBeEnabled();
      await expectNoA11yViolations(container);
    },
  );

  it("shows a retry alert and hides the empty state after an initial error", () => {
    mocks.isError = true;
    renderWithQuery(<StandaloneInvitations />);
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "common:actions.retry" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("invitations:noPendingTitle"),
    ).not.toBeInTheDocument();
  });

  it("keeps cached invitation rows visible on refetch failure and retries", () => {
    mocks.isError = true;
    mocks.invitations = [
      {
        id: "inv-1",
        organizationId: "ws-1",
        workspaceId: "ws-1",
        workspaceName: "Acme Support",
        inviterName: "Sam",
        expiresAt: "2030-01-01T00:00:00.000Z",
      },
    ];
    const view = renderWithQuery(<StandaloneInvitations />);
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(screen.getByText("Acme Support")).toBeInTheDocument();
    expect(
      screen.getByRole("button", {
        name: "invitations:actions.acceptFor(Acme Support)",
      }),
    ).toBeEnabled();
    expect(
      screen.getByRole("button", {
        name: "invitations:actions.rejectFor(Acme Support)",
      }),
    ).toBeEnabled();
    screen.getByRole("button", { name: "common:actions.retry" }).click();
    expect(mocks.refetch).toHaveBeenCalledOnce();
    mocks.isError = false;
    view.rerender(
      <QueryClientProvider client={new QueryClient()}>
        <SidebarProvider>
          <StandaloneInvitations />
        </SidebarProvider>
      </QueryClientProvider>,
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByText("Acme Support")).toBeInTheDocument();
  });
});
