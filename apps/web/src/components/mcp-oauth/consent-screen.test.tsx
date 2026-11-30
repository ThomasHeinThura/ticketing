import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "@/lib/http-error";
import { McpConsentScreen } from "./consent-screen";

const mocks = vi.hoisted(() => ({
  getConsent: vi.fn(),
  decide: vi.fn(),
  run: vi.fn(),
  stepUp: { canRun: false },
  assign: vi.fn(),
  signOut: vi.fn(),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, string>) =>
      options ? `${key} ${JSON.stringify(options)}` : key,
  }),
}));
vi.mock("@/fetchers/mcp-oauth", () => ({
  getMcpConsent: (id: string) => mocks.getConsent(id),
  decideMcpConsent: (...args: unknown[]) => mocks.decide(...args),
}));
vi.mock("@/hooks/mutations/use-sign-out", () => ({
  default: () => ({ mutate: mocks.signOut }),
}));
vi.mock("@/hooks/use-step-up-action", () => ({
  useStepUpAction: () => ({
    canRun: mocks.stepUp.canRun,
    failure: null,
    run: mocks.run,
  }),
}));
vi.mock("@/components/god-mode/step-up-fields", () => ({
  StepUpFields: () => <p>step-up fields</p>,
  FailureAlert: () => null,
}));
vi.mock("@/components/settings/roles/capability-model", () => ({
  translatedCapabilityDescription: (id: string) => id,
  translatedCapabilityLabel: (id: string) => `label ${id}`,
}));
vi.mock("@/components/auth/layout", () => ({
  AuthLayout: ({
    title,
    subtitle,
    children,
  }: {
    title: string;
    subtitle?: string;
    children: React.ReactNode;
  }) => (
    <div>
      <h1>{title}</h1>
      <p>{subtitle}</p>
      {children}
    </div>
  ),
}));

const consent = {
  clientId: "client-1",
  clientName: "Claude Code",
  redirectHost: "localhost:8123",
  signedInAs: { name: "Ada", email: "ada@example.test" },
  offeredCapabilities: ["work_item:create", "work_item:read"],
  defaultCapabilities: ["work_item:read"],
  writeRequiresStepUp: true,
};

function renderScreen() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <McpConsentScreen requestId="req-1" />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  mocks.getConsent.mockResolvedValue(consent);
  mocks.stepUp.canRun = false;
  Object.defineProperty(window, "location", {
    configurable: true,
    value: { assign: mocks.assign },
  });
});
afterEach(() => {
  cleanup();
  for (const mock of [
    mocks.getConsent,
    mocks.decide,
    mocks.run,
    mocks.assign,
    mocks.signOut,
  ])
    mock.mockReset();
});

