import { describe, expect, it } from "vitest";
import {
  CUSTOMER_APPROVAL_EVENT_KINDS,
  isCustomerEligibleNotificationEvent,
} from "../../apps/api/src/notification/customer-event-audience";

// [resourceType, eventKind] pairs a customer is told about, and pairs that stay staff-only.
const CUSTOMER_EVENTS: Array<[string, string]> = [
  ["comment", "work_item.commented"],
  ["comment", "work_item.mentioned"],
  ["work_item", "work_item.mentioned"],
  ["work_item", "work_item.transitioned"],
  ["submission", "submission.replied"],
  ["submission", "submission.accepted"],
  ["submission", "submission.declined"],
  ["approval", "approval.requested"],
  ["approval", "approval.decided"],
];
const STAFF_ONLY_EVENTS: Array<[string, string]> = [
  ["work_item", "work_item.assigned"],
  ["work_item", "work_item.unassigned"],
  ["work_item", "work_item.created"],
  ["work_item", "sla.breached"],
  ["comment", "work_item.comment_edited"],
  ["submission", "submission.received"],
];

describe("customer notification matrix", () => {
  it("NO-18: a customer is notified only about customer-visible events on their own requests, and never about staff-only activity", () => {
    for (const [resourceType, eventKind] of CUSTOMER_EVENTS) {
      expect(
        isCustomerEligibleNotificationEvent(resourceType, eventKind, true),
        `${resourceType} ${eventKind} is customer-eligible`,
      ).toBe(true);
      // Internal (not customer-visible) resources never reach a customer, whatever the event.
      expect(
        isCustomerEligibleNotificationEvent(resourceType, eventKind, false),
        `${resourceType} ${eventKind} when internal`,
      ).toBe(false);
    }
    for (const [resourceType, eventKind] of STAFF_ONLY_EVENTS) {
      expect(
        isCustomerEligibleNotificationEvent(resourceType, eventKind, true),
        `${resourceType} ${eventKind} stays staff-only`,
      ).toBe(false);
    }
  });

  it("NO-18: a customer approver is told only the approval kinds the portal inbox shows", () => {
    expect([...CUSTOMER_APPROVAL_EVENT_KINDS].sort()).toEqual([
      "approval.expiring",
      "approval.requested",
      "approval.withdrawn",
    ]);
  });
});
