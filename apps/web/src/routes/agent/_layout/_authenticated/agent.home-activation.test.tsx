import { render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const activateWorkspaceMock = vi.fn(async (_workspaceId: string) => ({
  ok: true,
}));
const useActiveWorkspaceMock = vi.fn();
const useGetWorkspacesMock = vi.fn();

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: Record<string, unknown>) => ({
    ...options,
    useSearch: () => ({}),
  }),
  Navigate: () => null,
  Outlet: () => null,
  useLocation: (opts?: { select?: (loc: { pathname: string }) => unknown }) =>
    opts?.select ? opts.select({ pathname: "/agent" }) : { pathname: "/agent" },
  useNavigate: () => vi.fn(),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock("@/fetchers/workspace/activate-workspace", () => ({
  default: (workspaceId: string) => activateWorkspaceMock(workspaceId),
}));

vi.mock("@/hooks/queries/workspace/use-active-workspace", () => ({
  default: () => useActiveWorkspaceMock(),
}));

vi.mock("@/hooks/queries/workspace/use-get-workspaces", () => ({
  default: () => useGetWorkspacesMock(),
}));

vi.mock("@/components/project-list/projects-page", () => ({
  default: () => <div data-testid="projects-page" />,
}));

vi.mock("@/components/common/layout", () => ({
  default: ({ children }: { children?: React.ReactNode }) => (
    <div>{children}</div>
  ),
}));

vi.mock("@/components/common/workspace-layout", () => ({
  default: ({ children }: { children?: React.ReactNode }) => (
    <div>{children}</div>
  ),
}));

import { Route } from "./agent";

describe("AgentHome active workspace recovery", () => {
  const AgentRootRoute = (
    Route as unknown as { component: () => React.ReactElement }
  ).component;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("activates the first workspace once when activeWorkspace is missing", () => {
    useActiveWorkspaceMock.mockReturnValue({
      data: undefined,
      isLoading: false,
    });
    useGetWorkspacesMock.mockReturnValue({
      data: [{ id: "ws-1", name: "Primary Workspace" }],
      isLoading: false,
      error: null,
      refetch: vi.fn(),
    });

    const view = render(<AgentRootRoute />);
    expect(activateWorkspaceMock).toHaveBeenCalledTimes(1);
    expect(activateWorkspaceMock).toHaveBeenCalledWith("ws-1");

    view.rerender(<AgentRootRoute />);
    expect(activateWorkspaceMock).toHaveBeenCalledTimes(1);
  });

  it("does not call activateWorkspace when activeWorkspace is already set", () => {
    useActiveWorkspaceMock.mockReturnValue({
      data: { id: "ws-1", name: "Primary Workspace" },
      isLoading: false,
    });
    useGetWorkspacesMock.mockReturnValue({
      data: [{ id: "ws-1", name: "Primary Workspace" }],
      isLoading: false,
      error: null,
      refetch: vi.fn(),
    });

    render(<AgentRootRoute />);
    expect(activateWorkspaceMock).not.toHaveBeenCalled();
  });
});
