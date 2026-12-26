import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MappingDomain } from "@/fetchers/god-mode/imports";
import { engineRun } from "./test-support";

const mocks = vi.hoisted(() => ({
  getCycles: vi.fn(),
  getModules: vi.fn(),
  getResolvedFeatures: vi.fn(),
  getProjects: vi.fn(),
}));

vi.mock("@/fetchers/agile", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/fetchers/agile")>()),
  getCycles: (...args: unknown[]) => mocks.getCycles(...args),
  getModules: (...args: unknown[]) => mocks.getModules(...args),
  getResolvedFeatures: (...args: unknown[]) =>
    mocks.getResolvedFeatures(...args),
}));
vi.mock("@/fetchers/project/get-projects", () => ({
  default: (...args: unknown[]) => mocks.getProjects(...args),
}));

import { useTargetCatalogue } from "./use-target-catalogue";

function render(domains: MappingDomain[]) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return renderHook(() => useTargetCatalogue(engineRun(), new Set(domains)), {
    wrapper,
  });
}

afterEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
});

describe("useTargetCatalogue cycles feature", () => {
  it("does not read project features for a module-only import", async () => {
    mocks.getProjects.mockResolvedValue([
      { id: "project-1", slug: "HELP", name: "Help" },
    ]);
    mocks.getModules.mockResolvedValue({ data: [{ id: "m1", name: "Core" }] });
    const { result } = render(["module"]);
    await waitFor(() =>
      expect(result.current.catalogue.module).toHaveLength(1),
    );
    expect(mocks.getResolvedFeatures).not.toHaveBeenCalled();
    expect(mocks.getCycles).not.toHaveBeenCalled();
  });

  it("skips cycles and reports them failed only when the feature read says off", async () => {
    mocks.getProjects.mockResolvedValue([
      { id: "project-1", slug: "HELP", name: "Help" },
    ]);
    mocks.getResolvedFeatures.mockResolvedValue([
      { key: "feature.cycles", enabled: false },
    ]);
    const { result } = render(["cycle"]);
    await waitFor(() => expect(result.current.failed).toEqual(["cycle"]));
    expect(result.current.loading).toBe(false);
    expect(mocks.getCycles).not.toHaveBeenCalled();
  });

  it("still loads cycles when the feature read fails, and does not stay loading", async () => {
    mocks.getProjects.mockResolvedValue([
      { id: "project-1", slug: "HELP", name: "Help" },
    ]);
    mocks.getResolvedFeatures.mockRejectedValue(new Error("features down"));
    mocks.getCycles.mockResolvedValue({
      data: [{ id: "c1", name: "Sprint 1" }],
    });
    const { result } = render(["cycle"]);
    await waitFor(() => expect(result.current.catalogue.cycle).toHaveLength(1));
    expect(result.current.failed).toEqual([]);
    expect(result.current.loading).toBe(false);
  });
});
