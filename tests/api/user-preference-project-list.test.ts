import { describe, expect, it } from "vitest";
import {
  canonicalizeProjectListPreferenceValue,
  canonicalProjectListPreferenceRevision,
  PROJECT_LIST_KIND_OPTIONS,
  PROJECT_LIST_NULL_REVISION,
  PROJECT_LIST_PREFERENCE_VALUE_SCHEMA,
  PROJECT_LIST_SORT_OPTIONS,
  type ProjectListPreferenceValue,
  SAFE_SCOPE_ID_PATTERN,
  WORKSPACE_PROJECT_LIST_BODY_MAX_BYTES,
  WORKSPACE_PROJECT_LIST_MAX_IDS,
  WORKSPACE_PROJECT_LIST_ROW_KEY,
  WORKSPACE_PROJECT_LIST_WRITE_SCHEMA,
} from "../../apps/api/src/user-preference/whitelist";

const validValue: ProjectListPreferenceValue = {
  sort: "custom",
  kind: "all",
  pinnedIds: ["pin_1", "pin_2"],
  order: ["project_1", "project_2"],
};

describe("workspace project-list preference whitelist", () => {
  it("exposes the scoped row contract and wire bounds", () => {
    expect(WORKSPACE_PROJECT_LIST_ROW_KEY).toBe("projectList");
    expect(WORKSPACE_PROJECT_LIST_BODY_MAX_BYTES).toBe(72 * 1024);
    expect(WORKSPACE_PROJECT_LIST_MAX_IDS).toBe(512);
    expect(PROJECT_LIST_SORT_OPTIONS).toEqual([
      "custom",
      "name_asc",
      "name_desc",
      "updated_desc",
      "created_desc",
    ]);
    expect(PROJECT_LIST_KIND_OPTIONS).toEqual([
      "all",
      "project",
      "managed_service",
    ]);
    expect(SAFE_SCOPE_ID_PATTERN.test("abcXYZ_019-")).toBe(true);
    expect(SAFE_SCOPE_ID_PATTERN.test("bad id")).toBe(false);
    expect(SAFE_SCOPE_ID_PATTERN.test(`x${"\0"}y`)).toBe(false);
    expect(SAFE_SCOPE_ID_PATTERN.test("a".repeat(129))).toBe(false);
  });

  it("accepts a strict value and preserves meaningful array order", () => {
    const parsed = PROJECT_LIST_PREFERENCE_VALUE_SCHEMA.parse(validValue);
    expect(parsed).toEqual(validValue);
    expect(
      PROJECT_LIST_PREFERENCE_VALUE_SCHEMA.safeParse({
        sort: "name_asc",
        kind: "project",
        pinnedIds: [],
        order: [],
      }).success,
    ).toBe(true);
  });

  it("refuses bad shape, unknown keys and invalid scalar values", () => {
    for (const candidate of [
      null,
      [],
      { ...validValue, extra: true },
      { ...validValue, sort: "position" },
      { ...validValue, kind: "service" },
      { ...validValue, pinnedIds: "pin_1" },
      { sort: "custom", kind: "all", pinnedIds: [] },
    ]) {
      expect(
        PROJECT_LIST_PREFERENCE_VALUE_SCHEMA.safeParse(candidate).success,
      ).toBe(false);
    }
  });

  it("refuses duplicate, overlapping, badly formed and over-limit ids", () => {
    const badValues = [
      { ...validValue, pinnedIds: ["pin_1", "pin_1"] },
      { ...validValue, order: ["project_1", "project_1"] },
      { ...validValue, pinnedIds: ["same"], order: ["same"] },
      { ...validValue, pinnedIds: ["bad id"] },
      { ...validValue, order: ["bad/id"] },
      {
        ...validValue,
        pinnedIds: Array.from({ length: 300 }, (_, index) => `p${index}`),
        order: Array.from({ length: 213 }, (_, index) => `o${index}`),
      },
    ];
    for (const candidate of badValues) {
      expect(
        PROJECT_LIST_PREFERENCE_VALUE_SCHEMA.safeParse(candidate).success,
      ).toBe(false);
    }
    expect(
      PROJECT_LIST_PREFERENCE_VALUE_SCHEMA.safeParse({
        ...validValue,
        pinnedIds: Array.from({ length: 256 }, (_, index) => `p${index}`),
        order: Array.from({ length: 256 }, (_, index) => `o${index}`),
      }).success,
    ).toBe(true);
  });

  it("validates the write envelope strictly", () => {
    expect(
      WORKSPACE_PROJECT_LIST_WRITE_SCHEMA.safeParse({
        value: validValue,
        ifRevision: "revision",
      }).success,
    ).toBe(true);
    expect(
      WORKSPACE_PROJECT_LIST_WRITE_SCHEMA.safeParse({ value: null }).success,
    ).toBe(true);
    for (const candidate of [
      {},
      { value: validValue, extra: true },
      { value: validValue, ifRevision: 12 },
    ]) {
      expect(
        WORKSPACE_PROJECT_LIST_WRITE_SCHEMA.safeParse(candidate).success,
      ).toBe(false);
    }
  });
});

describe("workspace project-list canonical revision", () => {
  it("is deterministic, base64url-shaped and stable across object key insertion order", () => {
    const first = canonicalProjectListPreferenceRevision(validValue);
    const reorderedKeys = {
      order: validValue.order,
      pinnedIds: validValue.pinnedIds,
      kind: validValue.kind,
      sort: validValue.sort,
    };
    expect(canonicalProjectListPreferenceRevision(reorderedKeys)).toBe(first);
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(PROJECT_LIST_NULL_REVISION).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(canonicalProjectListPreferenceRevision(null)).toBe(
      PROJECT_LIST_NULL_REVISION,
    );
  });

  it("changes when meaningful pin or custom order changes", () => {
    const base = canonicalProjectListPreferenceRevision(validValue);
    expect(
      canonicalProjectListPreferenceRevision({
        ...validValue,
        pinnedIds: [...validValue.pinnedIds].reverse(),
      }),
    ).not.toBe(base);
    expect(
      canonicalProjectListPreferenceRevision({
        ...validValue,
        order: [...validValue.order].reverse(),
      }),
    ).not.toBe(base);
  });

  it("canonicalises only the closed value shape without mutating arrays", () => {
    const canonical = canonicalizeProjectListPreferenceValue(validValue);
    expect(canonical).toEqual(validValue);
    expect(canonical.pinnedIds).not.toBe(validValue.pinnedIds);
    expect(canonical.order).not.toBe(validValue.order);
  });
});
