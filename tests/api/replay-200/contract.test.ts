import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  bulkResultReceiptMatches,
  completedCycleReceiptMatches,
  updatedCycleReceiptMatches,
} from "../../../apps/api/src/agile/replay";
import {
  toggledAutomationReceiptMatches,
  updatedAutomationReceiptMatches,
} from "../../../apps/api/src/automation/replay";
import { toggleBody } from "../../../apps/api/src/automation/schema";
import { instanceFeatureReceiptMatches } from "../../../apps/api/src/feature-flag/replay";
import {
  parseReplayBody,
  replayResultUnavailable,
  revalidateIdempotent200,
  sameJson,
  utf8StoredJsonForm,
} from "../../../apps/api/src/middleware/replay-200";
import {
  restoredPageReceiptMatches,
  undeletedPageReceiptMatches,
  updatedPageReceiptMatches,
} from "../../../apps/api/src/pages/replay";
import { terminologyReceiptMatches } from "../../../apps/api/src/terminology/replay";
import { terminologyEtag } from "../../../apps/api/src/terminology/service";
import { assertCallerHasCapability } from "../../../apps/api/src/utils/require-workspace-capability";
import { assertCanShareView } from "../../../apps/api/src/view/assert-can-share-view";
import {
  createdViewReceiptMatches,
  revalidateUpdateViewReplay,
  updatedViewReceiptMatches,
} from "../../../apps/api/src/view/replay";
import {
  findSavedViewById,
  teamMemberInWorkspace,
} from "../../../apps/api/src/view/repository";
import {
  addedWorkspaceMemberReceiptMatches,
  copiedLinkReceiptMatches,
  createdWorkspaceReceiptMatches,
  createdWorkspaceRoleReceiptMatches,
  invitationReceiptMatches,
  updatedWorkspaceMemberRoleReceiptMatches,
  updatedWorkspaceReceiptMatches,
  updatedWorkspaceRoleReceiptMatches,
} from "../../../apps/api/src/workspace/replay";

vi.mock("../../../apps/api/src/view/repository", () => ({
  findSavedViewById: vi.fn(),
  teamMemberInWorkspace: vi.fn(),
}));
vi.mock("../../../apps/api/src/view/assert-can-share-view", () => ({
  assertCanShareView: vi.fn(),
}));
vi.mock("../../../apps/api/src/view/assert-can-edit-view", () => ({
  assertCanEditView: vi.fn(),
}));
vi.mock("../../../apps/api/src/view/resolve-person-id", () => ({
  resolveCallerPersonId: vi.fn(async () => "person-1"),
}));
vi.mock("../../../apps/api/src/view/query-reach", () => ({
  assertSavedViewQueryReach: vi.fn(async () => {}),
}));
vi.mock(
  "../../../apps/api/src/utils/require-workspace-capability",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("../../../apps/api/src/utils/require-workspace-capability")
      >();
    return { ...actual, assertCallerHasCapability: vi.fn(async () => {}) };
  },
);

function replayContext(body: unknown): Context {
  const response = new Response(JSON.stringify(body), {
    status: 200,
    headers: {
      "content-type": "application/json",
      "idempotent-replayed": "true",
    },
  });
  return {
    res: response,
    header(name: string, value?: string) {
      if (value === undefined) response.headers.delete(name);
      else response.headers.set(name, value);
    },
  } as unknown as Context;
}

async function runMiddleware(
  body: unknown,
  validate: (c: Context, receipt: unknown) => void | Promise<void>,
) {
  const context = replayContext(body);
  const middleware = revalidateIdempotent200(
    () => replayResultUnavailable("test_replay_result_unavailable"),
    validate,
  );
  await middleware(context, async () => {});
  return context;
}

