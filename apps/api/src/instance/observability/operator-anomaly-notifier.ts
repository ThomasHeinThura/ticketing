import type { OperatorAnomalyRule } from "../../observability/metrics.js";
import {
  type OperatorIncidentFacts,
  openOperatorIncident,
  renewOperatorIncident,
  resolveOperatorIncident,
} from "./operator-anomaly-notifier.repository";
import type { OperatorAnomalyEventInput } from "./operator-monitor";

const pending = new Map<OperatorAnomalyRule, Promise<void>>();
/** The incident generation this replica's open incident is bound to, claimed here or observed. */
const incidentIds = new Map<OperatorAnomalyRule, string>();
/** What an incident opened with, kept until its notification is stored or it resolves. */
const openingFacts = new Map<OperatorAnomalyRule, OperatorIncidentFacts>();

function enqueue(
  rule: OperatorAnomalyRule,
  action: () => Promise<void>,
): Promise<void> {
  const previous = pending.get(rule) ?? Promise.resolve();
  const next = previous.then(async () => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        await action();
        return;
      } catch {
        if (attempt === 1)
          console.error(
            JSON.stringify({
              job: "operator_anomaly_notification",
              outcome: "failed",
            }),
          );
      }
    }
  });
  pending.set(rule, next);
  void next.finally(() => {
    if (pending.get(rule) === next) pending.delete(rule);
  });
  return next;
}

async function open(rule: OperatorAnomalyRule, facts: OperatorIncidentFacts) {
  const id = await openOperatorIncident(rule, facts);
  if (!id) return;
  incidentIds.set(rule, id);
  openingFacts.delete(rule);
}

export function notifyOperatorAnomaly(
  input: OperatorAnomalyEventInput,
): Promise<void> {
  if (input.event !== "opened") return Promise.resolve();
  const facts = {
    count: input.count,
    oldestAgeSeconds: input.oldestAgeSeconds,
    occurredAt: new Date(),
  };
  return enqueue(input.rule, () => {
    incidentIds.delete(input.rule);
    openingFacts.set(input.rule, facts);
    return open(input.rule, facts);
  });
}

/**
 * Runs on every sample while the incident is open. An opening that was never stored (the database
 * was down) or a generation another replica cleared is claimed only on a sample that is unhealthy.
 */
export function renewOperatorAnomaly(
  rule: OperatorAnomalyRule,
  sample: OperatorIncidentFacts & { availability: string },
): Promise<void> {
  // One queued transition per rule is enough: a slow database must not build a backlog of ticks.
  if (pending.has(rule)) return Promise.resolve();
  return enqueue(rule, async () => {
    const id = incidentIds.get(rule);
    if (id && (await renewOperatorIncident(rule, id))) return;
    if (sample.availability !== "unhealthy") return;
    await open(rule, openingFacts.get(rule) ?? sample);
  });
}

export function clearOperatorAnomaly(rule: OperatorAnomalyRule): Promise<void> {
  return enqueue(rule, async () => {
    openingFacts.delete(rule);
    const id = incidentIds.get(rule);
    if (id) await resolveOperatorIncident(rule, id);
    incidentIds.delete(rule);
  });
}
