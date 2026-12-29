import {
  QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query";
import {
  act,
  cleanup,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { useCallback, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkItemsResult } from "@/fetchers/work-item/get-work-items";
import type { WorkItemRealtimeStatus } from "@/hooks/use-native-work-item-realtime";

const mocks = vi.hoisted(() => ({
  useSession: vi.fn((): { data: { user: { id: string } } | null } => ({
    data: { user: { id: "person-1" } },
  })),
  getSession: vi.fn(
    async (): Promise<{
      data: { user: { id: string } } | null;
      error: { status?: number } | null;
    }> => ({
      data: { user: { id: "person-1" } },
      error: null,
    }),
  ),
  getWorkItems: vi.fn(),
  getWorkItem: vi.fn(),
  getActivity: vi.fn(),
  updateWorkItem: vi.fn(),
  state: { listVersion: 1, detailVersion: 1, activityVersion: 1 },
}));

vi.mock("@/lib/auth-client", () => ({
  authClient: {
    useSession: mocks.useSession,
    getSession: mocks.getSession,
  },
}));
vi.mock("@/fetchers/work-item/get-work-items", () => ({
  default: mocks.getWorkItems,
}));
vi.mock("@/fetchers/work-item/get-work-item", () => ({
  default: mocks.getWorkItem,
}));
vi.mock("@/fetchers/activity/get-activites-by-task-id", () => ({
  default: mocks.getActivity,
}));
vi.mock("@/fetchers/work-item/update-work-item", () => ({
  default: mocks.updateWorkItem,
}));

import useWorkItemGroupDrag from "@/components/work-item/use-work-item-group-drag";
import WorkItemListRealtime from "@/components/work-item/work-item-list-realtime";
import { useSaveWorkItemFields } from "@/components/work-item/work-item-save";
import useGetActivitiesByTaskId from "@/hooks/queries/activity/use-get-activities-by-task-id";
import useGetWorkItem, {
  prefetchWorkItemDetail,
} from "@/hooks/queries/work-item/use-get-work-item";
import useGetWorkItems from "@/hooks/queries/work-item/use-get-work-items";
import { useNativeWorkItemRealtime } from "@/hooks/use-native-work-item-realtime";
import { HttpError } from "@/lib/http-error";
import { buildBoardGroups } from "@/lib/work-item-board-groups";
import type { WorkItemDetailRow, WorkItemRow } from "@/types/work-item";

class MockWebSocket {
  static OPEN = 1;
  static instances: MockWebSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;

  constructor(public url: string) {
    MockWebSocket.instances.push(this);
  }

  send(data: string) {
    this.sent.push(data);
  }

  close() {
    this.closed = true;
    this.readyState = 3;
    this.onclose?.();
  }

  open() {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
  }

  frame(data: unknown) {
    this.onmessage?.({ data: JSON.stringify(data) } as MessageEvent);
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function makeResult(id: string): WorkItemsResult {
  return {
    // biome-ignore lint/suspicious/noExplicitAny: minimal fixture for query lifecycle assertions
    items: [{ id } as any],
    hasPartialFailure: false,
    hasMore: false,
  };
}

function queryInterval(client: QueryClient, projectId: string) {
  const query = client
    .getQueryCache()
    .getAll()
    .find((candidate) => candidate.queryKey[1] === projectId);
  return (query?.options as { refetchInterval?: number | false } | undefined)
    ?.refetchInterval;
}

function detailQueryInterval(client: QueryClient, key: string) {
  const query = client
    .getQueryCache()
    .getAll()
    .find((candidate) => candidate.queryKey[2] === key);
  return (query?.options as { refetchInterval?: number | false } | undefined)
    ?.refetchInterval;
}

function ComposedWorkItemList({
  projectId,
  realtimeMounted,
}: {
  projectId: string;
  realtimeMounted: boolean;
}) {
  const [reportedStatus, setReportedStatus] = useState<{
    projectId: string;
    status: WorkItemRealtimeStatus;
  }>();
  const realtimeStatus =
    reportedStatus?.projectId === projectId
      ? reportedStatus.status
      : "connecting";
  const onAvailabilityChange = useCallback(
    (reportedProjectId: string, status: WorkItemRealtimeStatus) => {
      setReportedStatus({ projectId: reportedProjectId, status });
    },
    [],
  );
  const query = useGetWorkItems({
    projectId,
    sort: "key",
    dir: "desc",
    realtimeStatus,
  });

  return (
    <>
      <output data-testid="realtime-state">{realtimeStatus}</output>
      {realtimeStatus === "unavailable" ? (
        <div role="status" data-testid="realtime-warning">
          Live updates are unavailable.
        </div>
      ) : null}
      <output data-testid="query-state">
        {query.isLoading ? "loading" : (query.data?.items[0]?.id ?? "empty")}
      </output>
      {realtimeMounted ? (
        <WorkItemListRealtime
          key={projectId}
          projectId={projectId}
          onAvailabilityChange={onAvailabilityChange}
        />
      ) : null}
    </>
  );
}

function ComposedWorkItemDetail({ workItemKey }: { workItemKey: string }) {
  const query = useGetWorkItem({ key: workItemKey });
  return (
    <>
      <output data-testid="detail-realtime-state">
        {query.realtimeStatus}
      </output>
      {query.isRealtimeUnavailable ? (
        <div role="status" data-testid="detail-realtime-warning">
          Live updates are unavailable.
        </div>
      ) : null}
      <output data-testid="detail-query-state">
        {query.isLoading
          ? "loading"
          : `${query.data?.key ?? "empty"}:${query.data?.version ?? 0}`}
      </output>
    </>
  );
}

function ComposedWorkItemActivity({ taskId }: { taskId: string }) {
  const query = useGetActivitiesByTaskId(
    taskId,
    () => mocks.state.activityVersion,
  );
  return (
    <output data-testid="activity-query-state">
      {query.isLoading ? "loading" : String(query.data)}
    </output>
  );
}

function ComposedWorkItemTopics({
  projectId,
  workItemKey,
  taskId = workItemKey,
}: {
  projectId: string;
  workItemKey: string;
  taskId?: string;
}) {
  const realtime = useNativeWorkItemRealtime([
    `project:${projectId}`,
    `work_item:${workItemKey}`,
  ]);
  const list = useQuery({
    queryKey: ["work-items", projectId],
    queryFn: () => mocks.getWorkItems(projectId),
  });
  const detail = useQuery({
    queryKey: ["work-items", "detail", workItemKey],
    queryFn: () => mocks.getWorkItem(workItemKey),
  });
  const activity = useGetActivitiesByTaskId(
    taskId,
    () => mocks.state.activityVersion,
  );
  return (
    <>
      <output data-testid="combined-realtime-state">{realtime.status}</output>
      <output data-testid="combined-list-state">
        {list.data?.items[0]?.id ?? "loading"}
      </output>
      <output data-testid="combined-detail-state">
        {detail.data ? `${detail.data.key}:${detail.data.version}` : "loading"}
      </output>
      <output data-testid="combined-activity-state">
        {activity.isLoading ? "loading" : String(activity.data)}
      </output>
    </>
  );
}

function wrapperFor(client: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
  };
}

beforeEach(() => {
  vi.spyOn(Math, "random").mockReturnValue(0);
  vi.stubGlobal("WebSocket", MockWebSocket);
  MockWebSocket.instances = [];
  mocks.useSession.mockReset();
  mocks.useSession.mockReturnValue({ data: { user: { id: "person-1" } } });
  mocks.getSession.mockReset();
  mocks.getSession.mockResolvedValue({
    data: { user: { id: "person-1" } },
    error: null,
  });
  mocks.getWorkItems.mockReset();
  mocks.state = { listVersion: 1, detailVersion: 1, activityVersion: 1 };
  mocks.getWorkItems.mockImplementation(async (projectId: string) => ({
    ...makeResult(`${projectId}-item`),
    items: [{ id: `${projectId}-item:${mocks.state.listVersion}` } as never],
  }));
  mocks.getWorkItem.mockReset();
  mocks.getWorkItem.mockImplementation(async (key: string) => ({
    key,
    version: mocks.state.detailVersion,
  }));
  mocks.getActivity.mockReset();
  mocks.getActivity.mockImplementation(async () => ({
    version: mocks.state.activityVersion,
  }));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("work-item list realtime composition", () => {
  it("refreshes another session's project detail on grant and revoke hints only for that project", async () => {
    vi.useFakeTimers();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const key = ["work-items", "detail", "WI-ACCESS"];
    const other = ["work-items", "detail", "WI-OTHER"];
    let canRead = false;
    const read = vi.fn(async () => ({
      projectId: "project-access",
      customerCanRead: canRead,
    }));
    client.setQueryData(key, {
      projectId: "project-access",
      customerCanRead: false,
    });
    client.setQueryData(other, {
      projectId: "project-other",
      customerCanRead: false,
    });
    renderHook(
      () => {
        useNativeWorkItemRealtime(["project:project-access"]);
        return useQuery({
          queryKey: key,
          queryFn: read,
          staleTime: Number.POSITIVE_INFINITY,
        });
      },
      { wrapper: wrapperFor(client) },
    );
    const socket = MockWebSocket.instances[0];
    if (!socket) throw new Error("Expected socket");
    act(() => {
      socket.open();
      socket.frame({ type: "subscribed", topic: "project:project-access" });
    });
    for (const granted of [true, false]) {
      canRead = granted;
      await act(async () => {
        socket.frame({
          type: "project.customer_access_changed",
          topic: "project:project-access",
          eventId: `access-${granted}`,
          payload: { key: "" },
        });
        await vi.advanceTimersByTimeAsync(500);
      });
      expect(client.getQueryData(key)).toEqual({
        projectId: "project-access",
        customerCanRead: granted,
      });
    }
    expect(read).toHaveBeenCalledTimes(2);
    expect(client.getQueryState(other)?.isInvalidated).toBe(false);
  });

  it("jitter separates invalidation flushes for two tabs", () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValueOnce(0).mockReturnValueOnce(0.8);
    const firstClient = new QueryClient();
    const secondClient = new QueryClient();
    const firstInvalidation = vi.spyOn(firstClient, "invalidateQueries");
    const secondInvalidation = vi.spyOn(secondClient, "invalidateQueries");
    renderHook(() => useNativeWorkItemRealtime(["project:project-1"]), {
      wrapper: wrapperFor(firstClient),
    });
    renderHook(() => useNativeWorkItemRealtime(["project:project-1"]), {
      wrapper: wrapperFor(secondClient),
    });
    const [first, second] = MockWebSocket.instances;
    if (!first || !second) throw new Error("Expected two sockets");
    act(() => {
      first.open();
      second.open();
      first.frame({ type: "subscribed", topic: "project:project-1" });
      second.frame({ type: "subscribed", topic: "project:project-1" });
    });
    firstInvalidation.mockClear();
    secondInvalidation.mockClear();
    act(() => {
      const event = {
        type: "work_item.updated",
        topic: "project:project-1",
        eventId: "evt-jitter",
        payload: { key: "WI-1" },
      };
      first.frame(event);
      second.frame(event);
      vi.advanceTimersByTime(150);
    });
    expect(firstInvalidation).toHaveBeenCalled();
    expect(secondInvalidation).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(280));
    expect(secondInvalidation).toHaveBeenCalled();
  });

  it("lets a slow reread finish, then runs one trailing pass, and unmounts cleanly", async () => {
    vi.useFakeTimers();
    const client = new QueryClient();
    const queryKey = ["work-items", "project-1"];
    client.setQueryData(queryKey, 0);
    const startedAt: number[] = [];
    let aborts = 0;
    const read = renderHook(
      () =>
        useQuery({
          queryKey,
          staleTime: Number.POSITIVE_INFINITY,
          queryFn: ({ signal }) =>
            new Promise<number>((resolve) => {
              const version = startedAt.push(Date.now());
              signal.addEventListener("abort", () => {
                aborts += 1;
              });
              setTimeout(() => resolve(version), 400);
            }),
        }).data,
      { wrapper: wrapperFor(client) },
    );
    const realtime = renderHook(
      () => useNativeWorkItemRealtime(["project:project-1"]),
      { wrapper: wrapperFor(client) },
    );
    const socket = MockWebSocket.instances[0];
    if (!socket) throw new Error("Expected a socket");
    act(() => {
      socket.open();
      socket.frame({ type: "subscribed", topic: "project:project-1" });
    });
    let sent = 0;
    const event = async (ms: number) => {
      await act(async () => {
        socket.frame({
          type: "work_item.updated",
          topic: "project:project-1",
          eventId: `evt-slow-${sent++}`,
        });
        await vi.advanceTimersByTimeAsync(ms);
      });
    };
    // One event every 100 ms against a 400 ms read and a 150 ms delay.
    for (let index = 0; index < 15; index += 1) await event(100);
    const lastEventAt = Date.now() - 100;
    expect(read.result.current).toBeGreaterThan(0);
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(aborts).toBe(0);
    expect(startedAt.at(-1)).toBeGreaterThan(lastEventAt);
    expect(read.result.current).toBe(startedAt.length);

    // Unmount with a reread running and another event pending.
    await event(150);
    await event(0);
    const reads = startedAt.length;
    realtime.unmount();
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(startedAt).toHaveLength(reads);
    expect(aborts).toBe(0);
    expect(client.getQueryState(queryKey)?.isInvalidated).toBe(true);
  });

  it("still flushes while events keep arriving faster than the delay", () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.8);
    const client = new QueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    renderHook(() => useNativeWorkItemRealtime(["project:project-1"]), {
      wrapper: wrapperFor(client),
    });
    const socket = MockWebSocket.instances[0];
    if (!socket) throw new Error("Expected a socket");
    act(() => {
      socket.open();
      socket.frame({ type: "subscribed", topic: "project:project-1" });
    });
    invalidate.mockClear();
    // One event every 100 ms; the delay is 430 ms.
    for (let index = 0; index < 6; index += 1)
      act(() => {
        socket.frame({
          type: "work_item.updated",
          topic: "project:project-1",
          eventId: `evt-steady-${index}`,
          payload: { key: "WI-1" },
        });
        vi.advanceTimersByTime(100);
      });
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ["work-items", "project-1"],
      refetchType: "active",
    });
  });

  it("refreshes the original grouped item's detail after the project changes while saving", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const row = {
      id: "id-1",
      key: "WI-1",
      workspaceId: "workspace-1",
      projectId: "project-1",
      version: 1,
      priority: "high",
      assigneeId: null,
      unavailableFields: [],
    } as unknown as WorkItemRow;
    const groups = buildBoardGroups("priority", [row]);
    const target = groups.find((group) => group.value === "low");
    if (!target) throw new Error("missing target");
    const request = deferred<unknown>();
    mocks.updateWorkItem.mockReturnValue(request.promise);
    const detail = vi.fn(async () => ({ key: row.key }));
    const { result, rerender } = renderHook(
      ({ projectId }: { projectId: string }) => {
        useQuery({
          queryKey: ["work-items", "detail", row.key],
          queryFn: detail,
        });
        return useWorkItemGroupDrag({
          projectId,
          field: "priority",
          workItems: [row],
          groups,
          people: [],
          canAssign: true,
          canUnassign: () => true,
          canUpdate: true,
          canSetPriority: true,
        });
      },
      { initialProps: { projectId: "project-1" }, wrapper: wrapperFor(client) },
    );
    await waitFor(() => expect(detail).toHaveBeenCalledTimes(1));
    act(() => result.current.startDrag({ active: { id: row.id } } as never));
    let pending!: Promise<void>;
    act(() => {
      pending = result.current.endDrag({
        active: { id: row.id },
        over: { id: target.id },
      } as never);
    });
    await waitFor(() => expect(mocks.updateWorkItem).toHaveBeenCalledOnce());
    rerender({ projectId: "project-2" });
    await act(async () => {
      request.resolve({});
      await pending;
    });
    expect(detail).toHaveBeenCalledTimes(2);
  });
  it("refreshes a grouped move once and refreshes again for another user's event", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const row = {
      id: "id-1",
      key: "WI-1",
      workspaceId: "workspace-1",
      projectId: "project-1",
      version: 1,
      priority: "high",
      assigneeId: null,
      unavailableFields: [],
    } as unknown as WorkItemRow;
    const groups = buildBoardGroups("priority", [row]);
    const target = groups.find((group) => group.value === "low");
    if (!target) throw new Error("missing target");
    const detail = vi.fn(async () => ({ key: row.key, version: 1 }));
    mocks.updateWorkItem.mockResolvedValue({});
    const { result } = renderHook(
      () => {
        useQuery({
          queryKey: ["work-items", "detail", row.key],
          queryFn: detail,
        });
        useNativeWorkItemRealtime(["project:project-1"]);
        return useWorkItemGroupDrag({
          projectId: "project-1",
          field: "priority",
          workItems: [row],
          groups,
          people: [],
          canAssign: true,
          canUnassign: () => true,
          canUpdate: true,
          canSetPriority: true,
        });
      },
      { wrapper: wrapperFor(client) },
    );
    await waitFor(() => expect(detail).toHaveBeenCalledTimes(1));
    const socket = MockWebSocket.instances[0];
    if (!socket) throw new Error("Expected socket");
    act(() => {
      socket.open();
      socket.frame({ type: "subscribed", topic: "project:project-1" });
    });
    act(() => result.current.startDrag({ active: { id: row.id } } as never));
    await act(async () => {
      await result.current.endDrag({
        active: { id: row.id },
        over: { id: target.id },
      } as never);
    });
    await waitFor(() => expect(detail).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(detail).toHaveBeenCalledTimes(2);
    act(() =>
      socket.frame({
        type: "work_item.updated",
        topic: "project:project-1",
        eventId: "other-group-change",
        payload: { key: row.key },
      }),
    );
    await waitFor(() => expect(detail).toHaveBeenCalledTimes(3));
  });
  it("refreshes once after its save and again for a different person's event", async () => {
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
    const detail = vi.fn(async () => ({ key: "WI-1", version: 1 }));
    mocks.updateWorkItem.mockResolvedValue({});
    const item = {
      key: "WI-1",
      version: 1,
      projectId: "project-1",
      workspaceId: "workspace-1",
    } as WorkItemDetailRow;
    const { result } = renderHook(
      () => {
        useQuery({
          queryKey: ["work-items", "detail", "WI-1"],
          queryFn: detail,
        });
        useNativeWorkItemRealtime(["project:project-1"]);
        return useSaveWorkItemFields(item);
      },
      { wrapper: wrapperFor(client) },
    );
    await waitFor(() => expect(detail).toHaveBeenCalledTimes(1));
    const socket = MockWebSocket.instances[0];
    if (!socket) throw new Error("Expected the native socket");
    expect(socket.url).toContain("?windowId=");
    act(() => socket.open());
    act(() => socket.frame({ type: "subscribed", topic: "project:project-1" }));
    await act(async () => {
      await result.current.mutateAsync({ title: "changed" });
    });
    await waitFor(() => expect(detail).toHaveBeenCalledTimes(2));
    // The server's origin test proves that it does not deliver this tab's own hint.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(detail).toHaveBeenCalledTimes(2);
    act(() =>
      socket.frame({
        type: "work_item.updated",
        topic: "project:project-1",
        eventId: "other-person",
        payload: { key: "WI-1" },
      }),
    );
    await waitFor(() => expect(detail).toHaveBeenCalledTimes(3));
  });

  it("refreshes every loaded page once on reconnect and stops fallback polling", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    const client = new QueryClient({
      defaultOptions: {
        queries: {
          retry: false,
          staleTime: Number.POSITIVE_INFINITY,
          gcTime: Number.POSITIVE_INFINITY,
        },
      },
    });
    const key = ["work-items", "project-1", "list", "key", "desc"];
    const page = (id: string, nextCursor: string | null) => ({
      ...makeResult(id),
      hasMore: Boolean(nextCursor),
      nextCursor,
    });
    client.setQueryData(key, {
      pages: [page("a", "c1"), page("b", "c2"), page("c", null)],
      pageParams: [undefined, "c1", "c2"],
    });
    mocks.getWorkItems.mockImplementation(
      async (
        _project: string,
        _sort: string,
        _dir: string,
        options: { cursor?: string },
      ) =>
        options.cursor === "c1"
          ? page("b-new", "c2")
          : options.cursor === "c2"
            ? page("c-new", null)
            : page("a-new", "c1"),
    );
    const view = render(
      <ComposedWorkItemList projectId="project-1" realtimeMounted />,
      { wrapper: wrapperFor(client) },
    );
    const first = MockWebSocket.instances[0];
    if (!first) throw new Error("Expected initial socket");
    await act(async () => {
      first.open();
      first.frame({ type: "subscribed", topic: "project:project-1" });
    });
    mocks.getWorkItems.mockClear();
    act(() => first.close());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    const second = MockWebSocket.instances[1];
    if (!second) throw new Error("Expected reconnect socket");
    await act(async () => {
      second.open();
      second.frame({ type: "subscribed", topic: "project:project-1" });
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(mocks.getWorkItems.mock.calls.map((call) => call[3].cursor)).toEqual(
      [undefined, "c1", "c2"],
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(mocks.getWorkItems).toHaveBeenCalledTimes(3);
    view.unmount();
    vi.useRealTimers();
  });

  it.each(["project-first", "item-first"] as const)(
    "invalidates all affected query keys for a duplicate event in %s topic order",
    async (topicOrder) => {
      const client = new QueryClient({
        defaultOptions: {
          queries: { retry: false, refetchOnWindowFocus: false },
        },
      });
      render(
        <ComposedWorkItemTopics
          projectId="project-multitopic"
          workItemKey="WI-MULTITOPIC"
        />,
        { wrapper: wrapperFor(client) },
      );
      await waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
      await waitFor(() => {
        expect(screen.getByTestId("combined-list-state")).toHaveTextContent(
          "project-multitopic-item:1",
        );
        expect(screen.getByTestId("combined-detail-state")).toHaveTextContent(
          "WI-MULTITOPIC:1",
        );
        expect(screen.getByTestId("combined-activity-state")).toHaveTextContent(
          "1",
        );
      });
      const socket = MockWebSocket.instances[0];
      if (!socket) throw new Error("Expected the combined subscription socket");
      act(() => {
        socket.open();
        socket.frame({
          type: "subscribed",
          topic: "project:project-multitopic",
        });
        socket.frame({
          type: "subscribed",
          topic: "work_item:WI-MULTITOPIC",
        });
      });
      await waitFor(() =>
        expect(screen.getByTestId("combined-realtime-state")).toHaveTextContent(
          "available",
        ),
      );
      await waitFor(() =>
        expect(
          client
            .getQueryCache()
            .getAll()
            .every((query) => query.state.fetchStatus === "idle"),
        ).toBe(true),
      );
      mocks.getWorkItems.mockClear();
      mocks.getWorkItem.mockClear();
      mocks.getActivity.mockClear();
      mocks.state = { listVersion: 2, detailVersion: 2, activityVersion: 2 };

      const projectFrame = {
        type: "work_item.updated",
        topic: "project:project-multitopic",
        eventId: `evt-${topicOrder}`,
        payload: { key: "WI-MULTITOPIC" },
      };
      const itemFrame = {
        ...projectFrame,
        topic: "work_item:WI-MULTITOPIC",
      };
      act(() => {
        for (const frame of topicOrder === "project-first"
          ? [projectFrame, itemFrame]
          : [itemFrame, projectFrame]) {
          socket.frame(frame);
        }
      });
      await waitFor(
        () => {
          expect(screen.getByTestId("combined-list-state")).toHaveTextContent(
            "project-multitopic-item:2",
          );
          expect(screen.getByTestId("combined-detail-state")).toHaveTextContent(
            "WI-MULTITOPIC:2",
          );
        },
        { timeout: 1_000 },
      );
      expect(mocks.getWorkItems).toHaveBeenCalledTimes(1);
      expect(mocks.getWorkItem).toHaveBeenCalledTimes(1);
      expect(mocks.getActivity).not.toHaveBeenCalled();
    },
  );

  it("VW-5: a rank hint (key-only work_item.updated on the project topic) refetches the active board order", async () => {
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, refetchOnWindowFocus: false },
      },
    });
    const boardFetch = vi.fn(
      async () => `order-${boardFetch.mock.calls.length}`,
    );
    function Board() {
      const query = useQuery({
        queryKey: ["work-items", "project-rank", "board"],
        queryFn: boardFetch,
      });
      useNativeWorkItemRealtime(["project:project-rank"]);
      return (
        <output data-testid="board-order">{query.data ?? "loading"}</output>
      );
    }
    render(<Board />, { wrapper: wrapperFor(client) });
    await waitFor(() =>
      expect(screen.getByTestId("board-order")).toHaveTextContent("order-1"),
    );
    const socket = MockWebSocket.instances.at(-1);
    if (!socket) throw new Error("Expected the project socket");
    act(() => {
      socket.open();
      socket.frame({ type: "subscribed", topic: "project:project-rank" });
    });
    await waitFor(() =>
      expect(
        client
          .getQueryCache()
          .getAll()
          .every((query) => query.state.fetchStatus === "idle"),
      ).toBe(true),
    );
    boardFetch.mockClear();
    act(() => {
      socket.frame({
        type: "work_item.updated",
        topic: "project:project-rank",
        eventId: "hint_rank_1",
        payload: { key: "WI-RANK" },
      });
    });
    await waitFor(() => expect(boardFetch).toHaveBeenCalledTimes(1), {
      timeout: 1_000,
    });
  });

  it("refreshes active list, detail, and activity queries once per socket event burst", async () => {
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, refetchOnWindowFocus: false },
      },
    });
    render(
      <>
        <ComposedWorkItemList projectId="project-refresh" realtimeMounted />
        <ComposedWorkItemDetail workItemKey="WI-REFRESH" />
        <ComposedWorkItemActivity taskId="task-REFRESH" />
      </>,
      { wrapper: wrapperFor(client) },
    );
    await waitFor(() => expect(MockWebSocket.instances).toHaveLength(2));
    await waitFor(() => {
      expect(screen.getByTestId("query-state")).toHaveTextContent(
        "project-refresh-item:1",
      );
      expect(screen.getByTestId("detail-query-state")).toHaveTextContent(
        "WI-REFRESH:1",
      );
      expect(screen.getByTestId("activity-query-state")).toHaveTextContent("1");
    });
    const [projectSocket, itemSocket] = MockWebSocket.instances;
    if (!projectSocket || !itemSocket) throw new Error("Expected both sockets");
    act(() => {
      projectSocket.open();
      itemSocket.open();
      projectSocket.frame({
        type: "subscribed",
        topic: "project:project-refresh",
      });
      itemSocket.frame({ type: "subscribed", topic: "work_item:WI-REFRESH" });
    });
    await waitFor(() => {
      expect(screen.getByTestId("realtime-state")).toHaveTextContent(
        "available",
      );
      expect(screen.getByTestId("detail-realtime-state")).toHaveTextContent(
        "available",
      );
    });
    await waitFor(() =>
      expect(
        client
          .getQueryCache()
          .getAll()
          .every((query) => query.state.fetchStatus === "idle"),
      ).toBe(true),
    );

    mocks.getWorkItems.mockClear();
    mocks.getWorkItem.mockClear();
    mocks.getActivity.mockClear();
    mocks.state = { listVersion: 2, detailVersion: 2, activityVersion: 2 };
    act(() => {
      projectSocket.frame({
        type: "work_item.updated",
        topic: "project:project-refresh",
        eventId: "evt-shared-across-connections",
        payload: { key: "WI-REFRESH" },
      });
      itemSocket.frame({
        type: "work_item.updated",
        topic: "work_item:WI-REFRESH",
        eventId: "evt-shared-across-connections",
        payload: { key: "WI-REFRESH" },
      });
      projectSocket.frame({
        type: "work_item.updated",
        topic: "project:project-refresh",
        eventId: "evt-second-in-burst",
        payload: { key: "WI-REFRESH" },
      });
    });
    expect(mocks.getWorkItems).not.toHaveBeenCalled();
    expect(mocks.getWorkItem).not.toHaveBeenCalled();
    await waitFor(
      () => {
        expect(screen.getByTestId("query-state")).toHaveTextContent(
          "project-refresh-item:2",
        );
        expect(screen.getByTestId("detail-query-state")).toHaveTextContent(
          "WI-REFRESH:2",
        );
      },
      { timeout: 1_000 },
    );
    expect(mocks.getWorkItems).toHaveBeenCalledTimes(1);
    // Each independent socket owns its own event deduplication state; both
    // authorized deliveries therefore invalidate the active item query.
    expect(mocks.getWorkItem).toHaveBeenCalledTimes(2);
    expect(mocks.getActivity).not.toHaveBeenCalled();
  });

  it("refreshes visible activity for a committed comment without refetching item detail", async () => {
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, refetchOnWindowFocus: false },
      },
    });
    render(
      <ComposedWorkItemTopics
        projectId="project-comment"
        workItemKey="WI-COMMENT"
        taskId="task-id-COMMENT"
      />,
      { wrapper: wrapperFor(client) },
    );
    await waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    await waitFor(() =>
      expect(screen.getByTestId("combined-activity-state")).toHaveTextContent(
        "1",
      ),
    );
    const socket = MockWebSocket.instances[0];
    if (!socket) throw new Error("Expected item socket");
    act(() => {
      socket.open();
      socket.frame({
        type: "subscribed",
        topic: "project:project-comment",
      });
      socket.frame({ type: "subscribed", topic: "work_item:WI-COMMENT" });
    });
    await waitFor(() =>
      expect(screen.getByTestId("combined-realtime-state")).toHaveTextContent(
        "available",
      ),
    );
    await waitFor(() =>
      expect(
        client
          .getQueryCache()
          .getAll()
          .every((query) => query.state.fetchStatus === "idle"),
      ).toBe(true),
    );
    mocks.getWorkItems.mockClear();
    mocks.getWorkItem.mockClear();
    mocks.getActivity.mockClear();
    const invalidateQueries = vi.spyOn(client, "invalidateQueries");
    invalidateQueries.mockClear();
    mocks.state.activityVersion = 2;
    act(() =>
      socket.frame({
        type: "work_item.commented",
        topic: "project:project-comment",
        eventId: "evt-visible-comment",
        payload: { key: "WI-COMMENT" },
      }),
    );
    await waitFor(
      () =>
        expect(screen.getByTestId("combined-activity-state")).toHaveTextContent(
          "2",
        ),
      { timeout: 1_000 },
    );
    expect(mocks.getActivity).toHaveBeenCalledTimes(1);
    expect(mocks.getActivity).toHaveBeenCalledWith({
      taskId: "task-id-COMMENT",
    });
    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["activities"],
      refetchType: "active",
    });
    expect(invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["work-items", "activity", "WI-COMMENT"],
      refetchType: "active",
    });
    expect(mocks.getWorkItem).not.toHaveBeenCalled();
    expect(mocks.getWorkItems).not.toHaveBeenCalled();
    expect(screen.getByTestId("combined-detail-state")).toHaveTextContent(
      "WI-COMMENT:1",
    );
  });

  it("marks received query keys stale without refetch on cleanup and ignores late frames", async () => {
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false, refetchOnWindowFocus: false },
      },
    });
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const view = render(
      <ComposedWorkItemTopics
        projectId="project-cleanup"
        workItemKey="WI-CLEANUP"
      />,
      { wrapper: wrapperFor(client) },
    );
    await waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    await waitFor(() =>
      expect(screen.getByTestId("combined-detail-state")).toHaveTextContent(
        "WI-CLEANUP:1",
      ),
    );
    const socket = MockWebSocket.instances[0];
    if (!socket) throw new Error("Expected combined subscription socket");
    act(() => {
      socket.open();
      socket.frame({ type: "subscribed", topic: "project:project-cleanup" });
      socket.frame({ type: "subscribed", topic: "work_item:WI-CLEANUP" });
    });
    await waitFor(() =>
      expect(screen.getByTestId("combined-realtime-state")).toHaveTextContent(
        "available",
      ),
    );
    await waitFor(() =>
      expect(
        client
          .getQueryCache()
          .getAll()
          .every((query) => query.state.fetchStatus === "idle"),
      ).toBe(true),
    );
    mocks.getWorkItems.mockClear();
    mocks.getWorkItem.mockClear();
    mocks.getActivity.mockClear();
    invalidate.mockClear();
    act(() =>
      socket.frame({
        type: "work_item.updated",
        topic: "project:project-cleanup",
        eventId: "evt-cleanup-before-debounce",
        payload: { key: "WI-CLEANUP" },
      }),
    );

    view.unmount();
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ["work-items", "project-cleanup"],
      refetchType: "none",
    });
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ["work-items", "detail", "WI-CLEANUP"],
      refetchType: "none",
    });
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ["my-work"],
      refetchType: "none",
    });
    act(() =>
      socket.frame({
        type: "work_item.updated",
        topic: "project:project-cleanup",
        eventId: "evt-late-after-cleanup",
        payload: { key: "WI-CLEANUP" },
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 175));
    expect(invalidate).toHaveBeenCalledTimes(3);
    expect(mocks.getWorkItems).not.toHaveBeenCalled();
    expect(mocks.getWorkItem).not.toHaveBeenCalled();
    expect(mocks.getActivity).not.toHaveBeenCalled();
    expect(
      client.getQueryState(["work-items", "detail", "WI-CLEANUP"])
        ?.isInvalidated,
    ).toBe(true);
  });

  it("starts the project subscription while the first work-item query is pending", async () => {
    const pendingItems = deferred<WorkItemsResult>();
    mocks.getWorkItems.mockReturnValueOnce(pendingItems.promise);
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(<ComposedWorkItemList projectId="project-early" realtimeMounted />, {
      wrapper: wrapperFor(client),
    });

    expect(screen.getByTestId("query-state")).toHaveTextContent("loading");
    await waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    expect(queryInterval(client, "project-early")).toBeUndefined();

    const socket = MockWebSocket.instances[0];
    if (!socket) throw new Error("Expected early work-item list socket");
    act(() => socket.onerror?.());
    expect(screen.getByTestId("realtime-state")).toHaveTextContent(
      "unavailable",
    );
    expect(screen.getByTestId("realtime-warning")).toBeInTheDocument();
    expect(queryInterval(client, "project-early")).toBeUndefined();

    pendingItems.resolve(makeResult("project-early-item"));
    await waitFor(() =>
      expect(screen.getByTestId("query-state")).toHaveTextContent(
        "project-early-item",
      ),
    );
    expect(screen.getByTestId("realtime-warning")).toBeInTheDocument();
    expect(queryInterval(client, "project-early")).toBeUndefined();
  });

  it("keeps foreground polling during lazy connection, stops only after subscription acknowledgement, recovers, and cleans up on project switch", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const view = render(
      <ComposedWorkItemList projectId="project-1" realtimeMounted={false} />,
      { wrapper: wrapperFor(client) },
    );

    await waitFor(() =>
      expect(screen.getByTestId("query-state")).toHaveTextContent(
        "project-1-item",
      ),
    );
    expect(queryInterval(client, "project-1")).toBeUndefined();
    expect(MockWebSocket.instances).toHaveLength(0);

    view.rerender(
      <ComposedWorkItemList projectId="project-1" realtimeMounted />,
    );
    await waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    const first = MockWebSocket.instances[0];
    if (!first) throw new Error("Expected initial work-item list socket");
    expect(screen.getByTestId("realtime-state")).toHaveTextContent(
      "connecting",
    );
    expect(screen.queryByTestId("realtime-warning")).not.toBeInTheDocument();
    expect(queryInterval(client, "project-1")).toBeUndefined();
    const listReadsBeforeOpen = mocks.getWorkItems.mock.calls.length;
    act(() => {
      first.open();
    });
    expect(screen.getByTestId("realtime-state")).toHaveTextContent(
      "connecting",
    );
    act(() => first.frame({ type: "subscribed", topic: "project:project-1" }));
    await waitFor(() =>
      expect(screen.getByTestId("realtime-state")).toHaveTextContent(
        "available",
      ),
    );
    expect(queryInterval(client, "project-1")).toBeUndefined();
    // The first connection follows the page's own read: it does not refetch the list again.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mocks.getWorkItems).toHaveBeenCalledTimes(listReadsBeforeOpen);

    vi.spyOn(Math, "random").mockReturnValue(0);
    act(() => first.close());
    expect(screen.getByTestId("realtime-state")).toHaveTextContent(
      "unavailable",
    );
    expect(screen.getByTestId("realtime-warning")).toBeInTheDocument();
    expect(queryInterval(client, "project-1")).toBeUndefined();

    await new Promise((resolve) => setTimeout(resolve, 550));
    await waitFor(() => expect(MockWebSocket.instances).toHaveLength(2));
    const recovered = MockWebSocket.instances[1];
    if (!recovered) throw new Error("Expected reconnect work-item list socket");
    act(() => recovered.open());
    // A reconnect refreshes what may have changed while the socket was down.
    expect(invalidate).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: ["work-items"] }),
    );
    expect(screen.getByTestId("realtime-state")).toHaveTextContent(
      "unavailable",
    );
    act(() =>
      recovered.frame({ type: "subscribed", topic: "project:project-1" }),
    );
    await waitFor(() =>
      expect(screen.getByTestId("realtime-state")).toHaveTextContent(
        "available",
      ),
    );
    expect(queryInterval(client, "project-1")).toBeUndefined();
    expect(screen.queryByTestId("realtime-warning")).not.toBeInTheDocument();

    mocks.getWorkItems.mockClear();
    act(() =>
      first.frame({
        type: "work_item.updated",
        topic: "project:project-1",
        eventId: "evt-late-from-replaced-socket",
        payload: { key: "project-1-item" },
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 175));
    expect(mocks.getWorkItems).not.toHaveBeenCalled();

    const secondProject = deferred<WorkItemsResult>();
    mocks.getWorkItems.mockImplementation((projectId: string) =>
      projectId === "project-2"
        ? secondProject.promise
        : Promise.resolve(makeResult(`${projectId}-item`)),
    );
    view.rerender(
      <ComposedWorkItemList projectId="project-2" realtimeMounted />,
    );
    expect(recovered.closed).toBe(true);
    expect(screen.getByTestId("realtime-state")).toHaveTextContent(
      "connecting",
    );
    expect(screen.queryByTestId("realtime-warning")).not.toBeInTheDocument();
    expect(screen.getByTestId("query-state")).toHaveTextContent("loading");
    expect(queryInterval(client, "project-2")).toBeUndefined();
    await waitFor(() => expect(MockWebSocket.instances).toHaveLength(3));
    const projectTwoSocket = MockWebSocket.instances[2];
    if (!projectTwoSocket) throw new Error("Expected project-two socket");
    act(() => projectTwoSocket.open());
    expect(projectTwoSocket.sent).toContain(
      JSON.stringify({ type: "subscribe", topic: "project:project-2" }),
    );
    act(() =>
      projectTwoSocket.frame({
        type: "subscribed",
        topic: "project:project-2",
      }),
    );
    await waitFor(() =>
      expect(screen.getByTestId("realtime-state")).toHaveTextContent(
        "available",
      ),
    );

    secondProject.resolve(makeResult("project-2-item"));
    await waitFor(() =>
      expect(screen.getByTestId("query-state")).toHaveTextContent(
        "project-2-item",
      ),
    );
    expect(screen.getByTestId("query-state")).not.toHaveTextContent(
      "project-1-item",
    );
  });

  it("keeps detail polling while connecting and shows its shared outage state only after a transport failure", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(<ComposedWorkItemDetail workItemKey="W-1" />, {
      wrapper: wrapperFor(client),
    });

    await waitFor(() =>
      expect(screen.getByTestId("detail-query-state")).toHaveTextContent("W-1"),
    );
    await waitFor(() => expect(MockWebSocket.instances).toHaveLength(1));
    const socket = MockWebSocket.instances[0];
    if (!socket) throw new Error("Expected detail realtime socket");
    expect(screen.getByTestId("detail-realtime-state")).toHaveTextContent(
      "connecting",
    );
    expect(
      screen.queryByTestId("detail-realtime-warning"),
    ).not.toBeInTheDocument();
    expect(detailQueryInterval(client, "W-1")).toBe(30_000);

    act(() => socket.open());
    expect(screen.getByTestId("detail-realtime-state")).toHaveTextContent(
      "connecting",
    );
    expect(
      screen.queryByTestId("detail-realtime-warning"),
    ).not.toBeInTheDocument();
    act(() => socket.frame({ type: "subscribed", topic: "work_item:W-1" }));
    await waitFor(() =>
      expect(screen.getByTestId("detail-realtime-state")).toHaveTextContent(
        "available",
      ),
    );
    expect(detailQueryInterval(client, "W-1")).toBe(false);

    act(() => socket.close());
    expect(screen.getByTestId("detail-realtime-state")).toHaveTextContent(
      "unavailable",
    );
    expect(screen.getByTestId("detail-realtime-warning")).toBeInTheDocument();
    expect(detailQueryInterval(client, "W-1")).toBe(30_000);
  });

  it("does not refetch the page's work-item reads when the socket first opens (one read per screen load)", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const list = vi.fn(async () => ({ version: 1 }));
    const detail = vi.fn(async () => ({ version: 1 }));
    function Reads() {
      useQuery({
        queryKey: ["work-items", "project-1", "list"],
        queryFn: list,
      });
      useQuery({ queryKey: ["work-items", "detail", "WI-1"], queryFn: detail });
      useNativeWorkItemRealtime(["project:project-1"]);
      return null;
    }
    render(<Reads />, { wrapper: wrapperFor(client) });
    await waitFor(() => expect(list).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(detail).toHaveBeenCalledTimes(1));
    const socket = MockWebSocket.instances[0];
    if (!socket) throw new Error("Expected the native socket");
    act(() => socket.open());
    act(() => socket.frame({ type: "subscribed", topic: "project:project-1" }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(list).toHaveBeenCalledTimes(1);
    expect(detail).toHaveBeenCalledTimes(1);

    // When that socket drops, its replacement refreshes the reads once.
    vi.spyOn(Math, "random").mockReturnValue(0);
    act(() => socket.close());
    await new Promise((resolve) => setTimeout(resolve, 550));
    await waitFor(() => expect(MockWebSocket.instances).toHaveLength(2));
    act(() => MockWebSocket.instances[1]?.open());
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(detail).toHaveBeenCalledTimes(2));
  });

  it("refreshes on first connect only the reads served from a cache older than the poll interval", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, refetchOnMount: false } },
    });
    const now = Date.now();
    client.setQueryData(
      ["work-items", "project-1", "list"],
      { version: 1 },
      {
        updatedAt: now - 60_000,
      },
    );
    client.setQueryData(
      ["work-items", "detail", "WI-1"],
      { version: 1 },
      {
        updatedAt: now - 1_000,
      },
    );
    const list = vi.fn(async () => ({ version: 2 }));
    const detail = vi.fn(async () => ({ version: 2 }));
    function Reads() {
      useQuery({
        queryKey: ["work-items", "project-1", "list"],
        queryFn: list,
      });
      useQuery({ queryKey: ["work-items", "detail", "WI-1"], queryFn: detail });
      useNativeWorkItemRealtime(["project:project-1"]);
      return null;
    }
    render(<Reads />, { wrapper: wrapperFor(client) });
    const socket = MockWebSocket.instances[0];
    if (!socket) throw new Error("Expected the native socket");
    expect(list).not.toHaveBeenCalled();
    act(() => socket.open());
    // The minute-old cached list is refreshed once; the second-old detail is not.
    await waitFor(() => expect(list).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(list).toHaveBeenCalledTimes(1);
    expect(detail).not.toHaveBeenCalled();
  });

  it("re-reads a work-item detail once on every mount, even when its cache is seconds old", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, refetchOnMount: false } },
    });
    function Detail() {
      useGetWorkItem({ key: "W-1" });
      return null;
    }
    const first = render(<Detail />, { wrapper: wrapperFor(client) });
    await waitFor(() => expect(mocks.getWorkItem).toHaveBeenCalledTimes(1));
    const socket = MockWebSocket.instances[0];
    if (!socket) throw new Error("Expected the detail socket");
    act(() => socket.open());
    act(() => socket.frame({ type: "subscribed", topic: "work_item:W-1" }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mocks.getWorkItem).toHaveBeenCalledTimes(1);
    first.unmount();

    // Direct navigation back within seconds: exactly one fresh read, not repeated by the socket.
    render(<Detail />, { wrapper: wrapperFor(client) });
    await waitFor(() => expect(mocks.getWorkItem).toHaveBeenCalledTimes(2));
    const returned = MockWebSocket.instances[1];
    if (!returned) throw new Error("Expected the returning detail socket");
    act(() => returned.open());
    act(() => returned.frame({ type: "subscribed", topic: "work_item:W-1" }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mocks.getWorkItem).toHaveBeenCalledTimes(2);
  });

  it("refreshes on remount a detail that realtime invalidated while the screen was away", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, refetchOnMount: false } },
    });
    const detail = vi.fn(async () => ({ version: 1 }));
    function Detail() {
      useQuery({ queryKey: ["work-items", "detail", "W-1"], queryFn: detail });
      useNativeWorkItemRealtime(["project:project-1"]);
      return null;
    }
    const first = render(<Detail />, { wrapper: wrapperFor(client) });
    await waitFor(() => expect(detail).toHaveBeenCalledTimes(1));
    const socket = MockWebSocket.instances[0];
    if (!socket) throw new Error("Expected the native socket");
    act(() => socket.open());
    act(() =>
      socket.frame({
        type: "work_item.updated",
        topic: "project:project-1",
        eventId: "event-1",
        payload: { key: "W-1" },
      }),
    );
    // Leave before the debounced refresh runs: the change is kept as an invalidated read.
    first.unmount();
    expect(
      client.getQueryState(["work-items", "detail", "W-1"])?.isInvalidated,
    ).toBe(true);
    expect(detail).toHaveBeenCalledTimes(1);

    // Return within seconds: the first connection refreshes the changed detail once.
    render(<Detail />, { wrapper: wrapperFor(client) });
    const returned = MockWebSocket.instances[1];
    if (!returned) throw new Error("Expected the returning native socket");
    act(() => returned.open());
    await waitFor(() => expect(detail).toHaveBeenCalledTimes(2));
    act(() =>
      returned.frame({ type: "subscribed", topic: "project:project-1" }),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(detail).toHaveBeenCalledTimes(2);
  });

  it("refreshes on return a cached read made before the topic's last connection ended, even under 30 s old", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, refetchOnMount: false } },
    });
    const list = vi.fn(async () => ({ version: 1 }));
    function Reads() {
      useQuery({
        queryKey: ["work-items", "project-1", "list"],
        queryFn: list,
      });
      useNativeWorkItemRealtime(["project:project-1"]);
      return null;
    }
    const first = render(<Reads />, { wrapper: wrapperFor(client) });
    await waitFor(() => expect(list).toHaveBeenCalledTimes(1));
    act(() => MockWebSocket.instances[0]?.open());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(list).toHaveBeenCalledTimes(1);
    first.unmount();
    await new Promise((resolve) => setTimeout(resolve, 5));

    render(<Reads />, { wrapper: wrapperFor(client) });
    const returned = MockWebSocket.instances[1];
    if (!returned) throw new Error("Expected the returning native socket");
    act(() => returned.open());
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    act(() =>
      returned.frame({ type: "subscribed", topic: "project:project-1" }),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("does not repeat a route prefetch or a read that finished before the realtime component mounted", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, refetchOnMount: false } },
    });
    const list = vi.fn(async () => ({ version: 1 }));
    // The work route's beforeLoad reads the list before the screen mounts (work-list-prefetch).
    await client.ensureQueryData({
      queryKey: ["work-items", "project-1", "list"],
      queryFn: list,
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    function Screen({ listLoaded }: { listLoaded: boolean }) {
      useQuery({
        queryKey: ["work-items", "project-1", "list"],
        queryFn: list,
      });
      // The project layout's socket, and the list's own socket mounted once the list has loaded.
      useNativeWorkItemRealtime(["project:project-1"]);
      return listLoaded ? <ListRealtime /> : null;
    }
    function ListRealtime() {
      useNativeWorkItemRealtime(["project:project-1"]);
      return null;
    }
    const view = render(<Screen listLoaded={false} />, {
      wrapper: wrapperFor(client),
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    view.rerender(<Screen listLoaded />);
    for (const socket of MockWebSocket.instances) {
      act(() => socket.open());
      act(() =>
        socket.frame({ type: "subscribed", topic: "project:project-1" }),
      );
    }
    expect(MockWebSocket.instances).toHaveLength(2);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(list).toHaveBeenCalledTimes(1);
  });

  it("reads a switched-to project once and refreshes the first project's cache on return", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, refetchOnMount: false } },
    });
    const reads = { "project-1": vi.fn(), "project-2": vi.fn() };
    reads["project-1"].mockResolvedValue({ version: 1 });
    reads["project-2"].mockResolvedValue({ version: 1 });
    function Project({ projectId }: { projectId: "project-1" | "project-2" }) {
      useQuery({
        queryKey: ["work-items", projectId, "list"],
        queryFn: reads[projectId],
      });
      useNativeWorkItemRealtime([`project:${projectId}`]);
      return null;
    }
    const view = render(<Project key="project-1" projectId="project-1" />, {
      wrapper: wrapperFor(client),
    });
    await waitFor(() => expect(reads["project-1"]).toHaveBeenCalledTimes(1));
    act(() => MockWebSocket.instances[0]?.open());
    await new Promise((resolve) => setTimeout(resolve, 5));

    // Switch: the route prefetches project 2 before its screen mounts.
    await client.ensureQueryData({
      queryKey: ["work-items", "project-2", "list"],
      queryFn: reads["project-2"],
    });
    // The work route remounts its screen per project (`key={projectKey}`).
    view.rerender(<Project key="project-2" projectId="project-2" />);
    const second = MockWebSocket.instances[1];
    if (!second) throw new Error("Expected the project 2 socket");
    act(() => second.open());
    act(() => second.frame({ type: "subscribed", topic: "project:project-2" }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(reads["project-2"]).toHaveBeenCalledTimes(1);
    expect(reads["project-1"]).toHaveBeenCalledTimes(1);

    // Return: project 1's cached list was read before its connection ended, so it is refreshed.
    view.rerender(<Project key="project-1" projectId="project-1" />);
    const third = MockWebSocket.instances[2];
    if (!third) throw new Error("Expected the returning project 1 socket");
    act(() => third.open());
    await waitFor(() => expect(reads["project-1"]).toHaveBeenCalledTimes(2));
    act(() => third.frame({ type: "subscribed", topic: "project:project-1" }));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(reads["project-1"]).toHaveBeenCalledTimes(2);
    expect(reads["project-2"]).toHaveBeenCalledTimes(1);
  });

  it("refreshes a socket that closed before opening once its replacement opens", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const list = vi.fn(async () => ({ version: 1 }));
    function Reads() {
      useQuery({
        queryKey: ["work-items", "project-1", "list"],
        queryFn: list,
      });
      useNativeWorkItemRealtime(["project:project-1"]);
      return null;
    }
    render(<Reads />, { wrapper: wrapperFor(client) });
    await waitFor(() => expect(list).toHaveBeenCalledTimes(1));
    const socket = MockWebSocket.instances[0];
    if (!socket) throw new Error("Expected the native socket");
    vi.spyOn(Math, "random").mockReturnValue(0);
    act(() => socket.close());
    await new Promise((resolve) => setTimeout(resolve, 550));
    await waitFor(() => expect(MockWebSocket.instances).toHaveLength(2));
    act(() => MockWebSocket.instances[1]?.open());
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
  });

  it("keeps a read the server refused with a client error in its error state when the socket reconnects", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const refused = vi.fn(async () => {
      throw new HttpError(422, "Filter field unavailable: label");
    });
    const unreachable = vi.fn(async () => {
      throw new HttpError(503, "Service unavailable");
    });
    const missing = vi.fn(async () => {
      throw new HttpError(404, "Not found");
    });
    const loaded = vi.fn(async () => ({ version: 1 }));
    function Reads() {
      const refusedRead = useQuery({
        queryKey: ["work-items", "project-1", "search", "label:urgent"],
        queryFn: refused,
      });
      useQuery({
        queryKey: ["work-items", "project-1", "search", "state:started"],
        queryFn: unreachable,
      });
      useQuery({
        queryKey: ["work-items", "detail", "WI-404"],
        queryFn: missing,
      });
      useQuery({
        queryKey: ["work-items", "project-1", "list"],
        queryFn: loaded,
      });
      useNativeWorkItemRealtime(["project:project-1"]);
      return <output data-testid="refused-state">{refusedRead.status}</output>;
    }
    render(<Reads />, { wrapper: wrapperFor(client) });
    await waitFor(() =>
      expect(screen.getByTestId("refused-state")).toHaveTextContent("error"),
    );
    await waitFor(() => expect(unreachable).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(missing).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(loaded).toHaveBeenCalledTimes(1));
    const socket = MockWebSocket.instances[0];
    if (!socket) throw new Error("Expected the native socket");
    act(() => socket.open());
    // The first connection does not refetch the reads the page has just made.
    expect(unreachable).toHaveBeenCalledTimes(1);
    expect(loaded).toHaveBeenCalledTimes(1);
    vi.spyOn(Math, "random").mockReturnValue(0);
    act(() => socket.close());
    await new Promise((resolve) => setTimeout(resolve, 550));
    await waitFor(() => expect(MockWebSocket.instances).toHaveLength(2));
    const reconnected = MockWebSocket.instances[1];
    if (!reconnected) throw new Error("Expected the reconnected native socket");
    act(() => reconnected.open());

    // Server failures, missing or denied reads, and loaded reads are refreshed on reconnect.
    await waitFor(() => expect(unreachable).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(missing).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(loaded).toHaveBeenCalledTimes(2));
    // The refused read is not asked again, so its error state stays on screen.
    expect(refused).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("refused-state")).toHaveTextContent("error");
  });

  it("does not re-ask a fresh missing detail when the first connection's topic is denied, and refreshes it after a reconnect", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const missing = vi.fn(async () => {
      throw new HttpError(404, "Not found");
    });
    function MissingDetail() {
      const detail = useQuery({
        queryKey: ["work-items", "detail", "WI-404"],
        queryFn: missing,
      });
      useNativeWorkItemRealtime(["work_item:WI-404"]);
      return <output data-testid="missing-state">{detail.status}</output>;
    }
    render(<MissingDetail />, { wrapper: wrapperFor(client) });
    await waitFor(() =>
      expect(screen.getByTestId("missing-state")).toHaveTextContent("error"),
    );
    const socket = MockWebSocket.instances[0];
    if (!socket) throw new Error("Expected the native socket");
    act(() => socket.open());
    // The server refuses the topic of an unknown or out-of-reach item key.
    act(() =>
      socket.frame({ type: "subscription_denied", topic: "work_item:WI-404" }),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(missing).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("missing-state")).toHaveTextContent("error");

    // After a disconnect, the replacement connection refreshes the read, and so does its denial.
    vi.spyOn(Math, "random").mockReturnValue(0);
    act(() => socket.close());
    await new Promise((resolve) => setTimeout(resolve, 550));
    await waitFor(() => expect(MockWebSocket.instances).toHaveLength(2));
    const reconnected = MockWebSocket.instances[1];
    if (!reconnected) throw new Error("Expected the reconnected native socket");
    act(() => reconnected.open());
    await waitFor(() => expect(missing).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(
        client.getQueryState(["work-items", "detail", "WI-404"])?.fetchStatus,
      ).toBe("idle"),
    );
    act(() =>
      reconnected.frame({
        type: "subscription_denied",
        topic: "work_item:WI-404",
      }),
    );
    await waitFor(() => expect(missing).toHaveBeenCalledTimes(3));
  });

  it("treats the server's connection-limit close as terminal and does not reconnect", async () => {
    const client = new QueryClient();
    const { result } = renderHook(
      () => useNativeWorkItemRealtime(["project:project-1"]),
      { wrapper: wrapperFor(client) },
    );
    const socket = MockWebSocket.instances[0];
    if (!socket) throw new Error("Expected the native socket");
    act(() => socket.open());
    act(() => {
      socket.readyState = 3;
      (
        socket.onclose as
          | ((event: { code: number; reason: string }) => void)
          | null
      )?.({ code: 1008, reason: "connection limit" });
    });
    expect(result.current.status).toBe("unavailable");
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    expect(MockWebSocket.instances).toHaveLength(1);
    expect(result.current.status).toBe("unavailable");
    act(() => window.dispatchEvent(new Event("online")));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(MockWebSocket.instances).toHaveLength(1);
  });

  it("bounds reconnect attempts, then recovers passively and resyncs while signed in", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    const client = new QueryClient();
    const invalidateSpy = vi.spyOn(client, "invalidateQueries");
    renderHook(() => useNativeWorkItemRealtime(["project:project-1"]), {
      wrapper: wrapperFor(client),
    });
    for (const delay of [500, 1_000, 2_000, 4_000, 8_000, 15_000, 15_000]) {
      await act(async () => MockWebSocket.instances.at(-1)?.close());
      const count = MockWebSocket.instances.length;
      act(() => vi.advanceTimersByTime(delay));
      expect(MockWebSocket.instances).toHaveLength(count + 1);
    }
    await act(async () => MockWebSocket.instances.at(-1)?.close());
    act(() => vi.advanceTimersByTime(15_000));
    expect(MockWebSocket.instances).toHaveLength(9);
    await act(async () => MockWebSocket.instances.at(-1)?.close());
    act(() => vi.advanceTimersByTime(59_999));
    expect(MockWebSocket.instances).toHaveLength(9);

    act(() => vi.advanceTimersByTime(1));
    expect(MockWebSocket.instances).toHaveLength(10);
    invalidateSpy.mockClear();
    act(() => MockWebSocket.instances.at(-1)?.open());
    expect(invalidateSpy).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: ["work-items"] }),
    );
  });

  it("increases reconnect backoff after post-open closes before subscription acknowledgement", () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    renderHook(() => useNativeWorkItemRealtime(["project:project-1"]), {
      wrapper: wrapperFor(new QueryClient()),
    });

    for (const [delay, nextCount] of [
      [500, 2],
      [1_000, 3],
    ] as const) {
      const socket = MockWebSocket.instances.at(-1);
      if (!socket) throw new Error("Expected a native socket");
      act(() => socket.open());
      // No `subscribed` acknowledgement: the next open must retain the retry count.
      act(() => socket.close());
      const count = MockWebSocket.instances.length;
      act(() => vi.advanceTimersByTime(delay - 1));
      expect(MockWebSocket.instances).toHaveLength(count);
      act(() => vi.advanceTimersByTime(1));
      expect(MockWebSocket.instances).toHaveLength(nextCount);
    }
  });

  it("pauses retries cleanly when a session-expiry close confirms signed out", async () => {
    vi.useFakeTimers();
    mocks.getSession.mockResolvedValue({ data: null, error: null });
    const client = new QueryClient();
    renderHook(() => useNativeWorkItemRealtime(["project:project-1"]), {
      wrapper: wrapperFor(client),
    });
    const socket = MockWebSocket.instances[0];
    if (!socket) throw new Error("Expected the native socket");
    act(() => socket.open());
    act(() => {
      socket.readyState = 3;
      (
        socket.onclose as
          | ((event: { code: number; reason: string }) => void)
          | null
      )?.({ code: 1008, reason: "session expired" });
    });
    await act(async () => {});
    act(() => vi.advanceTimersByTime(180_000));
    expect(MockWebSocket.instances).toHaveLength(1);
    act(() => window.dispatchEvent(new Event("online")));
    act(() => window.dispatchEvent(new Event("focus")));
    expect(MockWebSocket.instances).toHaveLength(1);
  });

  it("stops after one failed open when the session is already expired", async () => {
    vi.useFakeTimers();
    mocks.getSession.mockResolvedValue({ data: null, error: null });
    renderHook(() => useNativeWorkItemRealtime(["project:project-1"]), {
      wrapper: wrapperFor(new QueryClient()),
    });
    await act(async () => MockWebSocket.instances[0]?.close());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(180_000);
    });
    expect(mocks.getSession).toHaveBeenCalledTimes(1);
    expect(MockWebSocket.instances).toHaveLength(1);
  });

  it("treats a never-answering session check as inconclusive after 3 s and still reconnects", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    mocks.getSession.mockReturnValue(new Promise(() => {}));
    renderHook(() => useNativeWorkItemRealtime(["project:project-1"]), {
      wrapper: wrapperFor(new QueryClient()),
    });
    await act(async () => MockWebSocket.instances[0]?.close());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_999);
    });
    expect(MockWebSocket.instances).toHaveLength(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    // The timeout lands as inconclusive; normal backoff then opens the next socket.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(MockWebSocket.instances).toHaveLength(2);
    expect(mocks.getSession).toHaveBeenCalledTimes(1);
  });

  it("cancels a pending session check on unmount and schedules no retry", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    mocks.getSession.mockReturnValue(new Promise(() => {}));
    const view = renderHook(
      () => useNativeWorkItemRealtime(["project:project-1"]),
      { wrapper: wrapperFor(new QueryClient()) },
    );
    await act(async () => MockWebSocket.instances[0]?.close());
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(180_000);
    });
    expect(MockWebSocket.instances).toHaveLength(1);
  });

  it("rechecks the session on passive recovery after a valid check and pauses once it expired", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    mocks.getSession
      .mockResolvedValueOnce({
        data: { user: { id: "person-1" } },
        error: null,
      })
      .mockResolvedValue({ data: null, error: null });
    renderHook(() => useNativeWorkItemRealtime(["project:project-1"]), {
      wrapper: wrapperFor(new QueryClient()),
    });
    for (const delay of [500, 1_000, 2_000, 4_000, 8_000, 15_000, 15_000]) {
      await act(async () => MockWebSocket.instances.at(-1)?.close());
      act(() => vi.advanceTimersByTime(delay));
    }
    await act(async () => MockWebSocket.instances.at(-1)?.close());
    act(() => vi.advanceTimersByTime(15_000));
    await act(async () => MockWebSocket.instances.at(-1)?.close());
    expect(mocks.getSession).toHaveBeenCalledTimes(1);
    act(() => vi.advanceTimersByTime(60_000));
    expect(MockWebSocket.instances).toHaveLength(10);

    await act(async () => MockWebSocket.instances.at(-1)?.close());
    expect(mocks.getSession).toHaveBeenCalledTimes(2);
    act(() => vi.advanceTimersByTime(180_000));
    expect(MockWebSocket.instances).toHaveLength(10);
  });

  it("pauses while signed out and starts when a session arrives", () => {
    mocks.useSession.mockReturnValue({ data: null });
    const client = new QueryClient();
    const view = renderHook(
      () => useNativeWorkItemRealtime(["project:project-1"]),
      { wrapper: wrapperFor(client) },
    );
    expect(MockWebSocket.instances).toHaveLength(0);
    expect(view.result.current.status).toBe("idle");

    mocks.useSession.mockReturnValue({ data: { user: { id: "person-1" } } });
    view.rerender();
    expect(MockWebSocket.instances).toHaveLength(1);
  });

  it("refreshes the session once after repeated opaque pre-open failures", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    const client = new QueryClient();
    renderHook(() => useNativeWorkItemRealtime(["project:project-1"]), {
      wrapper: wrapperFor(client),
    });
    for (const delay of [500, 1_000, 2_000, 4_000]) {
      await act(async () => MockWebSocket.instances.at(-1)?.close());
      act(() => vi.advanceTimersByTime(delay));
    }
    expect(mocks.getSession).toHaveBeenCalledTimes(1);
  });

  it("rechecks an inconclusive session refresh after passive recovery and pauses when expired", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    mocks.getSession
      .mockImplementationOnce(async () => ({
        data: null,
        error: { status: 500 },
      }))
      .mockResolvedValue({ data: null, error: null });
    const client = new QueryClient();
    renderHook(() => useNativeWorkItemRealtime(["project:project-1"]), {
      wrapper: wrapperFor(client),
    });
    for (const delay of [500, 1_000, 2_000, 4_000, 8_000, 15_000, 15_000]) {
      await act(async () => MockWebSocket.instances.at(-1)?.close());
      act(() => vi.advanceTimersByTime(delay));
    }
    await act(async () => MockWebSocket.instances.at(-1)?.close());
    act(() => vi.advanceTimersByTime(15_000));
    await act(async () => MockWebSocket.instances.at(-1)?.close());
    expect(mocks.getSession).toHaveBeenCalledTimes(1);
    act(() => vi.advanceTimersByTime(60_000));
    expect(MockWebSocket.instances).toHaveLength(10);

    // The recheck after passive recovery sees the expired session and stops at once.
    await act(async () => MockWebSocket.instances.at(-1)?.close());
    expect(mocks.getSession).toHaveBeenCalledTimes(2);
    act(() => vi.advanceTimersByTime(180_000));
    expect(MockWebSocket.instances).toHaveLength(10);
  });

  it.each(["first-connect", "reconnect"] as const)(
    "loads the list with one successful request when %s becomes available during an in-flight cold recovery",
    async (mode) => {
      vi.useFakeTimers();
      vi.spyOn(Math, "random").mockReturnValue(0);
      const recovery = deferred<WorkItemsResult>();
      mocks.getWorkItems
        .mockReset()
        .mockRejectedValueOnce(new HttpError(500, "unavailable"))
        .mockReturnValueOnce(recovery.promise);

      const client = new QueryClient({
        defaultOptions: {
          queries: { retry: false, refetchOnWindowFocus: false },
        },
      });
      render(
        <ComposedWorkItemList projectId="project-cold" realtimeMounted />,
        {
          wrapper: wrapperFor(client),
        },
      );

      await act(async () => {
        await Promise.resolve();
      });
      expect(mocks.getWorkItems).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("query-state")).toHaveTextContent("empty");
      expect(MockWebSocket.instances).toHaveLength(1);
      const firstSocket = MockWebSocket.instances[0];
      if (!firstSocket) throw new Error("Expected initial socket");

      if (mode === "reconnect") {
        act(() => firstSocket.close());
        expect(screen.getByTestId("realtime-state")).toBeInTheDocument();
        expect(screen.getByTestId("realtime-state")).toHaveTextContent(
          "unavailable",
        );
        // Advance past reconnect backoff (500ms) so the replacement socket is created,
        // then advance to the 30s outage tick before the replacement socket opens.
        await act(async () => {
          await vi.advanceTimersByTimeAsync(30_000);
        });
        expect(mocks.getWorkItems).toHaveBeenCalledTimes(2);
        const signal: AbortSignal =
          mocks.getWorkItems.mock.calls[1]?.[3].signal;
        expect(signal.aborted).toBe(false);

        const replacement = MockWebSocket.instances[1];
        if (!replacement) throw new Error("Expected replacement socket");
        act(() => {
          replacement.open();
          replacement.frame({
            type: "subscribed",
            topic: "project:project-cold",
          });
        });
        expect(screen.getByTestId("realtime-state")).toHaveTextContent(
          "available",
        );
        expect(signal.aborted).toBe(false);
        expect(mocks.getWorkItems).toHaveBeenCalledTimes(2);
      } else {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(30_000);
        });
        expect(mocks.getWorkItems).toHaveBeenCalledTimes(2);
        const signal: AbortSignal =
          mocks.getWorkItems.mock.calls[1]?.[3].signal;
        expect(signal.aborted).toBe(false);

        act(() => {
          firstSocket.open();
          firstSocket.frame({
            type: "subscribed",
            topic: "project:project-cold",
          });
        });
        expect(screen.getByTestId("realtime-state")).toHaveTextContent(
          "available",
        );
        expect(signal.aborted).toBe(false);
        expect(mocks.getWorkItems).toHaveBeenCalledTimes(2);
      }

      await act(async () => {
        recovery.resolve(makeResult("recovered-cold-item"));
        await Promise.resolve();
      });
      expect(screen.getByTestId("query-state")).toHaveTextContent(
        "recovered-cold-item",
      );

      await act(async () => {
        await vi.advanceTimersByTimeAsync(90_000);
      });
      expect(mocks.getWorkItems).toHaveBeenCalledTimes(2);
    },
  );
});

