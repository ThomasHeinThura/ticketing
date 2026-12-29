import { beforeEach, describe, expect, it, vi } from "vitest";
import { workItemDatePairValidationMessage } from "../../../apps/api/src/work-item/schema";

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(),
  appendAuditLog: vi.fn(),
  diffWorkItemFieldChanges: vi.fn(),
  recordWorkItemActivity: vi.fn(),
  recordWorkItemEvent: vi.fn(),
  clearWorkItemReminders: vi.fn(),
  publishEvent: vi.fn(),
  publishWorkItemHint: vi.fn(),
}));

vi.mock("../../../apps/api/src/database", () => ({
  default: { transaction: mocks.transaction },
}));
vi.mock("../../../apps/api/src/audit/audit-writer", () => ({
  appendAuditLog: mocks.appendAuditLog,
}));
vi.mock("../../../apps/api/src/events", () => ({
  publishEvent: mocks.publishEvent,
}));
vi.mock("../../../apps/api/src/label/repository", () => ({
  lockWorkspaceLabelNames: vi.fn(),
}));
vi.mock("../../../apps/api/src/scheduler/repository", () => ({
  clearWorkItemReminders: mocks.clearWorkItemReminders,
}));
vi.mock("../../../apps/api/src/work-item/activity", () => ({
  diffWorkItemFieldChanges: mocks.diffWorkItemFieldChanges,
  recordWorkItemActivity: mocks.recordWorkItemActivity,
  resolveVisibility: vi.fn(() => "internal"),
}));
vi.mock("../../../apps/api/src/work-item/assert-work-item-live", () => ({
  assertProjectStillLive: vi.fn(),
  assertWorkItemStillLive: vi.fn((item: unknown) => {
    if (!item) throw new Error("missing locked work item");
  }),
  projectNotDeletedClause: undefined,
}));
vi.mock("../../../apps/api/src/work-item/repository", () => ({
  findWorkItemProjectIdByKey: vi.fn(async () => "project-1"),
}));
vi.mock("../../../apps/api/src/work-item/customer-visibility", () => ({
  assertCustomerShareable: vi.fn(),
}));
vi.mock("../../../apps/api/src/work-item/labels-repository", () => ({
  listAssignedLabelIds: vi.fn(),
  replaceWorkItemLabels: vi.fn(),
}));
vi.mock("../../../apps/api/src/work-item/native-event", () => ({
  publishWorkItemHint: mocks.publishWorkItemHint,
  recordWorkItemEvent: mocks.recordWorkItemEvent,
}));
vi.mock("../../../apps/api/src/work-item/parent-write-deadlock-retry", () => ({
  runWithParentWriteDeadlockRetry: vi.fn((callback: () => Promise<unknown>) =>
    callback(),
  ),
}));
vi.mock(
  "../../../apps/api/src/work-item/controllers/archive-work-item",
  () => ({
    archiveWorkItem: vi.fn(),
  }),
);
vi.mock("../../../apps/api/src/work-item/controllers/assign-work-item", () => ({
  assignWorkItem: vi.fn(),
  WorkItemAssigneeConflictError: class extends Error {},
}));
vi.mock(
  "../../../apps/api/src/work-item/controllers/transition-work-item",
  () => ({
    NoMatchingTransitionError: class extends Error {},
    SlaPauseConflictError: class extends Error {},
    TransitionBlockedError: class extends Error {},
    TransitionConflictError: class extends Error {},
    transitionWorkItem: vi.fn(),
  }),
);

import { bulkWorkItems } from "../../../apps/api/src/work-item/controllers/bulk-work-items";

const workspaceId = "workspace-1";
const actorId = "person-1";

type LockedRow = {
  id: string;
  key: string;
  workspaceId: string;
  projectId: string;
  startDate: Date | null;
  dueDate: Date | null;
  priority: null;
  customerVisibility: "private";
  deletedAt: null;
  archivedAt: null;
  version: number;
};

function lockedRow(
  key: string,
  startDate: Date | null,
  dueDate: Date | null = null,
): LockedRow {
  return {
    id: `id-${key}`,
    key,
    workspaceId,
    projectId: "project-1",
    startDate,
    dueDate,
    priority: null,
    customerVisibility: "private",
    deletedAt: null,
    archivedAt: null,
    version: 1,
  };
}

let lockedRows: LockedRow[];
let updateValues: Array<Record<string, unknown>>;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.transaction.mockReset();
  lockedRows = [];
  updateValues = [];
  mocks.diffWorkItemFieldChanges.mockReturnValue([]);
  mocks.recordWorkItemEvent.mockResolvedValue(undefined);
  mocks.appendAuditLog.mockResolvedValue(undefined);
  mocks.clearWorkItemReminders.mockResolvedValue(undefined);
  mocks.transaction.mockImplementation(
    async (callback: (tx: unknown) => Promise<unknown>) => {
      let currentLocked: LockedRow | undefined;
      const tx = {
        select: vi.fn(() => ({
          from: vi.fn(() => ({
            where: vi.fn(() => ({
              for: vi.fn(async () => {
                currentLocked = lockedRows.shift();
                return currentLocked ? [currentLocked] : [];
              }),
            })),
          })),
        })),
        update: vi.fn(() => ({
          set: vi.fn((values: Record<string, unknown>) => ({
            where: vi.fn(() => ({
              returning: vi.fn(async () => {
                updateValues.push(values);
                if (!currentLocked) return [];
                return [
                  {
                    ...currentLocked,
                    ...values,
                    updatedAt: new Date(),
                  },
                ];
              }),
            })),
          })),
        })),
      };
      return callback(tx);
    },
  );
});

describe("bulk set_due_date date-pair validation", () => {
  it("refuses only a reversed date pair while accepting equality and a null start date", async () => {
    const dueDate = new Date("2026-03-01T00:00:00.000Z");
    lockedRows = [
      lockedRow("REV-1", new Date("2026-03-02T00:00:00.000Z")),
      lockedRow("EQ-1", new Date("2026-03-01T00:00:00.000Z")),
      lockedRow("NOSTART-1", null),
    ];

    const result = await bulkWorkItems(
      workspaceId,
      actorId,
      "person",
      ["REV-1", "EQ-1", "NOSTART-1"],
      { operation: "set_due_date", dueDate },
      async () => "ok",
    );

    expect(result).toEqual({
      succeeded: ["EQ-1", "NOSTART-1"],
      failed: [
        {
          id: "REV-1",
          reason: workItemDatePairValidationMessage("dueDate"),
        },
      ],
    });
    expect(updateValues).toHaveLength(2);
    expect(updateValues.every((values) => values.dueDate === dueDate)).toBe(
      true,
    );
  });

  it("accepts an explicit null due date as a clear even when start date is set", async () => {
    lockedRows = [
      lockedRow(
        "CLEAR-1",
        new Date("2026-03-02T00:00:00.000Z"),
        new Date("2026-03-01T00:00:00.000Z"),
      ),
    ];

    const result = await bulkWorkItems(
      workspaceId,
      actorId,
      "person",
      ["CLEAR-1"],
      { operation: "set_due_date", dueDate: null },
      async () => "ok",
    );

    expect(result).toEqual({ succeeded: ["CLEAR-1"], failed: [] });
    expect(updateValues).toHaveLength(1);
    expect(updateValues[0]?.dueDate).toBeNull();
  });
});
