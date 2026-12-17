import type { ResolvedIdentity } from "@taskdesk/permissions";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  identityFor,
  ORGANISATION_ID,
  WORKSPACE_ID,
} from "../../tests/permissions/matrix-fixture";

const mocks = vi.hoisted(() => ({
  admission: vi.fn(),
  addresses: vi.fn(),
  audit: vi.fn(),
  deleteRow: vi.fn(),
  getRow: vi.fn(),
  lock: vi.fn(),
  notify: vi.fn(),
  upsert: vi.fn(),
  workspaceFacts: vi.fn(),
  workspaceMembership: vi.fn(),
}));

vi.mock("../../apps/api/src/database", () => ({
  default: {
    transaction: async (run: (tx: object) => Promise<unknown>) => run({}),
  },
}));
vi.mock("../../apps/api/src/user-preference/repository", () => ({
  deleteOwnSettingRow: mocks.deleteRow,
  getWorkspaceProjectListRow: mocks.getRow,
  listLiveProjectReachFacts: vi.fn(),
  listLiveWorkspaceProjectReachFacts: mocks.workspaceFacts,
  listOwnSettingAddresses: mocks.addresses,
  listOwnSettingRows: vi.fn(),
  lockOwnSettingsWrites: mocks.lock,
  upsertOwnSettingRow: vi.fn(),
  upsertWorkspaceProjectListRow: mocks.upsert,
  workspaceProjectListWriteAdmissionExists: mocks.admission,
  workspaceStaffMembershipExists: mocks.workspaceMembership,
}));
vi.mock("../../apps/api/src/project/hierarchy.repository", () => ({
  loadAncestorIdsByProject: vi.fn(async () => new Map()),
  loadOwnerTeamIdsByProject: vi.fn(async () => new Map()),
}));
vi.mock("../../apps/api/src/events/audit-savepoint", () => ({
  appendAuditSavepoint: mocks.audit,
}));
vi.mock(
  "../../apps/api/src/instance/observability/audit-failure-notifier",
  () => ({
    notifyCurrentInstanceAdminsOfAuditFailure: mocks.notify,
  }),
);

import {
  getWorkspaceProjectListSettings,
  patchWorkspaceProjectListSettings,
} from "../../apps/api/src/user-preference/service";
import {
  canonicalProjectListPreferenceRevision,
  PROJECT_LIST_NULL_REVISION,
  type ProjectListPreferenceValue,
} from "../../apps/api/src/user-preference/whitelist";

const value: ProjectListPreferenceValue = {
  sort: "custom",
  kind: "all",
  pinnedIds: ["pin_1"],
  order: ["project_1", "project_2"],
};

function workspaceIdentity(): ResolvedIdentity {
  return {
    ...identityFor("owner"),
    reach: { kind: "membership_with_workspaces", workspaceIds: [WORKSPACE_ID] },
  };
}

function factsFor(ids: readonly string[]) {
  return ids.map((id) => ({
    id,
    workspaceId: WORKSPACE_ID,
    organisationId: ORGANISATION_ID,
  }));
}