describe("parked 200 replay terminal contract", () => {
  it("preserves the replay marker only when route revalidation accepts the exact receipt", async () => {
    const write = vi.fn();
    const validate = vi.fn(() => write());
    const context = await runMiddleware({ ok: true }, validate);

    expect(validate).toHaveBeenCalledOnce();
    expect(write).toHaveBeenCalledOnce();
    expect(context.res.headers.get("idempotent-replayed")).toBe("true");
    await expect(context.res.clone().json()).resolves.toEqual({ ok: true });
  });

  it("strips the replay marker when live revalidation denies access", async () => {
    const context = replayContext({ ok: true });
    const middleware = revalidateIdempotent200(
      () => replayResultUnavailable("test_replay_result_unavailable"),
      () => {
        throw new HTTPException(403, { message: "Forbidden" });
      },
    );

    await expect(middleware(context, async () => {})).rejects.toMatchObject({
      status: 403,
    });
    expect(context.res.headers.has("idempotent-replayed")).toBe(false);
  });

  it("fails closed with 409 and no validator effect for a malformed receipt", async () => {
    const validate = vi.fn();
    const response = new Response("{", {
      status: 200,
      headers: {
        "content-type": "application/json",
        "idempotent-replayed": "true",
      },
    });
    const context = {
      res: response,
      header(name: string, value?: string) {
        if (value === undefined) response.headers.delete(name);
        else response.headers.set(name, value);
      },
    } as unknown as Context;
    const middleware = revalidateIdempotent200(
      () => replayResultUnavailable("test_replay_result_unavailable"),
      validate,
    );

    await expect(middleware(context, async () => {})).rejects.toMatchObject({
      status: 409,
      message: "test_replay_result_unavailable",
    });
    expect(validate).not.toHaveBeenCalled();
    expect(context.res.headers.has("idempotent-replayed")).toBe(false);
  });

  it("does no revalidation work for an ordinary first-write 200", async () => {
    const validate = vi.fn();
    const response = new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    const context = { res: response } as Context;
    const middleware = revalidateIdempotent200(
      () => replayResultUnavailable("test_replay_result_unavailable"),
      validate,
    );

    await middleware(context, async () => {});
    expect(validate).not.toHaveBeenCalled();
  });
});

describe("pages replay receipt binding", () => {
  const scope = {
    workspaceId: "workspace-1",
    projectId: "project-1",
    organisationId: "org-1",
    ancestorProjectIds: [],
    ownerTeamId: null,
  };
  const page = {
    id: "page-1",
    projectId: "project-1",
    parentId: null,
    title: "Runbook",
    body: { type: "doc", content: [{ type: "paragraph" }] },
    version: 6,
    canEdit: true,
  } as unknown as Parameters<typeof updatedPageReceiptMatches>[1];

  it("accepts the exact update receipt and rejects changed receipt fields", () => {
    const input = {
      expectedVersion: 5,
      title: "Runbook",
      body: { type: "doc", content: [{ type: "paragraph" }] },
    } as Parameters<typeof updatedPageReceiptMatches>[0];
    expect(updatedPageReceiptMatches(input, page, scope, "page-1")).toBe(true);
    expect(
      updatedPageReceiptMatches(
        input,
        { ...page, version: 5 },
        scope,
        "page-1",
      ),
    ).toBe(false);
    expect(
      updatedPageReceiptMatches(
        input,
        { ...page, title: "Changed" },
        scope,
        "page-1",
      ),
    ).toBe(false);
    expect(
      updatedPageReceiptMatches(
        input,
        {
          ...page,
          body: {
            type: "doc",
            content: [{ type: "paragraph" }, { type: "paragraph" }],
          },
        },
        scope,
        "page-1",
      ),
    ).toBe(false);
  });

  it("accepts exact restore and undelete identity and rejects foreign pages", () => {
    expect(
      restoredPageReceiptMatches(
        { number: 2, expectedVersion: 5 },
        page,
        scope,
        "page-1",
      ),
    ).toBe(true);
    expect(undeletedPageReceiptMatches(page, scope, "page-1")).toBe(true);
    expect(undeletedPageReceiptMatches(page, scope, "page-2")).toBe(false);
    expect(
      undeletedPageReceiptMatches({ ...page, canEdit: false }, scope, "page-1"),
    ).toBe(false);
  });
});

