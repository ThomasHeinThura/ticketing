import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ComponentType, ReactNode } from "react";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { Route } from "./verify-otp";

// The OTP input measures itself on mount, which jsdom cannot do.
vi.stubGlobal(
  "ResizeObserver",
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
);

const emailOtp = vi.fn();
const sendVerificationOtp = vi.fn();
const push = vi.fn();

let search: {
  email?: string;
  invitationId?: string;
  redirect?: string;
} = { email: "invitee@taskdesk.test" };

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: unknown) => options,
  Link: ({ children }: { children: ReactNode }) => <a href="/">{children}</a>,
  useRouter: () => ({ history: { push } }),
  useSearch: () => search,
}));

vi.mock("@/lib/auth-client", () => ({
  authClient: {
    signIn: {
      emailOtp: (
        body: { email: string; otp: string },
        fetchOptions?: { headers: Record<string, string> },
      ) => emailOtp(body, fetchOptions),
    },
    emailOtp: {
      sendVerificationOtp: (body: { email: string; type: string }) =>
        sendVerificationOtp(body),
    },
  },
}));

vi.mock("@/lib/toast", () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const VerifyOtp = (Route as unknown as { component: ComponentType }).component;

function submitCode() {
  render(<VerifyOtp />);
  fireEvent.change(screen.getByRole("textbox"), {
    target: { value: "123456" },
  });
}

beforeEach(() => {
  emailOtp.mockResolvedValue({ data: {}, error: null });
  sendVerificationOtp.mockResolvedValue({ data: {}, error: null });
});

afterEach(async () => {
  // input-otp schedules internal timers (0/10/50ms in password manager
  // detection; 0/2/5/6s in autofill checks) when the input focuses. The
  // short ones can fire after vitest tears down jsdom on a slow worker,
  // surfacing as an unhandled "window is not defined" error from a stale
  // setState. Drain inside act() so React flushes too. The 2/5/6s timers
  // are still cleared by the component's effect cleanup when it unmounts.
  if (!vi.isFakeTimers()) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
  }
  vi.useRealTimers();
  cleanup();
  emailOtp.mockReset();
  sendVerificationOtp.mockReset();
  push.mockReset();
  search = { email: "invitee@taskdesk.test" };
});

// The ResizeObserver stub is installed at module scope, so restore it rather
// than leaking it into other test files sharing this worker.
afterAll(() => {
  vi.unstubAllGlobals();
});

