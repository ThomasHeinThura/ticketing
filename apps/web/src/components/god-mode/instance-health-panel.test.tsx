import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ getHealth: vi.fn() }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: { count?: number }) =>
      options?.count === undefined ? key : `${key}:${options.count}`,
  }),
}));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ to, children }: { to: string; children: React.ReactNode }) => (
    <a href={to}>{children}</a>
  ),
}));
vi.mock("@/lib/routes", () => ({
  routes: {
    godModeJobs: { path: "/god-mode/jobs" },
    godModeObservability: { path: "/god-mode/observability" },
  },
}));
vi.mock("@/fetchers/god-mode/instance-health", () => ({
  getInstanceHealth: mocks.getHealth,
  isOperatorAnomalyRule: (key: string) =>
    [
      "immediate_delivery",
      "stale_import",
      "route_attribution",
      "http_ws_burst",
      "exception_fingerprint",
      "monitor_gc",
    ].includes(key),
}));
vi.mock("@/lib/format", () => ({ formatDateTime: (value: string) => value }));
vi.mock("./legal-holds-panel", () => ({ LegalHoldsPanel: () => null }));
vi.mock("./rotate-secrets-dialog", () => ({ RotateSecretsDialog: () => null }));
function renderPanel() {
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <InstanceHealthPanel />
    </QueryClientProvider>,
  );
}

import { InstanceHealthPanel } from "./instance-health-panel";

const healthy = {
  checkedAt: "2026-11-15T00:00:00.000Z",
  state: "ok",
  checks: [],
};
beforeEach(() => mocks.getHealth.mockReset());
afterEach(cleanup);
describe("InstanceHealthPanel hold status", () => {
  it.each([
    undefined,
    { state: "unknown", activeCount: null },
    { state: "ok", activeCount: null },
  ])("renders unavailable rather than zero for %j", async (legalHolds) => {
    mocks.getHealth.mockResolvedValue({ ...healthy, legalHolds });
    renderPanel();
    expect(
      await screen.findByText("legalHolds.unavailableBadge"),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("legalHolds.activeBadge:0"),
    ).not.toBeInTheDocument();
  });
  it("renders verified zero", async () => {
    mocks.getHealth.mockResolvedValue({
      ...healthy,
      legalHolds: { state: "ok", activeCount: 0 },
    });
    renderPanel();
    expect(
      await screen.findByText("legalHolds.activeBadge:0"),
    ).toBeInTheDocument();
  });

  it("renders all six operator anomaly checks with bounded diagnostics", async () => {
    mocks.getHealth.mockResolvedValue({
      ...healthy,
      state: "failing",
      checks: [
        {
          key: "immediate_delivery",
          state: "degraded",
          detail: {
            pendingCount: 2,
            oldestAgeSeconds: 960,
            destinationUnresolvedCount: 1,
            consecutiveDegradedDrainRuns: 0,
            incidentOpen: true,
            suppressedEvents: 0,
          },
        },
        {
          key: "stale_import",
          state: "failing",
          detail: {
            staleCount: 1,
            oldestAgeSeconds: 86400,
            previewCount: 0,
            committedCount: 1,
            engineCount: 0,
            incidentOpen: true,
            suppressedEvents: 0,
          },
        },
        {
          key: "route_attribution",
          state: "degraded",
          detail: {
            unknownApiSuccesses: 11,
            unknownApiSuccessRatePercent: 2.5,
            registeredUnattributedSuccesses: 2,
            incidentOpen: false,
            suppressedEvents: 0,
          },
        },
        {
          key: "http_ws_burst",
          state: "degraded",
          detail: {
            serverErrors: 5,
            serverErrorRatePercent: 2.2,
            failedWebSocketUpgrades: 20,
            webSocketFailureRatePercent: 25,
            webSocketUpgradeAttempts: 80,
            incidentOpen: false,
            suppressedEvents: 0,
          },
        },
        {
          key: "exception_fingerprint",
          state: "degraded",
          detail: {
            maxFingerprintCount: 3,
            activeFingerprintGroups: 1,
            overflowFingerprintCount: 0,
            incidentOpen: false,
            suppressedEvents: 0,
          },
        },
        {
          key: "monitor_gc",
          state: "unknown",
          detail: {
            monitorSampleAgeSeconds: 240,
            cleanupFailed: false,
            cleanupOverdue: false,
            cleanupSuccessAgeSeconds: 3600,
            incidentOpen: false,
            suppressedEvents: 0,
          },
        },
      ],
    });

    renderPanel();

    for (const key of [
      "immediate_delivery",
      "stale_import",
      "route_attribution",
      "http_ws_burst",
      "exception_fingerprint",
      "monitor_gc",
    ]) {
      expect(await screen.findByText(`checks.${key}.name`)).toBeInTheDocument();
      expect(screen.getByText(`checks.${key}.diagnosis`)).toBeInTheDocument();
    }
    expect(screen.getByText(/details.pendingCount: 2/)).toBeInTheDocument();
    expect(
      screen.getByText(/details.oldestAgeSeconds: 960/),
    ).toBeInTheDocument();
    expect(screen.getByText(/details.staleCount: 1/)).toBeInTheDocument();
    expect(screen.getByText(/details.serverErrors: 5/)).toBeInTheDocument();
    expect(screen.queryByText(/incidentOpen/)).not.toBeInTheDocument();
    expect(screen.queryByText(/suppressedEvents/)).not.toBeInTheDocument();
    expect(
      screen
        .getAllByRole("link", { name: "checks.immediate_delivery.action" })
        .at(0),
    ).toHaveAttribute("href", "/god-mode/jobs");
    expect(
      screen
        .getAllByRole("link", { name: "checks.route_attribution.action" })
        .at(0),
    ).toHaveAttribute("href", "/god-mode/observability");
    expect(
      screen.queryByRole("link", { name: "checks.stale_import.action" }),
    ).not.toBeInTheDocument();
  });

  it("retries a failed health request", async () => {
    mocks.getHealth
      .mockRejectedValueOnce(new Error("unavailable"))
      .mockResolvedValue({
        ...healthy,
        legalHolds: { state: "ok", activeCount: 2 },
      });
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "retry" }));
    expect(
      await screen.findByText("legalHolds.activeBadge:2"),
    ).toBeInTheDocument();
  });
});
