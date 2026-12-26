import { scanApprovalRemindersUnleased } from "../approval/reminder-scan";
import { logTaskDesk } from "../instance/observability/runtime";
import { autoDeclineStaleClarifications } from "../intake/auto-decline";
import {
  assertJobExecutionOwned,
  JobExecutionReservationLostError,
  withJobLease,
} from "./leader-lock";
import {
  listOverduePrerequisiteCandidates,
  processOverduePrerequisite,
} from "./repository";
import { advanceDueEscalations } from "./sla-escalation";
import { scanWorkItemReminders } from "./work-item-reminders";

/**
 * The composite `reminder-scan` job (background-jobs.md, every 15 minutes, one 5-minute lease).
 * Steps implemented here: approval expiry/reminders, the NO-22 escalation walk (SLA-17) and the
 * IQ-15 clarification auto-decline, the `work_item.due_soon`/`overdue` reminders (#1294) and
 * `prerequisite.overdue`.
 * Each step is fail-soft so one error never skips the rest;
 * any failing step marks the run degraded. Steps listed in the contract but not built yet
 * (`sla_pause` > 30 days, KB review)
 * belong to other requirements. Scheduled transitions run in their own one-minute job.
 */
export type ReminderScanOutcome = {
  degraded: boolean;
  approvals?: Awaited<ReturnType<typeof scanApprovalRemindersUnleased>>;
  escalations?: Awaited<ReturnType<typeof advanceDueEscalations>>;
  clarifications?: Awaited<ReturnType<typeof autoDeclineStaleClarifications>>;
  workItemReminders?: Awaited<ReturnType<typeof scanWorkItemReminders>>;
  prerequisiteReminders?: Awaited<ReturnType<typeof scanOverduePrerequisites>>;
};

export async function scanOverduePrerequisites(now = new Date()) {
  let degraded = false;
  for (const item of await listOverduePrerequisiteCandidates(now)) {
    await assertJobExecutionOwned();
    try {
      await processOverduePrerequisite(item.id, item.projectId, now);
    } catch (error) {
      if (error instanceof JobExecutionReservationLostError) throw error;
      degraded = true;
      console.error("Failed to process prerequisite reminder", {
        prerequisiteId: item.id,
        error,
      });
    }
  }
  return { degraded };
}

export async function runReminderScanSteps(): Promise<ReminderScanOutcome> {
  const outcome: ReminderScanOutcome = { degraded: false };
  const step = async <T>(run: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await run();
    } catch {
      outcome.degraded = true;
      logTaskDesk({
        module: "jobs",
        message: "jobs.failure",
        level: "error",
        result: "degraded",
      });
      return undefined;
    }
  };
  outcome.approvals = await step(scanApprovalRemindersUnleased);
  outcome.escalations = await step(advanceDueEscalations);
  outcome.clarifications = await step(autoDeclineStaleClarifications);
  outcome.workItemReminders = await step(scanWorkItemReminders);
  outcome.prerequisiteReminders = await step(scanOverduePrerequisites);
  if (
    outcome.escalations?.degraded ||
    outcome.clarifications?.degraded ||
    outcome.workItemReminders?.degraded ||
    outcome.prerequisiteReminders?.degraded
  )
    outcome.degraded = true;
  return outcome;
}

export async function runReminderScan(): Promise<ReminderScanOutcome> {
  return withJobLease(
    "reminder-scan",
    runReminderScanSteps,
    () => ({ degraded: false }),
    5 * 60_000,
  );
}
