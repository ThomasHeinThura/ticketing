import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  portalState: "on" as "on" | "off" | "unknown" | null,
  requestDownloadCalls: 0,
}));

vi.mock("../../../apps/api/src/permissions/resolve-identity", () => ({
  resolveIdentity: async () => ({
    side: "customer" as const,
    personId: "person-a",
    organisationId: "org-a",
  }),
}));

vi.mock("../../../apps/api/src/feature-flag/enforce", () => ({
  customerPortalStateForUser: async () => state.portalState,
  customerPortalStateForSubmission: async () => "on" as const,
}));

vi.mock("../../../apps/api/src/intake/portal-requests", () => ({
  resolvePortalRequestDownload: async () => {
    state.requestDownloadCalls += 1;
    return {
      id: "att-1",
      objectKey: "workspace/ws1/work-item/wi1/attachment/att-1/report.pdf",
      filename: "report.pdf",
      mimeType: "application/pdf",
      size: 128,
    };
  },
}));

const { resolvePortalDownload } = await import(
  "../../../apps/api/src/storage/portal-download-reach"
);

describe("resolvePortalDownload per-organisation portal gate", () => {
  beforeEach(() => {
    state.portalState = "on";
    state.requestDownloadCalls = 0;
  });

  it("refuses scope=request downloads when the customer organisation portal flag is off or unknown", async () => {
    for (const portalState of ["off", "unknown"] as const) {
      state.portalState = portalState;
      const result = await resolvePortalDownload({
        scope: "request",
        ref: "SUP-1",
        id: "att-1",
        personId: "person-a",
        userId: "user-a",
      });
      expect(result).toBeNull();
      expect(state.requestDownloadCalls).toBe(0);
    }
  });

  it("allows scope=request downloads when the customer organisation portal flag is on", async () => {
    state.portalState = "on";
    const result = await resolvePortalDownload({
      scope: "request",
      ref: "SUP-1",
      id: "att-1",
      personId: "person-a",
      userId: "user-a",
    });
    expect(result?.id).toBe("att-1");
    expect(state.requestDownloadCalls).toBe(1);
  });
});