describe("McpConsentScreen", () => {
  it("shows client name, redirect host and signed-in identity", async () => {
    renderScreen();
    expect(
      await screen.findByText(/settings:mcpConsent.title.*Claude Code/u),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/settings:mcpConsent.description.*localhost:8123/u),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/settings:mcpConsent.signedInAs.*ada@example.test/u),
    ).toBeInTheDocument();
    expect(screen.getByText("label work_item:read")).toBeInTheDocument();
    // Write capabilities stay hidden until the switch is on.
    expect(
      screen.queryByText("label work_item:create"),
    ).not.toBeInTheDocument();
  });

  it("approves the read default without a step-up", async () => {
    mocks.decide.mockResolvedValue("https://client.example.com/cb?code=c1");
    renderScreen();
    fireEvent.click(
      await screen.findByRole("button", {
        name: "settings:mcpConsent.approve",
      }),
    );
    await waitFor(() =>
      expect(mocks.assign).toHaveBeenCalledWith(
        "https://client.example.com/cb?code=c1",
      ),
    );
    expect(mocks.decide).toHaveBeenCalledWith("req-1", {
      decision: "approve",
      capabilities: ["work_item:read"],
    });
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it("write toggle starts a step-up before approve is enabled", async () => {
    mocks.run.mockImplementation(
      async (
        _binding: unknown,
        execute: (token: string) => Promise<string>,
      ) => ({ ok: true, value: await execute("proof") }),
    );
    mocks.decide.mockResolvedValue("https://client.example.com/cb?code=c2");
    renderScreen();
    fireEvent.click(await screen.findByRole("switch"));
    expect(screen.getByText("step-up fields")).toBeInTheDocument();
    const approve = screen.getByRole("button", {
      name: "settings:mcpConsent.approve",
    });
    expect(approve).toBeDisabled();
    mocks.stepUp.canRun = true;
    cleanup();
    renderScreen();
    fireEvent.click(await screen.findByRole("switch"));
    fireEvent.click(
      screen.getByRole("button", { name: "settings:mcpConsent.approve" }),
    );
    await waitFor(() => expect(mocks.assign).toHaveBeenCalled());
    expect(mocks.run.mock.calls[0]?.[0]).toEqual({
      operation: "mcp_oauth_write_consent",
      clientId: "client-1",
      capabilities: ["work_item:create", "work_item:read"],
    });
    expect(mocks.decide).toHaveBeenCalledWith(
      "req-1",
      {
        decision: "approve",
        capabilities: ["work_item:create", "work_item:read"],
      },
      "proof",
    );
  });

  it("deny posts decision deny and follows redirectTo", async () => {
    mocks.decide.mockResolvedValue("https://client.example.com/cb?error=x");
    renderScreen();
    fireEvent.click(
      await screen.findByRole("button", { name: "settings:mcpConsent.deny" }),
    );
    await waitFor(() =>
      expect(mocks.assign).toHaveBeenCalledWith(
        "https://client.example.com/cb?error=x",
      ),
    );
    expect(mocks.decide).toHaveBeenCalledWith("req-1", {
      decision: "deny",
      capabilities: [],
    });
  });

  it("explains a request that belongs to another account and offers sign-out", async () => {
    mocks.getConsent.mockRejectedValue(new HttpError(403, "wrong"));
    renderScreen();
    expect(
      await screen.findByText("settings:mcpConsent.wrongAccount"),
    ).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "settings:mcpConsent.signOut" }),
    );
    expect(mocks.signOut).toHaveBeenCalled();
  });

  it("rethrows write errors from the step-up and shows the generic failure", async () => {
    mocks.stepUp.canRun = true;
    mocks.run.mockImplementation(
      async (
        _binding: unknown,
        execute: (token: string) => Promise<string>,
        options?: { writeErrors?: string },
      ) => {
        try {
          return { ok: true, value: await execute("proof") };
        } catch (error) {
          if (options?.writeErrors === "rethrow") throw error;
          return { ok: false };
        }
      },
    );
    mocks.decide.mockRejectedValue(new HttpError(409, "used"));
    renderScreen();
    fireEvent.click(await screen.findByRole("switch"));
    fireEvent.click(
      screen.getByRole("button", { name: "settings:mcpConsent.approve" }),
    );
    expect(
      await screen.findByText("settings:mcpConsent.failed"),
    ).toBeInTheDocument();
    expect(mocks.run.mock.calls[0]?.[2]).toEqual({ writeErrors: "rethrow" });
  });

  it("warns only when the role offers nothing, not when only writes are offered", async () => {
    mocks.getConsent.mockResolvedValue({
      ...consent,
      offeredCapabilities: ["work_item:create"],
      defaultCapabilities: [],
    });
    renderScreen();
    await screen.findByRole("switch");
    expect(
      screen.queryByText("settings:mcpConsent.nothingToOffer"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText("settings:mcpConsent.readHeading"),
    ).not.toBeInTheDocument();
    cleanup();
    mocks.getConsent.mockResolvedValue({
      ...consent,
      offeredCapabilities: [],
      defaultCapabilities: [],
      writeRequiresStepUp: false,
    });
    renderScreen();
    expect(
      await screen.findByText("settings:mcpConsent.nothingToOffer"),
    ).toBeInTheDocument();
  });
});
