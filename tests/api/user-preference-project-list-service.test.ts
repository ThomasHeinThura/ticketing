import type { ResolvedIdentity } from "@taskdesk/permissions";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  identityFor,
  ORGANISATION_ID,
  WORKSPACE_ID,
} from "../../tests/permissions/matrix-fixture";

const mocks = vi.hoisted(() => ({
  audit: vi.fn(),
  countRows: vi.fn(),
  deleteRow: vi.fn(),
  deleteWorkspaceRow: vi.fn(),
  getRow: vi.fn(),
  lock: vi.fn(),
  notify: vi.fn(),
  persistedFacts: vi.fn(),
  targetRows: vi.fn(),
  transaction: vi.fn(),
  upsert: vi.fn(),
  verifyWrite: vi.fn(),
  workspaceFacts: vi.fn(),
  workspaceMembership: vi.fn(),
}));

vi.mock("../../apps/api/src/database", () => ({
  default: {
    transaction: mocks.transaction,
  },
}));
vi.mock("../../apps/api/src/user-preference/repository", () => ({
  countOwnSettingRows: mocks.countRows,
  deleteOwnSettingRow: mocks.deleteRow,
  deleteWorkspaceProjectListRow: mocks.deleteWorkspaceRow,
  getWorkspaceProjectListRow: mocks.getRow,
  listLiveProjectReachFacts: vi.fn(),
  listLiveWorkspaceProjectReachFacts: mocks.workspaceFacts,
  listOwnSettingRows: vi.fn(),
  listOwnSettingRowsForTargets: mocks.targetRows,
  lockOwnSettingsWrites: mocks.lock,
  readPersistedWorkspaceProjectListFacts: mocks.persistedFacts,
  upsertOwnSettingRow: vi.fn(),
  upsertWorkspaceProjectListRow: mocks.upsert,
  verifyWorkspaceProjectListWrite: mocks.verifyWrite,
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

const scalarOnlyValue: ProjectListPreferenceValue = {
  sort: "name_asc",
  kind: "all",
  pinnedIds: [],
  order: [],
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
    mocks.transaction.mockImplementation(
      async (run: (tx: object) => Promise<unknown>) => run({}),
    );
    mocks.getRow.mockResolvedValue(undefined);
    mocks.persistedFacts.mockImplementation(
      async (
        _executor: unknown,
        _identity: unknown,
        _workspaceId: string,
        ids: string[],
      ) => ({ workspaceOk: true, reachableIds: new Set(ids) }),
    );
    mocks.targetRows.mockResolvedValue([]);
    mocks.countRows.mockResolvedValue(0);
    mocks.upsert.mockResolvedValue({
      workspaceOk: true,
      submittedOk: true,
      projectionOk: true,
      capOk: true,
      written: true,
    });
    mocks.verifyWrite.mockResolvedValue({
      workspaceOk: true,
      submittedOk: true,
      projectionOk: true,
    });
    mocks.deleteRow.mockResolvedValue(false);
    mocks.deleteWorkspaceRow.mockResolvedValue({
      workspaceOk: true,
      submittedOk: true,
      projectionOk: true,
      deleted: false,
    });
    mocks.audit.mockResolvedValue(false);
  });

  it("returns the deterministic empty state when no row exists", async () => {
    await expect(
      getWorkspaceProjectListSettings(workspaceIdentity(), WORKSPACE_ID),
    ).resolves.toEqual({ value: null, revision: PROJECT_LIST_NULL_REVISION });
    expect(mocks.workspaceMembership).toHaveBeenCalledOnce();
    expect(mocks.transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: "repeatable read",
      accessMode: "read only",
    });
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

  it("rejects a stale revision with 409 before writing when admission still holds", async () => {
    mocks.getRow.mockResolvedValue({ value });
    await expect(
      patchWorkspaceProjectListSettings(
        workspaceIdentity(),
        WORKSPACE_ID,
        { value: { ...value, sort: "name_asc" }, ifRevision: "stale" },
        {} as never,
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect(mocks.verifyWrite).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        workspaceId: WORKSPACE_ID,
        projectIds: ["pin_1", "project_1", "project_2"],
        verifyProjection: false,
      }),
    );
    expect(mocks.upsert).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it.each([
    { workspaceOk: false, submittedOk: true, label: "workspace admission" },
    { workspaceOk: true, submittedOk: false, label: "submitted project reach" },
  ])(
    "returns 404 instead of 409 when $label is absent in the conflict verification",
    async ({ workspaceOk, submittedOk }) => {
      mocks.getRow.mockResolvedValue({ value });
      mocks.verifyWrite.mockResolvedValue({
        workspaceOk,
        submittedOk,
        projectionOk: true,
      });

      await expect(
        patchWorkspaceProjectListSettings(
          workspaceIdentity(),
          WORKSPACE_ID,
          { value: { ...value, sort: "name_asc" }, ifRevision: "stale" },
          {} as never,
        ),
      ).rejects.toMatchObject({ status: 404 });
      expect(mocks.upsert).not.toHaveBeenCalled();
      expect(mocks.audit).not.toHaveBeenCalled();
    },
  );

  it("re-verifies an exact no-op but writes nothing and audits nothing", async () => {
    mocks.getRow.mockResolvedValue({ value });
    const result = await patchWorkspaceProjectListSettings(
      workspaceIdentity(),
      WORKSPACE_ID,
      { value },
      {} as never,
    );

    expect(result.revision).toBe(canonicalProjectListPreferenceRevision(value));
    expect(mocks.verifyWrite).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        workspaceId: WORKSPACE_ID,
        projectIds: ["pin_1", "project_1", "project_2"],
        verifyProjection: false,
      }),
    );
    expect(mocks.upsert).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("maps a statement-level 500-row cap refusal to 422", async () => {
    mocks.upsert.mockResolvedValue({
      workspaceOk: true,
      submittedOk: true,
      projectionOk: true,
      capOk: false,
      written: false,
    });
    await expect(
      patchWorkspaceProjectListSettings(
        workspaceIdentity(),
        WORKSPACE_ID,
        { value },
        {} as never,
      ),
    ).rejects.toMatchObject({ status: 422 });
    expect(mocks.upsert).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ maxRowsPerPerson: 500 }),
    );
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: "404",
      status: 404,
      verification: {
        workspaceOk: false,
        submittedOk: true,
        projectionOk: true,
      },
    },
    {
      label: "409",
      status: 409,
      verification: {
        workspaceOk: true,
        submittedOk: true,
        projectionOk: false,
      },
    },
  ])(
    "checks $label before the 500-row cap refusal",
    async ({ status, verification }) => {
      mocks.upsert.mockResolvedValue({
        ...verification,
        capOk: false,
        written: false,
      });
      await expect(
        patchWorkspaceProjectListSettings(
          workspaceIdentity(),
          WORKSPACE_ID,
          { value, ifRevision: PROJECT_LIST_NULL_REVISION },
          {} as never,
        ),
      ).rejects.toMatchObject({ status });
      expect(mocks.audit).not.toHaveBeenCalled();
    },
  );

  it("maps a statement-level submitted-admission failure to a generic 404", async () => {
    mocks.upsert.mockResolvedValue({
      workspaceOk: true,
      submittedOk: false,
      projectionOk: true,
      capOk: true,
      written: false,
    });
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

  it("maps a statement-level projection change to 409", async () => {
    mocks.upsert.mockResolvedValue({
      workspaceOk: true,
      submittedOk: true,
      projectionOk: false,
      capOk: true,
      written: false,
    });
    await expect(
      patchWorkspaceProjectListSettings(
        workspaceIdentity(),
        WORKSPACE_ID,
        { value, ifRevision: PROJECT_LIST_NULL_REVISION },
        {} as never,
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("maps projection failure on an exact revisioned no-op to 409", async () => {
    mocks.getRow.mockResolvedValue({ value });
    mocks.verifyWrite.mockResolvedValue({
      workspaceOk: true,
      submittedOk: true,
      projectionOk: false,
    });
    await expect(
      patchWorkspaceProjectListSettings(
        workspaceIdentity(),
        WORKSPACE_ID,
        {
          value,
          ifRevision: canonicalProjectListPreferenceRevision(value),
        },
        {} as never,
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect(mocks.upsert).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("clears without requiring project reach and audits only an actual delete", async () => {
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
    expect(mocks.deleteRow).toHaveBeenCalledWith(
      expect.anything(),
      "person-matrix",
      {
        scope: "workspace",
        scopeId: WORKSPACE_ID,
        rowKey: "projectList",
      },
    );
    expect(mocks.deleteWorkspaceRow).not.toHaveBeenCalled();
    expect(mocks.workspaceMembership).not.toHaveBeenCalled();
    expect(mocks.getRow).not.toHaveBeenCalled();
    expect(mocks.workspaceFacts).not.toHaveBeenCalled();
    expect(mocks.persistedFacts).not.toHaveBeenCalled();
    expect(mocks.audit).toHaveBeenCalledOnce();
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it("clears owner-scoped without workspace admission or a stored-row read when unrevisioned", async () => {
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
    expect(mocks.deleteRow).toHaveBeenCalledWith(
      expect.anything(),
      "person-matrix",
      {
        scope: "workspace",
        scopeId: WORKSPACE_ID,
        rowKey: "projectList",
      },
    );
    expect(mocks.deleteWorkspaceRow).not.toHaveBeenCalled();
    expect(mocks.workspaceMembership).not.toHaveBeenCalled();
    expect(mocks.getRow).not.toHaveBeenCalled();
    expect(mocks.persistedFacts).not.toHaveBeenCalled();
    expect(mocks.audit).toHaveBeenCalledOnce();
  });

  it("does not audit an unrevisioned clear when no row is deleted", async () => {
    await expect(
      patchWorkspaceProjectListSettings(
        workspaceIdentity(),
        WORKSPACE_ID,
        { value: null },
        {} as never,
      ),
    ).resolves.toEqual({ value: null, revision: PROJECT_LIST_NULL_REVISION });
    expect(mocks.deleteRow).toHaveBeenCalledOnce();
    expect(mocks.deleteWorkspaceRow).not.toHaveBeenCalled();
    expect(mocks.workspaceMembership).not.toHaveBeenCalled();
    expect(mocks.persistedFacts).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("maps projection failure on a revisioned clear to 409", async () => {
    mocks.getRow.mockResolvedValue({ value });
    mocks.deleteWorkspaceRow.mockResolvedValue({
      workspaceOk: true,
      submittedOk: true,
      projectionOk: false,
      deleted: false,
    });

    await expect(
      patchWorkspaceProjectListSettings(
        workspaceIdentity(),
        WORKSPACE_ID,
        {
          value: null,
          ifRevision: canonicalProjectListPreferenceRevision(value),
        },
        {} as never,
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect(mocks.deleteWorkspaceRow).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        projection: {
          visibleStoredIds: ["pin_1", "project_1", "project_2"],
          hiddenStoredIds: [],
        },
        revisionOkWithWorkspace: true,
        revisionOkWithoutWorkspace: false,
      }),
    );
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("uses the admitted revision predicate for a scalar-only revisioned clear", async () => {
    mocks.getRow.mockResolvedValue({ value: scalarOnlyValue });
    mocks.deleteWorkspaceRow.mockResolvedValue({
      workspaceOk: true,
      submittedOk: true,
      projectionOk: true,
      deleted: true,
    });

    await expect(
      patchWorkspaceProjectListSettings(
        workspaceIdentity(),
        WORKSPACE_ID,
        {
          value: null,
          ifRevision: canonicalProjectListPreferenceRevision(scalarOnlyValue),
        },
        {} as never,
      ),
    ).resolves.toEqual({ value: null, revision: PROJECT_LIST_NULL_REVISION });
    expect(mocks.deleteWorkspaceRow).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        projection: { visibleStoredIds: [], hiddenStoredIds: [] },
        revisionOkWithWorkspace: true,
        revisionOkWithoutWorkspace: false,
      }),
    );
  });

  it.each([
    {
      label: "no stored row",
      storedRow: undefined,
      revisionOkWithWorkspace: true,
    },
    {
      label: "an invalid stored row",
      storedRow: { value: { sort: "position" } },
      revisionOkWithWorkspace: true,
    },
    {
      label: "a valid scalar-only stored row",
      storedRow: { value: scalarOnlyValue },
      revisionOkWithWorkspace: false,
    },
  ])(
    "selects the readmission revision predicate from the empty projection with $label",
    async ({ storedRow, revisionOkWithWorkspace }) => {
      mocks.persistedFacts.mockResolvedValue({
        workspaceOk: false,
        reachableIds: new Set<string>(),
      });
      mocks.getRow.mockResolvedValue(storedRow);
      mocks.deleteWorkspaceRow.mockResolvedValue({
        workspaceOk: true,
        submittedOk: true,
        projectionOk: true,
        deleted: true,
      });

      await expect(
        patchWorkspaceProjectListSettings(
          workspaceIdentity(),
          WORKSPACE_ID,
          { value: null, ifRevision: PROJECT_LIST_NULL_REVISION },
          {} as never,
        ),
      ).resolves.toEqual({
        value: null,
        revision: PROJECT_LIST_NULL_REVISION,
      });
      expect(mocks.deleteWorkspaceRow).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.objectContaining({
          revisionOkWithWorkspace,
          revisionOkWithoutWorkspace: true,
        }),
      );
    },
  );

  it("uses the empty revision basis for a revisioned clear after workspace admission is lost", async () => {
    mocks.persistedFacts.mockResolvedValue({
      workspaceOk: false,
      reachableIds: new Set<string>(),
    });
    mocks.getRow.mockResolvedValue({ value });
    mocks.deleteWorkspaceRow.mockResolvedValue({
      workspaceOk: false,
      submittedOk: true,
      projectionOk: true,
      deleted: true,
    });

    await expect(
      patchWorkspaceProjectListSettings(
        workspaceIdentity(),
        WORKSPACE_ID,
        { value: null, ifRevision: PROJECT_LIST_NULL_REVISION },
        {} as never,
      ),
    ).resolves.toEqual({ value: null, revision: PROJECT_LIST_NULL_REVISION });
    expect(mocks.workspaceFacts).not.toHaveBeenCalled();
    expect(mocks.deleteWorkspaceRow).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        projection: {
          visibleStoredIds: [],
          hiddenStoredIds: ["pin_1", "project_1", "project_2"],
        },
        revisionOkWithWorkspace: false,
        revisionOkWithoutWorkspace: true,
      }),
    );
    expect(mocks.audit).toHaveBeenCalledOnce();
  });

  it("conflicts a non-empty revision after workspace admission is lost without deleting", async () => {
    mocks.persistedFacts.mockResolvedValue({
      workspaceOk: false,
      reachableIds: new Set<string>(),
    });
    mocks.getRow.mockResolvedValue({ value });

    await expect(
      patchWorkspaceProjectListSettings(
        workspaceIdentity(),
        WORKSPACE_ID,
        {
          value: null,
          ifRevision: canonicalProjectListPreferenceRevision(value),
        },
        {} as never,
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect(mocks.deleteWorkspaceRow).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });

  it("keeps a null-revision clear as 409 when live workspace admission still holds", async () => {
    mocks.getRow.mockResolvedValue({ value });

    await expect(
      patchWorkspaceProjectListSettings(
        workspaceIdentity(),
        WORKSPACE_ID,
        { value: null, ifRevision: PROJECT_LIST_NULL_REVISION },
        {} as never,
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect(mocks.verifyWrite).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ verifyProjection: false }),
      { usePersistedWorkspaceMembership: true },
    );
    expect(mocks.deleteWorkspaceRow).not.toHaveBeenCalled();
  });

  it("rechecks a null-revision clear against the empty basis when admission is gone", async () => {
    mocks.getRow.mockResolvedValue({ value });
    mocks.verifyWrite.mockResolvedValue({
      workspaceOk: false,
      submittedOk: true,
      projectionOk: true,
    });
    mocks.deleteWorkspaceRow.mockResolvedValue({
      workspaceOk: false,
      submittedOk: true,
      projectionOk: true,
      deleted: true,
    });

    await expect(
      patchWorkspaceProjectListSettings(
        workspaceIdentity(),
        WORKSPACE_ID,
        { value: null, ifRevision: PROJECT_LIST_NULL_REVISION },
        {} as never,
      ),
    ).resolves.toEqual({ value: null, revision: PROJECT_LIST_NULL_REVISION });
    expect(mocks.deleteWorkspaceRow).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        projection: {
          visibleStoredIds: [],
          hiddenStoredIds: ["pin_1", "project_1", "project_2"],
        },
        revisionOkWithWorkspace: false,
        revisionOkWithoutWorkspace: true,
      }),
    );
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
    expect(mocks.deleteWorkspaceRow).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        revisionOkWithWorkspace: true,
        revisionOkWithoutWorkspace: true,
      }),
    );
    expect(mocks.audit).not.toHaveBeenCalled();
  });
});
