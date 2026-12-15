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
  t: (key: string) => `translated:${key}`,
  fetch: vi.fn(async (url: string) => ({
    ok: true,
    json: async () =>
      url.includes("local-factor-policy")
        ? {
            policy: { mode: "optional", requiredRoleId: null },
            staffSessionMaxDays: 30,
          }
        : {
            version: 1,
            logLevels: { default: "info", modules: {} },
            metricsTokenConfigured: false,
            metricsTokenRotatedAt: null,
          },
  })),
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (config: { component: React.ComponentType }) =>
    config.component,
}));
vi.mock("@taskdesk/libs", () => ({ apiFetch: mocks.fetch }));
vi.mock("@/fetchers/get-api-url", () => ({
  getApiUrl: (path: string) => path,
}));
vi.mock("@/components/page-title", () => ({ default: () => null }));
vi.mock("@/lib/format", () => ({ formatDateTime: () => "formatted-date" }));
vi.mock("@/fetchers/god-mode/identity-step-up", () => ({
  proveIdentityOperation: vi.fn(),
  sendEmailOtpStepUpCode: vi.fn(),
}));
vi.mock("@/fetchers/god-mode/instance-users", () => ({
  getCurrentFactorStatus: vi.fn(async () => ({
    enabled: false,
    required: false,
    hasLocalPassword: true,
    localPasswordEnabled: true,
    stepUpRequired: false,
    availableMethods: ["password"],
  })),
  getScopedFactorStatus: vi.fn(),
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: mocks.t, i18n: { language: "en-US" } }),
  Trans: ({ i18nKey }: { i18nKey: string }) => `translated:${i18nKey}`,
}));

import { Route } from "./observability";

function renderWithQuery(ui: React.ReactElement) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  client.setQueryData(["god-mode", "step-up-factor"], {
    enabled: false,
    required: false,
    hasLocalPassword: true,
    localPasswordEnabled: true,
    stepUpRequired: false,
    availableMethods: ["password"],
  });
  return {
    client,
    ...render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>),
  };
}

beforeEach(() => {
  mocks.fetch.mockClear();
});

afterEach(() => {
  cleanup();
  mocks.t = (key: string) => `translated:${key}`;
});

describe("observability translations", () => {
  it("uses translations for the loaded controls and status", async () => {
    const Component = Route as unknown as React.ComponentType;
    const { container } = renderWithQuery(<Component />);
    await waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(2));
    expect(
      await screen.findByRole("heading", {
        name: "translated:observability.factorPolicy",
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", {
        name: "translated:observability.saveLevels",
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByText("translated:observability.notConfigured"),
    ).toBeInTheDocument();
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    const renderedText: string[] = [];
    while (walker.nextNode()) {
      const text = walker.currentNode.textContent?.trim();
      if (text) renderedText.push(text);
    }
    expect(renderedText.length).toBeGreaterThan(0);
    expect(renderedText.every((text) => text.startsWith("translated:"))).toBe(
      true,
    );
    expect(screen.queryByText("Local factor policy")).not.toBeInTheDocument();
    expect(screen.queryByText("Save log levels")).not.toBeInTheDocument();
    expect(
      screen.queryByText("No token is configured."),
    ).not.toBeInTheDocument();
  });

  it("does not reload settings when the translation function changes", async () => {
    const Component = Route as unknown as React.ComponentType;
    const { client, rerender } = renderWithQuery(<Component />);
    await screen.findByRole("heading", {
      name: "translated:observability.factorPolicy",
    });
    mocks.t = (key: string) => `new-language:${key}`;
    rerender(
      <QueryClientProvider client={client}>
        <Component />
      </QueryClientProvider>,
    );
    expect(
      screen.getByRole("heading", {
        name: "new-language:observability.factorPolicy",
      }),
    ).toBeInTheDocument();
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
  });

  it("loads the staff session lifetime and saves it with the factor policy", async () => {
    const Component = Route as unknown as React.ComponentType;
    renderWithQuery(<Component />);
    const input = await screen.findByRole("spinbutton");
    expect(input).toHaveValue(30);
    fireEvent.change(input, { target: { value: "14" } });
    fireEvent.click(
      screen.getByRole("button", {
        name: "translated:observability.saveFactor",
      }),
    );
    await waitFor(() =>
      expect(mocks.fetch).toHaveBeenCalledWith(
        "instance/local-factor-policy",
        expect.objectContaining({
          method: "PATCH",
          body: JSON.stringify({
            mode: "optional",
            requiredRoleId: null,
            staffSessionMaxDays: 14,
          }),
        }),
      ),
    );
    fireEvent.change(input, { target: { value: "91" } });
    expect(
      screen.getByRole("button", {
        name: "translated:observability.saveFactor",
      }),
    ).toBeDisabled();
  });

  it("orders log levels, metrics token, and factor policy with focus-moving jump links", async () => {
    const Component = Route as unknown as React.ComponentType;
    renderWithQuery(<Component />);
    const headings = await screen.findAllByRole("heading", { level: 2 });
    expect(headings.map((h) => h.textContent)).toEqual([
      "translated:observability.logLevels",
      "translated:observability.metricsToken",
      "translated:observability.factorPolicy",
    ]);
    expect(
      screen.getByText("translated:observability.description"),
    ).toBeInTheDocument();
    const nav = screen.getByRole("navigation", {
      name: "translated:navigation:sidebar.observability",
    });
    const buttons = nav.querySelectorAll("button");
    expect(buttons).toHaveLength(3);
    const factorJump = Array.from(buttons).find(
      (button) =>
        button.textContent === "translated:observability.factorPolicy",
    );
    expect(factorJump).toBeDefined();
    if (!factorJump) return;
    fireEvent.click(factorJump);
    expect(headings[2]).toHaveFocus();
  });
});
