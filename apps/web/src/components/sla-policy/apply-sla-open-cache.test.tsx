import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const reads = vi.hoisted(() => ({
  getReport: vi.fn(async () => ({})),
  getWidgetData: vi.fn(async () => ({})),
  previewCustomReport: vi.fn(async () => ({})),
}));
vi.mock("@/fetchers/report", async (original) => ({
  ...(await original<typeof import("@/fetchers/report")>()),
  ...reads,
}));
vi.mock("@/fetchers/sla-policy", () => ({
  applySlaPoliciesToOpenItems: async () => ({ appliedCount: 2 }),
}));

import { useApplySlaOpen } from "@/hooks/mutations/sla-policy/use-apply-sla-open";
import {
  useCustomPreview,
  useReport,
  useWidgetData,
} from "@/hooks/queries/report";

// As production: query-client/index.ts turns refetching on mount off.
const client = new QueryClient({
  defaultOptions: { queries: { refetchOnMount: false, retry: false } },
});
const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={client}>{children}</QueryClientProvider>
);
const preview = {
  query: { entity: "work_item" as const },
  chartType: "bar" as const,
};

beforeEach(() => vi.clearAllMocks());
afterEach(() => {
  cleanup();
  client.clear();
});

describe("after applying SLA policies to open items", () => {
  it.each([
    ["useReport", () => useReport("ws", "sla_attainment", {}), reads.getReport],
    [
      "useWidgetData",
      () => useWidgetData("ws", "dash", "widget", 1),
      reads.getWidgetData,
    ],
    [
      "useCustomPreview",
      () => useCustomPreview("ws", preview),
      reads.previewCustomReport,
    ],
  ])(
    "%s refetches when it is next mounted, and only then",
    async (_name, useRead, fetcher) => {
      const open = async () => {
        const view = renderHook(useRead, { wrapper });
        await waitFor(() => expect(view.result.current.isSuccess).toBe(true));
        await waitFor(() => expect(client.isFetching()).toBe(0));
        view.unmount();
      };
      await open();
      await open();
      expect(fetcher).toHaveBeenCalledTimes(1);
      client.setQueryData(["work-items", "sla", "KEY-1"], {});
      const apply = renderHook(() => useApplySlaOpen("ws"), { wrapper });
      await act(() =>
        apply.result.current.mutateAsync({
          input: { workspaceId: "ws", dryRun: false },
        }),
      );
      expect(
        client.getQueryState(["work-items", "sla", "KEY-1"])?.isInvalidated,
      ).toBe(true);
      expect(fetcher).toHaveBeenCalledTimes(1);
      await open();
      expect(fetcher).toHaveBeenCalledTimes(2);
    },
  );
});
