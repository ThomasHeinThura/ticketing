import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveAvatarSrc } from "./resolve-avatar-src";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("resolveAvatarSrc", () => {
  it("points an uploaded avatar at the API origin", () => {
    vi.stubEnv("VITE_API_URL", "https://api.example.com");

    expect(resolveAvatarSrc("/api/user/avatar/abc123")).toBe(
      "https://api.example.com/api/user/avatar/abc123",
    );
  });

  it("drops legacy provider-hosted avatars so initials show", () => {
    expect(
      resolveAvatarSrc("https://avatars.githubusercontent.com/u/1"),
    ).toBeUndefined();
    expect(resolveAvatarSrc("//lh3.googleusercontent.com/a")).toBeUndefined();
  });

  it("keeps inline upload previews", () => {
    expect(resolveAvatarSrc("blob:http://localhost/abc")).toBe(
      "blob:http://localhost/abc",
    );
    expect(resolveAvatarSrc("data:image/png;base64,AA==")).toBe(
      "data:image/png;base64,AA==",
    );
  });

  it.each([
    " https://evil.example/a.png",
    "https:\t//evil.example/a.png",
    "/\\evil.example/a.png",
    "/api/user/avatar/../../evil",
    "/api/user/avatar/%2e%2e/evil",
    `${window.location.origin}/x.png`,
    "javascript:alert(1)",
  ])("drops non-canonical avatar URL %j", (src) => {
    expect(resolveAvatarSrc(src)).toBeUndefined();
  });

  it("passes through empty and undefined values", () => {
    expect(resolveAvatarSrc("")).toBe("");
    expect(resolveAvatarSrc(undefined)).toBeUndefined();
  });
});
