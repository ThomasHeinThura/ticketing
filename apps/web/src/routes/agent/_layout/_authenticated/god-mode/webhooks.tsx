import { createFileRoute } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { GOD_MODE_PAGE_CLASS } from "@/components/god-mode/god-mode-surface";
import { IdentityAccessDenied } from "@/components/god-mode/identity-access-denied";
import { WebhookSecurityPosturePanel } from "@/components/god-mode/webhook-security-posture-panel";
import PageTitle from "@/components/page-title";
import { useInstanceAdminSignal } from "@/hooks/use-instance-admin-signal";

export const Route = createFileRoute(
  "/_layout/_authenticated/god-mode/webhooks",
)({ component: GodModeWebhooksRoute });

function GodModeWebhooksRoute() {
  const { t } = useTranslation("godModeWebhooks");
  const isAdmin = useInstanceAdminSignal();

  return (
    <section className={GOD_MODE_PAGE_CLASS}>
      <PageTitle title={t("title")} />
      <div className="space-y-1">
        <h1 className="text-xl/7 font-semibold tracking-tight">{t("title")}</h1>
        <p className="text-sm/5.5 text-muted-foreground">{t("description")}</p>
      </div>
      {isAdmin ? <WebhookSecurityPosturePanel /> : <IdentityAccessDenied />}
    </section>
  );
}
