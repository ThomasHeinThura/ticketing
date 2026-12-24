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

describe("account security factor enrollment", () => {
  beforeEach(() => {
    fixture.search = {
      enrollmentRequired: true,
      identityLinkIntent: undefined,
    };
    fixture.enable.mockReset();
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
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => factorStatus(false)),
    );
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
      expect(fixture.enable).toHaveBeenCalledWith({ issuer: "TaskDesk" }),
    );
    expect(
      await screen.findByText("auth:accountSecurity.scanTitle"),
    ).toBeInTheDocument();
  });

  it("asks the user to sign in again when enrollment has a stale session", async () => {
    fixture.enable.mockResolvedValue({
      data: null,
      error: { message: "stale_session" },
    });
    render(<SecurityPage />);
    fireEvent.click(
      await screen.findByRole("button", {
        name: "auth:accountSecurity.setupButton",
      }),
    );
    expect(
      await screen.findByText("common:error.messages.auth"),
    ).toBeInTheDocument();
  });

  it("requires the password for an account that has a credential password", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => factorStatus(true)),
    );
    render(<SecurityPage />);

    const password = await screen.findByLabelText("Password");
    const start = screen.getByRole("button", {
      name: "auth:accountSecurity.setupButton",
    });
    expect(start).toBeDisabled();

    fireEvent.change(password, { target: { value: testPassword } });
    fireEvent.click(start);

    await waitFor(() =>
      expect(fixture.enable).toHaveBeenCalledWith({
        password: testPassword,
        issuer: "TaskDesk",
      }),
    );
  });

  it("allows required bootstrap enrollment when the stored policy is off", async () => {
    fixture.search.enrollmentRequired = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => factorStatus(true, { policyMode: "off" })),
    );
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
      expect(fixture.enable).toHaveBeenCalledWith({
        password: testPassword,
        issuer: "TaskDesk",
      }),
    );
    expect(
      await screen.findByText("auth:accountSecurity.scanTitle"),
    ).toBeInTheDocument();
  });

  it("keeps enrollment disabled when policy is off and enrollment is not required", async () => {
    fixture.search.enrollmentRequired = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        factorStatus(false, { policyMode: "off", required: false }),
      ),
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
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        factorStatus(false, { enabled, hasLocalPassword: true }),
      ),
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
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => factorStatus(false, { enabled: true })),
    );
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
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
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
