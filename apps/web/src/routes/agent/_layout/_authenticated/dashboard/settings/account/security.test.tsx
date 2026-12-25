import { randomBytes } from "node:crypto";
import {
  MutationCache,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { type ComponentType, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Route } from "./security";

const testPassword =
  randomBytes(24).toString("hex") + String.fromCharCode(65, 97, 49, 33);

const fixture = vi.hoisted(() => {
  const verifyTotp = vi.fn();
  const runStepUp = vi.fn(
    async (
      _binding: unknown,
      execute: (token: string) => Promise<unknown>,
    ) => ({
      ok: true,
      value: await execute("proof-token"),
    }),
  );
  const rotation = { verifyTotpInside: false };
  const runSessionRotation = vi.fn(async (fn: () => Promise<unknown>) => {
    const before = verifyTotp.mock.calls.length;
    const result = await fn();
    rotation.verifyTotpInside = verifyTotp.mock.calls.length > before;
    return result;
  });
  return {
    search: {
      enrollmentRequired: true,
      identityLinkIntent: undefined as string | undefined,
    },
    enable: vi.fn(),
    runStepUp,
    stepUpAction: {
      availableMethods: ["sso_prompt_login"] as string[],
      busy: false,
      failure: null,
      isPending: false,
      method: "sso_prompt_login",
      resendCooldown: 0,
      secret: "",
      stepUpRequired: true,
      setMethod: vi.fn(),
      setSecret: vi.fn(),
      resendCode: vi.fn(),
      run: runStepUp,
    },
    verifyTotp,
    navigate: vi.fn(),
    history: vi.fn(),
    audited: vi.fn(),
    rotation,
    runSessionRotation,
  };
});

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: Record<string, unknown>) => ({
    ...options,
    useSearch: () => fixture.search,
  }),
  useNavigate: () => fixture.navigate,
}));
vi.mock("react-i18next", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-i18next")>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@/components/page-title", () => ({ default: () => null }));
vi.mock("@/components/settings/settings-history", () => ({
  SettingsHistory: (props: unknown) => {
    fixture.history(props);
    return null;
  },
}));
vi.mock("@/components/god-mode/step-up-fields", () => ({
  StepUpFields: ({
    action,
  }: {
    action: { availableMethods: string[]; stepUpRequired: boolean };
  }) =>
    action.stepUpRequired ? (
      <div data-testid="step-up-fields">
        {action.availableMethods.length > 0 ? "eligible" : "unavailable"}
      </div>
    ) : null,
  FailureAlert: () => null,
}));
vi.mock("@/components/settings/connected-accounts-panel", async () => {
  const { Button } = await import("@taskdesk/ui");
  return {
    ConnectedAccountsPanel: ({
      onClearIntent,
    }: {
      onClearIntent: () => void;
    }) => (
      <Button onClick={onClearIntent}>Clear connected identity intent</Button>
    ),
  };
});
vi.mock("@/fetchers/get-api-url", () => ({
  getApiUrl: (path: string) => `/api/${path}`,
}));
vi.mock("@/hooks/mutations/use-change-password", () => ({
  default: () => ({ mutateAsync: vi.fn() }),
}));
vi.mock("@/hooks/use-step-up-action", () => ({
  useStepUpAction: () => fixture.stepUpAction,
}));
vi.mock("@/lib/auth-client", () => ({
  authClient: {
    twoFactor: { enable: fixture.enable, verifyTotp: fixture.verifyTotp },
    useSession: () => ({ data: { user: { id: "u1" }, session: { id: "s1" } } }),
  },
}));
vi.mock("@/query-client", () => ({
  runSessionRotation: fixture.runSessionRotation,
}));

const Page = (Route as unknown as { component: ComponentType }).component;
function SecurityPage() {
  const [client] = useState(
    () =>
      new QueryClient({
        mutationCache: new MutationCache({
          onSuccess: (data, variables, _context, mutation) =>
            fixture.audited(
              mutation.meta?.audits?.targets(variables as never, data as never),
            ),
        }),
      }),
  );
  return (
    <QueryClientProvider client={client}>
      <Page />
    </QueryClientProvider>
  );
}

