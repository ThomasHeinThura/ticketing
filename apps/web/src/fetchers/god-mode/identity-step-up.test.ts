import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  challenge: vi.fn(),
  emailOtpSend: vi.fn(),
  prove: vi.fn(),
}));

vi.mock("@taskdesk/libs", () => ({
  client: {
    me: {
      "step-up": Object.assign((...args: unknown[]) => mocks.prove(...args), {
        $post: (...args: unknown[]) => mocks.prove(...args),
        challenges: { $post: (...args: unknown[]) => mocks.challenge(...args) },
        "email-otp": {
          send: { $post: (...args: unknown[]) => mocks.emailOtpSend(...args) },
        },
      }),
    },
  },
}));

import {
  proveIdentityOperation,
  resendEmailOtpStepUpCode,
  sendEmailOtpStepUpCode,
} from "./identity-step-up";

const ok = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200 });

beforeEach(() => {
  mocks.challenge.mockReset();
  mocks.emailOtpSend.mockReset();
  mocks.prove.mockReset();
  mocks.challenge.mockResolvedValue(
    ok({ challengeId: "challenge-1", nonce: "n".repeat(43) }),
  );
  mocks.emailOtpSend.mockResolvedValue(
    ok({ expiresAt: "2026-12-14T10:05:00.000Z" }),
  );
  mocks.prove.mockResolvedValue(ok({ token: "t".repeat(43) }));
});

describe("proveIdentityOperation", () => {
  it("binds the scim_admin_update operation to the connection and the exact request", async () => {
    const request = {
      configVersion: 4,
      kind: "settings" as const,
      enabled: true,
    };
    const token = await proveIdentityOperation(
      { operation: "scim_admin_update", connectionId: "conn-1", request },
      { method: "totp", secret: "123456" },
    );
    expect(token).toBe("t".repeat(43));
    expect(mocks.challenge.mock.calls[0]?.[0]).toEqual({
      json: {
        kind: "operation",
        operation: "scim_admin_update",
        connectionId: "conn-1",
        request,
      },
    });
    expect(mocks.prove.mock.calls[0]?.[0]).toEqual({
      json: {
        kind: "operation",
        operation: "scim_admin_update",
        connectionId: "conn-1",
        request,
        challengeId: "challenge-1",
        nonce: "n".repeat(43),
        method: "totp",
        code: "123456",
      },
    });
  });

  it("binds token operations to the version only and sends a password as a password", async () => {
    await proveIdentityOperation(
      { operation: "scim_token_rotate", connectionId: "conn-1", version: 9 },
      { method: "password", secret: "placeholder-password" },
    );
    expect(mocks.challenge.mock.calls[0]?.[0]).toEqual({
      json: {
        kind: "operation",
        operation: "scim_token_rotate",
        connectionId: "conn-1",
        version: 9,
      },
    });
    const [proofCall] = mocks.prove.mock.calls[0] as [
      { json: Record<string, unknown> },
    ];
    const proof = proofCall.json;
    expect(proof).toMatchObject({
      method: "password",
      password: "placeholder-password",
    });
    expect(proof).not.toHaveProperty("code");
  });

  it("keeps notification_provider_save request.password separate from the administrator's password factor", async () => {
    const request = {
      version: 3,
      enabled: true,
      config: {
        provider: "ses" as const,
        region: "eu-west-1" as const,
        host: "email-smtp.eu-west-1.amazonaws.com",
        port: 587,
        secure: false,
        requireTLS: true,
        username: "synthetic-ses-user",
        fromAddress: "noreply@example.test",
        replyTo: null,
      },
      password: "synthetic-smtp-password",
    };
    await proveIdentityOperation(
      { operation: "notification_provider_save", request },
      { method: "password", secret: "synthetic-admin-login-password" },
    );
    expect(mocks.challenge.mock.calls[0]?.[0]).toEqual({
      json: {
        kind: "operation",
        operation: "notification_provider_save",
        request,
      },
    });
    expect(mocks.prove.mock.calls[0]?.[0]).toEqual({
      json: {
        kind: "operation",
        operation: "notification_provider_save",
        request,
        challengeId: "challenge-1",
        nonce: "n".repeat(43),
        method: "password",
        password: "synthetic-admin-login-password",
      },
    });
  });

  it("stops at a refused challenge without attempting a proof", async () => {
    mocks.challenge.mockResolvedValue(
      new Response("step_up_unavailable", { status: 403 }),
    );
    await expect(
      proveIdentityOperation(
        { operation: "scim_token_revoke", connectionId: "conn-1", version: 2 },
        { method: "backup_code", secret: "code" },
      ),
    ).rejects.toMatchObject({ status: 403, kind: "step_up" });
    expect(mocks.prove).not.toHaveBeenCalled();
  });

  it("surfaces a version conflict from the challenge with the current version", async () => {
    mocks.challenge.mockResolvedValue(
      new Response(
        JSON.stringify({ message: "version_conflict", version: 12 }),
        {
          status: 409,
        },
      ),
    );
    await expect(
      proveIdentityOperation(
        { operation: "scim_token_rotate", connectionId: "conn-1", version: 2 },
        { method: "totp", secret: "123456" },
      ),
    ).rejects.toMatchObject({ kind: "conflict", currentVersion: 12 });
  });
  it.each(["oidc_group_mapping_create", "oidc_group_mapping_update"] as const)(
    "binds %s to its exact operation request",
    async (operation) => {
      const request = { configVersion: 7, enabled: false };
      const binding =
        operation === "oidc_group_mapping_update"
          ? { operation, connectionId: "conn/1", mappingId: "map/1", request }
          : {
              operation,
              connectionId: "conn/1",
              request: {
                ...request,
                externalGroupId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
                externalGroupNameSnapshot: null,
                scope: "organisation" as const,
                roleId: "customer",
              },
            };
      await proveIdentityOperation(binding, {
        method: "totp",
        secret: "123456",
      });
      expect(mocks.challenge.mock.calls[0][0]).toEqual({
        json: { kind: "operation", ...binding },
      });
      expect(mocks.prove.mock.calls[0][0]).toEqual({
        json: {
          kind: "operation",
          ...binding,
          challengeId: "challenge-1",
          nonce: "n".repeat(43),
          method: "totp",
          code: "123456",
        },
      });
    },
  );
});

describe("sendEmailOtpStepUpCode", () => {
  it("captures the response Date header alongside expiresAt and falls back to null when absent", async () => {
    mocks.emailOtpSend.mockResolvedValueOnce(
      new Response(JSON.stringify({ expiresAt: "2026-12-14T10:05:00.000Z" }), {
        status: 200,
        headers: { Date: "Mon, 14 Dec 2026 10:00:00 GMT" },
      }),
    );

    await expect(
      sendEmailOtpStepUpCode({ operation: "secrets_rotate" }),
    ).resolves.toEqual({
      challengeId: "challenge-1",
      nonce: "n".repeat(43),
      expiresAt: "2026-12-14T10:05:00.000Z",
      serverDate: "Mon, 14 Dec 2026 10:00:00 GMT",
    });

    mocks.emailOtpSend.mockResolvedValueOnce(
      new Response(JSON.stringify({ expiresAt: "2026-12-14T10:05:00.000Z" }), {
        status: 200,
      }),
    );

    await expect(
      resendEmailOtpStepUpCode({
        challengeId: "challenge-1",
        nonce: "n".repeat(43),
      }),
    ).resolves.toEqual({
      challengeId: "challenge-1",
      nonce: "n".repeat(43),
      expiresAt: "2026-12-14T10:05:00.000Z",
      serverDate: null,
    });
  });
});
