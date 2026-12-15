import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import useGetProject from "@/hooks/queries/project/use-get-project";
import useUnarchiveProject from "./use-unarchive-project";

const mocks = vi.hoisted(() => ({
  getProject: vi.fn(),
  unarchiveProject: vi.fn(),
}));

vi.mock("@/fetchers/project/get-project", () => ({
  default: (...args: unknown[]) => mocks.getProject(...args),
}));

vi.mock("@/fetchers/project/unarchive-project", () => ({
  default: (...args: unknown[]) => mocks.unarchiveProject(...args),
}));

describe("useUnarchiveProject + useGetProject cache refresh", () => {
  beforeEach(() => {
    mocks.getProject.mockReset();
    mocks.unarchiveProject.mockReset();
  });

  it("refetches useGetProject on remount after useUnarchiveProject even with global refetchOnMount=false", async () => {
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: {
          retry: false,
          staleTime: 60_000,
          refetchOnMount: false,
        },
      },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );

    mocks.getProject
      .mockResolvedValueOnce({
        id: "p1",
        workspaceId: "ws1",
        name: "Help",
        archivedAt: "2026-10-01T00:00:00.000Z",
      })
      .mockResolvedValueOnce({
        id: "p1",
        workspaceId: "ws1",
        name: "Help",
        archivedAt: null,
      });
    mocks.unarchiveProject.mockResolvedValue({
      id: "p1",
      workspaceId: "ws1",
      name: "Help",
      archivedAt: null,
    });

    const first = renderHook(
      () => useGetProject({ id: "p1", workspaceId: "ws1" }),
      { wrapper },
    );
    await waitFor(() =>
      expect(first.result.current.data?.archivedAt).toBeTruthy(),
    );
    first.unmount();

    const mutation = renderHook(() => useUnarchiveProject(), { wrapper });
    await act(async () => {
      await mutation.result.current.mutateAsync({ id: "p1" });
    });
    expect(queryClient.getQueryData(["projects", "ws1", "p1"])).toBeUndefined();

    const second = renderHook(
      () => useGetProject({ id: "p1", workspaceId: "ws1" }),
      { wrapper },
    );
    await waitFor(() =>
      expect(second.result.current.data?.archivedAt).toBeNull(),
    );
    expect(mocks.getProject).toHaveBeenCalledTimes(2);
  });
});