describe("VerifyOtp", () => {
  it("offers sign-in when the verification link has no address", () => {
    const { validateSearch } = Route as unknown as {
      validateSearch: (params: Record<string, unknown>) => typeof search;
    };
    search = validateSearch({});
    render(<VerifyOtp />);
    fireEvent.click(screen.getByRole("button"));
    expect(push).toHaveBeenCalledWith("/auth/sign-in");
    expect(sendVerificationOtp).not.toHaveBeenCalled();
  });

  it("forwards the invitation so a first OTP sign-in can create the account", async () => {
    search = { email: "invitee@taskdesk.test", invitationId: "invitation-1" };

    submitCode();

    await waitFor(() => expect(emailOtp).toHaveBeenCalledTimes(1));
    expect(emailOtp).toHaveBeenCalledWith(
      { email: "invitee@taskdesk.test", otp: "123456" },
      { headers: { "x-invitation-id": "invitation-1" } },
    );
  });

  it("sends no invitation header when the visitor arrived without one", async () => {
    submitCode();

    await waitFor(() => expect(emailOtp).toHaveBeenCalledTimes(1));
    expect(emailOtp).toHaveBeenCalledWith(
      { email: "invitee@taskdesk.test", otp: "123456" },
      undefined,
    );
  });

  it("verifies one 6-digit code only once when auto-submit and form submit overlap", async () => {
    let resolveSignIn!: (value: { data: unknown; error: null }) => void;
    emailOtp.mockReturnValue(
      new Promise((resolve) => {
        resolveSignIn = resolve;
      }),
    );

    const { container } = render(<VerifyOtp />);
    const input = screen.getByRole("textbox");
    const form = container.querySelector("form");
    expect(form).not.toBeNull();

    fireEvent.change(input, { target: { value: "123456" } });
    fireEvent.submit(form as HTMLFormElement);
    fireEvent.click(
      screen.getByRole("button", { name: "auth:verifyOtp.verifyAndSignIn" }),
    );

    await waitFor(() => expect(emailOtp).toHaveBeenCalledTimes(1));
    await act(async () => {
      resolveSignIn({ data: {}, error: null });
    });
    expect(emailOtp).toHaveBeenCalledTimes(1);
    expect(push).toHaveBeenCalledWith("/dashboard");
  });

  it("applies 429 retry cooldown on resend and blocks overlapping resend clicks", async () => {
    vi.useFakeTimers();
    sendVerificationOtp.mockResolvedValueOnce({
      data: null,
      error: { status: 429, retryAfterSeconds: 120, message: "Too many" },
    });

    render(<VerifyOtp />);
    const resendButton = screen.getByRole("button", {
      name: /auth:verifyOtp\.resend/,
    });
    expect(resendButton).toBeDisabled();

    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(resendButton).toBeEnabled();

    await act(async () => {
      fireEvent.click(resendButton);
    });
    expect(sendVerificationOtp).toHaveBeenCalledTimes(1);
    expect(resendButton).toBeDisabled();
    expect(resendButton).toHaveTextContent("(120s)");

    fireEvent.click(resendButton);
    expect(sendVerificationOtp).toHaveBeenCalledTimes(1);
  });

  it("captures X-Retry-After header via the Better Fetch response hook and falls back to 60s when unusable", async () => {
    vi.useFakeTimers();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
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
      ),
    );
    const { authClient: actualAuthClient } =
      await vi.importActual<typeof import("@/lib/auth-client")>(
        "@/lib/auth-client",
      );
    let pendingSend: Promise<unknown> | undefined;
    sendVerificationOtp.mockImplementation((arg) => {
      pendingSend = actualAuthClient.emailOtp.sendVerificationOtp(arg);
      return pendingSend;
    });
    try {
      const view = render(<VerifyOtp />);
      const resendButton = screen.getByRole("button", {
        name: /auth:verifyOtp\.resend/,
      });
      act(() => {
        vi.advanceTimersByTime(30_000);
      });
      expect(resendButton).toBeEnabled();

      await act(async () => {
        fireEvent.click(resendButton);
        await pendingSend;
      });
      expect(resendButton).toBeDisabled();
      expect(resendButton).toHaveTextContent("(12s)");

      act(() => {
        vi.advanceTimersByTime(12_000);
      });
      expect(resendButton).toBeEnabled();

      // A second 429 lockout on this address persists if the search email switches back/forth.
      fetchSpy.mockResolvedValueOnce(
        new Response(JSON.stringify({ message: "Too many requests." }), {
          status: 429,
          headers: {
            "Content-Type": "application/json",
            "X-Retry-After": "12",
          },
        }),
      );
      await act(async () => {
        fireEvent.click(resendButton);
        await pendingSend;
      });
      expect(resendButton).toBeDisabled();
      expect(resendButton).toHaveTextContent("(12s)");

      // Switch to other@taskdesk.test (ordinary 30s) and let 30s elapse, then verify a 12s lockout
      // triggered on other@taskdesk.test stays enforced when returning to invitee@taskdesk.test.
      search = { email: "other@taskdesk.test" };
      view.rerender(<VerifyOtp />);
      expect(resendButton).toBeDisabled();
      expect(resendButton).toHaveTextContent("(30s)");
      act(() => {
        vi.advanceTimersByTime(30_000);
      });
      expect(resendButton).toBeEnabled();

      fetchSpy.mockResolvedValueOnce(
        new Response(JSON.stringify({ message: "Too many requests." }), {
          status: 429,
          headers: {
            "Content-Type": "application/json",
            "X-Retry-After": "12",
          },
        }),
      );
      await act(async () => {
        fireEvent.click(resendButton);
        await pendingSend;
      });
      expect(resendButton).toHaveTextContent("(12s)");

      search = { email: "invitee@taskdesk.test" };
      view.rerender(<VerifyOtp />);
      expect(resendButton).toBeDisabled();
      expect(resendButton).toHaveTextContent("(12s)");

      act(() => {
        vi.advanceTimersByTime(12_000);
      });
      expect(resendButton).toBeEnabled();

      fetchSpy.mockResolvedValueOnce(
        new Response(JSON.stringify({ message: "Too many requests." }), {
          status: 429,
          headers: {
            "Content-Type": "application/json",
            "X-Retry-After": "0",
          },
        }),
      );
      await act(async () => {
        fireEvent.click(resendButton);
        await pendingSend;
      });
      expect(resendButton).toBeDisabled();
      expect(resendButton).toHaveTextContent("(60s)");
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("preserves invitationId and safe redirect on Change email including missing-address recovery", () => {
    search = {
      email: undefined,
      invitationId: "fixture-invite",
      redirect: "/projects/one?tab=board",
    };
    const view = render(<VerifyOtp />);
    fireEvent.click(
      screen.getByRole("button", { name: "auth:verifyOtp.changeEmail" }),
    );
    expect(push).toHaveBeenCalledWith(
      "/auth/sign-in?invitationId=fixture-invite&redirect=%2Fprojects%2Fone%3Ftab%3Dboard",
    );
    view.unmount();

    push.mockReset();
    search = {
      email: "invitee@taskdesk.test",
      invitationId: "fixture-invite",
      redirect: "/projects/one",
    };
    render(<VerifyOtp />);
    fireEvent.click(
      screen.getByRole("button", { name: "auth:verifyOtp.changeEmail" }),
    );
    expect(push).toHaveBeenCalledWith(
      "/auth/sign-in?invitationId=fixture-invite&redirect=%2Fprojects%2Fone",
    );
  });
});
