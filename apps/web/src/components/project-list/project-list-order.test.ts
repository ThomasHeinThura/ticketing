import { describe, expect, it } from "vitest";
import {
  canMoveProjectByOffset,
  createDefaultProjectListPreference,
  filterProjectsForDisplay,
  intersectProjectListPreference,
  moveProjectByOffsetInPreference,
  moveProjectInGroup,
  moveProjectInPreference,
  partitionProjectsForDisplay,
  pinProjectInPreference,
  projectListPreferenceReferenceCount,
  resolveEffectiveProjectListKind,
  unpinProjectInPreference,
} from "./project-list-order";

type TestProject = {
  id: string;
  name: string;
  slug: string;
  kind: "project" | "managed_service";
  createdAt: string;
  lastProjectEditAt?: string | null;
};

function project(
  id: string,
  name = id,
  overrides: Partial<TestProject> = {},
): TestProject {
  return {
    id,
    name,
    slug: id.toUpperCase(),
    kind: "project",
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function ids<T extends { id: string }>(projects: readonly T[]) {
  return projects.map((item) => item.id);
}

describe("partitionProjectsForDisplay", () => {
  const projects = [
    project("a", "alpha", { createdAt: "2026-01-01T00:00:00.000Z" }),
    project("b", "Bravo", { createdAt: "2026-01-03T00:00:00.000Z" }),
    project("c", "charlie", { createdAt: "2026-01-02T00:00:00.000Z" }),
    project("d", "delta", { createdAt: "2026-01-04T00:00:00.000Z" }),
  ];

  it("uses the default custom API order without a saved row", () => {
    const result = partitionProjectsForDisplay(projects, null, "en-US");
    expect(ids(result.orderedProjects)).toEqual(["a", "b", "c", "d"]);
    expect(result.pinnedIds).toEqual([]);
    expect(ids(projects)).toEqual(["a", "b", "c", "d"]);
  });

  it("puts pins first in manual pin order and saved custom unpinned IDs before new API-order IDs", () => {
    const result = partitionProjectsForDisplay(
      projects,
      { sort: "custom", kind: "all", pinnedIds: ["c", "a"], order: ["d"] },
      "en-US",
    );
    expect(ids(result.orderedProjects)).toEqual(["c", "a", "d", "b"]);
    expect(result.pinnedIds).toEqual(["c", "a"]);
    expect(result.unpinnedIds).toEqual(["d", "b"]);
  });

  it.each([
    ["name_asc", ["a", "b", "c", "d"]],
    ["name_desc", ["d", "c", "b", "a"]],
  ] as const)(
    "sorts the unpinned group by %s without moving pins",
    (sort, expected) => {
      const result = partitionProjectsForDisplay(
        projects,
        { sort, kind: "all", pinnedIds: ["d"], order: [] },
        "en-US",
      );
      expect(result.pinnedIds).toEqual(["d"]);
      expect(result.unpinnedIds).toEqual(expected.filter((id) => id !== "d"));
      expect(result.orderedProjects[0]?.id).toBe("d");
    },
  );

  it("uses a locale-aware name comparison and stable API-order ties", () => {
    const localized = [
      project("z1", "äpfel"),
      project("z2", "Apfel"),
      project("z3", "zebra"),
    ];
    const result = partitionProjectsForDisplay(
      localized,
      { sort: "name_asc", kind: "all", pinnedIds: [], order: [] },
      "de-DE",
    );
    // German collation: umlaut is a secondary difference, both sort before zebra.
    expect(ids(result.orderedProjects).at(-1)).toBe("z3");
    expect(new Set(ids(result.orderedProjects).slice(0, 2))).toEqual(
      new Set(["z1", "z2"]),
    );

    // Identical names compare equal and fall back to the input API order.
    const tied = [
      project("tie1", "same"),
      project("tie2", "same"),
      project("other", "other"),
    ];
    expect(
      ids(
        partitionProjectsForDisplay(
          tied,
          { sort: "name_asc", kind: "all", pinnedIds: [], order: [] },
          "en-US",
        ).orderedProjects,
      ),
    ).toEqual(["other", "tie1", "tie2"]);
  });

  it("sorts recently updated descending with createdAt fallback and stable ties", () => {
    const rows = [
      project("old", "old", {
        createdAt: "2026-01-01T00:00:00.000Z",
        lastProjectEditAt: "2026-01-05T00:00:00.000Z",
      }),
      project("new", "new", {
        createdAt: "2026-01-02T00:00:00.000Z",
        lastProjectEditAt: "2026-01-07T00:00:00.000Z",
      }),
      project("fallback", "fallback", {
        createdAt: "2026-01-06T00:00:00.000Z",
        lastProjectEditAt: null,
      }),
      project("tie", "tie", {
        createdAt: "2026-01-06T00:00:00.000Z",
      }),
    ];
    const result = partitionProjectsForDisplay(
      rows,
      { sort: "updated_desc", kind: "all", pinnedIds: [], order: [] },
      "en-US",
    );
    expect(ids(result.orderedProjects)).toEqual([
      "new",
      "fallback",
      "tie",
      "old",
    ]);
  });

  it("sorts newest first descending with stable API-order ties", () => {
    const rows = [
      project("first", "first", { createdAt: "2026-01-02T00:00:00.000Z" }),
      project("second", "second", { createdAt: "2026-01-02T00:00:00.000Z" }),
      project("newest", "newest", { createdAt: "2026-01-03T00:00:00.000Z" }),
    ];
    expect(
      ids(
        partitionProjectsForDisplay(
          rows,
          { sort: "created_desc", kind: "all", pinnedIds: [], order: [] },
          "en-US",
        ).orderedProjects,
      ),
    ).toEqual(["newest", "first", "second"]);
  });

  it("scales to a 300-project tail move order without mutating the input", () => {
    const many = Array.from({ length: 300 }, (_, index) =>
      project(`p${String(index + 1).padStart(3, "0")}`),
    );
    const input = [...many];
    const result = partitionProjectsForDisplay(
      many,
      {
        sort: "custom",
        kind: "all",
        pinnedIds: [],
        order: [...many.slice(1).map((item) => item.id), many[0].id],
      },
      "en-US",
    );
    expect(result.unpinnedIds.at(-1)).toBe("p001");
    expect(result.unpinnedIds[0]).toBe("p002");
    expect(many).toEqual(input);
  });
});

describe("filterProjectsForDisplay", () => {
  const rows = [
    project("alpha", "Customer Portal", { slug: "CUSP" }),
    project("beta", "Internal Ops", {
      slug: "OPS-EU",
      kind: "managed_service",
    }),
    project("gamma", "customer migration", { slug: "MIG" }),
  ];

  it("matches normalized case-insensitive substrings in name or slug", () => {
    expect(ids(filterProjectsForDisplay(rows, { query: "customer" }))).toEqual([
      "alpha",
      "gamma",
    ]);
    expect(ids(filterProjectsForDisplay(rows, { query: "ops-eu" }))).toEqual([
      "beta",
    ]);
  });

  it("applies kind and pinned-only filters", () => {
    expect(
      ids(
        filterProjectsForDisplay(rows, {
          kind: "managed_service",
          pinnedOnly: true,
          pinnedIds: ["beta"],
        }),
      ),
    ).toEqual(["beta"]);
    expect(
      filterProjectsForDisplay(rows, {
        pinnedOnly: true,
        pinnedIds: ["alpha"],
      }).map((row) => row.id),
    ).toEqual(["alpha"]);
  });
});

describe("kind precedence", () => {
  it("lets explicit URL kind including all win over the saved kind", () => {
    expect(resolveEffectiveProjectListKind("project", "managed_service")).toBe(
      "project",
    );
    expect(resolveEffectiveProjectListKind("all", "managed_service")).toBe(
      "all",
    );
    expect(resolveEffectiveProjectListKind(undefined, "managed_service")).toBe(
      "managed_service",
    );
    expect(resolveEffectiveProjectListKind("bogus", "project")).toBe("project");
    expect(resolveEffectiveProjectListKind(undefined, undefined)).toBe("all");
  });
});

describe("moveProjectInGroup", () => {
  it("splices a filtered visible move back into hidden items' slots", () => {
    expect(
      moveProjectInGroup({
        groupOrder: ["A", "B", "C", "D", "E"],
        visibleOrder: ["B", "D"],
        activeId: "D",
        overId: "B",
      }),
    ).toEqual({
      changed: true,
      order: ["A", "D", "C", "B", "E"],
      reason: "moved",
    });
  });

  it("is a no-op for same-slot, invalid or missing moves", () => {
    for (const input of [
      { activeId: "B", overId: "B" },
      { activeId: "X", overId: "B" },
      { activeId: "D", overId: "X" },
    ]) {
      const result = moveProjectInGroup({
        groupOrder: ["A", "B", "C", "D"],
        visibleOrder: ["B", "D"],
        ...input,
      });
      expect(result.changed).toBe(false);
      expect(result.order).toEqual(["A", "B", "C", "D"]);
    }
  });
});

describe("moveProjectInPreference", () => {
  const rows = [
    project("A", "Alpha"),
    project("B", "Bravo"),
    project("C", "Charlie"),
    project("D", "Delta"),
    project("E", "Echo"),
  ];
  const preference = {
    sort: "custom" as const,
    kind: "all" as const,
    pinnedIds: [],
    order: ["A", "B", "C", "D", "E"],
  };

  it("moves within the unpinned group under a filter", () => {
    const result = moveProjectInPreference({
      projects: rows,
      preference,
      visibleProjectIds: ["B", "D"],
      activeId: "D",
      overId: "B",
      locale: "en-US",
    });
    expect(result.changed).toBe(true);
    expect(result.value.order).toEqual(["A", "D", "C", "B", "E"]);
    expect(result.value.sort).toBe("custom");
  });

  it("moving under a named sort snapshots the whole pre-filter order and switches to custom atomically", () => {
    const result = moveProjectInPreference({
      projects: rows,
      preference: { ...preference, sort: "name_asc" as const, order: [] },
      visibleProjectIds: ["A", "C"],
      activeId: "C",
      overId: "A",
      locale: "en-US",
    });
    expect(result.changed).toBe(true);
    expect(result.value.sort).toBe("custom");
    // Hidden B keeps its full-list slot; the visible subsequence [A, C] becomes [C, A].
    expect(result.value.order).toEqual(["C", "B", "A", "D", "E"]);
  });

  it("moves pins in manual pin order and refuses cross-group drops", () => {
    const pinned = {
      ...preference,
      pinnedIds: ["A", "C"],
      order: ["B", "D", "E"],
    };
    const pinMove = moveProjectInPreference({
      projects: rows,
      preference: pinned,
      visibleProjectIds: ["A", "C", "B"],
      activeId: "C",
      overId: "A",
      locale: "en-US",
    });
    expect(pinMove.changed).toBe(true);
    expect(pinMove.value.pinnedIds).toEqual(["C", "A"]);
    expect(pinMove.value.order).toEqual(["B", "D", "E"]);

    const cross = moveProjectInPreference({
      projects: rows,
      preference: pinned,
      visibleProjectIds: ["A", "C", "B"],
      activeId: "C",
      overId: "B",
      locale: "en-US",
    });
    expect(cross.changed).toBe(false);
    expect(cross.reason).toBe("cross_group");
    expect(cross.value).toEqual(pinned);
  });

  it("moves one visible step for menu actions and reports group boundaries", () => {
    const result = moveProjectByOffsetInPreference({
      projects: rows,
      preference,
      visibleProjectIds: ["B", "D"],
      projectId: "D",
      offset: -1,
      locale: "en-US",
    });
    expect(result.changed).toBe(true);
    expect(result.value.order).toEqual(["A", "D", "C", "B", "E"]);
    expect(
      canMoveProjectByOffset({
        projects: rows,
        preference,
        visibleProjectIds: ["B", "D"],
        projectId: "B",
        offset: -1,
        locale: "en-US",
      }),
    ).toBe(false);
    expect(
      moveProjectByOffsetInPreference({
        projects: rows,
        preference,
        visibleProjectIds: ["B", "D"],
        projectId: "B",
        offset: -1,
        locale: "en-US",
      }).reason,
    ).toBe("boundary");
  });

  it("supports 150-project tail moves", () => {
    const many = Array.from({ length: 150 }, (_, index) =>
      project(`p${index + 1}`),
    );
    const allIds = many.map((item) => item.id);
    const result = moveProjectInPreference({
      projects: many,
      preference: { sort: "custom", kind: "all", pinnedIds: [], order: [] },
      visibleProjectIds: allIds,
      activeId: allIds[149],
      overId: allIds[0],
      locale: "en-US",
    });
    expect(result.changed).toBe(true);
    expect(result.value.order[0]).toBe("p150");
    expect(result.value.order).toHaveLength(150);
  });
});

describe("pin helpers", () => {
  it("pins at the top and removes the ID from custom order", () => {
    expect(
      pinProjectInPreference(
        { sort: "custom", kind: "all", pinnedIds: ["b"], order: ["a", "c"] },
        "a",
      ),
    ).toEqual({
      sort: "custom",
      kind: "all",
      pinnedIds: ["a", "b"],
      order: ["c"],
    });
  });

  it("unpins into the unpinned group without inventing order entries", () => {
    expect(
      unpinProjectInPreference(
        { sort: "custom", kind: "all", pinnedIds: ["a", "b"], order: ["c"] },
        "a",
      ),
    ).toEqual({ sort: "custom", kind: "all", pinnedIds: ["b"], order: ["c"] });
  });

  it("intersects stale IDs without reordering survivors", () => {
    expect(
      intersectProjectListPreference(
        {
          sort: "custom",
          kind: "all",
          pinnedIds: ["x", "a"],
          order: ["y", "b"],
        },
        ["a", "b"],
      ),
    ).toEqual({
      sort: "custom",
      kind: "all",
      pinnedIds: ["a"],
      order: ["b"],
    });
  });

  it("counts the bounded reference union", () => {
    expect(
      projectListPreferenceReferenceCount({
        ...createDefaultProjectListPreference(),
        pinnedIds: ["a"],
        order: ["b", "c"],
      }),
    ).toBe(3);
  });
});
