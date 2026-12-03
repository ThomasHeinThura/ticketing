import {
  QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const getNotificationsMock = vi.fn();
vi.mock("@/fetchers/notification/get-notifications", () => ({
  default: (...args: unknown[]) => getNotificationsMock(...args),
}));
vi.mock("@taskdesk/libs", () => ({ windowId: "test-window-id" }));
vi.mock("@/lib/auth-client", () => ({
  authClient: {
    useSession: () => ({ data: { user: { id: "person-1" } } }),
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
  onclose: (() => void) | null = null;

  constructor(_url: string) {
    MockWebSocket.instances.push(this);
  }

  send() {}

  close() {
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
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("useUserWebSocket inbox refresh", () => {
  it("keeps retrying with capped jitter and stops after unmount", () => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0);
    const client = new QueryClient();
    function Socket() {
      useUserWebSocket();
      return null;
    }
    const view = render(<Socket />, { wrapper: wrapperFor(client) });
    for (const delay of [500, 1000, 2000, 4000, 8000, 15000, 15000]) {
      act(() => MockWebSocket.instances.at(-1)?.close());
      const count = MockWebSocket.instances.length;
      act(() => vi.advanceTimersByTime(delay - 1));
      expect(MockWebSocket.instances).toHaveLength(count);
      act(() => vi.advanceTimersByTime(1));
      expect(MockWebSocket.instances).toHaveLength(count + 1);
    }
    view.unmount();
    act(() => vi.advanceTimersByTime(60_000));
    expect(MockWebSocket.instances).toHaveLength(8);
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
