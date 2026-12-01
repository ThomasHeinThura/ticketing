import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EmailTestResult } from "@/fetchers/god-mode/notification-provider";
import { translate } from "@/test/en-translation";
import { TestResultAlert } from "./notification-provider-test-result";

// The real en-US catalog, so the assertions read the words an administrator sees.
vi.mock("react-i18next", () => ({
  useTranslation: (namespace: string) => ({
    t: (key: string, options?: Record<string, unknown>) =>
      translate(key.includes(":") ? key : `${namespace}:${key}`, options),
    i18n: { language: "en-US" },
  }),
}));

function failure(
  category: Extract<EmailTestResult, { ok: false }>["category"],
  smtpCode: number | null,
  providerText: string | null,
): EmailTestResult {
  return {
    ok: false,
    category,
    smtpCode,
    providerText,
    persisted: true,
  } as EmailTestResult;
}

afterEach(() => cleanup());

describe("God Mode email test result", () => {
  it("GM-4: shows the real error, so a wrong password reads differently from an unreachable host", () => {
    const { rerender } = render(
      <TestResultAlert
        provider="smtp"
        result={failure(
          "authentication",
          535,
          "5.7.8 Authentication Credentials Invalid",
        )}
      />,
    );
    const wrongPassword = screen.getByRole("alert").textContent ?? "";
    expect(wrongPassword).toMatch(/user name or password/i);
    expect(wrongPassword).toContain("535");
    expect(wrongPassword).not.toMatch(/could not be reached/i);

    rerender(
      <TestResultAlert
        provider="smtp"
        result={failure("connection", null, null)}
      />,
    );
    const unreachable = screen.getByRole("alert").textContent ?? "";
    expect(unreachable).toMatch(/could not be reached/i);
    expect(unreachable).not.toMatch(/user name or password/i);
    expect(unreachable).not.toBe(wrongPassword);

    // Never the generic failure when a specific category is known.
    for (const text of [wrongPassword, unreachable])
      expect(text).not.toBe(
        `${translate("notificationProvider:testSend.failedTitle")}${translate("notificationProvider:failure.failed")}`,
      );
  });
});
