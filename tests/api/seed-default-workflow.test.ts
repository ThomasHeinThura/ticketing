import { describe, expect, it } from "vitest";
import {
  buildFlexibleDefaultTransitions,
  isUnrestrictedDefaultGraph,
} from "../../apps/api/src/utils/seed-default-workflow";

const SIX_TEMPLATES = [
  { id: "t-backlog", key: "backlog", group: "backlog" },
  { id: "t-approved", key: "approved", group: "unstarted" },
  { id: "t-todo", key: "to-do", group: "unstarted" },
  { id: "t-in-progress", key: "in-progress", group: "started" },
  { id: "t-done", key: "done", group: "completed" },
  { id: "t-cancelled", key: "cancelled", group: "cancelled" },
];

describe("buildFlexibleDefaultTransitions", () => {
  it("generates N*(N-1) bidirectional transitions with a single done->to-do reopen edge", () => {
    const transitions = buildFlexibleDefaultTransitions(SIX_TEMPLATES, "wf-v1");
    expect(transitions).toHaveLength(30);
    const reopenEdges = transitions.filter((row) => row.isReopen);
    expect(reopenEdges).toHaveLength(1);
    expect(reopenEdges[0]).toMatchObject({
      fromStateTemplateId: "t-done",
      toStateTemplateId: "t-todo",
    });
    expect(
      transitions.some(
        (row) =>
          row.fromStateTemplateId === "t-done" &&
          row.toStateTemplateId === "t-approved" &&
          row.isReopen === false,
      ),
    ).toBe(true);
    expect(
      transitions.some(
        (row) => row.fromStateTemplateId === row.toStateTemplateId,
      ),
    ).toBe(false);
    expect(new Set(transitions.map((row) => row.id)).size).toBe(30);
  });

  it("avoids primary-key collisions on hyphenated keys and keeps single deterministic isReopen", () => {
    const collidingTemplates = [
      ...SIX_TEMPLATES,
      { id: "t-to", key: "to", group: "unstarted" },
      { id: "t-do-done", key: "do-done", group: "completed" },
      { id: "t-closed", key: "closed", group: "completed" },
    ];
    const transitions = buildFlexibleDefaultTransitions(
      collidingTemplates,
      "wf-v2",
    );
    expect(transitions).toHaveLength(9 * 8);
    expect(new Set(transitions.map((row) => row.id)).size).toBe(9 * 8);
    const reopenEdges = transitions.filter((row) => row.isReopen);
    expect(reopenEdges).toHaveLength(1);
    expect(reopenEdges[0]).toMatchObject({
      fromStateTemplateId: "t-done",
      toStateTemplateId: "t-todo",
    });

    const noCompleted = buildFlexibleDefaultTransitions(
      SIX_TEMPLATES.filter((t) => t.group !== "completed"),
      "wf-v3",
    );
    expect(noCompleted.filter((row) => row.isReopen)).toHaveLength(0);
  });
});

describe("isUnrestrictedDefaultGraph", () => {
  const plainEdge = {
    fromStateTemplateId: "t-backlog",
    toStateTemplateId: "t-todo",
    roleId: null,
    notePolicy: "none",
    noteVisibility: "internal",
    requiresApproval: false,
    approvalPolicy: null,
    requiresCab: false,
    guards: [],
    effects: [],
  };

  it("accepts complete unrestricted transitions and rejects empty, partial, or customized graphs", () => {
    expect(
      isUnrestrictedDefaultGraph([
        plainEdge,
        {
          ...plainEdge,
          fromStateTemplateId: "t-todo",
          toStateTemplateId: "t-backlog",
        },
      ]),
    ).toBe(true);
    expect(isUnrestrictedDefaultGraph([plainEdge])).toBe(false);
    expect(isUnrestrictedDefaultGraph([])).toBe(false);
    expect(
      isUnrestrictedDefaultGraph([
        { ...plainEdge, noteVisibility: "public" },
        {
          ...plainEdge,
          fromStateTemplateId: "t-todo",
          toStateTemplateId: "t-backlog",
        },
      ]),
    ).toBe(false);
    expect(
      isUnrestrictedDefaultGraph([
        { ...plainEdge, roleId: "role-1" },
        {
          ...plainEdge,
          fromStateTemplateId: "t-todo",
          toStateTemplateId: "t-backlog",
        },
      ]),
    ).toBe(false);
    expect(
      isUnrestrictedDefaultGraph([
        { ...plainEdge, requiresApproval: true },
        {
          ...plainEdge,
          fromStateTemplateId: "t-todo",
          toStateTemplateId: "t-backlog",
        },
      ]),
    ).toBe(false);
    expect(
      isUnrestrictedDefaultGraph([
        { ...plainEdge, requiresCab: true },
        {
          ...plainEdge,
          fromStateTemplateId: "t-todo",
          toStateTemplateId: "t-backlog",
        },
      ]),
    ).toBe(false);
    expect(
      isUnrestrictedDefaultGraph([
        { ...plainEdge, notePolicy: "required" },
        {
          ...plainEdge,
          fromStateTemplateId: "t-todo",
          toStateTemplateId: "t-backlog",
        },
      ]),
    ).toBe(false);
    expect(
      isUnrestrictedDefaultGraph([
        { ...plainEdge, guards: [{ kind: "x" }] },
        {
          ...plainEdge,
          fromStateTemplateId: "t-todo",
          toStateTemplateId: "t-backlog",
        },
      ]),
    ).toBe(false);
    expect(
      isUnrestrictedDefaultGraph([
        { ...plainEdge, effects: [{ kind: "x" }] },
        {
          ...plainEdge,
          fromStateTemplateId: "t-todo",
          toStateTemplateId: "t-backlog",
        },
      ]),
    ).toBe(false);
    expect(
      isUnrestrictedDefaultGraph([{ ...plainEdge, fromStateTemplateId: null }]),
    ).toBe(false);
  });
});
