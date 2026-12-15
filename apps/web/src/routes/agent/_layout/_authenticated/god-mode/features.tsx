import { createFileRoute } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { GOD_MODE_PAGE_CLASS } from "@/components/god-mode/god-mode-surface";
import { IdentityAccessDenied } from "@/components/god-mode/identity-access-denied";
import PageTitle from "@/components/page-title";
import { FeatureFlagsPanel } from "@/components/settings/feature-flags-panel";
import { useInstanceAdminSignal } from "@/hooks/use-instance-admin-signal";

export const Route = createFileRoute(
  "/_layout/_authenticated/god-mode/features",
)({ component: GodModeFeaturesRoute });

function GodModeFeaturesRoute() {
  const { t } = useTranslation("featureFlags");
  const isAdmin = useInstanceAdminSignal();
  return (
    <section className={GOD_MODE_PAGE_CLASS}>
      <PageTitle title={t("page.godModeTitle")} />
      <h1 className="text-xl/7 font-semibold tracking-tight">
        {t("page.godModeTitle")}
      </h1>
      {isAdmin ? (
        <FeatureFlagsPanel target={{ level: "instance" }} />
      ) : (
        <IdentityAccessDenied />
      )}
    </section>
  );
}
