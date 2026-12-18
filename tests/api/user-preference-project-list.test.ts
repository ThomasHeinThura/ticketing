import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { describe, expect, it } from "vitest";
import { createApp } from "../../apps/api/src/index";
import {
  isPersonalSettingsPath,
  privateNoStoreCacheControl,
  withPrivateNoStore,
} from "../../apps/api/src/user-preference/cache-control";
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

const personalSettingsPaths = [
  "/api/me/settings",
  "/api/me/settings/workspaces/workspace_1/project-list",
] as const;

const authRefusalHarness = (refuse: () => Response) => {
  const app = new Hono();
  app.use("*", async (c) => {
    const runAuthGuard = async () => refuse();
    return isPersonalSettingsPath(c.req.path)
      ? await privateNoStoreCacheControl(c, runAuthGuard)
      : await runAuthGuard();
  });
  return app;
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

  it("fails an over-limit value on the combined count before duplicate or overlap checks", () => {
    const oversized = {
      ...validValue,
      pinnedIds: Array.from({ length: 300 }, (_, index) =>
        index === 299 ? "overlap" : `p${index % 100}`,
      ),
      order: Array.from({ length: 213 }, (_, index) =>
        index === 212 ? "overlap" : `o${index % 100}`,
      ),
    };
    const parsed = PROJECT_LIST_PREFERENCE_VALUE_SCHEMA.safeParse(oversized);
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues).toHaveLength(1);
      expect(parsed.error.issues[0]?.message).toBe(
        "at most 512 project ids are allowed",
      );
    }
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

describe("settings cache-control middleware", () => {
  it("adds private no-store to success responses", async () => {
    const app = new Hono();
    app.use(privateNoStoreCacheControl);
    app.get("/settings", (c) => c.json({ settings: {} }, 200));

    const response = await app.request("/settings");
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  });

  it("clones a response when its headers cannot be mutated", async () => {
    const response = new Response("denied", { status: 403 });
    Object.defineProperty(response.headers, "set", {
      value: () => {
        throw new TypeError("immutable");
      },
    });

    const protectedResponse = withPrivateNoStore(response);

    expect(protectedResponse).not.toBe(response);
    expect(protectedResponse.status).toBe(403);
    expect(protectedResponse.headers.get("Cache-Control")).toBe(
      "private, no-store",
    );
    await expect(protectedResponse.text()).resolves.toBe("denied");
  });

  it.each([403, 404, 409, 413, 422] as const)(
    "adds private no-store to %i responses",
    async (status) => {
      const app = new Hono();
      app.use(privateNoStoreCacheControl);
      app.onError((err, c) => {
        if (err instanceof HTTPException) return err.getResponse();
        return c.text("error", 500);
      });
      app.get("/settings/denied", () => {
        throw new HTTPException(status, { message: "denied" });
      });

      const response = await app.request("/settings/denied");
      expect(response.status).toBe(status);
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    },
  );

  it("matches only personal settings paths", () => {
    for (const path of [
      "/api/me/settings",
      "/api/me/settings/workspaces/workspace_1/project-list",
      "/api/me/settings/",
    ]) {
      expect(isPersonalSettingsPath(path)).toBe(true);
    }
    for (const path of [
      "/api/me/settings/history",
      "/api/me/settings/anything-else",
      "/api/me",
      "/api/me/settings-other",
      "/api/me/settingsification",
      "/api/me/connected-apps",
      "/api/workspaces/workspace_1/settings",
    ]) {
      expect(isPersonalSettingsPath(path)).toBe(false);
    }
  });

  it.each(
    personalSettingsPaths.flatMap((path) =>
      ([401, 403, 409] as const).map((status) => ({ path, status })),
    ),
  )(
    "adds private no-store when the outer guard throws $status for $path",
    async ({ path, status }) => {
      const response = await authRefusalHarness(() => {
        throw new HTTPException(status, { message: "denied" });
      }).request(path);

      expect(response.status).toBe(status);
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    },
  );

  it.each(personalSettingsPaths)(
    "adds private no-store when the outer guard directly refuses %s",
    async (path) => {
      const response = await authRefusalHarness(
        () => new Response("denied", { status: 403 }),
      ).request(path);

      expect(response.status).toBe(403);
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
      await expect(response.text()).resolves.toBe("denied");
    },
  );

  it("leaves a non-settings outer guard refusal untouched", async () => {
    const response = await authRefusalHarness(
      () => new Response("denied", { status: 403 }),
    ).request("/api/me/connected-apps");

    expect(response.status).toBe(403);
    expect(response.headers.get("Cache-Control")).not.toBe("private, no-store");
  });

  it.each(personalSettingsPaths)(
    "marks the real createApp unauthenticated refusal for %s",
    async (path) => {
      const { app } = createApp();

      const response = await app.request(path, {
        headers: { host: "localhost:5173" },
      });

      expect(response.status).toBe(401);
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    },
  );

  it("marks the real createApp declared body-limit refusal for a project-list write", async () => {
    const { app } = createApp();
    const size = 10 * 1024 * 1024 + 1;

    const response = await app.request(
      new Request(
        "http://localhost/api/me/settings/workspaces/workspace_1/project-list",
        {
          method: "PATCH",
          headers: {
            host: "localhost:5173",
            "content-type": "application/json",
            "content-length": String(size),
          },
          body: "x".repeat(size),
        },
      ),
    );

    expect(response.status).toBe(413);
    expect(await response.text()).toBe("Payload too large");
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  });

  it("does not mark a real createApp refusal outside personal settings", async () => {
    const { app } = createApp();

    const response = await app.request("/api/me/connected-apps", {
      headers: { host: "localhost:5173" },
    });

    expect(response.status).toBe(401);
    expect(response.headers.get("Cache-Control")).not.toBe("private, no-store");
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
