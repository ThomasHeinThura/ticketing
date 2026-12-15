import { createFileRoute } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { GOD_MODE_PAGE_CLASS } from "@/components/god-mode/god-mode-surface";
import { IdentityAccessDenied } from "@/components/god-mode/identity-access-denied";
import { InstanceLogoCard } from "@/components/god-mode/instance-logo-card";
import { InstanceSettingsForm } from "@/components/god-mode/instance-settings-form";
import PageTitle from "@/components/page-title";
import { useInstanceAdminSignal } from "@/hooks/use-instance-admin-signal";

export const Route = createFileRoute(
  "/_layout/_authenticated/god-mode/general",
)({ component: GodModeGeneralRoute });

function GodModeGeneralRoute() {
  const { t } = useTranslation("godModeSettings");
  const isAdmin = useInstanceAdminSignal();
  return (
    <section className={GOD_MODE_PAGE_CLASS}>
      <PageTitle title={t("title")} />
      <h1 className="text-xl/7 font-semibold tracking-tight">{t("title")}</h1>
      {isAdmin ? (
        <div className="space-y-6">
          <InstanceLogoCard />
          <InstanceSettingsForm />
        </div>
      ) : (
        <IdentityAccessDenied />
      )}
    </section>
  );
}
