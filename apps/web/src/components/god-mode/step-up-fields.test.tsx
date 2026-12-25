import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StepUpAction } from "@/hooks/use-step-up-action";
import { translate } from "@/test/en-translation";
import { StepUpFields } from "./step-up-fields";

vi.mock("react-i18next", () => ({
  useTranslation: (namespace?: string) => ({
    t: (rawKey: string, options: Record<string, unknown> = {}) =>
      translate(
        namespace && !rawKey.includes(":") ? `${namespace}:${rawKey}` : rawKey,
        options,
      ),
  }),
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    children,
    to,
    ...props
  }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { to?: string }) => (
    <a href={to ?? "#"} {...props}>
      {children}
    </a>
  ),
}));

function makeAction(overrides: Partial<StepUpAction> = {}): StepUpAction {
  return {
    method: "password",
    setMethod: vi.fn(),
    secret: "",
    setSecret: vi.fn(),
    busy: false,
    failure: null,
    isPending: false,
    availableMethods: ["password"],
    stepUpRequired: true,
    emailChallengeSent: false,
    resendCode: vi.fn(),
    resendCooldown: 0,
    needsFactorEnrollment: false,
    canRun: false,
    clearFailure: vi.fn(),
    run: vi.fn(),
    ...overrides,
  };
}

describe("StepUpFields", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    // Flush input-otp selection callbacks before Vitest removes the DOM.
    try {
      vi.runOnlyPendingTimers();
    } finally {
      vi.useRealTimers();
    }
    vi.unstubAllGlobals();
  });

  it("keeps resend disabled during cooldown", () => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    render(
      <StepUpFields
        idPrefix="verify"
        action={makeAction({
          method: "email_otp",
          availableMethods: ["email_otp"],
          emailChallengeSent: true,
          resendCooldown: 30,
        })}
      />,
    );
    expect(screen.getByRole("button", { name: /Resend .*30s/ })).toBeDisabled();
  });

  it("shows the Retry-After countdown on the initial-send email hint during cooldown", () => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    render(
      <StepUpFields
        idPrefix="verify-cooldown"
        action={makeAction({
          method: "email_otp",
          availableMethods: ["email_otp"],
          emailChallengeSent: false,
          resendCooldown: 120,
        })}
      />,
    );
    expect(screen.getByText(/\(120s\)/)).toHaveClass("tabular-nums");
    expect(screen.queryByRole("button", { name: /Resend/ })).toBeNull();
  });

  it("hides password input and shows Account security link when no methods are available", () => {
    render(
      <StepUpFields
        action={makeAction({ availableMethods: [], method: "password" })}
        idPrefix="test-empty"
      />,
    );
    expect(
      screen.getByText(translate("identityConnections:stepUp.unavailable")),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", {
        name: translate("identityConnections:stepUp.setupAuthenticator"),
      }),
    ).toHaveAttribute("href", "/dashboard/settings/account/security");
    expect(document.querySelector('input[type="password"]')).toBeNull();
    expect(
      screen.queryByRole("combobox", {
        name: translate("identityConnections:stepUp.method"),
      }),
    ).toBeNull();
  });

  it("can hide the authenticator link when the current action is enrollment", () => {
    render(
      <StepUpFields
        action={makeAction({ availableMethods: [], method: "password" })}
        idPrefix="test-empty-enrollment"
        showAuthenticatorLink={false}
      />,
    );
    expect(
      screen.getByText(translate("identityConnections:stepUp.unavailable")),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("link", {
        name: translate("identityConnections:stepUp.setupAuthenticator"),
      }),
    ).toBeNull();
  });

  it("hides redundant method selector and password input for single sso_prompt_login method", () => {
    render(
      <StepUpFields
        action={makeAction({
          availableMethods: ["sso_prompt_login"],
          method: "sso_prompt_login",
        })}
        idPrefix="test-sso"
      />,
    );
    expect(
      screen.getByText(
        translate("identityConnections:stepUp.ssoPromptLoginDescription"),
      ),
    ).toBeInTheDocument();
    expect(document.querySelector('input[type="password"]')).toBeNull();
    expect(
      screen.queryByRole("combobox", {
        name: translate("identityConnections:stepUp.method"),
      }),
    ).toBeNull();
  });
});