function factorStatus(
  passwordRequiredForEnrollment: boolean,
  overrides: {
    enabled?: boolean;
    required?: boolean;
    hasLocalPassword?: boolean;
    policyMode?: string;
  } = {},
) {
  return new Response(
    JSON.stringify({
      enabled: false,
      required: true,
      passwordRequiredForEnrollment,
      hasLocalPassword: false,
      policyMode: "required_staff",
      availableMethods: [],
      ...overrides,
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function stubSecurityFetch(factorResponse: () => Response) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === "/api/me/csrf-token") {
        return new Response(
          JSON.stringify({
            token: "csrf-token",
            expiresAt: new Date(Date.now() + 600_000).toISOString(),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return factorResponse();
    }),
  );
}

describe("account security factor enrollment", () => {
  beforeEach(() => {
    fixture.search = {
      enrollmentRequired: true,
      identityLinkIntent: undefined,
    };
    fixture.enable.mockReset();
    fixture.runStepUp.mockClear();
    fixture.stepUpAction.availableMethods = ["sso_prompt_login"];
    fixture.stepUpAction.stepUpRequired = true;
    fixture.verifyTotp.mockReset();
    fixture.navigate.mockReset();
    fixture.history.mockReset();
    fixture.audited.mockReset();
    fixture.runSessionRotation.mockClear();
    fixture.rotation.verifyTotpInside = false;
    fixture.enable.mockResolvedValue({
      data: {
        method: "totp",
        totpURI: "otpauth://totp/TaskDesk:test",
        backupCodes: ["one"],
      },
      error: null,
    });
    fixture.verifyTotp.mockResolvedValue({ data: {}, error: null });
    stubSecurityFetch(() => factorStatus(false));
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("lets an SSO-only account start required TOTP enrollment without a password", async () => {
    render(<SecurityPage />);

    expect(
      await screen.findByText("auth:accountSecurity.required"),
    ).toBeInTheDocument();
    expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "auth:accountSecurity.setupButton" }),
    );

    await waitFor(() =>
      expect(fixture.enable).toHaveBeenCalledWith(
        { issuer: "TaskDesk" },
        {
          headers: {
            "x-taskdesk-csrf": "csrf-token",
            "x-taskdesk-step-up-token": "proof-token",
          },
        },
      ),
    );
    expect(fixture.runStepUp).toHaveBeenCalledWith(
      { operation: "authenticator_enrollment" },
      expect.any(Function),
      { writeErrors: "rethrow" },
    );
    expect(
      await screen.findByText("auth:accountSecurity.scanTitle"),
    ).toBeInTheDocument();
  });

  it("shows when a passwordless account has no eligible enrollment proof", async () => {
    fixture.stepUpAction.availableMethods = [];
    render(<SecurityPage />);
    expect(await screen.findByTestId("step-up-fields")).toHaveTextContent(
      "unavailable",
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: "auth:accountSecurity.setupButton",
      }),
    );
    expect(
      screen.getByRole("button", { name: "auth:accountSecurity.setupButton" }),
    ).toBeDisabled();
    expect(fixture.enable).not.toHaveBeenCalled();
  });

  it("keeps first-administrator bootstrap enrollment available without a proof method", async () => {
    fixture.stepUpAction.availableMethods = [];
    fixture.stepUpAction.stepUpRequired = false;
    fixture.runStepUp.mockImplementation(async (_binding, execute) => ({
      ok: true,
      value: await execute(""),
    }));
    render(<SecurityPage />);
    fireEvent.click(
      await screen.findByRole("button", {
        name: "auth:accountSecurity.setupButton",
      }),
    );

    await waitFor(() =>
      expect(fixture.enable).toHaveBeenCalledWith(
        { issuer: "TaskDesk" },
        { headers: { "x-taskdesk-csrf": "csrf-token" } },
      ),
    );
    expect(fixture.runStepUp).toHaveBeenCalledWith(
      { operation: "authenticator_enrollment" },
      expect.any(Function),
      { writeErrors: "rethrow" },
    );
  });

  it("requires the password for an account that has a credential password", async () => {
    stubSecurityFetch(() => factorStatus(true));
    render(<SecurityPage />);

    const password = await screen.findByLabelText("Password");
    const start = screen.getByRole("button", {
      name: "auth:accountSecurity.setupButton",
    });
    expect(start).toBeDisabled();

    fireEvent.change(password, { target: { value: testPassword } });
    fireEvent.click(start);

    await waitFor(() =>
      expect(fixture.enable).toHaveBeenCalledWith(
        {
          password: testPassword,
          issuer: "TaskDesk",
        },
        { headers: { "x-taskdesk-csrf": "csrf-token" } },
      ),
    );
  });

  it("allows required bootstrap enrollment when the stored policy is off", async () => {
    fixture.search.enrollmentRequired = false;
    stubSecurityFetch(() => factorStatus(true, { policyMode: "off" }));
    render(<SecurityPage />);

    expect(
      await screen.findByText("auth:accountSecurity.required"),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("auth:accountSecurity.enrollmentDisabled"),
    ).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Password"), {
      target: { value: testPassword },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "auth:accountSecurity.setupButton" }),
    );
    await waitFor(() =>
      expect(fixture.enable).toHaveBeenCalledWith(
        {
          password: testPassword,
          issuer: "TaskDesk",
        },
        { headers: { "x-taskdesk-csrf": "csrf-token" } },
      ),
    );
    expect(
      await screen.findByText("auth:accountSecurity.scanTitle"),
    ).toBeInTheDocument();
  });

  it("keeps enrollment disabled when policy is off and enrollment is not required", async () => {
    fixture.search.enrollmentRequired = false;
    stubSecurityFetch(() =>
      factorStatus(false, { policyMode: "off", required: false }),
    );
    render(<SecurityPage />);

    expect(
      await screen.findByText("auth:accountSecurity.enrollmentDisabled"),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", {
        name: "auth:accountSecurity.setupButton",
      }),
    ).not.toBeInTheDocument();
  });

  it("waits to load connected accounts and change-password until required enrollment is verified", async () => {
    let enabled = false;
    stubSecurityFetch(() =>
      factorStatus(false, { enabled, hasLocalPassword: true }),
    );
    fixture.verifyTotp.mockImplementation(async () => {
      enabled = true;
      return { data: {}, error: null };
    });
    render(<SecurityPage />);

    expect(
      await screen.findByText("auth:accountSecurity.required"),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Clear connected identity intent" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "auth:changePassword.submit" }),
    ).not.toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "auth:accountSecurity.setupButton" }),
    );
    const code = await screen.findByLabelText("auth:accountSecurity.codeLabel");
    fireEvent.change(code, { target: { value: "123456" } });
    fireEvent.click(
      screen.getByRole("button", { name: "auth:accountSecurity.verify" }),
    );

    expect(
      await screen.findByRole("button", {
        name: "Clear connected identity intent",
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "auth:changePassword.submit" }),
    ).toBeInTheDocument();
  });

  it("mounts staff security History by target and audits only after first TOTP verification", async () => {
    render(<SecurityPage />);
    await screen.findByText("auth:accountSecurity.required");
    await waitFor(() =>
      expect(fixture.history).toHaveBeenCalledWith({
        target: { kind: "self", audience: "staff", section: "security" },
      }),
    );
    expect(fixture.audited).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole("button", { name: "auth:accountSecurity.setupButton" }),
    );
    const code = await screen.findByLabelText("auth:accountSecurity.codeLabel");
    fireEvent.change(code, { target: { value: "123456" } });
    fireEvent.click(
      screen.getByRole("button", { name: "auth:accountSecurity.verify" }),
    );
    await waitFor(() =>
      expect(fixture.audited).toHaveBeenCalledWith([
        { kind: "self", audience: "staff", section: "security" },
      ]),
    );
    expect(fixture.runSessionRotation).toHaveBeenCalledTimes(1);
    expect(fixture.rotation.verifyTotpInside).toBe(true);
  });

  it("does not claim MFA History when verification fails", async () => {
    fixture.verifyTotp.mockResolvedValueOnce({
      data: null,
      error: { code: "INVALID_CODE" },
    });
    render(<SecurityPage />);
    await screen.findByText("auth:accountSecurity.required");
    fireEvent.click(
      screen.getByRole("button", { name: "auth:accountSecurity.setupButton" }),
    );
    const code = await screen.findByLabelText("auth:accountSecurity.codeLabel");
    fireEvent.change(code, { target: { value: "123456" } });
    fireEvent.click(
      screen.getByRole("button", { name: "auth:accountSecurity.verify" }),
    );
    await screen.findByText("auth:accountSecurity.codeError");
    expect(fixture.audited).not.toHaveBeenCalled();
  });

  it("clears the callback intent while preserving the TOTP enrollment query", async () => {
    fixture.search = {
      enrollmentRequired: true,
      identityLinkIntent: "i".repeat(43),
    };
    stubSecurityFetch(() => factorStatus(false, { enabled: true }));
    render(<SecurityPage />);

    fireEvent.click(
      await screen.findByRole("button", {
        name: "Clear connected identity intent",
      }),
    );

    expect(fixture.navigate).toHaveBeenCalledWith({
      to: "/dashboard/settings/account/security",
      search: { enrollmentRequired: true },
      replace: true,
    });
  });
});

describe("account security password visibility", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });
  it.each([true, false])(
    "shows the card only when local password is %s",
    async (hasLocalPassword) => {
      stubSecurityFetch(
        () =>
          new Response(
            JSON.stringify({
              enabled: true,
              required: false,
              passwordRequiredForEnrollment: false,
              hasLocalPassword,
              policyMode: "optional",
            }),
            { status: 200 },
          ),
      );
      render(<SecurityPage />);
      await screen.findByText("auth:accountSecurity.enabled");
      expect(
        Boolean(
          screen.queryByRole("button", { name: "auth:changePassword.submit" }),
        ),
      ).toBe(hasLocalPassword);
    },
  );
});
