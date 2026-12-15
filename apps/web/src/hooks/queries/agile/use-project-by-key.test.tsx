import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import resolveProjectKey from "@/fetchers/project/resolve-project-key";
import useProjectByKey from "./use-project-by-key";

const state = vi.hoisted(() => ({
  projects: [{ slug: "BB", workspaceId: "w1" }] as Array<{
    slug: string;
    workspaceId: string;
    deletedAt?: string | null;
  }>,
  // The list the includeArchived call returns; unset means "same as the live list".
  archivedProjects: undefined as
    | Array<{ slug: string; workspaceId: string; deletedAt?: string | null }>
    | undefined,
  listArgs: [] as Array<{ includeArchived?: boolean; enabled: boolean }>,
}));
vi.mock("@/hooks/queries/workspace/use-active-workspace", () => ({
  default: () => ({ data: { id: "w1" }, isLoading: false }),
}));
vi.mock("@/hooks/queries/project/use-get-projects", () => ({
  default: (args: { includeArchived?: boolean }, enabled = true) => {
    state.listArgs.push({ includeArchived: args.includeArchived, enabled });
    return {
      data: enabled
        ? args.includeArchived
          ? (state.archivedProjects ?? state.projects)
          : state.projects
        : undefined,
      isLoading: false,
      isSuccess: enabled,
    };
  },
}));
vi.mock("@/fetchers/project/resolve-project-key", () => ({
  default: vi.fn(async () => "BB"),
}));

beforeEach(() => {
  state.projects = [{ slug: "BB", workspaceId: "w1" }];
  state.archivedProjects = undefined;
  state.listArgs = [];
  vi.mocked(resolveProjectKey).mockReset();
  vi.mocked(resolveProjectKey).mockResolvedValue("BB");
});

function wrapperFor(client: QueryClient) {
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
}

describe("useProjectByKey", () => {
  it("drops a cached resolved key once the old key is live again (rename back)", async () => {
    const client = new QueryClient();
    const hook = renderHook(() => useProjectByKey("AA"), {
      wrapper: wrapperFor(client),
    });
    await waitFor(() => expect(hook.result.current.currentKey).toBe("BB"));
    state.projects = [{ slug: "AA", workspaceId: "w1" }];
    hook.rerender();
    expect(hook.result.current.project?.slug).toBe("AA");
    expect(hook.result.current.currentKey).toBeUndefined();
  });

  it("refetches a cached resolution whose target is no longer live (AA -> BB -> AA -> CC)", async () => {
    const client = new QueryClient();
    // Historical links visited while the project was BB / AA: both answers are cached.
    client.setQueryData(["project-key", "w1", "AA"], "BB");
    client.setQueryData(["project-key", "w1", "BB"], "AA");
    state.projects = [{ slug: "CC", workspaceId: "w1" }];
    vi.mocked(resolveProjectKey).mockResolvedValue("CC");
    const hook = renderHook(() => useProjectByKey("AA"), {
      wrapper: wrapperFor(client),
    });
    expect(hook.result.current.currentKey).toBeUndefined();
    await waitFor(() => expect(hook.result.current.currentKey).toBe("CC"));
  });

  it("resolves an archived project through the includeArchived fallback instead of Not Found", async () => {
    const client = new QueryClient();
    state.archivedProjects = [
      { slug: "BB", workspaceId: "w1" },
      { slug: "OLD", workspaceId: "w1", deletedAt: null },
    ];
    const hook = renderHook(() => useProjectByKey("OLD"), {
      wrapper: wrapperFor(client),
    });
    await waitFor(() => expect(hook.result.current.project?.slug).toBe("OLD"));
    // The archived hit is a real project, so no rename redirect is offered.
    expect(hook.result.current.currentKey).toBeUndefined();
    expect(resolveProjectKey).not.toHaveBeenCalled();
    expect(
      state.listArgs.some(
        (call) => call.includeArchived === true && call.enabled,
      ),
    ).toBe(true);
  });

  it("does not surface a deleted project through the archived fallback", async () => {
    const client = new QueryClient();
    state.archivedProjects = [
      { slug: "BB", workspaceId: "w1" },
      {
        slug: "GONE",
        workspaceId: "w1",
        deletedAt: "2026-10-20T00:00:00.000Z",
      },
    ];
    const hook = renderHook(() => useProjectByKey("GONE"), {
      wrapper: wrapperFor(client),
    });
    await waitFor(() => expect(resolveProjectKey).toHaveBeenCalled());
    expect(hook.result.current.project).toBeUndefined();
  });
});
