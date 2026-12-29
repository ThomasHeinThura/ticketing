import { apiFetch } from "@taskdesk/libs";
import { describe, expect, it, vi } from "vitest";
import { getPortalNotifications } from "./portal-notifications";

vi.mock("@taskdesk/libs", () => ({ apiFetch: vi.fn() }));

describe("getPortalNotifications", () => {
  it("reads the v2 inbox and passes through a kind it does not know", async () => {
    const page = {
      data: [{ id: "n-1", kind: "release.published", targetKind: "release" }],
      unreadCount: 1,
      hasMore: false,
      nextCursor: null,
    };
    vi.mocked(apiFetch).mockResolvedValue(Response.json(page));
    expect(await getPortalNotifications({ limit: 1 })).toEqual(page);
    expect(vi.mocked(apiFetch).mock.calls[0]?.[0]).toContain(
      "/portal/notification/v2/inbox?limit=1",
    );
  });
});
