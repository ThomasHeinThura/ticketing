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

  it("registers all three configured providers on staff auth and advertises each flag", async () => {
    vi.stubEnv("GITHUB_OAUTH_CLIENT_ID", "github-id");
    vi.stubEnv("GITHUB_OAUTH_CLIENT_SECRET", "github-secret");
    vi.stubEnv("GOOGLE_CLIENT_ID", "google-id");
    vi.stubEnv("GOOGLE_CLIENT_SECRET", "google-secret");
    vi.stubEnv("DISCORD_CLIENT_ID", "discord-id");
    vi.stubEnv("DISCORD_CLIENT_SECRET", "discord-secret");
    vi.resetModules();
    const { auth, portalAuth } = await import("../../../apps/api/src/auth");
    const { default: getSettings } = await import(
      "../../../apps/api/src/utils/get-settings"
    );
    expect(Object.keys(auth.options.socialProviders ?? {}).sort()).toEqual([
      "discord",
      "github",
      "google",
    ]);
    expect(auth.options.socialProviders?.github?.scope).toEqual(["user:email"]);
    expect(Object.keys(portalAuth.options.socialProviders ?? {})).toEqual([]);
    expect(await getSettings()).toMatchObject({
      hasGithubSignIn: true,
      hasGoogleSignIn: true,
      hasDiscordSignIn: true,
    });
  });
});