describe("automation replay receipt binding", () => {
  const scope = { workspaceId: "workspace-1", projectId: "project-1" };
  const automation = {
    id: "rule-1",
    workspaceId: "workspace-1",
    projectId: "project-1",
    projectFilter: null,
    name: "Close stale items",
    enabled: true,
    trigger: "work_item.updated",
    scheduleCron: null,
    conditions: [],
    actions: [],
    effectiveRoleId: "role-1",
    position: 1,
    stopProcessing: false,
    version: 4,
  } as unknown as Parameters<typeof toggledAutomationReceiptMatches>[2];

  it("accepts an exact enable replay and rejects a mismatched receipt", () => {
    expect(
      toggledAutomationReceiptMatches(
        { version: 3 },
        true,
        automation,
        scope,
        "rule-1",
      ),
    ).toBe(true);
    for (const changed of [
      { ...automation, enabled: false },
      { ...automation, id: "rule-2" },
      { ...automation, workspaceId: "workspace-2" },
      { ...automation, version: 5 },
    ]) {
      expect(
        toggledAutomationReceiptMatches(
          { version: 3 },
          true,
          changed,
          scope,
          "rule-1",
        ),
      ).toBe(false);
    }
  });

  it("binds update fields that do not alter the rule definition", () => {
    const input = { name: "Close stale items", version: 3 } as Parameters<
      typeof updatedAutomationReceiptMatches
    >[0];
    expect(
      updatedAutomationReceiptMatches(input, automation, scope, "rule-1"),
    ).toBe(true);
    expect(
      updatedAutomationReceiptMatches(
        input,
        { ...automation, name: "Renamed" },
        scope,
        "rule-1",
      ),
    ).toBe(false);
  });
});

describe("saved view replay receipt binding", () => {
  const createInput = {
    workspaceId: "workspace-1",
    name: "Triage",
    scope: "workspace",
    scopeId: "workspace-1",
    visibility: "team",
    sharedWithTeamId: "team-1",
    layout: "board",
    query: { entity: "work_item", filter: { state: "open" } },
  } as Parameters<typeof createdViewReceiptMatches>[0];
  const view = {
    id: "view-1",
    workspaceId: "workspace-1",
    createdBy: "person-1",
    name: "Triage",
    scope: "workspace",
    scopeId: "workspace-1",
    visibility: "team",
    sharedWithTeamId: "team-1",
    layout: "board",
    query: { entity: "work_item", filter: { state: "open" } },
  } as Parameters<typeof createdViewReceiptMatches>[1];

  it("accepts the exact create receipt including team audience", () => {
    expect(createdViewReceiptMatches(createInput, view, "person-1")).toBe(true);
    for (const changed of [
      { ...view, sharedWithTeamId: "team-2" },
      { ...view, visibility: "workspace" },
      { ...view, createdBy: "person-2" },
      { ...view, query: { entity: "work_item", filter: { state: "closed" } } },
    ]) {
      expect(createdViewReceiptMatches(createInput, changed, "person-1")).toBe(
        false,
      );
    }
  });

  it("accepts exact update fields and rejects a foreign view or changed query", () => {
    const existing = {
      workspaceId: "workspace-1",
      createdBy: "person-1",
      scope: "workspace",
      scopeId: "workspace-1",
    };
    const input = {
      name: "Triage",
      query: { entity: "work_item", filter: { state: "open" } },
    } as Parameters<typeof updatedViewReceiptMatches>[0];
    expect(updatedViewReceiptMatches(input, view, "view-1", existing)).toBe(
      true,
    );
    expect(
      updatedViewReceiptMatches(
        input,
        { ...view, id: "view-2" },
        "view-1",
        existing,
      ),
    ).toBe(false);
    expect(
      updatedViewReceiptMatches(
        input,
        { ...view, query: { entity: "work_item", filter: {} } },
        "view-1",
        existing,
      ),
    ).toBe(false);
  });
});

