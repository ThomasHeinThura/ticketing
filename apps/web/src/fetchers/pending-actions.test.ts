import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  approveOwnPendingAction,
  createPendingActionProof,
  PendingActionRefusal,
  PendingActionStepUpError,
  sendPendingActionEmailOtp,
} from "./pending-actions";

const mocks = vi.hoisted(() => ({
  challengePost: vi.fn(),
  emailOtpSendPost: vi.fn(),
  proofPost: vi.fn(),
  approvePost: vi.fn(),
}));

vi.mock("@taskdesk/libs", () => ({
  client: {
    me: {
      "step-up": {
        challenges: { $post: mocks.challengePost },
        "email-otp": { send: { $post: mocks.emailOtpSendPost } },
        $post: mocks.proofPost,
      },
      "pending-actions": { ":id": { approve: { $post: mocks.approvePost } } },
    },
  },
}));

const proofCases = [
  { method: "password", field: "password" },
  { method: "totp", field: "code" },
  { method: "backup_code", field: "code" },
] as const;

describe("createPendingActionProof", () => {
  beforeEach(() => {
    mocks.challengePost.mockReset();
    mocks.proofPost.mockReset();
    mocks.challengePost.mockResolvedValue({
      ok: true,
      json: async () => ({
        challengeId: "challenge-1",
        nonce: "n".repeat(43),
        expiresAt: "2030-01-01T00:00:00.000Z",
      }),
    });
    mocks.proofPost.mockImplementation(
      (request: { json: Record<string, unknown> }) => {
        const outgoingProof = JSON.parse(
          JSON.stringify(request.json),
        ) as Record<string, unknown>;
        const authField =
          outgoingProof.method === "password" ? "password" : "code";
        const expectedKeys = [
          "kind",
          "pendingActionId",
          "challengeId",
          "nonce",
          "method",
          authField,
        ].sort();
        if (
          JSON.stringify(Object.keys(outgoingProof).sort()) !==
          JSON.stringify(expectedKeys)
        ) {
          return { ok: false, status: 400 };
        }
        return {
          ok: true,
          json: async () => ({ token: "single-use-step-up-token" }),
        };
      },
    );
  });

  it.each(proofCases)(
    "copies only challenge ID and nonce for $method proofs",
    async ({ method, field }) => {
      const secret = "synthetic-proof-value";
      const token = await createPendingActionProof({
        pendingActionId: "pending-action-1",
        method,
        secret,
      });

      expect(mocks.challengePost).toHaveBeenCalledWith({
        json: {
          kind: "pending_action",
          pendingActionId: "pending-action-1",
        },
      });
      expect(token).toBe("single-use-step-up-token");

      const proofRequest = mocks.proofPost.mock.calls[0]?.[0] as {
        json: Record<string, unknown>;
      };
      const outgoingProof = JSON.parse(
        JSON.stringify(proofRequest.json),
      ) as Record<string, unknown>;
      expect(outgoingProof).toEqual({
        kind: "pending_action",
        pendingActionId: "pending-action-1",
        challengeId: "challenge-1",
        nonce: "n".repeat(43),
        method,
        [field]: secret,
      });
      expect(outgoingProof).not.toHaveProperty("expiresAt");
    },
  );
});

describe("approveOwnPendingAction", () => {
  it("sends exact typed count and binds fresh proof through the dedicated header", async () => {
    mocks.approvePost.mockResolvedValue(
      Response.json({ id: "pa", state: "executed" }),
    );
    await approveOwnPendingAction({
      id: "pa",
      typedCount: "51",
      stepUpToken: "batch-proof",
    });
    expect(mocks.approvePost).toHaveBeenLastCalledWith({
      param: { id: "pa" },
      header: { "x-taskdesk-step-up-token": "batch-proof" },
      json: { typedCount: "51" },
    });
  });
  it("preserves empty click-confirmation bodies", async () => {
    mocks.approvePost.mockResolvedValue(
      Response.json({ id: "pa", state: "executed" }),
    );
    await approveOwnPendingAction({ id: "pa" });
    expect(mocks.approvePost).toHaveBeenLastCalledWith({
      param: { id: "pa" },
      header: {},
      json: {},
    });
  });
});

it("preserves the invitation approval retry delay", async () => {
  mocks.approvePost.mockResolvedValueOnce(
    new Response(
      JSON.stringify({
        code: "invitation_rate_limited",
        message: "Too many requests. Please try again later.",
      }),
      {
        status: 429,
        headers: { "Retry-After": "45" },
      },
    ),
  );
  const error = await approveOwnPendingAction({ id: "pa-1" }).catch(
    (cause) => cause,
  );
  expect(error).toBeInstanceOf(PendingActionStepUpError);
  expect(error).toMatchObject({
    code: "invitation_rate_limited",
    retryAfterSeconds: 45,
  });
});

it("preserves the retry delay for other rate-limited approvals", async () => {
  mocks.approvePost.mockResolvedValueOnce(
    new Response(JSON.stringify({ message: "rate limited" }), {
      status: 429,
      headers: { "Retry-After": "45" },
    }),
  );
  const error = await approveOwnPendingAction({ id: "pa-1" }).catch(
    (cause) => cause,
  );
  expect(error).toBeInstanceOf(PendingActionStepUpError);
  expect(error).toMatchObject({ code: null, retryAfterSeconds: 45 });
});

