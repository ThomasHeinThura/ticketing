import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IdentityAdminError } from "@/fetchers/god-mode/identity-admin-error";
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

beforeEach(() => {
  send.mockReset();
  resend.mockReset();
  prove.mockReset();
});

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

it("resets an expired email challenge to explicit first-send state without retaining drafts", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-14T10:00:00.000Z"));
  const serverNow = Date.now();
  const expiresAt = new Date(serverNow + 5 * 60_000).toISOString();
  send.mockResolvedValue({
    challengeId: "c-1",
    nonce: "n-1",
    expiresAt,
    serverDate: new Date(serverNow).toUTCString(),
  });
  const execute = vi.fn();
  const { result } = renderHook(() => useStepUpAction());

  await act(async () => {
    await result.current.run({ operation: "secrets_rotate" }, execute);
  });
  expect(result.current.emailChallengeSent).toBe(true);
  act(() => {
    result.current.setSecret("654321");
  });
  expect(result.current.canRun).toBe(true);

  act(() => {
    vi.advanceTimersByTime(5 * 60_000);
  });

  expect(result.current.emailChallengeSent).toBe(false);
  expect(result.current.secret).toBe("");
  expect(result.current.canRun).toBe(true);

  await act(async () => {
    await result.current.resendCode();
  });
  expect(resend).not.toHaveBeenCalled();
  expect(prove).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
});

it("does not prove or auto-confirm when challenge expiry races before the timer flushes", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-14T10:00:00.000Z"));
  const base = Date.now();
  send.mockResolvedValue({
    challengeId: "c-race",
    nonce: "n-race",
    expiresAt: new Date(base + 300_000).toISOString(),
    serverDate: new Date(base).toUTCString(),
  });
  const execute = vi.fn();
  const { result } = renderHook(() => useStepUpAction());

  await act(async () => {
    await result.current.run(
      { operation: "metrics_token_rotate", version: 1 },
      execute,
    );
  });
  act(() => {
    result.current.setSecret("111222");
    vi.setSystemTime(base + 300_001);
  });

  let outcome: { ok: boolean } | undefined;
  await act(async () => {
    outcome = await result.current.run(
      { operation: "metrics_token_rotate", version: 1 },
      execute,
    );
  });
  expect(outcome).toEqual({ ok: false });
  expect(result.current.emailChallengeSent).toBe(false);
  expect(result.current.secret).toBe("");
  expect(result.current.failure?.kind).toBe("step_up");
  expect(send).toHaveBeenCalledTimes(1);
  expect(prove).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
});

it("discards the unusable code and resets to first-send state after a resend delivery failure", async () => {
  vi.useFakeTimers();
  send.mockResolvedValue({
    challengeId: "c-1",
    nonce: "n-1",
    expiresAt: new Date(Date.now() + 300_000).toISOString(),
  });
  resend.mockRejectedValue(
    new IdentityAdminError(500, "Email delivery failed", "smtp_error", null),
  );
  const execute = vi.fn();
  const { result } = renderHook(() => useStepUpAction());

  await act(async () => {
    await result.current.run({ operation: "secrets_rotate" }, execute);
  });
  act(() => {
    result.current.setSecret("123456");
    vi.advanceTimersByTime(30_000);
  });

  await act(async () => {
    await result.current.resendCode();
  });

  expect(result.current.emailChallengeSent).toBe(false);
  expect(result.current.secret).toBe("");
  expect(result.current.failure?.kind).toBe("unavailable");
  expect(result.current.canRun).toBe(true);
  expect(prove).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
});

it("enforces Retry-After cooldown on both initial send and resend 429s", async () => {
  vi.useFakeTimers();
  send.mockRejectedValueOnce(
    new IdentityAdminError(429, "Too many", "step_up_rate_limited", null, 120),
  );
  const execute = vi.fn();
  const { result } = renderHook(() => useStepUpAction());

  await act(async () => {
    await result.current.run({ operation: "secrets_rotate" }, execute);
  });

  expect(result.current.resendCooldown).toBe(120);
  expect(result.current.canRun).toBe(false);
  expect(result.current.failure).toMatchObject({
    kind: "rate_limited",
    retryAfterSeconds: 120,
  });

  await act(async () => {
    await result.current.run({ operation: "secrets_rotate" }, execute);
  });
  expect(send).toHaveBeenCalledTimes(1);

  act(() => {
    vi.advanceTimersByTime(120_000);
  });
  expect(result.current.resendCooldown).toBe(0);
  expect(result.current.canRun).toBe(true);

  send.mockResolvedValueOnce({
    challengeId: "c-2",
    nonce: "n-2",
    expiresAt: new Date(Date.now() + 300_000).toISOString(),
  });
  await act(async () => {
    await result.current.run({ operation: "secrets_rotate" }, execute);
  });
  expect(send).toHaveBeenCalledTimes(2);
  expect(result.current.emailChallengeSent).toBe(true);
  expect(execute).not.toHaveBeenCalled();

  act(() => {
    vi.advanceTimersByTime(30_000);
  });
  resend.mockRejectedValueOnce(
    new IdentityAdminError(429, "Too many", "step_up_rate_limited", null, 120),
  );
  await act(async () => {
    await result.current.resendCode();
  });
  expect(result.current.resendCooldown).toBe(120);
  expect(result.current.emailChallengeSent).toBe(true);
  await act(async () => {
    await result.current.resendCode();
  });
  expect(resend).toHaveBeenCalledTimes(1);
});

