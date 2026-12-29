import { describe, expect, it } from "vitest";
import { reportEnvelopeSchema } from "../../../apps/api/src/report/response";
import { applyOpenBody } from "../../../apps/api/src/sla-policy/schema";

describe("report and SLA request contracts", () => {
  it("bounds activation requests and defaults dry run and limit", () => {
    expect(applyOpenBody.parse({ workspaceId: "w" })).toEqual({
      workspaceId: "w",
      dryRun: false,
      limit: 500,
    });
    for (const limit of [0, 501, 1.5])
      expect(applyOpenBody.safeParse({ workspaceId: "w", limit }).success).toBe(
        false,
      );
    expect(
      applyOpenBody.safeParse({ workspaceId: "w", projectId: "\u0000" })
        .success,
    ).toBe(false);
  });
  it("keeps chart extensions optional while the chart type stays closed", () => {
    const chart = reportEnvelopeSchema.shape.chart.unwrap();
    const base = { type: "bar", unit: "count", categories: [], series: [] };
    expect(chart.safeParse(base).success).toBe(true);
    expect(
      chart.safeParse({
        ...base,
        display: "stacked",
        targetLine: { value: 95, label: "Target" },
      }).success,
    ).toBe(true);
    expect(chart.safeParse({ ...base, type: "stacked" }).success).toBe(false);
  });
});
