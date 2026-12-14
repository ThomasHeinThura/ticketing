import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useStepUpAction } from "./use-step-up-action";

const { send, resend, prove } = vi.hoisted(() => ({
  send: vi.fn(),
  resend: vi.fn(),
  prove: vi.fn(),
}));
vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({
    data: { availableMethods: ["email_otp"], stepUpRequired: true },
  }),
}));
vi.mock("@/fetchers/god-mode/identity-step-up", () => ({
  sendEmailOtpStepUpCode: send,
  resendEmailOtpStepUpCode: resend,
  proveIdentityOperation: prove,
}));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("resends only for the active challenge and never executes the operation on resend", async () => {
  vi.useFakeTimers();
  const challenge = { challengeId: "test", nonce: "test-nonce" };
  send.mockResolvedValue(challenge);
  resend.mockResolvedValue(challenge);
  const execute = vi.fn();
  const { result } = renderHook(() => useStepUpAction());
  await act(async () => {
    await result.current.run(
      { operation: "metrics_token_rotate", version: 1 },
      execute,
    );
  });
  expect(result.current.resendCooldown).toBe(30);
  act(() => {
    result.current.setSecret("123456");
    vi.advanceTimersByTime(29000);
  });
  expect(result.current.resendCooldown).toBe(1);
  await act(async () => {
    await result.current.resendCode();
  });
  expect(resend).not.toHaveBeenCalled();
  act(() => {
    vi.advanceTimersByTime(1000);
  });
  await act(async () => {
    await Promise.all([
      result.current.resendCode(),
      result.current.resendCode(),
    ]);
  });
  expect(resend).toHaveBeenCalledExactlyOnceWith(challenge);
  expect(result.current.secret).toBe("");
  expect(result.current.resendCooldown).toBe(30);
  expect(prove).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
});
