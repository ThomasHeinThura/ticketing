import type { PolicyMap } from "@taskdesk/permissions";

export const factorStatusPolicies = {
  "GET /api/me/csrf-token": {
    authenticated: true,
    self: true,
    sessionOnly: true,
    personParam: {
      exempt: "no_person_parameter",
      reason:
        "returns a short-lived CSRF token bound to the current agent session",
    },
  },
  "GET /api/portal/csrf-token": {
    authenticated: true,
    self: true,
    sessionOnly: true,
    personParam: {
      exempt: "no_person_parameter",
      reason:
        "returns only a short-lived CSRF token bound to the current customer session and portal origin",
    },
  },
  "GET /api/me/security/factors": {
    authenticated: true,
    self: true,
    sessionOnly: true,
    personParam: {
      exempt: "no_person_parameter",
      reason:
        "returns only the current agent or customer session user's factor and local-password status",
    },
  },
  "POST /api/me/security/password": {
    authenticated: true,
    self: true,
    sessionOnly: true,
    elevated: true,
    personParam: {
      exempt: "no_person_parameter",
      reason:
        "sets an initial local password on the signed-in session user's own account when none exists",
    },
  },
  "POST /api/auth/two-factor/enable": {
    authenticated: true,
    self: true,
    sessionOnly: true,
    elevated: true,
    personParam: {
      exempt: "no_person_parameter",
      reason:
        "enables an authenticator only for the signed-in session user's own account",
    },
  },
  "POST /api/me/step-up/challenges": {
    authenticated: true,
    sessionOnly: true,
    self: true,
    personParam: {
      exempt: "no_person_parameter",
      reason: "challenge is bound to the current session's own active person",
    },
  },
  "POST /api/me/step-up/email-otp/send": {
    authenticated: true,
    sessionOnly: true,
    self: true,
    personParam: {
      exempt: "no_person_parameter",
      reason:
        "sends a 6-digit step-up verification code to the current session's own verified email",
    },
  },
  "POST /api/me/step-up/sso/start": {
    authenticated: true,
    sessionOnly: true,
    self: true,
    personParam: {
      exempt: "no_person_parameter",
      reason:
        "SSO reauthentication is bound to the current session's own challenge and person",
    },
  },
  "POST /api/me/step-up/sso/status": {
    authenticated: true,
    sessionOnly: true,
    self: true,
    personParam: {
      exempt: "no_person_parameter",
      reason: "returns only the current session's own SSO challenge status",
    },
  },
  "POST /api/me/step-up": {
    authenticated: true,
    sessionOnly: true,
    self: true,
    personParam: {
      exempt: "no_person_parameter",
      reason: "proof is bound to the current session's own active person",
    },
  },
} as const satisfies PolicyMap;
