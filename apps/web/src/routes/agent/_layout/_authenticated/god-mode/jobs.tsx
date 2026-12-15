import { createFileRoute } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { GOD_MODE_PAGE_CLASS } from "@/components/god-mode/god-mode-surface";
import { IdentityAccessDenied } from "@/components/god-mode/identity-access-denied";
import { InstanceJobsPanel } from "@/components/god-mode/instance-jobs-panel";
import PageTitle from "@/components/page-title";
import { useInstanceAdminSignal } from "@/hooks/use-instance-admin-signal";

export const Route = createFileRoute("/_layout/_authenticated/god-mode/jobs")({
  component: GodModeJobsRoute,
});

function GodModeJobsRoute() {
  const { t } = useTranslation();
  const isAdmin = useInstanceAdminSignal();
  const title = t("godModeJobs:title", { defaultValue: "Background jobs" });
  return (
    <>
      <PageTitle title={title} />
      <div className={GOD_MODE_PAGE_CLASS}>
        <header className="flex flex-col gap-1">
          <h1 className="text-xl/7 font-semibold tracking-tight">{title}</h1>
          <p className="text-sm/5.5 text-muted-foreground">
            {t("godModeJobs:description", {
              defaultValue:
                "Review registered jobs, schedules, and recent run status.",
            })}
          </p>
        </header>
        {isAdmin ? <InstanceJobsPanel /> : <IdentityAccessDenied />}
      </div>
    </>
  );
}
