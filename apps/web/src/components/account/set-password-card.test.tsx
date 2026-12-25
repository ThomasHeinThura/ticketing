import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SetPasswordCard } from "./set-password-card";

const fixture = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  run: vi.fn(),
  toastSuccess: vi.fn(),
}));

vi.mock("react-i18next", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-i18next")>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@taskdesk/libs", () => ({ apiFetch: fixture.apiFetch }));
vi.mock("@/fetchers/get-api-url", () => ({
  getApiUrl: (path: string) => `/api/${path}`,
}));
vi.mock("@/hooks/use-step-up-action", () => ({
  useStepUpAction: () => ({
    availableMethods: ["email_otp"],
    busy: false,
    failure: null,
    isPending: false,
    method: "email_otp",
    resendCooldown: 0,
    secret: "",
    stepUpRequired: true,
    setMethod: vi.fn(),
    setSecret: vi.fn(),
    resendCode: vi.fn(),
    run: fixture.run,
  }),
}));
vi.mock("@/components/god-mode/step-up-fields", () => ({
  StepUpFields: () => null,
  FailureAlert: () => null,
}));
vi.mock("@/lib/toast", () => ({
  toast: { success: fixture.toastSuccess },
}));

function renderCard(onPasswordSet = vi.fn()) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <SetPasswordCard onPasswordSet={onPasswordSet} />
    </QueryClientProvider>,
  );
}

describe("SetPasswordCard step-up proof", () => {
  beforeEach(() => {
    fixture.apiFetch
      .mockReset()
      .mockResolvedValue(new Response(null, { status: 200 }));
    fixture.run
      .mockReset()
      .mockImplementation(
        async (
          _binding: unknown,
          execute: (token: string) => Promise<unknown>,
        ) => ({ ok: true, value: await execute("proof-token") }),
      );
    fixture.toastSuccess.mockReset();
  });

  it("sends the single-use proof header with the initial password request", async () => {
    const onPasswordSet = vi.fn();
    renderCard(onPasswordSet);

    fireEvent.change(screen.getByLabelText("auth:changePassword.newPassword"), {
      target: { value: "valid-local-password-123" },
    });
    fireEvent.change(
      screen.getByLabelText("auth:changePassword.confirmPassword"),
      { target: { value: "valid-local-password-123" } },
    );
    fireEvent.click(
      screen.getByRole("button", { name: "auth:setPassword.submit" }),
    );

    await waitFor(() => expect(fixture.apiFetch).toHaveBeenCalledOnce());
    const [url, init] = fixture.apiFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("/api/me/security/password");
    expect(init.headers).toMatchObject({
      "content-type": "application/json",
      "x-taskdesk-step-up-token": "proof-token",
    });
    expect(JSON.parse(String(init.body))).toEqual({
      newPassword: "valid-local-password-123",
    });
    expect(fixture.run).toHaveBeenCalledWith(
      { operation: "initial_password_set" },
      expect.any(Function),
      { writeErrors: "rethrow" },
    );
    expect(onPasswordSet).toHaveBeenCalledOnce();
  });

  it("does not submit when no eligible proof method produced a token", async () => {
    fixture.run.mockResolvedValue({ ok: false });
    renderCard();

    fireEvent.change(screen.getByLabelText("auth:changePassword.newPassword"), {
      target: { value: "valid-local-password-123" },
    });
    fireEvent.change(
      screen.getByLabelText("auth:changePassword.confirmPassword"),
      { target: { value: "valid-local-password-123" } },
    );
    fireEvent.click(
      screen.getByRole("button", { name: "auth:setPassword.submit" }),
    );

    await waitFor(() => expect(fixture.run).toHaveBeenCalledOnce());
    expect(fixture.apiFetch).not.toHaveBeenCalled();
  });
});
