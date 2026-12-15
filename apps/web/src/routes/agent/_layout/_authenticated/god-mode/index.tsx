import { createFileRoute } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { GOD_MODE_PAGE_CLASS } from "@/components/god-mode/god-mode-surface";
import { IdentityAccessDenied } from "@/components/god-mode/identity-access-denied";
import { InstanceHealthPanel } from "@/components/god-mode/instance-health-panel";
import PageTitle from "@/components/page-title";
import { useInstanceAdminSignal } from "@/hooks/use-instance-admin-signal";

export const Route = createFileRoute("/_layout/_authenticated/god-mode/")({
  component: GodModeHomeRoute,
});

function GodModeHomeRoute() {
  const { t } = useTranslation("godModeHealth");
  const isAdmin = useInstanceAdminSignal();
  return (
    <section className={GOD_MODE_PAGE_CLASS}>
      <PageTitle title={t("title")} />
      <h1 className="text-xl/7 font-semibold tracking-tight">{t("title")}</h1>
      {isAdmin ? <InstanceHealthPanel /> : <IdentityAccessDenied />}
    </section>
  );
}
