import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  settings: vi.fn(),
  grants: vi.fn(),
  patch: vi.fn(),
  revokeAll: vi.fn(),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) =>
      values ? `${key}:${JSON.stringify(values)}` : key,
  }),
}));
vi.mock("@/lib/format", () => ({
  formatDateTime: (value: string) => `formatted:${value}`,
}));
vi.mock("@/lib/toast", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));
vi.mock("@/fetchers/god-mode/mcp-oauth", () => ({
  getMcpOAuthSettings: () => mocks.settings(),
  listMcpOAuthGrants: () => mocks.grants(),
  patchMcpOAuthSettings: (patch: unknown) => mocks.patch(patch),
  revokeAllMcpOAuthGrants: () => mocks.revokeAll(),
}));

import { McpConnectors } from "./mcp-connectors";

const settings = {
  enabled: true,
  allowedOrigins: ["https://claude.ai"],
  dcrAllowedHosts: ["chatgpt.com", "perplexity.ai", "localhost"],
  accessTtlSec: 900,
  refreshIdleSec: 604_800,
  absoluteSec: 2_592_000,
  featureMcpEnabled: true,
  maxima: {
    accessTtlSec: 900,
    refreshIdleSec: 604_800,
    absoluteSec: 2_592_000,
  },
};

function renderPanel() {
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <McpConnectors />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  mocks.settings.mockReset().mockResolvedValue(settings);
  mocks.grants.mockReset().mockResolvedValue([
    {
      id: "grant-1",
      clientName: "Claude Code",
      personName: "Ada Lovelace",
      personEmail: "ada@example.test",
      createdAt: "2026-11-01T00:00:00.000Z",
      lastUsedAt: null,
      absoluteExpiresAt: "2026-12-01T00:00:00.000Z",
    },
  ]);
  mocks.patch.mockReset().mockResolvedValue(settings);
  mocks.revokeAll.mockReset().mockResolvedValue(1);
});
afterEach(cleanup);

