import {
  QueryClient,
  QueryClientProvider,
  QueryObserver,
} from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { expect, it, vi } from "vitest";
import useClearNotifications from "./use-clear-notifications";

vi.mock("@/fetchers/notification/clear-notifications", () => ({
  default: vi.fn(async () => undefined),
}));

it("drops filters that are not on screen, so a cleared row cannot come back", async () => {
  const client = new QueryClient();
  const mentions = ["notifications", "inbox", "mentions"];
  client.setQueryData(mentions, { pages: [{ data: [{ id: "cleared" }] }] });
  const { result } = renderHook(() => useClearNotifications(), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
  await act(() => result.current.mutateAsync("read"));
  expect(client.getQueryData(mentions)).toBeUndefined();
});

it("does not let a read that began before the clear restore the rows", async () => {
  const client = new QueryClient();
  const answers = [["cleared"], []];
  let releaseFirst = () => {};
  const queryFn = vi.fn(async () => {
    const answer = answers.shift();
    if (queryFn.mock.calls.length === 1)
      await new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
    return answer;
  });
  const observer = new QueryObserver(client, {
    queryKey: ["notifications", "inbox", "mentions"],
    queryFn,
  });
  const stop = observer.subscribe(() => {});
  const { result } = renderHook(() => useClearNotifications(), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
  await act(() => result.current.mutateAsync("read"));
  releaseFirst();
  await waitFor(() => expect(observer.getCurrentResult().data).toEqual([]));
  expect(queryFn).toHaveBeenCalledTimes(2);
  stop();
});
