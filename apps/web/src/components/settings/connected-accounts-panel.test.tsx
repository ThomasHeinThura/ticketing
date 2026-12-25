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
import { translate } from "@/test/en-translation";

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  intent: vi.fn(),
  start: vi.fn(),
  confirm: vi.fn(),
  stepUpRun: vi.fn(),
  stepUpClearFailure: vi.fn(),
  stepUpState: {
    method: "password" as const,
    setMethod: vi.fn(),
    secret: "secret-1",
    setSecret: vi.fn(),
    busy: false,
    failure: null as { kind: string; currentVersion: number | null } | null,
    isPending: false,
    availableMethods: ["password"] as string[],
    stepUpRequired: true,
    resendCooldown: 0,
    resendCode: vi.fn(),
    emailChallengeSent: false,
    needsFactorEnrollment: false,
    canRun: true,
  },
}));

vi.mock("react-i18next", () => ({
  useTranslation: (namespace?: string) => ({
    t: (key: string, options: Record<string, unknown> = {}) =>
      translate(
        key.includes(":") || !namespace ? key : `${namespace}:${key}`,
        options,
      ),
  }),
}));

vi.mock("@/fetchers/identity-links", () => ({
  getIdentityLinks: (...args: unknown[]) => mocks.list(...args),
  getIdentityLinkIntent: (...args: unknown[]) => mocks.intent(...args),
  startIdentityLink: (...args: unknown[]) => mocks.start(...args),
  confirmIdentityLink: (...args: unknown[]) => mocks.confirm(...args),
}));

vi.mock("@/hooks/use-step-up-action", () => ({
  useStepUpAction: () => ({
    ...mocks.stepUpState,
    clearFailure: mocks.stepUpClearFailure,
    run: (...args: unknown[]) => mocks.stepUpRun(...args),
  }),
}));

import {
  ConnectedAccountsPanel,
  identityLinkAuthorizationUrl,
} from "./connected-accounts-panel";

const id = "i".repeat(43);

function renderPanel(intentId?: string) {
  const onClearIntent = vi.fn();
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <ConnectedAccountsPanel
        intentId={intentId}
        onClearIntent={onClearIntent}
      />
    </QueryClientProvider>,
  );
  return { onClearIntent };
}

beforeEach(() => {
  mocks.list.mockReset();
  mocks.intent.mockReset();
  mocks.start.mockReset();
  mocks.confirm.mockReset();
  mocks.stepUpRun.mockReset();
  mocks.stepUpClearFailure.mockReset();
  mocks.stepUpState.busy = false;
  mocks.stepUpState.failure = null;
  mocks.stepUpState.canRun = true;
  mocks.stepUpState.availableMethods = ["password"];
  mocks.stepUpRun.mockImplementation(
    async (_binding: unknown, execute: (token: string) => Promise<unknown>) => {
      const value = await execute("step-up-token-1");
      return { ok: true, value };
    },
  );
});
afterEach(cleanup);

