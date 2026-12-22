import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  can: vi.fn(),
  reaches: vi.fn(),
  resolveIdentity: vi.fn(),
  resolveNotificationPreference: vi.fn(),
  findCurrentNotificationResource: vi.fn(),
  findNotificationPerson: vi.fn(),
  findInstanceTimezone: vi.fn(),
  trackingFeatureEnabled: vi.fn(),
}));

vi.mock("@taskdesk/permissions", async (importOriginal) => {
  const permissions =
    await importOriginal<typeof import("@taskdesk/permissions")>();
  return { ...permissions, can: mocks.can, reaches: mocks.reaches };
});
vi.mock("../../../apps/api/src/utils/project-ancestry", () => ({
  projectAncestryFor: async () => [],
  projectOwnerTeamFor: async () => null,
}));
vi.mock("../../../apps/api/src/permissions/resolve-identity", () => ({
  resolveIdentity: mocks.resolveIdentity,
}));
vi.mock("../../../apps/api/src/notification/preferences", () => ({
  resolveNotificationPreference: mocks.resolveNotificationPreference,
}));
vi.mock("../../../apps/api/src/notification/repository", () => ({
  findCurrentNotificationResource: mocks.findCurrentNotificationResource,
  findNotificationPerson: mocks.findNotificationPerson,
  findInstanceTimezone: mocks.findInstanceTimezone,
  findApprovalNotificationContext: vi.fn(),
  isApprovalApproverStillValid: vi.fn(),
  listApprovalWatcherPersonIds: vi.fn(),
}));
vi.mock("../../../apps/api/src/time-tracking/feature", () => ({
  COST_TRACKING_FEATURE_KEY: "feature.cost_tracking",
  trackingFeatureEnabled: mocks.trackingFeatureEnabled,
}));

import type { ClaimedNotificationDelivery } from "../../../apps/api/src/database/repositories/notification-delivery.repository";
import type { DbTransaction } from "../../../apps/api/src/events/outbox";
import { evaluateCurrentNotificationReachAndPreference } from "../../../apps/api/src/notification/current-eligibility";

const tx = {} as DbTransaction;
const delivery = {
  id: "delivery-1",
  eventId: "event-1",
  recipientPersonId: "person-1",
  channel: "notify.email",
  workspaceId: "workspace-1",
  organisationId: "organisation-1",
  dedupeKey: "dedupe-1",
  attempts: 0,
  eventKind: "budget.threshold_reached",
  payload: {
    id: "event-1",
    kind: "budget.threshold_reached",
    scope: {
      workspaceId: "workspace-1",
      organisationId: "organisation-1",
      projectId: "project-1",
    },
    payload: { budgetId: "budget-1", threshold: 90 },
  },
  title: "Budget at 90%",
  body: "A budget has reached 90%.",
  resourceType: "project",
  resourceId: "project-1",
} satisfies ClaimedNotificationDelivery;
const resource = {
  workspaceId: "workspace-1",
  projectId: "project-1",
  organisationId: "organisation-1",
  visibleToPersonIds: null,
  customerVisible: false,
  staffUrl: "/dashboard/settings/projects/project-1/budget",
  portalUrl: null,
  ownerPersonId: "person-1",
};

describe("budget threshold current eligibility", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.findNotificationPerson.mockResolvedValue({
      userId: "user-1",
      side: "staff",
      active: true,
      quietHoursStart: null,
      quietHoursEnd: null,
      quietHoursTimezone: null,
    });
    mocks.resolveIdentity.mockResolvedValue({
      personId: "person-1",
      side: "staff",
    });
    mocks.findCurrentNotificationResource.mockResolvedValue(resource);
    mocks.reaches.mockReturnValue(true);
    mocks.can.mockReturnValue(true);
    mocks.trackingFeatureEnabled.mockResolvedValue(true);
    mocks.resolveNotificationPreference.mockResolvedValue({ enabled: true });
    mocks.findInstanceTimezone.mockResolvedValue("UTC");
  });

  it("binds the send-time resource lookup to the envelope's exact budget id", async () => {
    await expect(
      evaluateCurrentNotificationReachAndPreference(tx, delivery),
    ).resolves.toMatchObject({ kind: "eligible" });
    expect(mocks.findCurrentNotificationResource).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        resourceType: "project",
        resourceId: "project-1",
        workspaceId: "workspace-1",
        budgetId: "budget-1",
      }),
    );
    expect(mocks.trackingFeatureEnabled).toHaveBeenCalledWith(
      "feature.cost_tracking",
      "workspace-1",
      "project-1",
      tx,
    );
    expect(mocks.can).toHaveBeenCalledWith(
      expect.anything(),
      "budget:read",
      "project",
      expect.objectContaining({ projectId: "project-1" }),
    );
    expect(mocks.can).toHaveBeenCalledWith(
      expect.anything(),
      "time_entry:manage_rates",
      "workspace",
      expect.objectContaining({ workspaceId: "workspace-1" }),
    );
  });

  it("fails closed before manager and capability checks when the budget resource does not resolve", async () => {
    mocks.findCurrentNotificationResource.mockResolvedValue(null);
    await expect(
      evaluateCurrentNotificationReachAndPreference(tx, delivery),
    ).resolves.toEqual({ kind: "suppress", reason: "resource_unavailable" });
    expect(mocks.trackingFeatureEnabled).not.toHaveBeenCalled();
    expect(mocks.can).not.toHaveBeenCalled();
    expect(mocks.reaches).not.toHaveBeenCalled();
  });
});
