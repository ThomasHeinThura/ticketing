import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ComponentType } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Route } from "./sign-in";

const mocks = vi.hoisted(() => ({
  search: {
    stage: "email",
    factor: "totp",
    invitationId: undefined,
  } as {
    stage: string;
    factor: "totp" | "backup";
    invitationId: string | undefined;
    redirect?: string;
  },
  navigate: vi.fn(),
  signIn: vi.fn(),
  emailOtpSend: vi.fn(),
  emailOtpSignIn: vi.fn(),
  magicLink: vi.fn(),
  authMethods: vi.fn(),
  getSession: vi.fn(),
  verifyTotp: vi.fn(),
  verifyBackupCode: vi.fn(),
  fetch: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: Record<string, unknown>) => ({
    ...options,
    fullPath: "/sign-in",
    useSearch: () => mocks.search,
  }),
  useNavigate: () => mocks.navigate,
}));

vi.mock("@/lib/portal-auth-client", () => ({
  getPortalAuthBaseURL: () => "http://localhost:1337",
  portalAuthClient: {
    signIn: {
      email: mocks.signIn,
    },
    getSession: mocks.getSession,
  },
}));

vi.mock("@/lib/portal-auth-providers", () => ({
  portalProviderAuthClient: {
    signIn: {
      emailOtp: mocks.emailOtpSignIn,
      magicLink: mocks.magicLink,
    },
    emailOtp: { sendVerificationOtp: mocks.emailOtpSend },
    twoFactor: {
      verifyTotp: mocks.verifyTotp,
      verifyBackupCode: mocks.verifyBackupCode,
    },
  },
}));