describe("ConnectedAccountsPanel", () => {
  it("explains why a password session cannot link an identity provider", async () => {
    // The fetcher answers null for the API's 403 (UX-8), so nothing is logged as an error.
    mocks.list.mockResolvedValue(null);
    renderPanel();

    expect(
      await screen.findByText(
        translate("auth:accountSecurity.identityLinks.passwordSession"),
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", {
        name: translate("auth:accountSecurity.identityLinks.linkAction"),
      }),
    ).not.toBeInTheDocument();
  });

  it("shows the load error for a real failure", async () => {
    mocks.list.mockRejectedValue(new HttpError(500, "boom"));
    renderPanel();

    expect(
      await screen.findByText(
        translate("auth:accountSecurity.identityLinks.loadError"),
      ),
    ).toBeInTheDocument();
  });

  it("retries a failed load and shows the connected account", async () => {
    let resolveRetry!: (value: unknown) => void;
    mocks.list
      .mockRejectedValueOnce(new HttpError(500, "boom"))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRetry = resolve;
          }),
      );
    renderPanel();

    const retry = await screen.findByRole("button", {
      name: translate("common:actions.tryAgain"),
    });
    fireEvent.click(retry);
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(
        translate("auth:accountSecurity.identityLinks.loading"),
      ),
    );
    expect(mocks.list).toHaveBeenCalledTimes(2);

    resolveRetry({
      source: { connectionId: "source", displayName: "Work SSO" },
      targets: [],
    });
    expect(await screen.findByText("Work SSO")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", {
        name: translate("common:actions.tryAgain"),
      }),
    ).not.toBeInTheDocument();
  });

  it("requires explicit confirmation, then clears the intent after the API confirms", async () => {
    mocks.list.mockResolvedValue({
      source: { connectionId: "source", displayName: "Work SSO" },
      targets: [],
    });
    mocks.intent.mockResolvedValue({
      intentId: id,
      sourceDisplayName: "Work SSO",
      targetDisplayName: "Second SSO",
      accountLabel: "alex@example.test",
      displayName: "Alex Example",
      expiresAt: "2026-10-26T12:00:00.000Z",
    });
    mocks.confirm.mockResolvedValue({ linked: true, alreadyLinked: false });
    const { onClearIntent } = renderPanel(id);

    expect(
      await screen.findByText(
        translate("auth:accountSecurity.identityLinks.confirmDescription", {
          displayName: "Alex Example",
          accountLabel: "alex@example.test",
          targetDisplayName: "Second SSO",
          sourceDisplayName: "Work SSO",
        }),
      ),
    ).toBeInTheDocument();
    expect(mocks.confirm).not.toHaveBeenCalled();

    fireEvent.click(
      screen.getByRole("button", {
        name: translate("auth:accountSecurity.identityLinks.confirmButton"),
      }),
    );

    await waitFor(() =>
      expect(mocks.confirm).toHaveBeenCalledWith(id, "step-up-token-1"),
    );
    expect(mocks.stepUpRun).toHaveBeenCalledWith(
      { operation: "identity_link_confirm", intentId: id },
      expect.any(Function),
      { writeErrors: "rethrow" },
    );
    expect(onClearIntent).toHaveBeenCalledTimes(1);
  });

  it("disables confirmation when step-up cannot run and keeps the dialog open on step-up failure", async () => {
    mocks.list.mockResolvedValue({
      source: { connectionId: "source", displayName: "Work SSO" },
      targets: [],
    });
    mocks.intent.mockResolvedValue({
      intentId: id,
      sourceDisplayName: "Work SSO",
      targetDisplayName: "Second SSO",
      accountLabel: "alex@example.test",
      displayName: "Alex Example",
      expiresAt: "2026-10-26T12:00:00.000Z",
    });
    mocks.stepUpState.canRun = false;
    mocks.stepUpState.failure = { kind: "step_up", currentVersion: null };
    const { onClearIntent } = renderPanel(id);

    const confirmButton = await screen.findByRole("button", {
      name: translate("auth:accountSecurity.identityLinks.confirmButton"),
    });
    expect(confirmButton).toBeDisabled();
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(onClearIntent).not.toHaveBeenCalled();
  });

  it("keeps the dialog open without calling confirm when step-up proof fails", async () => {
    mocks.list.mockResolvedValue({
      source: { connectionId: "source", displayName: "Work SSO" },
      targets: [],
    });
    mocks.intent.mockResolvedValue({
      intentId: id,
      sourceDisplayName: "Work SSO",
      targetDisplayName: "Second SSO",
      accountLabel: "alex@example.test",
      displayName: "Alex Example",
      expiresAt: "2026-10-26T12:00:00.000Z",
    });
    mocks.stepUpRun.mockResolvedValue({ ok: false });
    const { onClearIntent } = renderPanel(id);

    fireEvent.click(
      await screen.findByRole("button", {
        name: translate("auth:accountSecurity.identityLinks.confirmButton"),
      }),
    );

    await waitFor(() => expect(mocks.stepUpRun).toHaveBeenCalledTimes(1));
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(onClearIntent).not.toHaveBeenCalled();
  });

  it("blocks dialog dismissal while verification is in flight", async () => {
    mocks.list.mockResolvedValue({
      source: { connectionId: "source", displayName: "Work SSO" },
      targets: [],
    });
    mocks.intent.mockResolvedValue({
      intentId: id,
      sourceDisplayName: "Work SSO",
      targetDisplayName: "Second SSO",
      accountLabel: "alex@example.test",
      displayName: "Alex Example",
      expiresAt: "2026-10-26T12:00:00.000Z",
    });
    mocks.confirm.mockResolvedValue({ linked: true, alreadyLinked: false });
    let finishStepUp!: () => void;
    mocks.stepUpRun.mockImplementation(
      (_binding: unknown, execute: (token: string) => Promise<unknown>) =>
        new Promise((resolve) => {
          finishStepUp = () => {
            void execute("step-up-token-1").then((value) =>
              resolve({ ok: true, value }),
            );
          };
        }),
    );
    const { onClearIntent } = renderPanel(id);

    fireEvent.click(
      await screen.findByRole("button", {
        name: translate("auth:accountSecurity.identityLinks.confirmButton"),
      }),
    );

    const cancelButton = screen.getByRole("button", {
      name: translate("auth:accountSecurity.identityLinks.cancel"),
    });
    expect(cancelButton).toBeDisabled();
    expect(
      screen.queryByRole("button", {
        name: translate("common:actions.close"),
      }),
    ).not.toBeInTheDocument();
    fireEvent.click(cancelButton);
    fireEvent.keyDown(document.activeElement ?? document.body, {
      key: "Escape",
    });
    expect(onClearIntent).not.toHaveBeenCalled();
    expect(
      screen.getByText(
        translate("auth:accountSecurity.identityLinks.confirmTitle"),
      ),
    ).toBeInTheDocument();

    finishStepUp();
    await waitFor(() =>
      expect(mocks.confirm).toHaveBeenCalledWith(id, "step-up-token-1"),
    );
    await waitFor(() => expect(onClearIntent).toHaveBeenCalledTimes(1));
  });

  it("cancel removes the intent without confirming", async () => {
    mocks.list.mockResolvedValue({
      source: { connectionId: "s", displayName: "A" },
      targets: [],
    });
    mocks.intent.mockResolvedValue({
      intentId: id,
      sourceDisplayName: "A",
      targetDisplayName: "B",
      accountLabel: "account",
      displayName: "Person",
      expiresAt: "2026-10-26T12:00:00.000Z",
    });
    const { onClearIntent } = renderPanel(id);
    fireEvent.click(
      await screen.findByRole("button", {
        name: translate("auth:accountSecurity.identityLinks.cancel"),
      }),
    );

    expect(onClearIntent).toHaveBeenCalledTimes(1);
    expect(mocks.confirm).not.toHaveBeenCalled();
  });
});

describe("identityLinkAuthorizationUrl", () => {
  it("accepts only absolute HTTPS provider URLs without credentials or fragments", () => {
    expect(
      identityLinkAuthorizationUrl(
        "https://idp.example.test/authorize?state=opaque",
      ),
    ).toBe("https://idp.example.test/authorize?state=opaque");
    for (const value of [
      "javascript:alert(1)",
      "http://idp.example.test/authorize",
      "https://user:pass@idp.example.test/authorize",
      "https://idp.example.test/authorize#fragment",
    ]) {
      expect(() => identityLinkAuthorizationUrl(value)).toThrow(
        "Invalid identity provider authorization URL",
      );
    }
  });
});