describe("agile replay receipt binding", () => {
  const scope = { workspaceId: "workspace-1", projectId: "project-1" };
  const cycle = {
    id: "cycle-1",
    workspaceId: "workspace-1",
    projectId: "project-1",
    name: "Cycle 8",
    startDate: "2027-01-05",
    endDate: "2027-01-18",
    version: 4,
    completedAt: null,
  } as Parameters<typeof updatedCycleReceiptMatches>[1];

  it("accepts exact cycle update receipts and rejects CAS or field mutation", () => {
    const input = {
      name: "Cycle 8",
      version: 3,
    } as Parameters<typeof updatedCycleReceiptMatches>[0];
    expect(updatedCycleReceiptMatches(input, cycle, "cycle-1", scope)).toBe(
      true,
    );
    expect(
      updatedCycleReceiptMatches(
        input,
        { ...cycle, version: 3 },
        "cycle-1",
        scope,
      ),
    ).toBe(false);
    expect(
      updatedCycleReceiptMatches(
        input,
        { ...cycle, projectId: "project-2" },
        "cycle-1",
        scope,
      ),
    ).toBe(false);
  });

  it("binds completion policy, dry-run state and completion timestamp presence", () => {
    const completed = {
      dryRun: false,
      policy: "backlog",
      moved: [],
      cycle: {
        ...cycle,
        completedAt: "2027-01-18T17:00:00.000Z",
      },
    } as unknown as Parameters<typeof completedCycleReceiptMatches>[1];
    expect(
      completedCycleReceiptMatches(
        { incompletePolicy: "backlog" },
        completed,
        "cycle-1",
        scope,
      ),
    ).toBe(true);
    expect(
      completedCycleReceiptMatches(
        { incompletePolicy: "backlog" },
        { ...completed, dryRun: true },
        "cycle-1",
        scope,
      ),
    ).toBe(false);
    expect(
      completedCycleReceiptMatches(
        { incompletePolicy: "backlog" },
        {
          ...completed,
          cycle: { ...completed.cycle, completedAt: null },
        },
        "cycle-1",
        scope,
      ),
    ).toBe(false);
  });

  it("accepts moved items in both added and movedFromOther*, rejecting partition breaks", () => {
    const keys = ["AAA-1", "AAA-2", "AAA-3", "AAA-4"];
    // Bound to a variable first so the realistic `reason` payload survives excess-property checks.
    const refusedEntry = { key: "AAA-4", reason: "not_found" };
    const moved = {
      added: ["AAA-1", "AAA-2"],
      alreadyInCycle: ["AAA-3"],
      movedFromOtherCycle: ["AAA-2"],
      refused: [refusedEntry],
    };
    expect(bulkResultReceiptMatches(keys, moved)).toBe(true);
    // A moved key that never landed in added is a mutated receipt.
    expect(
      bulkResultReceiptMatches(keys, {
        ...moved,
        movedFromOtherCycle: ["AAA-3"],
      }),
    ).toBe(false);
    // Duplicate keys inside movedFromOther* are impossible in a genuine result.
    expect(
      bulkResultReceiptMatches(keys, {
        ...moved,
        movedFromOtherCycle: ["AAA-2", "AAA-2"],
      }),
    ).toBe(false);
    // added / alreadyIn* / refused must stay a duplicate-free partition of the input.
    expect(
      bulkResultReceiptMatches(keys, {
        ...moved,
        alreadyInCycle: ["AAA-3", "AAA-1"],
      }),
    ).toBe(false);
    expect(
      bulkResultReceiptMatches(keys, {
        ...moved,
        refused: [refusedEntry, refusedEntry],
      }),
    ).toBe(false);
    // A key missing from the partition (nor refused) breaks coverage.
    expect(
      bulkResultReceiptMatches(keys, {
        ...moved,
        added: ["AAA-1"],
        alreadyInCycle: ["AAA-3", "AAA-2"],
      }),
    ).toBe(false);
    // Module results follow the same shape.
    expect(
      bulkResultReceiptMatches(keys, {
        added: ["AAA-1", "AAA-2"],
        alreadyInModule: ["AAA-3"],
        movedFromOtherModule: ["AAA-1"],
        refused: [refusedEntry],
      }),
    ).toBe(true);
    expect(
      bulkResultReceiptMatches(keys, {
        added: ["AAA-1", "AAA-2"],
        alreadyInModule: ["AAA-3"],
        movedFromOtherModule: ["AAA-9"],
        refused: [refusedEntry],
      }),
    ).toBe(false);
  });
});

