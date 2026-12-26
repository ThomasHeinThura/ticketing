import { describe, expect, it } from "vitest";
import {
  reportBuilderFilter,
  reportBuilderGroupsForEntity,
  validateCustomWindow,
} from "./report-builder";

describe("tier 3 report builder groups", () => {
  it("offers epic grouping for work items only", () => {
    expect(reportBuilderGroupsForEntity("work_item")).toContain("epic");
    expect(reportBuilderGroupsForEntity("time_entry")).not.toContain("epic");
  });
});

describe("tier 3 report builder sla events and filters", () => {
  const chosen = {
    window: "30" as const,
    from: "",
    to: "",
    projectId: "project-1",
    priority: "high",
    stateGroup: "started",
    stateId: "state-1",
  };

  it("offers the SLA clock groups and no work item only grouping", () => {
    expect(reportBuilderGroupsForEntity("sla_event")).toEqual([
      "state",
      "metric",
      "project",
      "priority",
      "type",
      "week",
    ]);
  });

  it("sends project and priority but never state filters for time entries", () => {
    expect(reportBuilderFilter("time_entry", chosen)).toEqual({
      window: "30",
      projectId: "project-1",
      priority: "high",
    });
  });

  it.each(["work_item", "sla_event"] as const)(
    "sends project, priority and state for %s",
    (entity) => {
      expect(reportBuilderFilter(entity, chosen)).toEqual({
        window: "30",
        projectId: "project-1",
        priority: "high",
        stateGroup: "started",
        stateId: "state-1",
      });
    },
  );

  it("sends the two days only with a custom window", () => {
    const dates = { ...chosen, from: "2026-10-01", to: "2026-10-31" };
    expect(reportBuilderFilter("work_item", dates)).not.toHaveProperty("from");
    expect(
      reportBuilderFilter("work_item", { ...dates, window: "custom" }),
    ).toMatchObject({
      window: "custom",
      from: "2026-10-01",
      to: "2026-10-31",
    });
  });
});

describe("custom window rule, as the server applies it", () => {
  it.each([
    ["", "", "incomplete"],
    ["2026-10-01", "", "incomplete"],
    ["", "2026-10-01", "incomplete"],
    ["2026-02-30", "2026-03-01", "incomplete"],
    ["1 Oct 2026", "2026-10-02", "incomplete"],
    ["2026-10-01", "2026-10-01", null],
    // 2024 is a leap year: 366 days with both ends.
    ["2024-01-01", "2024-12-31", null],
    ["2026-01-01", "2027-01-01", null],
    ["2026-10-02", "2026-10-01", "window_order"],
    ["2026-01-01", "2027-01-02", "window_too_long"],
  ])("from %s to %s is %s", (from, to, expected) => {
    expect(validateCustomWindow(from, to)).toBe(expected);
  });
});
