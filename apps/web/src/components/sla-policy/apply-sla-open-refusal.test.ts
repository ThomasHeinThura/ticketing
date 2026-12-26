import { afterEach, describe, expect, it, vi } from "vitest";

const apiFetch = vi.hoisted(() => vi.fn());
vi.mock("@taskdesk/libs", () => ({ apiFetch, client: {} }));

import { applySlaPoliciesToOpenItems } from "@/fetchers/sla-policy";

afterEach(() => apiFetch.mockReset());

describe("a refused apply-open keeps the server's code", () => {
  // Hono answers an HTTPException below 500 with its message as plain text.
  it.each([
    ["idempotency_key_in_flight", "idempotency_key_in_flight"],
    [
      "sla_policy_replay_result_unavailable",
      "sla_policy_replay_result_unavailable",
    ],
    ['{"message":"from_message"}', "from_message"],
    ['{"error":"from_error"}', "from_error"],
    ['{"code":"from_code"}', "from_code"],
    ["{}", "Failed to apply SLA policies"],
    ["", "Failed to apply SLA policies"],
  ])("reads %s", async (body, message) => {
    apiFetch.mockResolvedValue(new Response(body, { status: 409 }));
    await expect(
      applySlaPoliciesToOpenItems({ workspaceId: "workspace-1" }),
    ).rejects.toMatchObject({ status: 409, message });
  });
});