describe("approveOwnPendingAction role refusals", () => {
  it("keeps the role code and body of a 409 refusal", async () => {
    const body = {
      error: "role_in_use",
      holderCount: 0,
      references: { automations: 1 },
    };
    mocks.approvePost.mockResolvedValue(
      new Response(JSON.stringify(body), { status: 409 }),
    );
    const error = await approveOwnPendingAction({ id: "pa-1" }).catch((e) => e);
    expect(error).toBeInstanceOf(PendingActionRefusal);
    expect(error).toMatchObject({ status: 409, code: "role_in_use", body });
  });

  it("keeps a rank refusal code from the workspace-access executor", async () => {
    const body = {
      error: "rank_guard",
      message: "The role is above the current authority.",
    };
    mocks.approvePost.mockResolvedValue(
      new Response(JSON.stringify(body), { status: 403 }),
    );
    const error = await approveOwnPendingAction({ id: "pa-1" }).catch((e) => e);
    expect(error).toBeInstanceOf(PendingActionRefusal);
    expect(error).toMatchObject({ status: 403, code: "rank_guard", body });
  });

  it("keeps a workspace-access conflict code and excludes its email from the message", async () => {
    const body = {
      error: "workspace_invitation_already_pending",
      message: "A pending invitation already exists for this email.",
    };
    mocks.approvePost.mockResolvedValue(
      new Response(JSON.stringify(body), { status: 409 }),
    );
    const error = await approveOwnPendingAction({ id: "pa-1" }).catch((e) => e);
    expect(error).toBeInstanceOf(PendingActionRefusal);
    expect(error).toMatchObject({
      status: 409,
      code: "workspace_invitation_already_pending",
      body,
    });
    expect((error as Error).message).toBe(
      "Unable to approve this pending action",
    );
  });

  it("leaves other 409s as plain HttpErrors", async () => {
    mocks.approvePost.mockResolvedValue(new Response("{}", { status: 409 }));
    const error = await approveOwnPendingAction({ id: "pa-1" }).catch((e) => e);
    expect(error).not.toBeInstanceOf(PendingActionRefusal);
    expect(error.status).toBe(409);
  });
});

describe("sendPendingActionEmailOtp rate limit handling", () => {
  beforeEach(() => {
    mocks.challengePost.mockReset();
    mocks.emailOtpSendPost.mockReset();
    mocks.challengePost.mockResolvedValue(
      new Response(
        JSON.stringify({ challengeId: "challenge-1", nonce: "n".repeat(43) }),
        { status: 200 },
      ),
    );
  });

  it("preserves Retry-After header seconds on 429", async () => {
    mocks.emailOtpSendPost.mockResolvedValue(
      new Response(JSON.stringify({ message: "step_up_rate_limited" }), {
        status: 429,
        headers: { "Retry-After": "120" },
      }),
    );
    const error = await sendPendingActionEmailOtp("pa-1").catch((e) => e);
    expect(error).toBeInstanceOf(PendingActionStepUpError);
    expect(error).toMatchObject({
      status: 429,
      message: "step_up_rate_limited",
      retryAfterSeconds: 120,
    });
  });

  it("falls back to body retryAfterSeconds when Retry-After header is absent", async () => {
    mocks.challengePost.mockResolvedValue(
      new Response(
        JSON.stringify({
          message: "step_up_attempt_limit",
          retryAfterSeconds: 90,
        }),
        { status: 429 },
      ),
    );
    const error = await sendPendingActionEmailOtp("pa-1").catch((e) => e);
    expect(error).toBeInstanceOf(PendingActionStepUpError);
    expect(error).toMatchObject({
      status: 429,
      message: "step_up_attempt_limit",
      retryAfterSeconds: 90,
    });
  });

  it("returns the Date header as serverDate when present and null when absent", async () => {
    mocks.challengePost.mockImplementation(
      async () =>
        new Response(
          JSON.stringify({ challengeId: "challenge-1", nonce: "n".repeat(43) }),
          { status: 200 },
        ),
    );
    mocks.emailOtpSendPost.mockResolvedValueOnce(
      new Response(JSON.stringify({ expiresAt: "2026-12-14T10:05:00.000Z" }), {
        status: 200,
        headers: { Date: "Mon, 14 Dec 2026 10:00:00 GMT" },
      }),
    );
    await expect(sendPendingActionEmailOtp("pa-1")).resolves.toEqual({
      challengeId: "challenge-1",
      nonce: "n".repeat(43),
      expiresAt: "2026-12-14T10:05:00.000Z",
      serverDate: "Mon, 14 Dec 2026 10:00:00 GMT",
    });

    mocks.emailOtpSendPost.mockResolvedValueOnce(
      new Response(JSON.stringify({ expiresAt: "2026-12-14T10:05:00.000Z" }), {
        status: 200,
      }),
    );
    await expect(sendPendingActionEmailOtp("pa-1")).resolves.toEqual({
      challengeId: "challenge-1",
      nonce: "n".repeat(43),
      expiresAt: "2026-12-14T10:05:00.000Z",
      serverDate: null,
    });
  });
});
