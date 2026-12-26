import {
  QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const getNotificationsMock = vi.fn();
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
}));
vi.mock("@/fetchers/notification/get-notifications", () => ({
  default: (...args: unknown[]) => getNotificationsMock(...args),
}));
vi.mock("@taskdesk/libs", () => ({ windowId: "test-window-id" }));
vi.mock("@/lib/auth-client", () => ({
  authClient: {
    useSession: mocks.useSession,
    getSession: mocks.getSession,
  },
}));

import useGetNotifications from "./queries/notification/use-get-notifications";
import { useUserWebSocket } from "./use-user-websocket";

class MockWebSocket {
  static OPEN = 1;
  static instances: MockWebSocket[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event?: CloseEvent) => void) | null = null;

  constructor(_url: string) {
    MockWebSocket.instances.push(this);
  }

  send() {}

  close(event?: CloseEvent) {
    this.readyState = 3;
    this.onclose?.(event);
  }

  open() {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
  }

  frame(data: unknown) {
    this.onmessage?.({ data: JSON.stringify(data) } as MessageEvent);
  }
}

function wrapperFor(client: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
  };
}

beforeEach(() => {
  vi.stubGlobal("WebSocket", MockWebSocket);
  MockWebSocket.instances = [];
  mocks.useSession.mockReset();
  mocks.useSession.mockReturnValue({ data: { user: { id: "person-1" } } });
  mocks.getSession.mockReset();
  mocks.getSession.mockResolvedValue({
    data: { user: { id: "person-1" } },
    error: null,
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function renderSocket() {
  function Socket() {
    useUserWebSocket();
    return null;
  }
  return render(<Socket />, { wrapper: wrapperFor(new QueryClient()) });
}

describe("useUserWebSocket inbox refresh", () => {
  it("bounds capped-jitter retries, then recovers passively and resyncs while signed in", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    const client = new QueryClient();
    const invalidateSpy = vi.spyOn(client, "invalidateQueries");
    function Socket() {
      useUserWebSocket();
      return null;
    }
    const view = render(<Socket />, { wrapper: wrapperFor(client) });
    for (const delay of [500, 1000, 2000, 4000, 8000, 15000, 15000]) {
      await act(async () => MockWebSocket.instances.at(-1)?.close());
      const count = MockWebSocket.instances.length;
      act(() => vi.advanceTimersByTime(delay - 1));
      expect(MockWebSocket.instances).toHaveLength(count);
      act(() => vi.advanceTimersByTime(1));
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
      expect.objectContaining({ queryKey: ["notifications"] }),
    );
    view.unmount();
    const count = MockWebSocket.instances.length;
    act(() => vi.advanceTimersByTime(60_000));
    expect(MockWebSocket.instances).toHaveLength(count);
  });

  it("stops reconnecting after the server's explicit connection-limit close", () => {
    vi.useFakeTimers();
    const client = new QueryClient();
    function Socket() {
      useUserWebSocket();
      return null;
    }
    render(<Socket />, { wrapper: wrapperFor(client) });
    act(() =>
      MockWebSocket.instances[0]?.close({
        code: 1008,
        reason: "connection limit",
      } as CloseEvent),
    );
    act(() => vi.advanceTimersByTime(120_000));
    expect(MockWebSocket.instances).toHaveLength(1);
    act(() => window.dispatchEvent(new Event("online")));
    act(() => vi.advanceTimersByTime(120_000));
    expect(MockWebSocket.instances).toHaveLength(1);
  });

  it("pauses retries cleanly when a session-expiry close confirms signed out", async () => {
    vi.useFakeTimers();
    mocks.getSession.mockResolvedValue({ data: null, error: null });
    const client = new QueryClient();
    function Socket() {
      useUserWebSocket();
      return null;
    }
    render(<Socket />, { wrapper: wrapperFor(client) });
    const socket = MockWebSocket.instances[0];
    if (!socket) throw new Error("Expected the user socket");
    act(() => socket.open());
    act(() =>
      socket.close({
        code: 1008,
        reason: "session expired",
      } as CloseEvent),
    );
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
    function Socket() {
      useUserWebSocket();
      return null;
    }
    render(<Socket />, { wrapper: wrapperFor(new QueryClient()) });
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
    renderSocket();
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
    const view = renderSocket();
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
    renderSocket();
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

  it("does not connect while signed out, then starts when a session arrives", () => {
    vi.useFakeTimers();
    mocks.useSession.mockReturnValue({ data: null });
    const client = new QueryClient();
    function Socket() {
      useUserWebSocket();
      return null;
    }
    const view = render(<Socket />, { wrapper: wrapperFor(client) });
    act(() => vi.advanceTimersByTime(30_000));
    expect(MockWebSocket.instances).toHaveLength(0);

    mocks.useSession.mockReturnValue({ data: { user: { id: "person-1" } } });
    view.rerender(<Socket />);
    expect(MockWebSocket.instances).toHaveLength(1);
  });

  it("refreshes the session once after repeated opaque pre-open failures", async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    const client = new QueryClient();
    function Socket() {
      useUserWebSocket();
      return null;
    }
    render(<Socket />, { wrapper: wrapperFor(client) });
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
    function Socket() {
      useUserWebSocket();
      return null;
    }
    render(<Socket />, { wrapper: wrapperFor(client) });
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
  it("NO-16: reads the inbox once per load, refreshing it only on a reconnect or a new notification", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    getNotificationsMock.mockReset().mockResolvedValue({
      data: [],
      nextCursor: null,
      unreadCount: 0,
    });
    function Inbox() {
      useGetNotifications("all");
      useUserWebSocket();
      return null;
    }
    vi.useFakeTimers();
    render(<Inbox />, { wrapper: wrapperFor(client) });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(getNotificationsMock).toHaveBeenCalledTimes(1);
    const first = MockWebSocket.instances[0];
    if (!first) throw new Error("Expected the user socket");

    act(() => first.open());
    // Advancing 90s while connected fires heartbeats without polling the inbox.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(90_000);
    });
    expect(getNotificationsMock).toHaveBeenCalledTimes(1);

    act(() => first.frame({ type: "NOTIFICATION_CREATED" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(getNotificationsMock).toHaveBeenCalledTimes(2);

    act(() => first.close());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    const second = MockWebSocket.instances[1];
    if (!second) throw new Error("Expected the reconnected user socket");
    act(() => second.open());
    // Notifications missed while disconnected are recovered once.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(getNotificationsMock).toHaveBeenCalledTimes(3);
  });

  it("refreshes an inbox served from an old cache once on first connect", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, refetchOnMount: false } },
    });
    client.setQueryData(
      ["notifications", "inbox"],
      { items: [] },
      {
        updatedAt: Date.now() - 60_000,
      },
    );
    const inbox = vi.fn(async () => ({ items: [] }));
    function Inbox() {
      useQuery({ queryKey: ["notifications", "inbox"], queryFn: inbox });
      useUserWebSocket();
      return null;
    }
    render(<Inbox />, { wrapper: wrapperFor(client) });
    const socket = MockWebSocket.instances[0];
    if (!socket) throw new Error("Expected the user socket");
    expect(inbox).not.toHaveBeenCalled();
    act(() => socket.open());
    await waitFor(() => expect(inbox).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(inbox).toHaveBeenCalledTimes(1);
  });

  it("refreshes on first connect an inbox read before this connection started, even under 30 s old", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, refetchOnMount: false } },
    });
    const inbox = vi.fn(async () => ({ items: [] }));
    function Inbox() {
      useQuery({ queryKey: ["notifications", "inbox"], queryFn: inbox });
      useUserWebSocket();
      return null;
    }
    const first = render(<Inbox />, { wrapper: wrapperFor(client) });
    await waitFor(() => expect(inbox).toHaveBeenCalledTimes(1));
    act(() => MockWebSocket.instances[0]?.open());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(inbox).toHaveBeenCalledTimes(1);
    first.unmount();
    await new Promise((resolve) => setTimeout(resolve, 5));

    render(<Inbox />, { wrapper: wrapperFor(client) });
    const returned = MockWebSocket.instances[1];
    if (!returned) throw new Error("Expected the remounted user socket");
    act(() => returned.open());
    await waitFor(() => expect(inbox).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(inbox).toHaveBeenCalledTimes(2);
  });

  it("refreshes on first connect an inbox invalidated after this connection started", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, refetchOnMount: false } },
    });
    const inbox = vi.fn(async () => ({ items: [] }));
    function Socket() {
      useUserWebSocket();
      return null;
    }
    function Inbox() {
      useQuery({ queryKey: ["notifications", "inbox"], queryFn: inbox });
      return null;
    }
    const view = render(<Socket />, { wrapper: wrapperFor(client) });
    await new Promise((resolve) => setTimeout(resolve, 5));
    // A fresh entry that a change marked as invalidated while no screen read it.
    client.setQueryData(["notifications", "inbox"], { items: [] });
    await client.invalidateQueries({ queryKey: ["notifications"] });
    view.rerender(
      <>
        <Socket />
        <Inbox />
      </>,
    );
    expect(inbox).not.toHaveBeenCalled();
    act(() => MockWebSocket.instances[0]?.open());
    await waitFor(() => expect(inbox).toHaveBeenCalledTimes(1));
  });

  it("refreshes the inbox when a socket that never opened is replaced", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const inbox = vi.fn(async () => ({ items: [] }));
    function Inbox() {
      useQuery({ queryKey: ["notifications", "inbox"], queryFn: inbox });
      useUserWebSocket();
      return null;
    }
    render(<Inbox />, { wrapper: wrapperFor(client) });
    await waitFor(() => expect(inbox).toHaveBeenCalledTimes(1));
    const first = MockWebSocket.instances[0];
    if (!first) throw new Error("Expected the user socket");

    vi.useFakeTimers();
    act(() => first.close());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    vi.useRealTimers();
    const second = MockWebSocket.instances[1];
    if (!second) throw new Error("Expected the replacement user socket");
    act(() => second.open());
    await waitFor(() => expect(inbox).toHaveBeenCalledTimes(2));
  });
});