describe("McpConnectors", () => {
  it("lists active grants", async () => {
    renderPanel();
    expect(await screen.findByText("Claude Code")).toBeInTheDocument();
    expect(screen.getByText("Ada Lovelace")).toBeInTheDocument();
    expect(screen.getByText("connectors.grants.never")).toBeInTheDocument();
  });

  it("revoke all asks for confirmation before it calls the API", async () => {
    renderPanel();
    fireEvent.click(
      await screen.findByRole("button", {
        name: "connectors.grants.revokeAll",
      }),
    );
    expect(mocks.revokeAll).not.toHaveBeenCalled();
    expect(
      await screen.findByText("connectors.confirmRevokeAll.title"),
    ).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", {
        name: "connectors.confirmRevokeAll.action",
      }),
    );
    await waitFor(() => expect(mocks.revokeAll).toHaveBeenCalledTimes(1));
  });

  it("turning remote MCP off asks first, then sends enabled false", async () => {
    renderPanel();
    fireEvent.click(await screen.findByRole("switch"));
    expect(mocks.patch).not.toHaveBeenCalled();
    fireEvent.click(
      await screen.findByRole("button", {
        name: "connectors.confirmDisable.action",
      }),
    );
    await waitFor(() =>
      expect(mocks.patch).toHaveBeenCalledWith({ enabled: false }),
    );
  });

  it("does not let native validation block saving over a sub-minute stored cap", async () => {
    // 20 s stored cap shows as 0.33 min, below the field's min and step; only the panel's own
    // checks may gate the save.
    mocks.settings.mockResolvedValue({ ...settings, accessTtlSec: 20 });
    renderPanel();
    const access = await screen.findByLabelText(
      "connectors.caps.accessTtlSec.label",
    );
    expect(access.closest("form")).toHaveAttribute("novalidate");
  });

  it("refuses a lifetime above the default and a non-https origin", async () => {
    renderPanel();
    const access = await screen.findByLabelText(
      "connectors.caps.accessTtlSec.label",
    );
    fireEvent.change(access, { target: { value: "16" } });
    expect(
      screen.getByRole("button", { name: "connectors.save" }),
    ).toBeDisabled();
    fireEvent.change(access, { target: { value: "10" } });
    expect(
      screen.getByRole("button", { name: "connectors.save" }),
    ).toBeEnabled();
    fireEvent.change(screen.getByLabelText("connectors.origins.label"), {
      target: { value: "http://claude.ai" },
    });
    expect(
      screen.getByRole("button", { name: "connectors.save" }),
    ).toBeDisabled();
    expect(screen.getByText("connectors.origins.invalid")).toBeInTheDocument();
  });

  it("saves lowered caps in seconds", async () => {
    renderPanel();
    fireEvent.change(
      await screen.findByLabelText("connectors.caps.accessTtlSec.label"),
      { target: { value: "5" } },
    );
    fireEvent.click(screen.getByRole("button", { name: "connectors.save" }));
    await waitFor(() =>
      expect(mocks.patch).toHaveBeenCalledWith({
        allowedOrigins: ["https://claude.ai"],
        dcrAllowedHosts: ["chatgpt.com", "perplexity.ai", "localhost"],
        accessTtlSec: 300,
        refreshIdleSec: 604_800,
        absoluteSec: 2_592_000,
      }),
    );
  });

  it("shows the server's normalised values after saving the limits", async () => {
    // The server stores 300 s for the "5" minutes typed; the refetch returns the same.
    const saved = { ...settings, accessTtlSec: 300 };
    mocks.patch.mockImplementation(async () => {
      mocks.settings.mockResolvedValue(saved);
      return saved;
    });
    renderPanel();
    fireEvent.change(
      await screen.findByLabelText("connectors.caps.accessTtlSec.label"),
      { target: { value: "5" } },
    );
    fireEvent.click(screen.getByRole("button", { name: "connectors.save" }));
    await waitFor(() => expect(mocks.patch).toHaveBeenCalled());
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "connectors.save" }),
      ).toBeDisabled(),
    );
  });

  it("cannot be switched on while feature.mcp is off", async () => {
    mocks.settings.mockResolvedValue({
      ...settings,
      enabled: false,
      featureMcpEnabled: false,
    });
    renderPanel();
    expect(await screen.findByRole("switch")).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    expect(screen.getByText("connectors.featureOffTitle")).toBeInTheDocument();
  });

  it("shows the load error when the settings read fails", async () => {
    mocks.settings.mockRejectedValue(new Error("boom"));
    renderPanel();
    expect(
      await screen.findByText("connectors.loadErrorTitle"),
    ).toBeInTheDocument();
  });

  it("keeps the settings usable and shows an error when the grants read fails", async () => {
    mocks.grants.mockRejectedValue(new Error("boom"));
    renderPanel();
    expect(
      await screen.findByText("connectors.loadErrorTitle"),
    ).toBeInTheDocument();
    expect(screen.getByRole("switch")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "connectors.grants.revokeAll" }),
    ).toBeDisabled();
  });

  it("shows the Connect AI clients guide card only when enabled and validates DCR hosts", async () => {
    renderPanel();
    expect(
      await screen.findByText("connectors.guide.title"),
    ).toBeInTheDocument();
    expect(screen.getByLabelText("connectors.guide.urlLabel")).toHaveValue(
      `${window.location.origin}/api/mcp`,
    );

    const dcrField = screen.getByLabelText("connectors.dcrHosts.label");
    fireEvent.change(dcrField, { target: { value: "*.com" } });
    expect(screen.getByText("connectors.dcrHosts.invalid")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "connectors.save" }),
    ).toBeDisabled();

    fireEvent.change(dcrField, {
      target: { value: "chatgpt.com\n*.perplexity.ai" },
    });
    fireEvent.click(screen.getByRole("button", { name: "connectors.save" }));
    await waitFor(() =>
      expect(mocks.patch).toHaveBeenCalledWith(
        expect.objectContaining({
          dcrAllowedHosts: ["chatgpt.com", "*.perplexity.ai"],
        }),
      ),
    );
  });

  it("hides the Connect AI clients guide card when remote MCP is off", async () => {
    mocks.settings.mockResolvedValue({ ...settings, enabled: false });
    renderPanel();
    expect(
      await screen.findByText("connectors.enabled.label"),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("connectors.guide.title"),
    ).not.toBeInTheDocument();
  });
});