it("keeps a valid challenge under a fast client clock using server Date relative TTL", async () => {
  vi.useFakeTimers();
  const serverNow = Date.parse("2026-12-14T10:00:00.000Z");
  vi.setSystemTime(serverNow + 6 * 60_000);
  send.mockResolvedValue({
    challengeId: "c-skew",
    nonce: "n-skew",
    expiresAt: new Date(serverNow + 5 * 60_000).toISOString(),
    serverDate: new Date(serverNow).toUTCString(),
  });
  prove.mockResolvedValue("proof-token");
  const execute = vi.fn().mockResolvedValue("done");
  const { result } = renderHook(() => useStepUpAction());

  await act(async () => {
    await result.current.run({ operation: "secrets_rotate" }, execute);
  });
  expect(result.current.emailChallengeSent).toBe(true);

  act(() => {
    result.current.setSecret("654321");
  });
  let outcome: { ok: boolean; value?: string } | undefined;
  await act(async () => {
    outcome = await result.current.run(
      { operation: "secrets_rotate" },
      execute,
    );
  });
  expect(outcome).toEqual({ ok: true, value: "done" });
  expect(prove).toHaveBeenCalledTimes(1);
  expect(execute).toHaveBeenCalledWith("proof-token");
});

it("does not reject client-side when server Date is unavailable and resets on actual server error", async () => {
  vi.useFakeTimers();
  const serverNow = Date.parse("2026-12-14T10:00:00.000Z");
  vi.setSystemTime(serverNow + 6 * 60_000);
  send.mockResolvedValue({
    challengeId: "c-no-date",
    nonce: "n-no-date",
    expiresAt: new Date(serverNow + 5 * 60_000).toISOString(),
    serverDate: null,
  });
  prove.mockRejectedValueOnce(
    new IdentityAdminError(403, "step_up_unavailable", "step_up", null),
  );
  const execute = vi.fn();
  const { result } = renderHook(() => useStepUpAction());

  await act(async () => {
    await result.current.run({ operation: "secrets_rotate" }, execute);
  });
  expect(result.current.emailChallengeSent).toBe(true);

  act(() => {
    result.current.setSecret("654321");
    vi.advanceTimersByTime(5 * 60_000);
  });
  expect(result.current.emailChallengeSent).toBe(true);

  let outcome: { ok: boolean } | undefined;
  await act(async () => {
    outcome = await result.current.run(
      { operation: "secrets_rotate" },
      execute,
    );
  });
  expect(outcome).toEqual({ ok: false });
  expect(prove).toHaveBeenCalledTimes(1);
  expect(execute).not.toHaveBeenCalled();
  expect(result.current.emailChallengeSent).toBe(false);
  expect(result.current.secret).toBe("");
  expect(result.current.failure).toMatchObject({ kind: "step_up" });
});

it("does not run execute when unmounted while proof is pending", async () => {
  send.mockResolvedValueOnce({
    challengeId: "c-unmount",
    nonce: "n-unmount",
    expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
    serverDate: new Date().toUTCString(),
  });
  let resolveProof!: (token: string) => void;
  prove.mockImplementationOnce(
    () =>
      new Promise<string>((resolve) => {
        resolveProof = resolve;
      }),
  );
  const execute = vi.fn().mockResolvedValue("done");
  const { result, unmount } = renderHook(() => useStepUpAction());

  await act(async () => {
    await result.current.run({ operation: "secrets_rotate" }, execute);
  });
  act(() => {
    result.current.setSecret("654321");
  });

  let runPromise!: Promise<unknown>;
  act(() => {
    runPromise = result.current.run({ operation: "secrets_rotate" }, execute);
  });
  expect(prove).toHaveBeenCalledTimes(1);
  unmount();

  let outcome: unknown;
  await act(async () => {
    resolveProof("proof-token");
    outcome = await runPromise;
  });

  expect(outcome).toEqual({ ok: false });
  expect(execute).not.toHaveBeenCalled();
});
