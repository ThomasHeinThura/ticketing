import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ComponentType, ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Route } from "./sign-in";

/**
 * S6: the staff sign-in page follows the effective staff methods from `/api/config`. When God
 * Mode turns staff email code off on an instance with SMTP, the page must show the password
 * form (the break-glass path, R5), never a send-code form whose endpoint is unmounted. While
 * email code is on, a switch keeps the password form one click away.
 */

const mocks = vi.hoisted(() => ({
  config: {
    hasGoogleSignIn: false,
    hasGithubSignIn: false,
    hasDiscordSignIn: false,
    hasCustomOAuth: false,
    customOAuthAutoLogin: false,
    hasSmtp: true,
    disableEmailOtpSignIn: false,
    disableLoginForm: false,
    disableRegistration: true,
    disablePasswordRegistration: false,
  },
  getConnections: vi.fn().mockResolvedValue([]),
  search: {} as Record<string, string | undefined>,
}));

vi.mock("@/fetchers/identity-sign-in-connections", () => ({
  getAgentSignInConnections: mocks.getConnections,
  agentSignInStartUrl: (id: string, options?: { invitationId?: string }) =>
    options?.invitationId
      ? `/api/auth/identity/${id}/start?invitationId=${encodeURIComponent(options.invitationId)}`
      : `/api/auth/identity/${id}/start`,
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: unknown) => ({ options }),
  useNavigate: () => vi.fn(),
  useSearch: () => mocks.search,
  Link: ({ children }: { children: ReactNode }) => <a href="/">{children}</a>,
}));

vi.mock("@/hooks/queries/config/use-get-config", () => ({
  default: () => ({ data: mocks.config, isLoading: false }),
}));

vi.mock("@/lib/auth-client", () => ({
  authClient: {
    signIn: { social: vi.fn() },
  },
}));

vi.mock("@/lib/toast", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

vi.mock("@/components/page-title", () => ({ default: () => null }));

vi.mock("@/components/auth/layout", () => ({
  AuthLayout: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

vi.mock("@/components/auth/sign-in-form", () => ({
  SignInForm: () => <form aria-label="password sign-in" />,
}));

vi.mock("@/components/auth/otp-sign-in-form", () => ({
  OtpSignInForm: () => <form aria-label="email code sign-in" />,
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const SignIn = (Route as unknown as { options: { component: ComponentType } })
  .options.component;

const client = new QueryClient({
  defaultOptions: { queries: { retry: false } },
});

function renderPage() {
  return render(
    <QueryClientProvider client={client}>
      <SignIn />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  client.clear();
  mocks.getConnections.mockReset();
  mocks.getConnections.mockResolvedValue([]);
  mocks.config.disableEmailOtpSignIn = false;
  mocks.config.hasGoogleSignIn = false;
  mocks.config.hasSmtp = true;
  mocks.search = {};
  document.cookie = "better-auth.last_used_login_method=; max-age=0; path=/";
});

describe("staff sign-in page", () => {
  it("does not offer signup when registration is disabled", () => {
    renderPage();
    expect(
      screen.queryByText("auth:signIn.toggleLink"),
    ).not.toBeInTheDocument();
  });
  it("links to password recovery", () => {
    renderPage();
    expect(
      screen.getByRole("link", { name: "auth:passwordRecovery.forgot" }),
    ).toHaveAttribute("href", "/auth/forgot-password");
  });
  it("shows the email-code form while staff email code is on and SMTP is configured", () => {
    renderPage();
    expect(
      screen.getByRole("form", { name: "email code sign-in" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("form", { name: "password sign-in" }),
    ).not.toBeInTheDocument();
  });

  it("keeps staff password reachable next to email code and switches back", () => {
    renderPage();
    fireEvent.click(
      screen.getByRole("button", { name: "auth:otpSignIn.usePassword" }),
    );
    expect(
      screen.getByRole("form", { name: "password sign-in" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("form", { name: "email code sign-in" }),
    ).not.toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "auth:otpSignIn.useEmailCode" }),
    );
    expect(
      screen.getByRole("form", { name: "email code sign-in" }),
    ).toBeInTheDocument();
  });

  it("shows the password form when staff email code is off, even with SMTP configured", () => {
    mocks.config.disableEmailOtpSignIn = true;
    renderPage();
    expect(
      screen.getByRole("form", { name: "password sign-in" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("form", { name: "email code sign-in" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "auth:otpSignIn.usePassword" }),
    ).not.toBeInTheDocument();
  });

  it("offers one SSO link per enabled staff connection", async () => {
    mocks.getConnections.mockResolvedValue([
      { id: "conn-1", displayName: "Microsoft", kind: "entra" },
    ]);
    renderPage();
    const link = await screen.findByRole("link", {
      name: "auth:signIn.continueWithConnection",
    });
    expect(link).toHaveAttribute("href", "/api/auth/identity/conn-1/start");
    expect(
      screen.getByRole("form", { name: "email code sign-in" }),
    ).toBeInTheDocument();
  });

  it("hides the SSO section when no connection is enabled or the read fails", async () => {
    renderPage();
    await waitFor(() => expect(mocks.getConnections).toHaveBeenCalled());
    expect(
      screen.queryByRole("link", {
        name: "auth:signIn.continueWithConnection",
      }),
    ).not.toBeInTheDocument();
    cleanup();
    client.clear();
    mocks.getConnections.mockRejectedValue(new Error("boom"));
    renderPage();
    await waitFor(() => expect(mocks.getConnections).toHaveBeenCalledTimes(2));
    expect(
      screen.queryByRole("link", {
        name: "auth:signIn.continueWithConnection",
      }),
    ).not.toBeInTheDocument();
  });

  it("hides the SSO links when a refetch fails after an earlier success", async () => {
    mocks.getConnections.mockResolvedValue([
      { id: "conn-1", displayName: "Microsoft", kind: "entra" },
    ]);
    renderPage();
    await screen.findByRole("link", {
      name: "auth:signIn.continueWithConnection",
    });
    mocks.getConnections.mockRejectedValue(new Error("boom"));
    await act(() => client.refetchQueries({ queryKey: ["agent"] }));
    await waitFor(() =>
      expect(
        screen.queryByRole("link", {
          name: "auth:signIn.continueWithConnection",
        }),
      ).not.toBeInTheDocument(),
    );
  });

  it("shows the password form when no email provider is configured", () => {
    mocks.config.hasSmtp = false;
    renderPage();
    expect(
      screen.getByRole("form", { name: "password sign-in" }),
    ).toBeInTheDocument();
  });

  it("shows an error alert when redirected with identity_error=sign_in_failed", () => {
    mocks.search = { identity_error: "sign_in_failed" };
    renderPage();
    expect(screen.getByText("auth:signIn.oidcError")).toBeInTheDocument();
  });

  it("forwards invitationId on the SSO start link when present in search", async () => {
    mocks.search = { invitationId: "inv_123" };
    mocks.getConnections.mockResolvedValue([
      { id: "conn-1", displayName: "Microsoft", kind: "entra" },
    ]);
    renderPage();
    const link = await screen.findByRole("link", {
      name: "auth:signIn.continueWithConnection",
    });
    expect(link).toHaveAttribute(
      "href",
      "/api/auth/identity/conn-1/start?invitationId=inv_123",
    );
  });

  it("shows the last-used badge from the cookie for an enabled provider", () => {
    mocks.config.hasGoogleSignIn = true;
    document.cookie = "better-auth.last_used_login_method=google; path=/";
    renderPage();
    expect(screen.getByText("auth:signIn.lastUsed")).toBeInTheDocument();
  });
});
