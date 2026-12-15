import { createFileRoute } from "@tanstack/react-router";
import { useDelayedPending } from "@taskdesk/ui";
import { useTranslation } from "react-i18next";
import { NoAccessPage } from "@/components/common/page-states";
import PageTitle from "@/components/page-title";
import {
  isForbiddenError,
  SettingsAccessChecking,
  SettingsAccessError,
  useSettingsAccess,
} from "@/components/settings/settings-access";
import { ProjectBudget } from "@/components/time-tracking/project-budget";
import { ProjectBillableSetting } from "@/components/time-tracking/time-settings";
import { useProjectBudget } from "@/hooks/queries/time-tracking/use-time-tracking";
import useActiveWorkspace from "@/hooks/queries/workspace/use-active-workspace";

export const Route = createFileRoute(
  "/_layout/_authenticated/dashboard/settings/projects/$projectId/budget",
)({
  component: RouteComponent,
});

/**
 * Project budget: the Kaneo project settings page behind
 * `/agent/projects/{key}/settings/budget` (`TC-15`..`TC-19`).
 */
function RouteComponent() {
  const { t } = useTranslation();
  const { projectId } = Route.useParams();
  const { data: workspace } = useActiveWorkspace();
  // Each section asks only for what its read route allows: the budget needs `budget:read` at this
  // project, the billable default reads `/api/time-settings`, which needs `time_entry:create`.
  const budgetAccess = useSettingsAccess(
    (permission) => permission.canReadBudgets(),
    projectId,
  );
  const timeAccess = useSettingsAccess((permission) => permission.canLogTime());
  const budget = useProjectBudget(
    budgetAccess === "allowed" ? projectId : undefined,
  );
  const failed = budgetAccess === "error" || timeAccess === "error";
  const checking = budgetAccess === "checking" || timeAccess === "checking";
  const placeholderVisible = useDelayedPending(checking);
  if (
    !failed &&
    !checking &&
    budgetAccess === "denied" &&
    timeAccess === "denied"
  )
    return <NoAccessPage />;
  if (!checking && isForbiddenError(budget.error)) return <NoAccessPage />;
  return (
    <div className="w-full max-w-[960px] space-y-6">
      <PageTitle title={t("timeTracking:budget.title")} />
      <h1 className="text-xl/7 font-semibold tracking-tight">
        {t("timeTracking:budget.title")}
      </h1>
      {failed ? (
        <SettingsAccessError />
      ) : checking ||
        (placeholderVisible &&
          (budgetAccess === "allowed" || timeAccess === "allowed")) ? (
        <SettingsAccessChecking visible={placeholderVisible} />
      ) : (
        <div className="space-y-6">
          {timeAccess === "allowed" ? (
            <ProjectBillableSetting projectId={projectId} />
          ) : null}
          {budgetAccess === "allowed" ? (
            <ProjectBudget projectId={projectId} workspaceId={workspace?.id} />
          ) : null}
        </div>
      )}
    </div>
  );
}
