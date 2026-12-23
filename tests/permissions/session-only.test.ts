import {
  CREDENTIAL_KINDS,
  evaluatePolicy,
  type PolicyRegistry,
  sessionOnlyRoutes,
  workspaceScopeFromRow,
} from "@taskdesk/permissions";
import { beforeAll, describe, expect, it } from "vitest";
import { loadPolicyRegistry } from "./api-app";
import { identityFor, MATRIX_TARGET } from "./matrix-fixture";

/**
 * Session-only routes, enumerated **from the `sessionOnly` field** in the registry — never from
 * a second hand-kept list, which is how the two would drift.
 *
 * The credential check runs before the route's policy, so a session-only route never reaches
 * the pending-action layer at all: an API key, an `is_mcp` key or an impersonation session is
 * refused `403 session_required`.
 */

describe("session-only routes", () => {
  let registry: PolicyRegistry;
  let routeKeys: string[];

  beforeAll(async () => {
    registry = await loadPolicyRegistry();
    routeKeys = sessionOnlyRoutes(registry);
  }, 120_000);

  it("takes its cases from the registry", () => {
    expect(routeKeys).toEqual(
      registry.entries
        .filter((entry) => entry.policy.sessionOnly === true)
        .map((entry) => entry.routeKey),
    );
  });

  it("refuses every non-session credential, and accepts a browser session", () => {
    for (const routeKey of routeKeys) {
      const entry = registry.get(routeKey);
      if (entry === undefined) throw new Error(`${routeKey} vanished`);

      for (const credential of CREDENTIAL_KINDS) {
        const decision = evaluatePolicy(entry.policy, {
          identity: { ...identityFor("owner"), credential },
          target: MATRIX_TARGET,
          inReach: true,
        });
        if (credential === "session") {
          expect(
            decision.allowed || (!decision.allowed && decision.status !== 403),
            `${routeKey} on a session`,
          ).toBe(true);
          continue;
        }
        expect(decision, `${routeKey} on ${credential}`).toMatchObject({
          allowed: false,
          status: 403,
          code: "session_required",
        });
      }
    }
  });

  it("marks exactly the six reviewed routes for the remote OAuth MCP exception", () => {
    const expected = [
      "GET /api/workspace/{workspaceId}/project-settings",
      "PATCH /api/workspace/{workspaceId}/project-settings",
      "POST /api/workspace/{workspaceId}/members",
      "POST /api/workspace/{workspaceId}/invitations",
      "POST /api/workspace/{workspaceId}/customer-organisations",
      "PATCH /api/workspace/{workspaceId}/customer-organisations/{id}",
    ].sort();
    const flagged = registry.entries
      .filter((entry) => entry.policy.allowRemoteMcpOAuth === true)
      .map((entry) => entry.routeKey)
      .sort();
    expect(flagged).toEqual(expected);
    for (const routeKey of flagged) {
      const entry = registry.get(routeKey);
      expect(entry?.policy.sessionOnly, routeKey).toBe(true);
      expect(entry?.kind, routeKey).not.toBe("public");
    }
  });

  it("keeps the adjacent membership, invitation, role, state and organisation routes browser-session-only", () => {
    const adjacent = [
      "DELETE /api/workspace/{workspaceId}/members/{userId}",
      "PATCH /api/workspace/{workspaceId}/members/{userId}/role",
      "POST /api/workspace/{workspaceId}/invitations/{invitationId}/copy-link",
      "GET /api/workspace/{workspaceId}/customer-organisations/manage",
      "POST /api/workspace/{workspaceId}/customer-organisations/{id}/suspend",
      "POST /api/workspace/{workspaceId}/customer-organisations/{id}/unsuspend",
      "GET /api/workspace/{workspaceId}/roles",
      "GET /api/workspace/{workspaceId}/state-templates",
      "POST /api/workspace/{workspaceId}/state-templates",
    ];
    for (const routeKey of adjacent) {
      const entry = registry.get(routeKey);
      expect(entry, routeKey).toBeDefined();
      expect(entry?.policy.sessionOnly, routeKey).toBe(true);
      expect(entry?.policy.allowRemoteMcpOAuth, routeKey).not.toBe(true);
    }
  });

  it("evaluates the exception only for a remote OAuth MCP transport credential", () => {
    const routeKey = "GET /api/workspace/{workspaceId}/project-settings";
    const entry = registry.get(routeKey);
    if (entry === undefined) throw new Error(`${routeKey} vanished`);
    const remote = evaluatePolicy(entry.policy, {
      identity: {
        ...identityFor("owner"),
        credential: "mcp_key",
        keyCapabilities: ["workspace:manage_settings"],
      },
      target: MATRIX_TARGET,
      scope: workspaceScopeFromRow({ workspaceId: "ws-matrix" }),
      inReach: true,
      remoteMcpOAuth: true,
    });
    expect(remote.allowed).toBe(true);

    for (const credential of ["api_key", "impersonation"] as const) {
      expect(
        evaluatePolicy(entry.policy, {
          identity: { ...identityFor("owner"), credential },
          target: MATRIX_TARGET,
          inReach: true,
          remoteMcpOAuth: true,
        }),
      ).toMatchObject({
        allowed: false,
        status: 403,
        code: "session_required",
      });
    }
    expect(
      evaluatePolicy(entry.policy, {
        identity: { ...identityFor("owner"), credential: "mcp_key" },
        target: MATRIX_TARGET,
        inReach: true,
      }),
    ).toMatchObject({
      allowed: false,
      status: 403,
      code: "session_required",
    });
  });

  it("never marks a public route session-only", () => {
    // The registry refuses this shape outright; asserted here so the reason is recorded where a
    // reader is looking for it.
    for (const entry of registry.entries) {
      if (entry.kind !== "public") continue;
      expect(entry.policy.sessionOnly, entry.routeKey).not.toBe(true);
    }
  });
});
