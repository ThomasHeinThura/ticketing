import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  limit: vi.fn(),
  magic: vi.fn(),
  otp: vi.fn(),
}));
vi.mock("../../../apps/api/src/auth/password-reset", async (load) => ({
  ...(await load<object>()),
  consumeResetAddressLimit: mocks.limit,
}));
vi.mock("../../../apps/api/src/auth/repository", async (load) => ({
  ...(await load<object>()),
  getAuthUserLocale: vi.fn().mockResolvedValue([]),
}));
vi.mock("../../../packages/email/dist/index.js", async (load) => ({
  ...(await load<object>()),
  sendMagicLinkEmail: mocks.magic,
  sendOtpEmail: mocks.otp,
}));

import { auth } from "../../../apps/api/src/auth";

const post = (instance: typeof auth, path: string, body: object) =>
  instance.handler(
    new Request(`http://localhost:5173/api/auth${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "http://localhost:5173",
      },
      body: JSON.stringify(body),
    }),
  );

beforeEach(() => {
  vi.clearAllMocks();
  mocks.limit.mockResolvedValue(false);
});

describe("sign-in mail address budget", () => {
  it.each([
    [
      "/sign-in/magic-link",
      { email: "a@example.test" },
      { status: true },
      "magic-link-address",
      mocks.magic,
    ],
    [
      "/email-otp/send-verification-otp",
      { email: "a@example.test", type: "sign-in" },
      { success: true },
      "email-otp-address",
      mocks.otp,
    ],
  ] as const)(
    "%s skips the mail over budget and answers the public success body",
    async (path, body, expected, purpose, sender) => {
      const response = await post(auth, path, body);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(expected);
      expect(mocks.limit).toHaveBeenCalledWith(
        body.email,
        expect.any(String),
        purpose,
      );
      expect(sender).not.toHaveBeenCalled();
    },
  );
});
