import type { PolicyMap } from "@taskdesk/permissions";

export const agentSignInConnectionsPolicies = {
  "GET /api/identity/sign-in-connections": {
    public: true,
    reason:
      "agent-host-only, anonymous-rate-limited list of enabled staff SSO buttons; id, display name and kind only",
  },
} as const satisfies PolicyMap;
