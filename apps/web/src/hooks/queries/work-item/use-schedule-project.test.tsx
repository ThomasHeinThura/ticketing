import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { PropsWithChildren } from "react";
import { beforeEach, expect, it, vi } from "vitest";

const fetcher = vi.hoisted(() => vi.fn());
const realtime = vi.hoisted(() => ({ status: "available" }));
vi.mock("@/fetchers/work-item/get-schedule-project", () => ({
  getScheduleProject: fetcher,
}));
vi.mock("@/hooks/use-native-work-item-realtime", () => ({
  useNativeWorkItemRealtime: () => ({ status: realtime.status }),
}));

import { useScheduleProject } from "./use-schedule-project";

async function intervalFor(status: string, error: unknown = null) {
  realtime.status = status;
  fetcher.mockResolvedValue({ id: "project-1" });
  const client = new QueryClient();
  const wrapper = ({ children }: PropsWithChildren) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const { result } = renderHook(
    () => useScheduleProject("project-1", "workspace-1"),
    { wrapper },
  );
  await waitFor(() => expect(result.current.data).toBeDefined());
  const options = client.getQueryCache().getAll()[0].options as {
    refetchInterval?: unknown;
  };
  const interval = options.refetchInterval as (q: unknown) => unknown;
  return interval({ state: { error } });
}

beforeEach(() => fetcher.mockReset());

it("stops polling while realtime is connected", async () => {
  expect(await intervalFor("available")).toBe(false);
});

it("keeps the 30 s poll as the fallback when realtime is not connected", async () => {
  expect(await intervalFor("unavailable")).toBe(30000);
});

it("keeps retrying a failed read even while realtime is connected", async () => {
  expect(await intervalFor("available", new Error("network"))).toBe(30000);
});
