import { describe, expect, it } from "vitest";
import {
  auth,
  authForHost,
  configuredAgentSocialProviders,
  configuredSocialProviders,
  isCustomerInviteSignUpEndpoint,
  isCustomerLocalAuthEndpoint,
  portalAuth,
  resolveLocalAuthProviders,
} from "../../../apps/api/src/auth";

describe("portal-bound authentication configuration", () => {
  it("explicitly enforces origin checks on both auth instances", () => {
    expect(auth.options.advanced?.disableOriginCheck).toBe(false);
    expect(portalAuth.options.advanced?.disableOriginCheck).toBe(false);
  });

  it("uses distinct __Host session cookies with host-only secure attributes", () => {
    const agentCookie = auth.options.advanced?.cookies?.session_token;
    const portalCookie = portalAuth.options.advanced?.cookies?.session_token;

    expect(agentCookie?.name).toBe("__Host-tdk_agent_session");
    expect(portalCookie?.name).toBe("__Host-tdk_portal_session");
    for (const cookie of [agentCookie, portalCookie]) {
      expect(cookie?.attributes).toMatchObject({
        secure: true,
        httpOnly: true,
        sameSite: "lax",
        path: "/",
      });
    }
    expect(auth.options.advanced?.useSecureCookies).toBe(false);
    expect(portalAuth.options.advanced?.useSecureCookies).toBe(false);
  });

  it("selects an auth instance only for its configured request host", () => {
    expect(authForHost("localhost:5173")).toBe(auth);
    expect(authForHost("portal.localhost:5174")).toBe(portalAuth);
    expect(authForHost("localhost:5174")).toBeNull();
    expect(authForHost("localhost:5175")).toBeNull();
  });

  it("keeps trusted origins and social providers scoped to the agent instance", () => {
    expect(auth.options.trustedOrigins).toEqual(["http://localhost:5173"]);
    expect(portalAuth.options.trustedOrigins).toEqual([
      "http://portal.localhost:5174",
    ]);
    expect(Object.keys(portalAuth.options.socialProviders ?? {})).toEqual([]);
    expect(Object.keys(auth.options.socialProviders ?? {}).sort()).toEqual(
      Object.keys(configuredAgentSocialProviders()).sort(),
    );
    expect(auth.options.emailAndPassword?.enabled).toBe(true);
    expect(portalAuth.options.emailAndPassword?.enabled).toBe(false);
  });
});

describe("portal-scoped local auth providers", () => {
  it("keeps customer auth closed until an enabled customer-scoped provider exists", () => {
    expect(resolveLocalAuthProviders("customer", [])).toEqual({
      password: false,
      magicLink: false,
      emailOtp: false,
    });
    expect(
      resolveLocalAuthProviders("agent", [
        {
          pluginId: "auth.password",
          enabled: true,
          scope: "instance",
          portalScope: "customer",
        },
      ]),
    ).toMatchObject({ password: true, magicLink: true });
    expect(
      resolveLocalAuthProviders("customer", [
        {
          pluginId: "auth.password",
          enabled: true,
          scope: "instance",
          portalScope: "agent",
        },
      ]),
    ).toEqual({ password: false, magicLink: false, emailOtp: false });
    expect(
      resolveLocalAuthProviders("customer", [
        {
          pluginId: "auth.password",
          enabled: true,
          scope: "instance",
          portalScope: "customer",
        },
        {
          pluginId: "auth.magic-link",
          enabled: true,
          scope: "instance",
          portalScope: "both",
        },
      ]),
    ).toEqual({ password: true, magicLink: true, emailOtp: false });
  });

  it("dispatches only the configured local sign-in endpoints", () => {
    const providers = { password: true, magicLink: true, emailOtp: true };
    expect(
      isCustomerLocalAuthEndpoint("POST", "/api/auth/sign-in/email", providers),
    ).toBe(true);
    expect(
      isCustomerLocalAuthEndpoint(
        "POST",
        "/api/auth/sign-in/magic-link",
        providers,
      ),
    ).toBe(true);
    expect(
      isCustomerLocalAuthEndpoint(
        "GET",
        "/api/auth/magic-link/verify",
        providers,
      ),
    ).toBe(true);
    expect(
      isCustomerLocalAuthEndpoint(
        "POST",
        "/api/auth/email-otp/send-verification-otp",
        providers,
      ),
    ).toBe(true);
    expect(
      isCustomerLocalAuthEndpoint(
        "POST",
        "/api/auth/sign-in/email-otp",
        providers,
      ),
    ).toBe(true);
    expect(
      isCustomerLocalAuthEndpoint("POST", "/api/auth/sign-up/email", providers),
    ).toBe(false);
    expect(
      isCustomerLocalAuthEndpoint("GET", "/api/auth/list-accounts", providers),
    ).toBe(false);
  });

  it("admits the invitation-gated sign-up only while the customer password provider is on", () => {
    const on = { password: true, magicLink: false, emailOtp: false };
    const off = { password: false, magicLink: true, emailOtp: true };
    expect(
      isCustomerInviteSignUpEndpoint("POST", "/api/auth/sign-up/email", on),
    ).toBe(true);
    expect(
      isCustomerInviteSignUpEndpoint("POST", "/api/auth/sign-up/email", off),
    ).toBe(false);
    expect(
      isCustomerInviteSignUpEndpoint("GET", "/api/auth/sign-up/email", on),
    ).toBe(false);
    expect(
      isCustomerInviteSignUpEndpoint("POST", "/api/auth/sign-in/email", on),
    ).toBe(false);
  });

  it("preserves the agent password break-glass provider", () => {
    expect(() =>
      resolveLocalAuthProviders("agent", [
        {
          pluginId: "auth.password",
          enabled: false,
          scope: "instance",
          portalScope: "agent",
        },
      ]),
    ).toThrow("auth.password must remain enabled for the agent portal.");
  });
});

describe("social providers", () => {
  it("omits empty credentials and includes configured credentials", () => {
    expect(
      configuredSocialProviders({ google: { clientId: "", clientSecret: "" } }),
    ).toEqual({});
    expect(
      configuredSocialProviders({
        discord: { clientId: "id", clientSecret: "secret" },
      }),
    ).toEqual({
      discord: { clientId: "id", clientSecret: "secret" },
    });
  });

  it("keeps only providers with both a client id and a client secret", () => {
    expect(
      configuredSocialProviders({
        github: { clientId: " id ", clientSecret: "secret\n" },
        google: { clientId: "id", clientSecret: "  " },
        discord: { clientId: "", clientSecret: "secret" },
      }),
    ).toEqual({ github: { clientId: "id", clientSecret: "secret" } });
  });
});
