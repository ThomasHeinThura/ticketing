import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  appendAuditLog: vi.fn(),
  execute: vi.fn(),
  transaction: vi.fn(),
}));

vi.mock("../../../apps/api/src/database", () => ({
  default: { transaction: mocks.transaction },
}));
vi.mock("../../../apps/api/src/audit/audit-writer", () => ({
  appendAuditLog: mocks.appendAuditLog,
}));

import { suppressHistoricalImmediateEmailBacklog } from "../../../apps/api/src/notification/historical-backlog.repository";

const input = {
  cutoff: new Date("2026-11-01T00:00:00Z"),
  deliveryIds: ["delivery-1", "delivery-2"],
  actorId: "actor-1",
  reason: "approved_v210_backlog_repair",
  traceId: "trace-1",
} as const;

describe("historical immediate-email backlog suppression", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.execute.mockResolvedValue({
      rows: [{ id: "delivery-1" }, { id: "delivery-2" }],
    });
    mocks.appendAuditLog.mockResolvedValue({ id: "audit-1" });
    mocks.transaction.mockImplementation(async (callback) =>
      callback({ execute: mocks.execute }),
    );
  });

  it("requires an explicit non-empty delivery manifest, valid cutoff, actor and reason", async () => {
    for (const bad of [
      { ...input, deliveryIds: [] },
      { ...input, deliveryIds: ["delivery-1", ""] },
      { ...input, cutoff: new Date("invalid") },
      { ...input, cutoff: "2026-02-30T00:00:00Z" },
      { ...input, actorId: "" },
      { ...input, reason: "" },
      { ...input, eventKind: "work_item.commented" },
    ])
      await expect(
        suppressHistoricalImmediateEmailBacklog(bad),
      ).rejects.toThrow(TypeError);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("accepts a newly enabled parity event or all eligible event kinds", async () => {
    await suppressHistoricalImmediateEmailBacklog({
      ...input,
      eventKind: "sla.breached",
    });
    await suppressHistoricalImmediateEmailBacklog({
      ...input,
      eventKind: null,
    });
    expect(mocks.transaction).toHaveBeenCalledTimes(2);
  });

  it("updates only manifest IDs through the verified pending non-digest predicate and audits them", async () => {
    await expect(
      suppressHistoricalImmediateEmailBacklog(input),
    ).resolves.toEqual({
      suppressed: 2,
      deliveryIds: ["delivery-1", "delivery-2"],
      auditId: "audit-1",
      auditIds: ["audit-1"],
    });
    expect(mocks.transaction).toHaveBeenCalledOnce();
    expect(mocks.execute).toHaveBeenCalledOnce();
    expect(mocks.appendAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ execute: mocks.execute }),
      expect.objectContaining({
        action: "bulk.performed",
        actorId: "actor-1",
        actorType: "person",
        entityType: "notification_delivery",
        before: expect.objectContaining({
          manifestDeliveryIds: ["delivery-1", "delivery-2"],
        }),
        after: expect.objectContaining({
          suppressedDeliveryIds: ["delivery-1", "delivery-2"],
          reason: "approved_v210_backlog_repair",
        }),
      }),
    );
  });

  it("propagates an audit failure inside the same transaction instead of returning a suppression", async () => {
    const failure = new Error("audit unavailable");
    mocks.appendAuditLog.mockRejectedValue(failure);
    await expect(suppressHistoricalImmediateEmailBacklog(input)).rejects.toBe(
      failure,
    );
    expect(mocks.execute).toHaveBeenCalledOnce();
    expect(mocks.appendAuditLog).toHaveBeenCalledOnce();
  });
});
