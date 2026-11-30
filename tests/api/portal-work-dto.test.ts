import { describe, expect, it } from "vitest";
import {
  portalWorkCardSchema,
  portalWorkQuerySchema,
  portalWorkResponseSchema,
} from "../../apps/api/src/project/portal-work-schema";

const card = {
  ref: "SUB-1",
  source: "submission",
  title: "Reset my password",
  status: "in_progress",
  priority: "high",
  typeName: "Support",
  startDate: null,
  dueDate: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-11-30T00:00:00.000Z",
  createdBy: { name: "Alice", isYou: false },
  raisedBySupport: false,
};

describe("portal work card", () => {
  it("has no assignee, internal comment, time, rate, sla, status note, label or staff email field", () => {
    // Everything a case row, a work item or the activity feed could carry is stripped.
    const parsed = portalWorkCardSchema.parse({
      ...card,
      assigneeId: "staff-1",
      assignee: { name: "Sam", email: "sam@example.test" },
      internalComments: ["do not tell the customer"],
      timeMinutes: 90,
      rate: 120,
      slaPolicyId: "sla-1",
      statusNote: "INTERNAL: slow customer",
      labels: ["escalated"],
      stateName: "Waiting for L2",
      requesterEmail: "staff@example.test",
    });
    expect(Object.keys(parsed).sort()).toEqual(
      [
        "createdBy",
        "dueDate",
        "priority",
        "raisedBySupport",
        "ref",
        "source",
        "startDate",
        "status",
        "title",
        "typeName",
        "updatedAt",
      ].sort(),
    );
    expect(JSON.stringify(parsed)).not.toMatch(
      /sam@|staff@|INTERNAL|Waiting for L2|escalated/u,
    );
  });

  it("only speaks the customer status vocabulary", () => {
    expect(
      portalWorkCardSchema.safeParse({ ...card, status: "Waiting for L2" })
        .success,
    ).toBe(false);
  });

  it("is the one shape in a list and in a board column", () => {
    const list = portalWorkResponseSchema.parse({
      view: "list",
      items: [{ ...card, assigneeId: "x" }],
      nextCursor: null,
    });
    const board = portalWorkResponseSchema.parse({
      view: "board",
      columns: [
        {
          status: "in_progress",
          count: 1,
          items: [{ ...card, assigneeId: "x" }],
          nextCursor: null,
        },
      ],
    });
    expect(JSON.stringify(list)).not.toContain("assigneeId");
    expect(JSON.stringify(board)).not.toContain("assigneeId");
  });
});

describe("portal work query", () => {
  it("defaults to the list view", () => {
    expect(portalWorkQuerySchema.parse({}).view).toBe("list");
  });

  it.each([
    ["limit=0", { limit: "0" }],
    ["limit=101", { limit: "101" }],
    ["a non numeric limit", { limit: "ten" }],
    ["an unknown status", { status: "waiting_for_l2" }],
    ["an unknown view", { view: "gantt" }],
    ["a NUL byte in the search text", { q: "bad\u0000text" }],
    ["an oversized search text", { q: "a".repeat(201) }],
    ["an oversized cursor", { cursor: "a".repeat(2049) }],
  ])("rejects %s", (_name, query) => {
    expect(portalWorkQuerySchema.safeParse(query).success).toBe(false);
  });

  it("accepts the bounds and a search text with SQL wildcards", () => {
    expect(portalWorkQuerySchema.parse({ limit: "1" }).limit).toBe(1);
    expect(portalWorkQuerySchema.parse({ limit: "100" }).limit).toBe(100);
    expect(portalWorkQuerySchema.parse({ q: "50%_off" }).q).toBe("50%_off");
  });
});
