import { HTTPException } from "hono/http-exception";
import db from "../../database";
import { evaluatePinnedWorkItemSla } from "../../sla-policy/evaluation";
import { getSlaPresentationForVersion } from "../../sla-policy/repository";
import { readStaffSlaFacts } from "../sla-facts.repository";
import { openSlaPauses } from "../sla-response";

export async function getWorkItemSla(key: string, workspaceId: string) {
  const item = await readStaffSlaFacts(db, key, workspaceId);

  if (!item) throw new HTTPException(404, { message: "Work item not found" });

  const pauses = item.pauses;

  const now = new Date();
  const startedAt = item.slaStartedAt ?? item.createdAt;
  const metrics = await evaluatePinnedWorkItemSla({
    policyVersionId: item.slaPolicyVersionId,
    workspaceId: item.workspaceId,
    workItemTypeId: item.typeId,
    priority: item.priority,
    facts: {
      startedAt,
      firstResponseAt: item.firstResponseAt,
      resolvedAt: item.resolvedAt,
      pauses,
    },
    now,
  });

  const presentation = item.slaPolicyVersionId
    ? await getSlaPresentationForVersion(
        item.slaPolicyVersionId,
        item.workspaceId,
      )
    : undefined;

  return {
    key: item.key,
    startedAt,
    evaluatedAt: now,
    metrics,
    calendarName: presentation?.calendarName ?? null,
    atRiskThresholdPct: presentation?.atRiskThresholdPct ?? null,
    pauses: openSlaPauses(pauses),
  };
}