vi.mock("@/fetchers/customer-invitation", () => ({
  getPortalAuthMethods: () => mocks.authMethods(),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const PortalSignIn = (Route as unknown as { component: ComponentType })
  .component;

function renderSignIn(client = new QueryClient()) {
  return render(
    <QueryClientProvider client={client}>
      <PortalSignIn />
    </QueryClientProvider>,
  );
}

describe("portal sign-in", () => {
  const originalElementFromPoint = Object.getOwnPropertyDescriptor(
    document,
    "elementFromPoint",
  );

  beforeEach(() => {
    window.history.replaceState({}, "", "/sign-in");
    mocks.search = {
      stage: "email",
      factor: "totp",
      invitationId: undefined,
      redirect: undefined,
    };
    mocks.navigate.mockReset();
    mocks.signIn.mockReset();
    mocks.emailOtpSend.mockReset();
    mocks.emailOtpSignIn.mockReset();
    mocks.magicLink.mockReset();
    mocks.authMethods.mockResolvedValue({
      password: true,
      magicLink: false,
      emailOtp: false,
    });
    mocks.getSession.mockReset();
    mocks.verifyTotp.mockReset();
    mocks.verifyBackupCode.mockReset();
    window.sessionStorage.clear();
    mocks.fetch.mockReset().mockResolvedValue({
      ok: true,
      json: async () => ({ next: "local" }),
    });
    vi.stubGlobal(
      "fetch",
      vi.fn((...args: Parameters<typeof fetch>) => mocks.fetch(...args)),
    );
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    document.elementFromPoint = vi.fn(() => null);
  });

  afterEach(async () => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    cleanup();
    if (originalElementFromPoint) {
      Object.defineProperty(
        document,
        "elementFromPoint",
        originalElementFromPoint,
      );
    } else {
      delete (document as { elementFromPoint?: unknown }).elementFromPoint;
    }
    vi.unstubAllGlobals();
  });

  it("offers password recovery only on the password stage, after the field in tab order", async () => {
    const view = renderSignIn();
    expect(
      screen.queryByRole("link", { name: "auth:passwordRecovery.forgot" }),
    ).toBeNull();
    view.unmount();

    window.sessionStorage.setItem(
      "taskdesk:portal-sign-in-email",
      "customer@example.test",
    );
    mocks.search = { ...mocks.search, stage: "password" };
    renderSignIn();
    const link = await screen.findByRole("link", {
      name: "auth:passwordRecovery.forgot",
    });
    expect(link).toHaveAttribute("href", "/forgot-password");
    const password = screen.getByLabelText("auth:forms.password");
    expect(
      password.compareDocumentPosition(link) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("puts email code and magic link under an or divider", async () => {
    mocks.authMethods.mockResolvedValue({
      password: true,
      magicLink: true,
      emailOtp: true,
    });
    renderSignIn();
    expect(await screen.findByText("auth:forms.or")).toBeInTheDocument();
  });

  it("shows no divider when only the password is enabled", async () => {
    renderSignIn();
    await waitFor(() => expect(mocks.authMethods).toHaveBeenCalled());
    expect(screen.queryByText("auth:forms.or")).toBeNull();
  });

  it("exposes one page heading on the standalone portal sign-in screen", () => {
    renderSignIn();
    expect(
      screen.getByRole("heading", { level: 1, name: "auth:signIn.title" }),
    ).toBeInTheDocument();
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
  });

  it("CP-18: keeps the email-first step local and moves the open stage into the URL", async () => {
    renderSignIn();
    fireEvent.change(screen.getByLabelText("auth:forms.email"), {
      target: { value: "customer@example.test" },
    });
    fireEvent.submit(
      screen
        .getByRole("button", { name: "auth:signInForm.signIn" })
        .closest("form") as HTMLFormElement,
    );

    expect(mocks.signIn).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledWith(
      "/api/portal/sign-in/home-realm",
      expect.objectContaining({
        method: "POST",
        credentials: "include",
        body: JSON.stringify({ email: "customer@example.test" }),
      }),
    );
    await waitFor(() => {
      expect(
        window.sessionStorage.getItem("taskdesk:portal-sign-in-email"),
      ).toBe("customer@example.test");
      expect(mocks.navigate).toHaveBeenCalledWith({
        to: "/sign-in",
        search: { stage: "password", factor: "totp" },
        replace: true,
      });
    });
    expect(window.location.search).toBe("");
  });

  it("keeps the requested page through the email to password step and returns to it", async () => {
    mocks.search = {
      stage: "email",
      factor: "totp",
      invitationId: undefined,
      redirect: "/requests/HELP-6?tab=activity",
    };
    const view = renderSignIn();
    fireEvent.change(screen.getByLabelText("auth:forms.email"), {
      target: { value: "customer@example.test" },
    });
    fireEvent.submit(
      screen
        .getByRole("button", { name: "auth:signInForm.signIn" })
        .closest("form") as HTMLFormElement,
    );
    await waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledWith({
        to: "/sign-in",
        search: {
          stage: "password",
          factor: "totp",
          redirect: "/requests/HELP-6?tab=activity",
        },
        replace: true,
      }),
    );
    view.unmount();

    mocks.search = { ...mocks.search, stage: "password" };
    mocks.signIn.mockResolvedValue({ data: { token: "opaque" } });
    mocks.getSession.mockResolvedValue({
      data: { session: { id: "session" } },
    });
    renderSignIn();
    fireEvent.change(await screen.findByLabelText("auth:forms.password"), {
      target: { value: "valid-password" },
    });
    fireEvent.submit(
      screen
        .getByLabelText("auth:forms.password")
        .closest("form") as HTMLFormElement,
    );
    await waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledWith({
        href: "/requests/HELP-6?tab=activity",
      }),
    );
    expect(mocks.navigate).not.toHaveBeenCalledWith({ href: "/" });
  });

  it("returns to the Dashboard when the router hands over an unsafe redirect", async () => {
    // The portal root keeps the raw query, so the page re-checks the value it is given.
    for (const unsafe of ["https://evil.example/", "/agent/inbox"]) {
      mocks.navigate.mockClear();
      mocks.search = {
        stage: "password",
        factor: "totp",
        invitationId: undefined,
        redirect: unsafe,
      };
      window.sessionStorage.setItem(
        "taskdesk:portal-sign-in-email",
        "customer@example.test",
      );
      mocks.signIn.mockResolvedValue({ data: { token: "opaque" } });
      mocks.getSession.mockResolvedValue({
        data: { session: { id: "session" } },
      });
      const view = renderSignIn();
      fireEvent.change(await screen.findByLabelText("auth:forms.password"), {
        target: { value: "valid-password" },
      });
      fireEvent.submit(
        screen
          .getByLabelText("auth:forms.password")
          .closest("form") as HTMLFormElement,
      );
      await waitFor(() =>
        expect(mocks.navigate).toHaveBeenCalledWith({ href: "/" }),
      );
      expect(mocks.navigate).not.toHaveBeenCalledWith({ href: unsafe });
      view.unmount();
    }
  });

  it("sends a magic link back to the requested page, else to the Dashboard", async () => {
    mocks.authMethods.mockResolvedValue({
      password: false,
      magicLink: true,
      emailOtp: false,
    });
    mocks.magicLink.mockResolvedValue({ data: { status: true } });
    mocks.search = {
      stage: "email",
      factor: "totp",
      invitationId: undefined,
      redirect: "/kb?q=vpn",
    };
    const view = renderSignIn();
    fireEvent.change(screen.getByLabelText("auth:forms.email"), {
      target: { value: "customer@example.test" },
    });
    fireEvent.click(
      await screen.findByRole("button", {
        name: "auth:signInForm.sendMagicLink",
      }),
    );
    await waitFor(() =>
      expect(mocks.magicLink).toHaveBeenCalledWith(
        expect.objectContaining({ callbackURL: "/kb?q=vpn" }),
      ),
    );
    view.unmount();
    mocks.magicLink.mockClear();
    mocks.search = { ...mocks.search, redirect: undefined };
    renderSignIn();
    fireEvent.change(screen.getByLabelText("auth:forms.email"), {
      target: { value: "customer@example.test" },
    });
    fireEvent.click(
      await screen.findByRole("button", {
        name: "auth:signInForm.sendMagicLink",
      }),
    );
    await waitFor(() =>
      expect(mocks.magicLink).toHaveBeenCalledWith(
        expect.objectContaining({ callbackURL: "/" }),
      ),
    );
  });

  it("sends only the public invitation id through home-realm discovery", async () => {
    mocks.search = {
      stage: "email",
      factor: "totp",
      invitationId: "invite-1",
    };
    renderSignIn();
    fireEvent.change(screen.getByLabelText("auth:forms.email"), {
      target: { value: "customer@example.test" },
    });
    fireEvent.submit(
      screen
        .getByRole("button", { name: "auth:signInForm.signIn" })
        .closest("form") as HTMLFormElement,
    );

    await waitFor(() =>
      expect(fetch).toHaveBeenCalledWith(
        "/api/portal/sign-in/home-realm",
        expect.objectContaining({
          body: JSON.stringify({
            email: "customer@example.test",
            invitationId: "invite-1",
          }),
        }),
      ),
    );
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: "/sign-in",
      search: {
        stage: "password",
        factor: "totp",
        invitationId: "invite-1",
      },
      replace: true,
    });
  });

  it("CP-29: shows the same localized failure after a failed SSO return", () => {
    window.history.replaceState(
      {},
      "",
      "/sign-in?identity_error=sign_in_failed",
    );
    renderSignIn();

    expect(screen.getByText("auth:signInForm.failedSignIn")).toBeTruthy();
    expect(screen.getByLabelText("auth:forms.email")).toBeTruthy();
  });

  it("uses one generic failure for password denial", async () => {
    window.sessionStorage.setItem(
      "taskdesk:portal-sign-in-email",
      "customer@example.test",
    );
    mocks.search = {
      stage: "password",
      factor: "totp",
      invitationId: undefined,
    };
    mocks.signIn.mockResolvedValue({ error: { message: "provider disabled" } });
    renderSignIn();
    fireEvent.change(await screen.findByLabelText("auth:forms.password"), {
      target: { value: "wrong-password" },
    });
    fireEvent.submit(
      screen
        .getByLabelText("auth:forms.password")
        .closest("form") as HTMLFormElement,
    );

    expect(
      await screen.findByText("auth:signInForm.failedSignIn"),
    ).toBeTruthy();
    expect(screen.queryByText("provider disabled")).toBeNull();
  });

  it.each([
    ["USE_AGENT_SIGN_IN", "auth:wrongPortal.useAgentSignIn"],
    [
      "CUSTOMER_PORTAL_UNAVAILABLE",
      "auth:wrongPortal.customerPortalUnavailable",
    ],
  ])(
    "explains a %s password refusal and does not sign in",
    async (code, message) => {
      window.sessionStorage.setItem(
        "taskdesk:portal-sign-in-email",
        "staff@example.test",
      );
      mocks.search = {
        stage: "password",
        factor: "totp",
        invitationId: undefined,
      };
      mocks.signIn.mockResolvedValue({ error: { status: 403, code } });
      renderSignIn();
      fireEvent.change(await screen.findByLabelText("auth:forms.password"), {
        target: { value: "valid-password" },
      });
      fireEvent.submit(
        screen
          .getByLabelText("auth:forms.password")
          .closest("form") as HTMLFormElement,
      );

      expect(await screen.findByText(message)).toBeVisible();
      expect(screen.queryByText("auth:signInForm.failedSignIn")).toBeNull();
      expect(mocks.getSession).not.toHaveBeenCalled();
      expect(mocks.navigate).not.toHaveBeenCalledWith({ href: "/" });
    },
  );

  it("renders the translated guidance from the real password fetch response", async () => {
    window.sessionStorage.setItem(
      "taskdesk:portal-sign-in-email",
      "staff@example.test",
    );
    mocks.search = {
      stage: "password",
      factor: "totp",
      invitationId: undefined,
    };
    const { portalAuthClient } = await vi.importActual<
      typeof import("@/lib/portal-auth-client")
    >("@/lib/portal-auth-client");
    mocks.signIn.mockImplementation(portalAuthClient.signIn.email);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            code: "USE_AGENT_SIGN_IN",
            message: "server text",
          }),
          { status: 403 },
        ),
      ),
    );
    renderSignIn();
    fireEvent.change(await screen.findByLabelText("auth:forms.password"), {
      target: { value: "valid-password" },
    });
    fireEvent.submit(
      screen
        .getByLabelText("auth:forms.password")
        .closest("form") as HTMLFormElement,
    );
    expect(
      await screen.findByText("auth:wrongPortal.useAgentSignIn"),
    ).toBeVisible();
    expect(screen.queryByText("server text")).toBeNull();
    expect(fetch).toHaveBeenCalledWith(
      expect.stringContaining("/api/auth/sign-in/email"),
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("explains a refusal after the second factor", async () => {
    window.sessionStorage.setItem(
      "taskdesk:portal-sign-in-email",
      "staff@example.test",
    );
    mocks.search = {
      stage: "factor",
      factor: "totp",
      invitationId: undefined,
    };
    mocks.verifyTotp.mockResolvedValue({
      error: { status: 403, code: "USE_AGENT_SIGN_IN" },
    });
    renderSignIn();
    fireEvent.change(
      await screen.findByLabelText("auth:twoFactor.authenticatorCode"),
      { target: { value: "123456" } },
    );
    fireEvent.submit(
      screen
        .getByLabelText("auth:twoFactor.authenticatorCode")
        .closest("form") as HTMLFormElement,
    );

    expect(
      await screen.findByText("auth:wrongPortal.useAgentSignIn"),
    ).toBeVisible();
    expect(screen.queryByText("auth:twoFactor.error")).toBeNull();
    expect(mocks.getSession).not.toHaveBeenCalled();
  });

  it("explains a refusal after an email code", async () => {
    window.sessionStorage.setItem(
      "taskdesk:portal-sign-in-email",
      "customer@example.test",
    );
    mocks.authMethods.mockResolvedValue({
      password: false,
      magicLink: false,
      emailOtp: true,
    });
    mocks.search = {
      stage: "otp",
      factor: "totp",
      invitationId: undefined,
    };
    mocks.emailOtpSignIn.mockResolvedValue({
      error: { status: 403, code: "CUSTOMER_PORTAL_UNAVAILABLE" },
    });
    renderSignIn();
    fireEvent.change(
      await screen.findByLabelText("auth:forms.verificationCode"),
      { target: { value: "123456" } },
    );
    fireEvent.submit(
      screen
        .getByLabelText("auth:forms.verificationCode")
        .closest("form") as HTMLFormElement,
    );

    expect(
      await screen.findByText("auth:wrongPortal.customerPortalUnavailable"),
    ).toBeVisible();
    expect(mocks.getSession).not.toHaveBeenCalled();
  });

  it("restores the password stage after reload without putting the email in the URL", async () => {
    window.sessionStorage.setItem(
      "taskdesk:portal-sign-in-email",
      "customer@example.test",
    );
    mocks.search = {
      stage: "password",
      factor: "totp",
      invitationId: undefined,
    };
    renderSignIn();

    // The confirmed address is a wrapping chip (never a clipped input) with a Change action.
    const confirmed = await screen.findByLabelText("auth:forms.email");
    expect(confirmed.tagName).toBe("OUTPUT");
    expect(confirmed).toHaveTextContent("customer@example.test");
    expect(confirmed.className).toContain("break-all");
    expect(window.location.search).toBe("");
  });

  it("moves focus to the password field when the stage changes, and back on Change email", async () => {
    renderSignIn();
    fireEvent.change(screen.getByLabelText("auth:forms.email"), {
      target: { value: "customer@example.test" },
    });
    fireEvent.submit(
      screen
        .getByRole("button", { name: "auth:signInForm.signIn" })
        .closest("form") as HTMLFormElement,
    );
    await waitFor(() =>
      expect(document.activeElement).toBe(
        document.getElementById("portal-password"),
      ),
    );

    fireEvent.click(
      screen.getByRole("button", { name: "auth:verifyOtp.changeEmail" }),
    );
    expect(document.activeElement).toBe(
      document.getElementById("portal-email"),
    );
  });

  it("sends an admitted password session to the Dashboard when no page was requested", async () => {
    window.sessionStorage.setItem(
      "taskdesk:portal-sign-in-email",
      "customer@example.test",
    );
    mocks.search = {
      stage: "password",
      factor: "totp",
      invitationId: undefined,
    };
    mocks.signIn.mockResolvedValue({ data: { token: "opaque" } });
    mocks.getSession.mockResolvedValue({
      data: { session: { id: "session" } },
    });
    renderSignIn();
    fireEvent.change(await screen.findByLabelText("auth:forms.password"), {
      target: { value: "valid-password" },
    });
    fireEvent.submit(
      screen
        .getByLabelText("auth:forms.password")
        .closest("form") as HTMLFormElement,
    );

    await waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledWith({ href: "/" }),
    );
    expect(
      window.sessionStorage.getItem("taskdesk:portal-sign-in-email"),
    ).toBeNull();
  });

  it("keeps the stored email until the post-sign-in navigation finishes (no sign-in loop)", async () => {
    // The portal root remounts this page as soon as the location changes, before the
    // navigation commits. The remount reads the email from storage; clearing it early makes
    // it reset to the email stage and cancel the navigation.
    window.sessionStorage.setItem(
      "taskdesk:portal-sign-in-email",
      "customer@example.test",
    );
    mocks.search = {
      stage: "password",
      factor: "totp",
      invitationId: undefined,
    };
    mocks.signIn.mockResolvedValue({ data: { token: "opaque" } });
    mocks.getSession.mockResolvedValue({
      data: { session: { id: "session" } },
    });
    let finishNavigation: () => void = () => undefined;
    mocks.navigate.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finishNavigation = resolve;
        }),
    );
    renderSignIn();
    fireEvent.change(await screen.findByLabelText("auth:forms.password"), {
      target: { value: "valid-password" },
    });
    fireEvent.submit(
      screen
        .getByLabelText("auth:forms.password")
        .closest("form") as HTMLFormElement,
    );

    await waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledWith({ href: "/" }),
    );
    expect(window.sessionStorage.getItem("taskdesk:portal-sign-in-email")).toBe(
      "customer@example.test",
    );
    finishNavigation();
    await waitFor(() =>
      expect(
        window.sessionStorage.getItem("taskdesk:portal-sign-in-email"),
      ).toBeNull(),
    );
  });

  it("returns an invited password session to its invitation without exposing a credential", async () => {
    window.sessionStorage.setItem(
      "taskdesk:portal-sign-in-email",
      "customer@example.test",
    );
    mocks.search = {
      stage: "password",
      factor: "totp",
      invitationId: "invite-1",
    };
    mocks.signIn.mockResolvedValue({ data: { token: "opaque" } });
    mocks.getSession.mockResolvedValue({
      data: { session: { id: "session" } },
    });
    renderSignIn();
    fireEvent.change(await screen.findByLabelText("auth:forms.password"), {
      target: { value: "valid-password" },
    });
    fireEvent.submit(
      screen
        .getByLabelText("auth:forms.password")
        .closest("form") as HTMLFormElement,
    );

    await waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledWith({
        to: "/invite/$id",
        params: { id: "invite-1" },
      }),
    );
  });

  it("offers email code and magic link only while the portal reports them enabled", async () => {
    mocks.authMethods.mockResolvedValue({
      password: true,
      magicLink: true,
      emailOtp: true,
    });
    const view = renderSignIn();
    expect(
      await screen.findByRole("button", {
        name: "auth:signInForm.sendEmailCode",
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "auth:signInForm.sendMagicLink" }),
    ).toBeInTheDocument();
    view.unmount();

    // An administrator switched both off: the next read hides them.
    mocks.authMethods.mockResolvedValue({
      password: true,
      magicLink: false,
      emailOtp: false,
    });
    const nextClient = new QueryClient();
    renderSignIn(nextClient);
    await waitFor(() =>
      expect(nextClient.getQueryData(["portal", "auth-methods"])).toEqual({
        password: true,
        magicLink: false,
        emailOtp: false,
      }),
    );
    expect(
      await screen.findByRole("button", { name: "auth:signInForm.signIn" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "auth:signInForm.sendEmailCode" }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: "auth:signInForm.sendMagicLink" }),
    ).toBeNull();
  });

  it("supports enabled customer email OTP and returns to the invite after verification", async () => {
    mocks.authMethods.mockResolvedValue({
      password: false,
      magicLink: false,
      emailOtp: true,
    });
    mocks.search = {
      stage: "email",
      factor: "totp",
      invitationId: "invite-1",
    };
    mocks.emailOtpSend.mockResolvedValue({ error: null });
    mocks.emailOtpSignIn.mockResolvedValue({ data: { token: "opaque" } });
    mocks.getSession.mockResolvedValue({
      data: { session: { id: "session" } },
    });
    renderSignIn();
    fireEvent.change(screen.getByLabelText("auth:forms.email"), {
      target: { value: "customer@example.test" },
    });
    fireEvent.click(
      await screen.findByRole("button", {
        name: "auth:signInForm.sendEmailCode",
      }),
    );
    await waitFor(() =>
      expect(mocks.emailOtpSend).toHaveBeenCalledWith({
        email: "customer@example.test",
        type: "sign-in",
        fetchOptions: expect.objectContaining({
          headers: { "x-taskdesk-invitation-id": "invite-1" },
          onResponse: expect.any(Function),
        }),
      }),
    );
    expect(
      screen.getByRole("button", { name: /auth:verifyOtp.resend/ }),
    ).toBeDisabled();
    fireEvent.change(screen.getByLabelText("auth:forms.verificationCode"), {
      target: { value: "123456" },
    });
    await waitFor(() =>
      expect(mocks.emailOtpSignIn).toHaveBeenCalledWith({
        email: "customer@example.test",
        otp: "123456",
        fetchOptions: {
          headers: { "x-taskdesk-invitation-id": "invite-1" },
        },
      }),
    );
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: "/invite/$id",
      params: { id: "invite-1" },
    });
  });

  it("sends an enabled magic link with a fixed invitation callback path", async () => {
    mocks.authMethods.mockResolvedValue({
      password: false,
      magicLink: true,
      emailOtp: false,
    });
    mocks.search = {
      stage: "email",
      factor: "totp",
      invitationId: "invite-1",
    };
    mocks.magicLink.mockResolvedValue({ data: { status: true } });
    renderSignIn();
    fireEvent.change(screen.getByLabelText("auth:forms.email"), {
      target: { value: "customer@example.test" },
    });
    fireEvent.click(
      await screen.findByRole("button", {
        name: "auth:signInForm.sendMagicLink",
      }),
    );

    await waitFor(() =>
      expect(mocks.magicLink).toHaveBeenCalledWith({
        email: "customer@example.test",
        callbackURL: "/invite/invite-1",
        fetchOptions: {
          headers: { "x-taskdesk-invitation-id": "invite-1" },
        },
      }),
    );
  });

  it("opens the factor stage only when the existing password endpoint requests it", async () => {
    window.sessionStorage.setItem(
      "taskdesk:portal-sign-in-email",
      "customer@example.test",
    );
    mocks.search = {
      stage: "password",
      factor: "totp",
      invitationId: undefined,
    };
    mocks.signIn.mockResolvedValue({ data: { twoFactorRedirect: true } });
    renderSignIn();
    fireEvent.change(await screen.findByLabelText("auth:forms.password"), {
      target: { value: "correct-password" },
    });
    fireEvent.submit(
      screen
        .getByLabelText("auth:forms.password")
        .closest("form") as HTMLFormElement,
    );

    expect(
      await screen.findByLabelText("auth:twoFactor.authenticatorCode"),
    ).toBeTruthy();
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: "/sign-in",
      search: { stage: "factor", factor: "totp" },
      replace: true,
    });
    expect(mocks.verifyTotp).not.toHaveBeenCalled();
  });

  it("keeps a successful response without an admitted portal session generic", async () => {
    window.sessionStorage.setItem(
      "taskdesk:portal-sign-in-email",
      "customer@example.test",
    );
    mocks.search = {
      stage: "password",
      factor: "totp",
      invitationId: undefined,
    };
    mocks.signIn.mockResolvedValue({ data: { token: "opaque" } });
    mocks.getSession.mockResolvedValue({ data: null });
    renderSignIn();
    fireEvent.change(await screen.findByLabelText("auth:forms.password"), {
      target: { value: "some-password" },
    });
    fireEvent.submit(
      screen
        .getByLabelText("auth:forms.password")
        .closest("form") as HTMLFormElement,
    );

    expect(
      await screen.findByText("auth:signInForm.failedSignIn"),
    ).toBeTruthy();
    expect(mocks.navigate).not.toHaveBeenCalledWith({ href: "/" });
  });

  it("completes a TOTP challenge to the Dashboard using the existing portal client", async () => {
    window.sessionStorage.setItem(
      "taskdesk:portal-sign-in-email",
      "customer@example.test",
    );
    mocks.search = { stage: "factor", factor: "totp", invitationId: undefined };
    mocks.verifyTotp.mockResolvedValue({ data: { success: true } });
    mocks.getSession.mockResolvedValue({
      data: { session: { id: "session" } },
    });
    renderSignIn();
    fireEvent.change(
      screen.getByLabelText("auth:twoFactor.authenticatorCode"),
      {
        target: { value: "123456" },
      },
    );
    fireEvent.submit(
      screen
        .getByLabelText("auth:twoFactor.authenticatorCode")
        .closest("form") as HTMLFormElement,
    );

    await waitFor(() =>
      expect(mocks.verifyTotp).toHaveBeenCalledWith({ code: "123456" }),
    );
    expect(mocks.getSession).toHaveBeenCalledTimes(1);
    expect(await screen.findByText("auth:twoFactor.title")).toBeTruthy();
    expect(mocks.navigate).toHaveBeenCalledWith({ href: "/" });
  });

  it("completes a backup-code challenge through the existing portal verifier", async () => {
    window.sessionStorage.setItem(
      "taskdesk:portal-sign-in-email",
      "customer@example.test",
    );
    mocks.search = {
      stage: "factor",
      factor: "backup",
      invitationId: undefined,
    };
    mocks.verifyBackupCode.mockResolvedValue({ data: { success: true } });
    mocks.getSession.mockResolvedValue({
      data: { session: { id: "session" } },
    });
    renderSignIn();
    fireEvent.change(screen.getByLabelText("auth:twoFactor.backupCode"), {
      target: { value: "backup-code" },
    });
    fireEvent.submit(
      screen
        .getByLabelText("auth:twoFactor.backupCode")
        .closest("form") as HTMLFormElement,
    );

    await waitFor(() =>
      expect(mocks.verifyBackupCode).toHaveBeenCalledWith({
        code: "backup-code",
      }),
    );
    expect(mocks.getSession).toHaveBeenCalledTimes(1);
    expect(await screen.findByText("auth:twoFactor.title")).toBeTruthy();
    expect(mocks.navigate).toHaveBeenCalledWith({ href: "/" });
  });
  it.each(["password", "totp", "backup"] as const)(
    "clears customer A's queries and pending results before customer B enters via %s",
    async (method) => {
      const client = new QueryClient();
      client.setQueryData(["portal", "customer-a", "submissions"], {
        privateTitle: "A private request",
      });
      client.setQueryData(["portal", "submission", "SUB-7"], {
        privateTitle: "Old unscoped cache",
      });
      window.sessionStorage.setItem(
        "taskdesk:portal-sign-in-email",
        "customer-b@example.test",
      );
      mocks.search = {
        stage: method === "password" ? "password" : "factor",
        factor: method === "backup" ? "backup" : "totp",
        invitationId: undefined,
      };
      mocks.signIn.mockResolvedValue({ data: { token: "customer-b-token" } });
      mocks.verifyTotp.mockResolvedValue({ data: { success: true } });
      mocks.verifyBackupCode.mockResolvedValue({ data: { success: true } });
      mocks.getSession.mockResolvedValue({
        data: {
          session: { id: "customer-b-session" },
          user: { id: "customer-b" },
        },
      });
      mocks.navigate.mockImplementation(async ({ href }) => {
        if (href === "/") expect(client.getQueryCache().getAll()).toEqual([]);
      });
      renderSignIn(client);
      const field = await screen.findByLabelText(
        method === "password"
          ? "auth:forms.password"
          : method === "backup"
            ? "auth:twoFactor.backupCode"
            : "auth:twoFactor.authenticatorCode",
      );
      fireEvent.change(field, {
        target: { value: method === "password" ? "valid-password" : "123456" },
      });
      fireEvent.submit(field.closest("form") as HTMLFormElement);
      await waitFor(() =>
        expect(mocks.navigate).toHaveBeenCalledWith({ href: "/" }),
      );
      expect(
        client.getQueryCache().findAll({ queryKey: ["portal", "customer-a"] }),
      ).toEqual([]);
      expect(
        client.getQueryCache().findAll({ queryKey: ["portal", "submission"] }),
      ).toEqual([]);
    },
  );

  it("separates resend progress from verify, restores OTP focus, and announces localized resend success", async () => {
    window.sessionStorage.setItem(
      "taskdesk:portal-sign-in-email",
      "customer@example.test",
    );
    mocks.authMethods.mockResolvedValue({
      password: false,
      magicLink: false,
      emailOtp: true,
    });
    mocks.search = {
      stage: "otp",
      factor: "totp",
      invitationId: undefined,
    };
    let resolveResend!: (value: { error: null }) => void;
    mocks.emailOtpSend.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveResend = resolve;
        }),
    );

    renderSignIn();
    const resendButton = await screen.findByRole("button", {
      name: "auth:verifyOtp.resend",
    });
    const verifyButton = screen.getByRole("button", {
      name: "auth:twoFactor.verify",
    });

    resendButton.focus();
    expect(document.activeElement).toBe(resendButton);

    fireEvent.click(resendButton);
    expect(resendButton).toHaveAttribute("aria-busy", "true");
    expect(resendButton).toBeDisabled();
    expect(verifyButton).toHaveTextContent("auth:twoFactor.verify");
    expect(verifyButton).not.toHaveTextContent("auth:twoFactor.verifying");
    expect(verifyButton).toBeDisabled();

    fireEvent.click(resendButton);
    await waitFor(() => expect(mocks.emailOtpSend).toHaveBeenCalledTimes(1));

    await act(async () => {
      resolveResend({ error: null });
    });

    const announcement = await screen.findByRole("status");
    expect(announcement).toHaveTextContent(
      "auth:verifyOtp.toast.resendSuccess",
    );
    expect(resendButton).toBeDisabled();
    expect(resendButton).toHaveTextContent("(30s)");
    expect(document.activeElement).toBe(
      document.getElementById("portal-email-otp"),
    );
  });

  it("guards duplicate email OTP verification when onComplete and form submit overlap", async () => {
    window.sessionStorage.setItem(
      "taskdesk:portal-sign-in-email",
      "customer@example.test",
    );
    mocks.authMethods.mockResolvedValue({
      password: false,
      magicLink: false,
      emailOtp: true,
    });
    mocks.search = {
      stage: "otp",
      factor: "totp",
      invitationId: undefined,
    };
    let resolveVerify!: (value: { data: { token: string } }) => void;
    mocks.emailOtpSignIn.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveVerify = resolve;
        }),
    );
    mocks.getSession.mockResolvedValue({
      data: { session: { id: "session" } },
    });

    renderSignIn();
    const otpInput = await screen.findByLabelText(
      "auth:forms.verificationCode",
    );
    const form = otpInput.closest("form") as HTMLFormElement;
    const verifyButton = screen.getByRole("button", {
      name: "auth:twoFactor.verify",
    });

    fireEvent.change(otpInput, { target: { value: "123456" } });
    fireEvent.submit(form);
    fireEvent.click(verifyButton);

    expect(verifyButton).toHaveTextContent("auth:twoFactor.verifying");
    expect(verifyButton).toBeDisabled();
    await waitFor(() => expect(mocks.emailOtpSignIn).toHaveBeenCalledTimes(1));

    await act(async () => {
      resolveVerify({ data: { token: "opaque" } });
    });

    await waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledWith({ href: "/" }),
    );
    expect(mocks.emailOtpSignIn).toHaveBeenCalledTimes(1);
  });

  it("scopes ordinary 30s Send email code cooldown to normalized email and restores countdown on return", async () => {
    mocks.authMethods.mockResolvedValue({
      password: false,
      magicLink: false,
      emailOtp: true,
    });
    mocks.emailOtpSend.mockResolvedValue({ error: null });

    renderSignIn();
    const emailInput = screen.getByLabelText("auth:forms.email");
    const sendButton = await screen.findByRole("button", {
      name: "auth:signInForm.sendEmailCode",
    });

    fireEvent.change(emailInput, { target: { value: "Alice@Example.test" } });
    fireEvent.click(sendButton);

    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /auth:verifyOtp\.resend/ }),
      ).toBeDisabled(),
    );

    fireEvent.click(
      screen.getByRole("button", { name: "auth:verifyOtp.changeEmail" }),
    );

    const sameEmailSendButton = await screen.findByRole("button", {
      name: /auth:signInForm\.sendEmailCode/,
    });
    expect(sameEmailSendButton).toBeDisabled();
    expect(sameEmailSendButton).toHaveTextContent("(30s)");

    // Normalized casing/whitespace keeps the same cooldown.
    fireEvent.change(screen.getByLabelText("auth:forms.email"), {
      target: { value: "  alice@example.test " },
    });
    expect(sameEmailSendButton).toBeDisabled();
    expect(sameEmailSendButton).toHaveTextContent("(30s)");

    // Correcting the email clears the ordinary cooldown and sends immediately.
    fireEvent.change(screen.getByLabelText("auth:forms.email"), {
      target: { value: "bob@example.test" },
    });
    expect(sameEmailSendButton).toBeEnabled();
    expect(sameEmailSendButton).toHaveTextContent(
      "auth:signInForm.sendEmailCode",
    );

    fireEvent.click(sameEmailSendButton);
    await waitFor(() => expect(mocks.emailOtpSend).toHaveBeenCalledTimes(2));
    expect(mocks.emailOtpSend).toHaveBeenLastCalledWith(
      expect.objectContaining({ email: "bob@example.test" }),
    );

    // Returning to the first address restores its active ordinary cooldown.
    fireEvent.click(
      screen.getByRole("button", { name: "auth:verifyOtp.changeEmail" }),
    );
    fireEvent.change(screen.getByLabelText("auth:forms.email"), {
      target: { value: "alice@example.test" },
    });
    const backToAliceButton = screen.getByRole("button", {
      name: /auth:signInForm\.sendEmailCode/,
    });
    expect(backToAliceButton).toBeDisabled();
    expect(backToAliceButton).toHaveTextContent(/\(\d+s\)/);
  });

  it("enforces server X-Retry-After 429 lockout across email changes via fetch hook and defaults unusable headers to 60s", async () => {
    mocks.authMethods.mockResolvedValue({
      password: false,
      magicLink: false,
      emailOtp: true,
    });
    const { portalProviderAuthClient: actualProviderClient } =
      await vi.importActual<typeof import("@/lib/portal-auth-providers")>(
        "@/lib/portal-auth-providers",
      );
    mocks.emailOtpSend.mockImplementation((arg: unknown) =>
      actualProviderClient.emailOtp.sendVerificationOtp(arg as never),
    );
    let otpCalls = 0;
    mocks.fetch.mockImplementation(async (input: RequestInfo | URL) => {
      if (String(input).includes("/email-otp/send-verification-otp")) {
        otpCalls += 1;
        return new Response(
          JSON.stringify({
            message: "Too many requests. Please try again later.",
          }),
          {
            status: 429,
            headers: {
              "Content-Type": "application/json",
              "X-Retry-After": "12",
            },
          },
        );
      }
      return new Response(JSON.stringify({ logoUrl: null }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    renderSignIn();
    const emailInput = screen.getByLabelText("auth:forms.email");
    const sendButton = await screen.findByRole("button", {
      name: "auth:signInForm.sendEmailCode",
    });

    fireEvent.change(emailInput, { target: { value: "locked@example.test" } });
    fireEvent.click(sendButton);

    await waitFor(() => expect(sendButton).toHaveTextContent("(12s)"));
    expect(sendButton).toBeDisabled();

    // Server lockout remains enforced with visible countdown even after changing email.
    fireEvent.change(emailInput, { target: { value: "other@example.test" } });
    expect(sendButton).toBeDisabled();
    expect(sendButton).toHaveTextContent("(12s)");

    fireEvent.click(sendButton);
    expect(otpCalls).toBe(1);
  });

  it("falls back to 60s on 429 when X-Retry-After is missing or unusable", async () => {
    mocks.authMethods.mockResolvedValue({
      password: false,
      magicLink: false,
      emailOtp: true,
    });
    const { portalProviderAuthClient: actualProviderClient } =
      await vi.importActual<typeof import("@/lib/portal-auth-providers")>(
        "@/lib/portal-auth-providers",
      );
    mocks.emailOtpSend.mockImplementation((arg: unknown) =>
      actualProviderClient.emailOtp.sendVerificationOtp(arg as never),
    );
    mocks.fetch.mockImplementation(async (input: RequestInfo | URL) => {
      if (String(input).includes("/email-otp/send-verification-otp")) {
        return new Response(JSON.stringify({ message: "Too many requests." }), {
          status: 429,
          headers: {
            "Content-Type": "application/json",
            "X-Retry-After": "invalid",
          },
        });
      }
      return new Response(JSON.stringify({ logoUrl: null }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });

    renderSignIn();
    fireEvent.change(screen.getByLabelText("auth:forms.email"), {
      target: { value: "fallback@example.test" },
    });
    const sendButton = await screen.findByRole("button", {
      name: "auth:signInForm.sendEmailCode",
    });
    fireEvent.click(sendButton);

    await waitFor(() => expect(sendButton).toHaveTextContent("(60s)"));
    expect(sendButton).toBeDisabled();
  });

  it("disables email editing while Send email code is in flight", async () => {
    mocks.authMethods.mockResolvedValue({
      password: false,
      magicLink: false,
      emailOtp: true,
    });
    let resolveSend!: (value: { error: null }) => void;
    mocks.emailOtpSend.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSend = resolve;
        }),
    );

    renderSignIn();
    const emailInput = screen.getByLabelText("auth:forms.email");
    const sendButton = await screen.findByRole("button", {
      name: "auth:signInForm.sendEmailCode",
    });

    fireEvent.change(emailInput, { target: { value: "alice@example.test" } });
    fireEvent.click(sendButton);

    await waitFor(() => {
      expect(mocks.emailOtpSend).toHaveBeenCalledTimes(1);
    });
    expect(emailInput).toBeDisabled();
    await act(async () => {
      resolveSend({ error: null });
    });
    await waitFor(() =>
      expect(
        screen.getByLabelText("auth:forms.verificationCode"),
      ).toBeInTheDocument(),
    );
  });

  it("disables Change email, password, and magic link during password-stage OTP send and blocks duplicate clicks", async () => {
    mocks.authMethods.mockResolvedValue({
      password: true,
      magicLink: true,
      emailOtp: true,
    });
    let resolveSend!: (value: { error: null }) => void;
    mocks.emailOtpSend.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSend = resolve;
        }),
    );

    renderSignIn();
    fireEvent.change(screen.getByLabelText("auth:forms.email"), {
      target: { value: "alice@example.test" },
    });
    fireEvent.click(
      await screen.findByRole("button", { name: "auth:signInForm.signIn" }),
    );

    const passwordInput = await screen.findByLabelText("auth:forms.password");
    fireEvent.change(passwordInput, { target: { value: "secret123" } });

    const sendCodeButton = screen.getByRole("button", {
      name: "auth:signInForm.sendEmailCode",
    });
    const changeEmailButton = screen.getByRole("button", {
      name: "auth:verifyOtp.changeEmail",
    });
    const signInButton = screen.getByRole("button", {
      name: "auth:signInForm.signIn",
    });
    const magicLinkButton = screen.getByRole("button", {
      name: "auth:signInForm.sendMagicLink",
    });

    fireEvent.click(sendCodeButton);
    fireEvent.click(sendCodeButton);
    await waitFor(() => {
      expect(mocks.emailOtpSend).toHaveBeenCalledTimes(1);
    });

    expect(changeEmailButton).toBeDisabled();
    expect(signInButton).toBeDisabled();
    expect(magicLinkButton).toBeDisabled();
    expect(sendCodeButton).toBeDisabled();

    // Conflicting/late clicks and form submit while OTP send is in flight must be ignored.
    fireEvent.click(changeEmailButton);
    fireEvent.click(magicLinkButton);
    fireEvent.submit(passwordInput.closest("form") as HTMLFormElement);

    expect(mocks.signIn).not.toHaveBeenCalled();
    expect(mocks.magicLink).not.toHaveBeenCalled();
    expect(mocks.emailOtpSend).toHaveBeenCalledTimes(1);
    expect(mocks.navigate).not.toHaveBeenCalledWith(
      expect.objectContaining({
        search: expect.objectContaining({ stage: "email" }),
      }),
    );

    await act(async () => {
      resolveSend({ error: null });
    });

    await waitFor(() =>
      expect(
        screen.getByLabelText("auth:forms.verificationCode"),
      ).toBeInTheDocument(),
    );
    expect(mocks.navigate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        search: expect.objectContaining({ stage: "otp" }),
      }),
    );
  });

  it("ignores late OTP send completion after leaving password stage while preserving retry state", async () => {
    mocks.authMethods.mockResolvedValue({
      password: true,
      magicLink: true,
      emailOtp: true,
    });
    window.sessionStorage.setItem(
      "taskdesk:portal-sign-in-email",
      "alice@example.test",
    );
    mocks.search.stage = "password";

    let resolveSend!: (value: { error: null }) => void;
    mocks.emailOtpSend.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSend = resolve;
        }),
    );

    const client = new QueryClient();
    const { rerender } = renderSignIn(client);

    const sendCodeButton = await screen.findByRole("button", {
      name: "auth:signInForm.sendEmailCode",
    });
    fireEvent.click(sendCodeButton);
    await waitFor(() => {
      expect(mocks.emailOtpSend).toHaveBeenCalledTimes(1);
    });

    // Simulate external stage navigation (e.g. browser back) leaving password stage mid-flight.
    mocks.search = { ...mocks.search, stage: "email" };
    rerender(
      <QueryClientProvider client={client}>
        <PortalSignIn />
      </QueryClientProvider>,
    );

    expect(screen.getByLabelText("auth:forms.email")).toBeInTheDocument();

    await act(async () => {
      resolveSend({ error: null });
    });

    // Stale completion must not force the user back to OTP stage, while retry cooldown is kept.
    expect(screen.getByLabelText("auth:forms.email")).toBeInTheDocument();
    expect(
      screen.queryByLabelText("auth:forms.verificationCode"),
    ).not.toBeInTheDocument();
    const emailStageSend = screen.getByRole("button", {
      name: /auth:signInForm\.sendEmailCode/,
    });
    expect(emailStageSend).toBeDisabled();
    expect(emailStageSend).toHaveTextContent("(30s)");
  });

  it("guards password submit and blocks overlapping OTP send so two-factor redirect completes cleanly", async () => {
    mocks.authMethods.mockResolvedValue({
      password: true,
      magicLink: false,
      emailOtp: true,
    });
    window.sessionStorage.setItem(
      "taskdesk:portal-sign-in-email",
      "alice@example.test",
    );
    mocks.search.stage = "password";

    let resolvePassword!: (value: {
      data: { twoFactorRedirect: boolean };
      error: null;
    }) => void;
    mocks.signIn.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePassword = resolve;
        }),
    );

    renderSignIn();
    const passwordInput = await screen.findByLabelText("auth:forms.password");
    fireEvent.change(passwordInput, { target: { value: "secret123" } });

    const form = passwordInput.closest("form") as HTMLFormElement;
    fireEvent.submit(form);
    fireEvent.submit(form);
    fireEvent.click(
      screen.getByRole("button", { name: "auth:signInForm.sendEmailCode" }),
    );

    expect(mocks.signIn).toHaveBeenCalledTimes(1);
    expect(mocks.emailOtpSend).not.toHaveBeenCalled();

    await act(async () => {
      resolvePassword({ data: { twoFactorRedirect: true }, error: null });
    });

    await waitFor(() =>
      expect(
        screen.getByLabelText("auth:twoFactor.authenticatorCode"),
      ).toBeInTheDocument(),
    );
  });
});