describe("workspace replay receipt binding", () => {
  const workspace = {
    id: "workspace-1",
    name: "Support",
    slug: "support",
    logo: null,
    description: null,
    createdAt: "2027-01-01T00:00:00.000Z",
  } as Parameters<typeof createdWorkspaceReceiptMatches>[1];

  it("binds workspace create/update responses to explicit input fields", () => {
    const createInput = {
      name: "Support",
      slug: "support",
      ownerUserId: "owner-1",
    } as Parameters<typeof createdWorkspaceReceiptMatches>[0];
    expect(createdWorkspaceReceiptMatches(createInput, workspace)).toBe(true);
    expect(
      createdWorkspaceReceiptMatches(createInput, {
        ...workspace,
        slug: "other",
      }),
    ).toBe(false);

    const updateInput = { name: "Support" } as Parameters<
      typeof updatedWorkspaceReceiptMatches
    >[0];
    expect(
      updatedWorkspaceReceiptMatches(updateInput, workspace, "workspace-1"),
    ).toBe(true);
    expect(
      updatedWorkspaceReceiptMatches(
        updateInput,
        { ...workspace, id: "workspace-2" },
        "workspace-1",
      ),
    ).toBe(false);
  });

  it("binds member, role-assignment and invitation receipts", () => {
    const member = {
      id: "user-2",
      workspaceMemberId: "member-1",
      name: "Member",
      email: "member@example.test",
      image: null,
      role: "member",
      joinedAt: "2027-01-01T00:00:00.000Z",
    } as Parameters<typeof addedWorkspaceMemberReceiptMatches>[1];
    expect(
      addedWorkspaceMemberReceiptMatches(
        { userId: "user-2", role: "member" },
        member,
      ),
    ).toBe(true);
    expect(
      addedWorkspaceMemberReceiptMatches(
        { userId: "user-2", role: "member" },
        { ...member, role: "admin" },
      ),
    ).toBe(false);

    expect(
      updatedWorkspaceMemberRoleReceiptMatches(
        { role: "admin" },
        { userId: "user-2", role: "admin" },
        "user-2",
      ),
    ).toBe(true);
    expect(
      updatedWorkspaceMemberRoleReceiptMatches(
        { role: "admin" },
        { userId: "user-2", role: "member" },
        "user-2",
      ),
    ).toBe(false);

    const invitation = {
      id: "invitation-1",
      email: "invitee@example.test",
      role: "member",
      status: "pending",
      expiresAt: "2027-01-02T00:00:00.000Z",
      createdAt: "2027-01-01T00:00:00.000Z",
      inviterId: "user-1",
      delivered: true,
    } as Parameters<typeof invitationReceiptMatches>[1];
    expect(
      invitationReceiptMatches(
        { email: "Invitee@Example.Test", role: "member" },
        invitation,
        "user-1",
      ),
    ).toBe(true);
    expect(
      invitationReceiptMatches(
        { email: "invitee@example.test", role: "member" },
        { ...invitation, role: "admin" },
        "user-1",
      ),
    ).toBe(false);
  });

  it("binds workspace-role create and update receipts", () => {
    const role = {
      id: "role-1",
      workspaceId: "workspace-1",
      role: "dispatcher",
      name: "Dispatcher",
      description: null,
      rank: 10,
      capabilities: ["work_item:read"],
      permission: {},
      isSystem: false,
      isEditable: true,
      holderCount: 0,
      scope: "workspace",
      version: "1767225600000",
      createdAt: "2027-01-01T00:00:00.000Z",
      updatedAt: "2027-01-01T00:00:00.000Z",
    } as Parameters<typeof createdWorkspaceRoleReceiptMatches>[1];
    expect(
      createdWorkspaceRoleReceiptMatches(
        { role: "Dispatcher", rank: 10 },
        role,
        "workspace-1",
        ["work_item:read"],
      ),
    ).toBe(true);
    expect(
      createdWorkspaceRoleReceiptMatches(
        { role: "Dispatcher", rank: 10 },
        { ...role, rank: 11 },
        "workspace-1",
        ["work_item:read"],
      ),
    ).toBe(false);
    expect(
      updatedWorkspaceRoleReceiptMatches(
        { name: "Dispatcher", rank: 10 },
        role,
        "workspace-1",
        "role-1",
      ),
    ).toBe(true);
    expect(
      updatedWorkspaceRoleReceiptMatches(
        { name: "Dispatcher", rank: 10 },
        { ...role, id: "role-2" },
        "workspace-1",
        "role-1",
      ),
    ).toBe(false);
  });
});