describe("subscriptions that change on one socket", () => {
  const WORK_ITEM = "work_item:W-1";
  const PROJECT = "project:project-1";
  const sent = (type: "subscribe" | "unsubscribe", topic: string) =>
    JSON.stringify({ type, topic });
  const advance = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  function subscribed(socket: MockWebSocket, ...topics: string[]) {
    act(() => {
      for (const topic of topics)
        socket.frame({ type: "subscribed", topic: topic });
    });
  }
  function firstSocket() {
    const socket = MockWebSocket.instances[0];
    if (!socket) throw new Error("Expected the detail socket");
    return socket;
  }
  function detailClient() {
    return new QueryClient({
      defaultOptions: { queries: { retry: false, refetchOnMount: false } },
    });
  }
  let customerCanRead = false;
  const readDetail = async (key: string) => ({
    key,
    projectId: "project-1",
    customerCanRead,
  });

  beforeEach(() => {
    vi.useFakeTimers();
    mocks.getWorkItem.mockImplementation(readDetail);
  });

  it.each(["connecting", "open"] as const)(
    "sends one GET for a cold mount whose response names the project while the socket is %s",
    async (socketState) => {
      const response = deferred<Awaited<ReturnType<typeof readDetail>>>();
      mocks.getWorkItem.mockReturnValueOnce(response.promise);
      const view = renderHook(() => useGetWorkItem({ key: "W-1" }), {
        wrapper: wrapperFor(detailClient()),
      });
      const socket = firstSocket();
      if (socketState === "open") {
        act(() => socket.open());
        subscribed(socket, WORK_ITEM);
      }
      await advance(5);
      await act(async () => {
        response.resolve(await readDetail("W-1"));
      });
      await advance(1);
      if (socketState === "connecting") act(() => socket.open());
      expect(view.result.current.realtimeStatus).toBe("connecting");
      subscribed(socket, WORK_ITEM, PROJECT);
      await advance(1_000);

      expect(view.result.current.realtimeStatus).toBe("available");
      expect(MockWebSocket.instances).toHaveLength(1);
      expect(socket.closed).toBe(false);
      expect(socket.sent).toEqual([
        sent("subscribe", WORK_ITEM),
        sent("subscribe", PROJECT),
      ]);
      expect(mocks.getWorkItem).toHaveBeenCalledTimes(1);
    },
  );

  it.each([true, false])(
    "reads a prefetched detail once more when access became %s before the project topic was registered",
    async (granted) => {
      customerCanRead = !granted;
      const client = detailClient();
      prefetchWorkItemDetail(client, "W-1");
      await advance(1);
      const view = renderHook(() => useGetWorkItem({ key: "W-1" }), {
        wrapper: wrapperFor(client),
      });
      customerCanRead = granted;
      await advance(5);
      const socket = firstSocket();
      act(() => socket.open());
      subscribed(socket, WORK_ITEM, PROJECT);
      await advance(29_000);
      expect(mocks.getWorkItem).toHaveBeenCalledTimes(1);
      expect(view.result.current.data?.customerCanRead).toBe(!granted);

      await advance(1_000);
      expect(mocks.getWorkItem).toHaveBeenCalledTimes(2);
      expect(view.result.current.data?.customerCanRead).toBe(granted);
      await advance(90_000);
      expect(mocks.getWorkItem).toHaveBeenCalledTimes(2);
    },
  );

  it("reads at once on a live access hint and drops the pending startup read", async () => {
    customerCanRead = true;
    const view = renderHook(() => useGetWorkItem({ key: "W-1" }), {
      wrapper: wrapperFor(detailClient()),
    });
    const socket = firstSocket();
    act(() => socket.open());
    await advance(5);
    subscribed(socket, WORK_ITEM, PROJECT);
    await advance(1_000);
    customerCanRead = false;
    act(() =>
      socket.frame({
        type: "project.customer_access_changed",
        topic: PROJECT,
        eventId: "access-revoked",
        payload: { key: "" },
      }),
    );
    await advance(500);
    expect(mocks.getWorkItem).toHaveBeenCalledTimes(2);
    expect(view.result.current.data?.customerCanRead).toBe(false);
    await advance(90_000);
    expect(mocks.getWorkItem).toHaveBeenCalledTimes(2);
  });

  it("does not count a read still in flight at the acknowledgement as reconciled", async () => {
    const client = detailClient();
    client.setQueryData(
      ["work-items", "detail", "W-1"],
      { key: "W-1", projectId: "project-1", customerCanRead: true },
      { updatedAt: Date.now() - 60_000 },
    );
    const response = deferred<Awaited<ReturnType<typeof readDetail>>>();
    mocks.getWorkItem.mockReturnValueOnce(response.promise);
    const view = renderHook(() => useGetWorkItem({ key: "W-1" }), {
      wrapper: wrapperFor(client),
    });
    const socket = firstSocket();
    act(() => socket.open());
    const sameTick = Date.now();
    subscribed(socket, WORK_ITEM, PROJECT);
    expect(Date.now()).toBe(sameTick);
    // Answered before the revoke, delivered after the acknowledgement.
    await act(async () => {
      response.resolve({
        key: "W-1",
        projectId: "project-1",
        customerCanRead: true,
      });
    });
    await advance(29_000);
    expect(mocks.getWorkItem).toHaveBeenCalledTimes(1);
    await advance(1_000);
    expect(mocks.getWorkItem).toHaveBeenCalledTimes(2);
    expect(view.result.current.data?.customerCanRead).toBe(false);
    await advance(60_000);
    expect(mocks.getWorkItem).toHaveBeenCalledTimes(2);
  });

  it("paces a full topic swap and sends removals before additions", async () => {
    const initial = Array.from({ length: 16 }, (_, i) => `project:old-${i}`);
    const replacement = Array.from(
      { length: 16 },
      (_, i) => `project:new-${i}`,
    );
    const view = renderHook(({ topics }) => useNativeWorkItemRealtime(topics), {
      initialProps: { topics: initial },
      wrapper: wrapperFor(detailClient()),
    });
    const socket = firstSocket();
    const frames: Array<{ at: number; type: string; topic: string }> = [];
    const originalSend = socket.send.bind(socket);
    vi.spyOn(socket, "send").mockImplementation((frame) => {
      frames.push({ at: Date.now(), ...JSON.parse(frame) });
      originalSend(frame);
    });
    act(() => socket.open());
    subscribed(socket, ...initial);
    view.rerender({ topics: replacement });
    await advance(3_450);
    expect(frames).toHaveLength(48);
    for (const frame of frames)
      expect(
        frames.filter(
          (other) => other.at >= frame.at && other.at < frame.at + 1_000,
        ).length,
      ).toBeLessThanOrEqual(18);
    expect(
      frames.slice(16, 32).every((frame) => frame.type === "unsubscribe"),
    ).toBe(true);
    expect(frames.slice(32).every((frame) => frame.type === "subscribe")).toBe(
      true,
    );
    subscribed(socket, ...replacement);
    expect(view.result.current.status).toBe("available");
  });

  it("unsubscribes a topic removed while its retry after a refusal is still queued", async () => {
    const initial = Array.from({ length: 16 }, (_, i) => `project:p-${i}`);
    const swapped = [...initial.slice(0, 15), "project:p-new"];
    const removed = "project:p-14";
    const remaining = swapped.filter((topic) => topic !== removed);
    const view = renderHook(({ topics }) => useNativeWorkItemRealtime(topics), {
      initialProps: { topics: initial },
      wrapper: wrapperFor(detailClient()),
    });
    const socket = firstSocket();
    act(() => socket.open());
    subscribed(socket, ...initial.slice(0, 15));
    act(() => socket.frame({ type: "subscription_denied" }));
    socket.sent = [];
    // Two slots are left in the window, so most retries wait.
    view.rerender({ topics: swapped });
    expect(socket.sent).toHaveLength(2);
    expect(socket.sent).not.toContain(sent("subscribe", removed));
    view.rerender({ topics: remaining });
    await advance(2_300);
    expect(socket.sent).toContain(sent("unsubscribe", removed));
    expect(socket.sent).not.toContain(sent("subscribe", removed));
    subscribed(socket, ...remaining);
    expect(view.result.current.status).toBe("available");
  });

  it("retries a refused topic removed and re-added before its deferred unsubscribe", async () => {
    const initial = Array.from({ length: 16 }, (_, i) => `project:p-${i}`);
    const refused = "project:p-15";
    const view = renderHook(({ topics }) => useNativeWorkItemRealtime(topics), {
      initialProps: { topics: initial },
      wrapper: wrapperFor(detailClient()),
    });
    const socket = firstSocket();
    act(() => socket.open());
    subscribed(socket, ...initial.slice(0, 15));
    act(() => socket.frame({ type: "subscription_denied" }));
    socket.sent = [];
    // The change that handles the refusal drops three sent topics; two slots are left.
    view.rerender({ topics: initial.slice(0, 13) });
    view.rerender({ topics: initial });
    await advance(2_300);
    expect(socket.sent).not.toContain(sent("unsubscribe", refused));
    expect(socket.sent).toContain(sent("subscribe", refused));
    // Answer only what was asked for, as the server does.
    subscribed(
      socket,
      ...socket.sent
        .map((frame) => JSON.parse(frame) as { type: string; topic: string })
        .filter((frame) => frame.type === "subscribe")
        .map((frame) => frame.topic),
    );
    expect(view.result.current.status).toBe("available");
  });

  it("does not unsubscribe a topic removed before its first send and subscribes once when re-added", async () => {
    const initial = Array.from({ length: 16 }, (_, i) => `project:p-${i}`);
    const unsent = "project:unsent";
    const swapped = [...initial.slice(0, 15), unsent];
    const view = renderHook(({ topics }) => useNativeWorkItemRealtime(topics), {
      initialProps: { topics: initial },
      wrapper: wrapperFor(detailClient()),
    });
    const socket = firstSocket();
    act(() => socket.open());
    subscribed(socket, ...initial.slice(0, 15));
    act(() => socket.frame({ type: "subscription_denied" }));
    view.rerender({ topics: swapped });
    expect(socket.sent).not.toContain(sent("subscribe", unsent));
    view.rerender({ topics: initial.slice(0, 15) });
    socket.sent = [];
    await advance(2_300);
    expect(socket.sent).not.toContain(sent("unsubscribe", unsent));
    expect(socket.sent).not.toContain(sent("subscribe", unsent));
    view.rerender({ topics: swapped });
    await advance(2_300);
    expect(
      socket.sent.filter((frame) => frame === sent("subscribe", unsent)),
    ).toHaveLength(1);
  });

  it("stays available without extra frames when a deferred unsubscribe is re-added", async () => {
    const initial = Array.from({ length: 16 }, (_, i) => `project:p-${i}`);
    const withSwap = [...initial.slice(0, 15), "project:p-new"];
    const withoutFirst = withSwap.slice(1);
    const view = renderHook(({ topics }) => useNativeWorkItemRealtime(topics), {
      initialProps: { topics: initial },
      wrapper: wrapperFor(detailClient()),
    });
    const socket = firstSocket();
    act(() => socket.open());
    subscribed(socket, ...initial);
    // Uses the final two slots of the 18-frame window (1 unsubscribe + 1 subscribe).
    view.rerender({ topics: withSwap });
    subscribed(socket, "project:p-new");
    expect(view.result.current.status).toBe("available");
    socket.sent = [];

    // Deferred unsubscribe while the window is full, cancelled by re-adding the topic.
    view.rerender({ topics: withoutFirst });
    expect(socket.sent).toEqual([]);
    view.rerender({ topics: withSwap });
    expect(view.result.current.status).toBe("available");
    expect(socket.sent).toEqual([]);

    await advance(2_000);
    expect(view.result.current.status).toBe("available");
    expect(socket.sent).toEqual([]);
  });

  it("swaps topics on the open socket and asks again after a refusal", () => {
    const view = renderHook(({ topics }) => useNativeWorkItemRealtime(topics), {
      initialProps: { topics: [WORK_ITEM, PROJECT] },
      wrapper: wrapperFor(detailClient()),
    });
    const socket = firstSocket();
    act(() => socket.open());
    subscribed(socket, WORK_ITEM);
    act(() => socket.frame({ type: "subscription_denied" }));
    expect(view.result.current.status).toBe("unavailable");

    socket.sent = [];
    view.rerender({ topics: [WORK_ITEM, "project:project-2"] });
    expect(socket.sent).toEqual([
      sent("unsubscribe", PROJECT),
      sent("subscribe", WORK_ITEM),
      sent("subscribe", "project:project-2"),
    ]);
    expect(view.result.current.status).toBe("connecting");
    // A late answer for the dropped topic does not count.
    subscribed(socket, PROJECT, WORK_ITEM);
    expect(view.result.current.status).toBe("connecting");
    subscribed(socket, "project:project-2");
    expect(view.result.current.status).toBe("available");

    socket.sent = [];
    view.rerender({ topics: [WORK_ITEM] });
    expect(socket.sent).toEqual([sent("unsubscribe", "project:project-2")]);
    expect(view.result.current.status).toBe("available");
    view.rerender({ topics: [] });
    expect(socket.closed).toBe(true);
    expect(view.result.current.status).toBe("idle");
    expect(MockWebSocket.instances).toHaveLength(1);
  });
});
