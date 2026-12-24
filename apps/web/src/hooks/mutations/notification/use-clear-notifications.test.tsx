import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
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
