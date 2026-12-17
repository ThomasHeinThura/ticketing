import { beforeEach, describe, expect, it, vi } from "vitest";
import { isUnauthorizedError } from "@/lib/http-error";
import {
  getWorkspaceProjectListPreference,
  patchWorkspaceProjectListPreference,
} from "./project-list-preference";
import { SettingsSyncUnauthorizedError } from "./user-settings";

const mocks = vi.hoisted(() => ({ get: vi.fn(), patch: vi.fn() }));

vi.mock("@taskdesk/libs", () => ({
  client: {
    me: {
      settings: {
        workspaces: {
          ":workspaceId": {
            "project-list": { $get: mocks.get, $patch: mocks.patch },
          },
        },
      },
    },
  },
}));

describe("getWorkspaceProjectListPreference", () => {
  beforeEach(() => {
    mocks.get.mockReset();
    mocks.patch.mockReset();
  });

  it("requests the scoped route for the addressed workspace", async () => {
    mocks.get.mockResolvedValue({
      ok: true,
      json: async () => ({ value: null, revision: "r".repeat(43) }),
    });
    await getWorkspaceProjectListPreference("ws-1");
    expect(mocks.get).toHaveBeenCalledWith({ param: { workspaceId: "ws-1" } });
  });

  it("returns a well-formed value and revision", async () => {
    const value = {
      sort: "custom",
      kind: "all",
      pinnedIds: ["p1"],
      order: ["p2"],
    };
    mocks.get.mockResolvedValue({
      ok: true,
      json: async () => ({ value, revision: "abc" }),
    });
    await expect(getWorkspaceProjectListPreference("ws-1")).resolves.toEqual({
      value,
      revision: "abc",
    });
  });

  it.each([
    ["an empty array", []],
    ["null", null],
    ["a missing revision", { value: null }],
    ["a non-string revision", { value: null, revision: 4 }],
  ])("rejects %s instead of returning it", async (_name, body) => {
    mocks.get.mockResolvedValue({ ok: true, json: async () => body });
    await expect(
      getWorkspaceProjectListPreference("ws-1"),
    ).rejects.toMatchObject({ status: 502 });
  });

  it("keeps the raw value shape for the controller to validate", async () => {
    mocks.get.mockResolvedValue({
      ok: true,
      json: async () => ({ value: { sort: "bogus" }, revision: "rev" }),
    });
    await expect(getWorkspaceProjectListPreference("ws-1")).resolves.toEqual({
      value: { sort: "bogus" },
      revision: "rev",
    });
  });

  it("does not surface a 401 as the global unauthorized error", async () => {
    mocks.get.mockResolvedValue({ ok: false, status: 401 });
    const error = await getWorkspaceProjectListPreference("ws-1").catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(SettingsSyncUnauthorizedError);
    expect(isUnauthorizedError(error)).toBe(false);
  });

  it("rejects a non-2xx response with its status", async () => {
    mocks.get.mockResolvedValue({ ok: false, status: 404 });
    await expect(
      getWorkspaceProjectListPreference("ws-1"),
    ).rejects.toMatchObject({ status: 404 });
  });
});

describe("patchWorkspaceProjectListPreference", () => {
  beforeEach(() => {
    mocks.get.mockReset();
    mocks.patch.mockReset();
  });

  it("sends the value and base revision to the scoped route", async () => {
    mocks.patch.mockResolvedValue({
      ok: true,
      json: async () => ({ value: null, revision: "next" }),
    });
    const value = {
      sort: "custom",
      kind: "all",
      pinnedIds: [],
      order: ["p1"],
    };
    await patchWorkspaceProjectListPreference("ws-1", {
      value,
      ifRevision: "base",
    });
    expect(mocks.patch).toHaveBeenCalledWith({
      param: { workspaceId: "ws-1" },
      json: { value, ifRevision: "base" },
    });
  });

  it("clears with a null value", async () => {
    mocks.patch.mockResolvedValue({
      ok: true,
      json: async () => ({ value: null, revision: "empty" }),
    });
    await expect(
      patchWorkspaceProjectListPreference("ws-1", { value: null }),
    ).resolves.toEqual({ value: null, revision: "empty" });
    expect(mocks.patch).toHaveBeenCalledWith({
      param: { workspaceId: "ws-1" },
      json: { value: null },
    });
  });

  it("does not surface a 401 as the global unauthorized error", async () => {
    mocks.patch.mockResolvedValue({ ok: false, status: 401 });
    const error = await patchWorkspaceProjectListPreference("ws-1", {
      value: null,
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SettingsSyncUnauthorizedError);
    expect(isUnauthorizedError(error)).toBe(false);
  });

  it.each([409, 404, 413, 422] as const)(
    "rejects a %i with its status for the controller's error semantics",
    async (status) => {
      mocks.patch.mockResolvedValue({ ok: false, status });
      await expect(
        patchWorkspaceProjectListPreference("ws-1", { value: null }),
      ).rejects.toMatchObject({ status });
    },
  );
});