describe("workspace invitation copy-link replay receipt binding", () => {
  const receipt = {
    link: "https://agent.example/invitation/accept/inv-1",
    expiresAt: "2027-01-08T00:00:00.000Z",
  };

  it("accepts the exact copy-link receipt and rejects mutated or foreign links", () => {
    expect(
      copiedLinkReceiptMatches(
        receipt,
        "https://agent.example/invitation/accept/inv-1",
      ),
    ).toBe(true);
    expect(
      copiedLinkReceiptMatches(
        { ...receipt, link: "https://agent.example/invitation/accept/inv-2" },
        "https://agent.example/invitation/accept/inv-1",
      ),
    ).toBe(false);
    expect(
      copiedLinkReceiptMatches(
        receipt,
        "https://agent.example/invitation/accept/inv-2",
      ),
    ).toBe(false);
    expect(
      copiedLinkReceiptMatches(
        { ...receipt, link: "https://evil.example/invitation/accept/inv-1" },
        "https://agent.example/invitation/accept/inv-1",
      ),
    ).toBe(false);
  });
});

describe("instance feature and terminology replay receipt binding", () => {
  it("binds every instance feature change to the response row", () => {
    const receipt = {
      features: [
        {
          key: "feature.cycles",
          enabled: true,
          source: "instance",
          locked: true,
          defaultEnabled: false,
          version: 4,
          updatedAt: "2027-01-01T00:00:00.000Z",
          updatedBy: { id: "user-1", name: "Admin" },
        },
      ],
    } as Parameters<typeof instanceFeatureReceiptMatches>[1];
    const input = {
      changes: [{ key: "feature.cycles", enabled: true, locked: true }],
    } as Parameters<typeof instanceFeatureReceiptMatches>[0];
    const feature = receipt.features[0];
    if (feature === undefined) throw new Error("feature fixture missing");
    expect(instanceFeatureReceiptMatches(input, receipt)).toBe(true);
    expect(
      instanceFeatureReceiptMatches(input, {
        features: [{ ...feature, locked: false }],
      }),
    ).toBe(false);
    expect(
      instanceFeatureReceiptMatches(input, {
        features: [{ ...feature, key: "feature.modules" }],
      }),
    ).toBe(false);
  });

  it("binds terminology override rows and verifies the receipt etag", () => {
    const overrides = [
      {
        scope: "instance",
        workspaceId: null,
        audience: "agent",
        termKey: "work_item",
        locale: "en-US",
        forms: { singular: "Ticket", plural: "Tickets" },
      },
    ] as const;
    const receipt = {
      overrides: [...overrides],
      etag: terminologyEtag([...overrides]),
    } as Parameters<typeof terminologyReceiptMatches>[1];
    const input = {
      expectedEtag: "before",
      override: {
        audience: "agent",
        termKey: "work_item",
        locale: "en-US",
        forms: { singular: "Ticket", plural: "Tickets" },
      },
    } as Parameters<typeof terminologyReceiptMatches>[0];
    const override = receipt.overrides[0];
    if (override === undefined) throw new Error("terminology fixture missing");
    expect(terminologyReceiptMatches(input, receipt, "instance", null)).toBe(
      true,
    );
    expect(
      terminologyReceiptMatches(
        input,
        { ...receipt, etag: "mutated" },
        "instance",
        null,
      ),
    ).toBe(false);
    expect(
      terminologyReceiptMatches(
        input,
        {
          ...receipt,
          overrides: [
            {
              ...override,
              forms: { singular: "Case", plural: "Cases" },
            },
          ],
        },
        "instance",
        null,
      ),
    ).toBe(false);
  });
});

describe("workspace name trim binding", () => {
  const workspace = {
    id: "workspace-1",
    name: "Support",
    slug: "support",
    logo: null,
    description: null,
    createdAt: "2027-01-01T00:00:00.000Z",
  } as Parameters<typeof createdWorkspaceReceiptMatches>[1];

  it("matches padded input against the trimmed stored name", () => {
    expect(
      createdWorkspaceReceiptMatches(
        {
          name: "  Support  ",
          slug: "support",
          ownerUserId: "owner-1",
        } as Parameters<typeof createdWorkspaceReceiptMatches>[0],
        workspace,
      ),
    ).toBe(true);
    expect(
      updatedWorkspaceReceiptMatches(
        { name: "\tSupport\n" } as Parameters<
          typeof updatedWorkspaceReceiptMatches
        >[0],
        workspace,
        "workspace-1",
      ),
    ).toBe(true);
    // Interior whitespace is significant: it survives the trim and must mismatch.
    expect(
      createdWorkspaceReceiptMatches(
        {
          name: "Sup port",
          slug: "support",
          ownerUserId: "owner-1",
        } as Parameters<typeof createdWorkspaceReceiptMatches>[0],
        workspace,
      ),
    ).toBe(false);
  });
});

