import { describe, expect, it } from "vitest";
import {
  reportBuilderFilter,
  reportBuilderGroupsForEntity,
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

  it("never sends item filters for time entries", () => {
    expect(reportBuilderFilter("time_entry", chosen)).toEqual({
      window: "30",
      projectId: "project-1",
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
