import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../apps/api/src/notification-provider/runtime", () => ({
  isRuntimeSmtpConfigured: vi.fn().mockResolvedValue(false),
}));
vi.mock("../../../apps/api/src/instance/branding/repository", () => ({
  buildBrandingLogoUrl: vi.fn().mockReturnValue(null),
  findCurrentInstanceBrandingLogoId: vi.fn().mockResolvedValue(null),
}));
vi.mock("../../../apps/api/src/instance/settings/repository", () => ({
  findInstanceTimezone: vi.fn().mockResolvedValue("UTC"),
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("social sign-in settings", () => {
  it("omits whitespace-only credentials from registration and settings", async () => {
    vi.stubEnv("GOOGLE_CLIENT_ID", "id");
    vi.stubEnv("GOOGLE_CLIENT_SECRET", "  ");
    vi.stubEnv("DISCORD_CLIENT_ID", "  ");
    vi.stubEnv("DISCORD_CLIENT_SECRET", "secret");
    vi.resetModules();
    const { auth } = await import("../../../apps/api/src/auth");
    const { default: getSettings } = await import(
      "../../../apps/api/src/utils/get-settings"
    );
    expect(auth.options.socialProviders?.google).toBeUndefined();
    expect(auth.options.socialProviders?.discord).toBeUndefined();
    expect(await getSettings()).toMatchObject({
      hasGoogleSignIn: false,
      hasDiscordSignIn: false,
    });
  });
});