describe("parseReplayBody content-type handling", () => {
  function bodyContext(
    contentType: string | undefined,
    json: () => Promise<unknown>,
  ): Context {
    return {
      req: {
        header: (name: string) =>
          name.toLowerCase() === "content-type" ? contentType : undefined,
        json,
      },
    } as unknown as Context;
  }

  it("validates {} for an optional body replayed without a JSON content type", async () => {
    for (const contentType of [
      undefined,
      "text/plain",
      "application/x-www-form-urlencoded",
    ]) {
      const parsed = await parseReplayBody(
        bodyContext(contentType, async () => {
          throw new Error("no body");
        }),
        toggleBody,
        () => replayResultUnavailable("test_replay_result_unavailable"),
      );
      expect(parsed).toEqual({});
    }
  });

  it("fails closed with 409 on malformed JSON when the content type declares JSON", async () => {
    await expect(
      parseReplayBody(
        bodyContext("application/json", async () => {
          throw new SyntaxError("Unexpected token");
        }),
        toggleBody,
        () => replayResultUnavailable("test_replay_result_unavailable"),
      ),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      parseReplayBody(
        bodyContext("application/json; charset=utf-8", async () => {
          throw new SyntaxError("Unexpected token");
        }),
        toggleBody,
        () => replayResultUnavailable("test_replay_result_unavailable"),
      ),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("parses a declared JSON body and fails closed when it does not satisfy the schema", async () => {
    const parsed = await parseReplayBody(
      bodyContext("application/json", async () => ({ version: 3 })),
      toggleBody,
      () => replayResultUnavailable("test_replay_result_unavailable"),
    );
    expect(parsed).toEqual({ version: 3 });
    await expect(
      parseReplayBody(
        bodyContext("application/json", async () => ({ version: "three" })),
        toggleBody,
        () => replayResultUnavailable("test_replay_result_unavailable"),
      ),
    ).rejects.toMatchObject({ status: 409 });
  });
});

describe("canonical JSON comparison edge cases", () => {
  it("omits own keys whose value is undefined, like JSON serialisation does", () => {
    expect(sameJson({ a: undefined, b: 1 }, { b: 1 })).toBe(true);
    expect(sameJson({ b: 1 }, { a: undefined, b: 1 })).toBe(true);
    expect(sameJson({ a: null, b: 1 }, { b: 1 })).toBe(false);
    expect(sameJson({ a: undefined, b: 1 }, { b: 2 })).toBe(false);
  });

  it("normalises object keys as well as values into stored UTF-8 form", () => {
    const lone = "\uD800";
    const stored = utf8StoredJsonForm({
      [`${lone}key`]: `${lone}value`,
    }) as Record<string, string>;
    expect(Object.keys(stored)).toEqual(["\uFFFDkey"]);
    expect(stored["\uFFFDkey"]).toBe("\uFFFDvalue");
    // A query whose key carries a lone surrogate still binds against its stored form.
    expect(
      sameJson(utf8StoredJsonForm({ [`${lone}k`]: 1 }), { "\uFFFDk": 1 }),
    ).toBe(true);
    expect(
      sameJson(utf8StoredJsonForm({ plain: 1 }), { "\uFFFDplain": 1 }),
    ).toBe(false);
  });
});

describe("saved view update replay authority re-checks", () => {
  const liveRow = {
    id: "view-1",
    workspaceId: "workspace-1",
    createdBy: "person-1",
    name: "Triage",
    scope: "workspace",
    scopeId: "workspace-1",
    visibility: "team",
    sharedWithTeamId: "team-1",
    queuePairId: null,
    layout: "board",
    query: { entity: "work_item", filter: {} },
  };
  const teamReceipt = {
    id: "view-1",
    workspaceId: "workspace-1",
    createdBy: "person-1",
    name: "Triage",
    scope: "workspace",
    scopeId: "workspace-1",
    visibility: "team",
    sharedWithTeamId: "team-1",
    layout: "board",
    query: { entity: "work_item", filter: {} },
    createdAt: "2027-01-01T00:00:00.000Z",
    updatedAt: "2027-01-02T00:00:00.000Z",
  };

  function updateContext(input: unknown, parked: unknown): Context {
    const response = new Response(JSON.stringify(parked), {
      status: 200,
      headers: {
        "content-type": "application/json",
        "idempotent-replayed": "true",
      },
    });
    return {
      res: response,
      header(name: string, value?: string) {
        if (value === undefined) response.headers.delete(name);
        else response.headers.set(name, value);
      },
      req: {
        header: (name: string) =>
          name.toLowerCase() === "content-type"
            ? "application/json"
            : undefined,
        json: async () => input,
        param: (name: string) => (name === "id" ? "view-1" : undefined),
      },
      get: (key: string) => (key === "userId" ? "user-1" : undefined),
    } as unknown as Context;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(findSavedViewById).mockResolvedValue(
      liveRow as never as Awaited<ReturnType<typeof findSavedViewById>>,
    );
    vi.mocked(teamMemberInWorkspace).mockResolvedValue(true);
  });

  it("requires saved_view:share again even when the live row already shows the team audience", async () => {
    // The post-write row is already team/team-1, so an audience-diff against it
    // cannot reconstruct the widening; the replay must still re-check share authority.
    vi.mocked(assertCanShareView).mockRejectedValueOnce(
      new HTTPException(403, { message: "share_revoked" }),
    );
    const context = updateContext(
      { visibility: "team", sharedWithTeamId: "team-1" },
      teamReceipt,
    );

    await expect(
      revalidateUpdateViewReplay(context, async () => {}),
    ).rejects.toMatchObject({ status: 403 });
    expect(assertCanShareView).toHaveBeenCalledWith(
      "workspace-1",
      "user-1",
      undefined,
    );
    expect(context.res.headers.has("idempotent-replayed")).toBe(false);
  });

  it("denies the replay when the caller is no longer a member of the target team", async () => {
    vi.mocked(teamMemberInWorkspace).mockResolvedValue(false);
    const context = updateContext(
      { visibility: "team", sharedWithTeamId: "team-1" },
      teamReceipt,
    );

    await expect(
      revalidateUpdateViewReplay(context, async () => {}),
    ).rejects.toMatchObject({ status: 403 });
    expect(context.res.headers.has("idempotent-replayed")).toBe(false);
  });

  it("keeps the replay marker when share authority and membership are intact", async () => {
    const context = updateContext(
      { visibility: "team", sharedWithTeamId: "team-1" },
      teamReceipt,
    );

    await revalidateUpdateViewReplay(context, async () => {});
    expect(context.res.headers.get("idempotent-replayed")).toBe("true");
  });

  it("requires workspace:manage_settings again for a workspace-visibility replay", async () => {
    const workspaceRow = {
      ...liveRow,
      visibility: "workspace",
      sharedWithTeamId: null,
    };
    vi.mocked(findSavedViewById).mockResolvedValue(workspaceRow as never);
    vi.mocked(assertCallerHasCapability).mockRejectedValueOnce(
      new HTTPException(403, { message: "settings_revoked" }),
    );
    const context = updateContext(
      { visibility: "workspace" },
      { ...teamReceipt, visibility: "workspace", sharedWithTeamId: null },
    );

    await expect(
      revalidateUpdateViewReplay(context, async () => {}),
    ).rejects.toMatchObject({ status: 403 });
    expect(assertCallerHasCapability).toHaveBeenCalledWith(
      "workspace-1",
      "user-1",
      "workspace:manage_settings",
      expect.anything(),
    );
    expect(assertCanShareView).not.toHaveBeenCalled();
    expect(context.res.headers.has("idempotent-replayed")).toBe(false);
  });

  it("keeps a workspace-visibility replay when manage_settings authority is intact", async () => {
    const workspaceRow = {
      ...liveRow,
      visibility: "workspace",
      sharedWithTeamId: null,
    };
    vi.mocked(findSavedViewById).mockResolvedValue(workspaceRow as never);
    const context = updateContext(
      { visibility: "workspace" },
      { ...teamReceipt, visibility: "workspace", sharedWithTeamId: null },
    );

    await revalidateUpdateViewReplay(context, async () => {});
    expect(assertCallerHasCapability).toHaveBeenCalled();
    expect(context.res.headers.get("idempotent-replayed")).toBe("true");
  });
});
