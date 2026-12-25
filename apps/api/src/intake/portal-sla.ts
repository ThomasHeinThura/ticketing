import db from "../database";
import { projectFeatureEnabled } from "../feature-flag/enforce";
import { evaluatePinnedWorkItemSla } from "../sla-policy/evaluation";
import { readPortalSlaFacts } from "../work-item/sla-facts.repository";

/**
 * SLA-21: the customer-safe SLA projection on a requester's own work item. Exactly three
 * fields, a coarse state, the due instant and which target they describe: `first_response`
 * while no staff response has happened yet, `resolution` afterwards (so the customer is never
 * told a response is due when the instant shown is the resolution target). Policy identity,
 * thresholds, minutes, percentages, the calendar, pause intervals and pause reasons are
 * never part of it: pauses still shape the evaluated state and due instant, but nothing
 * about them is exposed.
 */
export type PortalSla = {
  state: "on_track" | "at_risk" | "breached" | "met" | "missed";
  dueAt: string | null;
  metric: "first_response" | "resolution";
};

const STATE_LABEL = {
  ok: "on_track",
  at_risk: "at_risk",
  breached: "breached",
  met: "met",
  missed: "missed",
} as const satisfies Record<string, PortalSla["state"]>;

/**
 * The caller has already proven the work item is the requester's own (the portal detail
 * query filters on `requester_id`). Returns `null` when no SLA applies or the policy
 * cannot be evaluated, so a configuration problem never fails the customer's page.
 */
export async function loadPortalSla(
  workItemId: string,
  requesterId: string,
  now: Date = new Date(),
): Promise<PortalSla | null> {
  const item = await readPortalSlaFacts(db, workItemId, requesterId);
  if (!item?.slaPolicyVersionId) return null;
  // P4R1-M2 / P4R2-M2: the customer sees no SLA while `feature.sla` is off for the project.
  if (!(await projectFeatureEnabled("feature.sla", item.projectId)))
    return null;
  try {
    const metrics = await evaluatePinnedWorkItemSla({
      policyVersionId: item.slaPolicyVersionId,
      workspaceId: item.workspaceId,
      workItemTypeId: item.typeId,
      priority: item.priority,
      facts: {
        startedAt: item.slaStartedAt ?? item.createdAt,
        firstResponseAt: item.firstResponseAt,
        resolvedAt: item.resolvedAt,
        pauses: item.pauses,
      },
      now,
    });
    const resolution = metrics.find((metric) => metric.metric === "resolution");
    const firstResponse = metrics.find(
      (metric) => metric.metric === "first_response",
    );
    const awaitingResponse =
      !item.firstResponseAt &&
      !item.resolvedAt &&
      firstResponse !== undefined &&
      firstResponse.state !== "none";
    const chosen = awaitingResponse ? firstResponse : resolution;
    if (!chosen || chosen.state === "none") return null;
    return {
      state: STATE_LABEL[chosen.state],
      dueAt: chosen.dueAt ? chosen.dueAt.toISOString() : null,
      metric: awaitingResponse ? "first_response" : "resolution",
    };
  } catch {
    return null;
  }
}