describe("workspace project-list preference service", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.workspaceMembership.mockResolvedValue(true);
    mocks.workspaceFacts.mockImplementation(
      async (_identity: unknown, _workspaceId: string, ids: string[]) =>
        factsFor(ids),
    );
    mocks.getRow.mockResolvedValue(undefined);
    mocks.addresses.mockResolvedValue([]);
    mocks.upsert.mockResolvedValue({ personId: "person-matrix" });
    mocks.admission.mockResolvedValue(true);
    mocks.deleteRow.mockResolvedValue(false);
    mocks.audit.mockResolvedValue(false);
  });

  it("returns the deterministic empty state when no row exists", async () => {
    await expect(
      getWorkspaceProjectListSettings(workspaceIdentity(), WORKSPACE_ID),
    ).resolves.toEqual({ value: null, revision: PROJECT_LIST_NULL_REVISION });
    expect(mocks.workspaceMembership).toHaveBeenCalledOnce();
  });

  it("projects stale stored ids out of a read while preserving survivor order", async () => {
    mocks.getRow.mockResolvedValue({
      value: {
        sort: "name_asc",
        kind: "project",
        pinnedIds: ["missing_pin", "pin_1", "lost_pin"],
        order: ["project_1", "missing_order", "project_2"],
      },
    });
    mocks.workspaceFacts.mockImplementation(
      async (_identity: unknown, _workspaceId: string, ids: string[]) =>
        factsFor(
          ids.filter((id) => ["pin_1", "project_1", "project_2"].includes(id)),
        ),
    );

    const result = await getWorkspaceProjectListSettings(
      workspaceIdentity(),
      WORKSPACE_ID,
    );
    expect(result.value).toEqual({
      sort: "name_asc",
      kind: "project",
      pinnedIds: ["pin_1"],
      order: ["project_1", "project_2"],
    });
    expect(result.revision).toBe(
      canonicalProjectListPreferenceRevision(result.value),
    );
  });

  it("treats an invalid stored value as the empty state", async () => {
    mocks.getRow.mockResolvedValue({ value: { sort: "position" } });
    await expect(
      getWorkspaceProjectListSettings(workspaceIdentity(), WORKSPACE_ID),
    ).resolves.toEqual({ value: null, revision: PROJECT_LIST_NULL_REVISION });
  });

  it("uses a generic 404 when staff workspace membership is absent", async () => {
    mocks.workspaceMembership.mockResolvedValue(false);
    await expect(
      getWorkspaceProjectListSettings(workspaceIdentity(), WORKSPACE_ID),
    ).rejects.toMatchObject({ status: 404, message: "Not found" });
  });

  it("validates workspace syntax and semantic write shape before any write", async () => {
    await expect(
      patchWorkspaceProjectListSettings(
        workspaceIdentity(),
        "bad workspace",
        { value },
        {} as never,
      ),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      patchWorkspaceProjectListSettings(
        workspaceIdentity(),
        WORKSPACE_ID,
        [],
        {} as never,
      ),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      patchWorkspaceProjectListSettings(
        workspaceIdentity(),
        WORKSPACE_ID,
        { value: { ...value, pinnedIds: ["pin_1", "pin_1"] } },
        {} as never,
      ),
    ).rejects.toMatchObject({ status: 422 });
    expect(mocks.lock).not.toHaveBeenCalled();
  });

  it("upserts and audits a changed value without leaking ids or workspace scope", async () => {
    const result = await patchWorkspaceProjectListSettings(
      workspaceIdentity(),
      WORKSPACE_ID,
      { value, ifRevision: PROJECT_LIST_NULL_REVISION },
      {} as never,
    );

    expect(result).toEqual({
      value,
      revision: canonicalProjectListPreferenceRevision(value),
    });
    expect(mocks.lock).toHaveBeenCalledOnce();
    expect(mocks.upsert).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        workspaceId: WORKSPACE_ID,
        projectIds: ["pin_1", "project_1", "project_2"],
      }),
    );
    expect(mocks.audit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        workspaceId: null,
        action: "user_preference.updated",
        entityType: "user_preference",
        entityId: "person-matrix",
        after: { changedFields: ["projectList"] },
      }),
    );
    expect(mocks.audit.mock.calls[0]?.[1]).not.toHaveProperty(
      "after.projectIds",
    );
  });

  it("rejects a stale revision with 409 before writing", async () => {
    mocks.getRow.mockResolvedValue({ value });
    await expect(
      patchWorkspaceProjectListSettings(
        workspaceIdentity(),
        WORKSPACE_ID,
        { value: { ...value, sort: "name_asc" }, ifRevision: "stale" },
        {} as never,
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect(mocks.upsert).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("re-verifies an exact no-op but writes nothing and audits nothing", async () => {
    mocks.getRow.mockResolvedValue({ value });
    const result = await patchWorkspaceProjectListSettings(
      workspaceIdentity(),
      WORKSPACE_ID,
      { value },
      {} as never,
    );

    expect(result.revision).toBe(canonicalProjectListPreferenceRevision(value));
    expect(mocks.admission).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      WORKSPACE_ID,
      ["pin_1", "project_1", "project_2"],
    );
    expect(mocks.upsert).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("refuses a new row exactly at the 500-row settings cap", async () => {
    mocks.addresses.mockResolvedValue(
      Array.from({ length: 500 }, (_, index) => ({
        scope: "project",
        scopeId: `project_${index}`,
        key: "layout",
        value: "board",
      })),
    );
    await expect(
      patchWorkspaceProjectListSettings(
        workspaceIdentity(),
        WORKSPACE_ID,
        { value },
        {} as never,
      ),
    ).rejects.toMatchObject({ status: 422 });
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it("turns a zero-row statement-level upsert into a generic 404", async () => {
    mocks.upsert.mockResolvedValue(undefined);
    await expect(
      patchWorkspaceProjectListSettings(
        workspaceIdentity(),
        WORKSPACE_ID,
        { value },
        {} as never,
      ),
    ).rejects.toMatchObject({ status: 404 });
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("clears without requiring workspace reach and audits only an actual delete", async () => {
    mocks.workspaceMembership.mockResolvedValue(false);
    mocks.getRow.mockResolvedValue({ value });
    mocks.deleteRow.mockResolvedValue(true);

    await expect(
      patchWorkspaceProjectListSettings(
        workspaceIdentity(),
        WORKSPACE_ID,
        { value: null },
        {} as never,
      ),
    ).resolves.toEqual({ value: null, revision: PROJECT_LIST_NULL_REVISION });
    expect(mocks.deleteRow).toHaveBeenCalledOnce();
    expect(mocks.audit).toHaveBeenCalledOnce();
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it("does not audit an idempotent clear of an absent row", async () => {
    await expect(
      patchWorkspaceProjectListSettings(
        workspaceIdentity(),
        WORKSPACE_ID,
        { value: null, ifRevision: PROJECT_LIST_NULL_REVISION },
        {} as never,
      ),
    ).resolves.toEqual({ value: null, revision: PROJECT_LIST_NULL_REVISION });
    expect(mocks.deleteRow).toHaveBeenCalledOnce();
    expect(mocks.audit).not.toHaveBeenCalled();
  });
});
