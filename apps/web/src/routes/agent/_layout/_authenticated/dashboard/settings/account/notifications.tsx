import { createFileRoute } from "@tanstack/react-router";
import { lazy, Suspense } from "react";
import { useTranslation } from "react-i18next";
import { CanonicalMentionPreference } from "@/components/account/canonical-mention-preference";
import { NotificationPreferencesSettings } from "@/components/account/notification-preferences-settings";
import { QuietHoursPreference } from "@/components/account/quiet-hours-preference";
import PageTitle from "@/components/page-title";

const SettingsHistory = lazy(() =>
  import("@/components/settings/settings-history").then((m) => ({
    default: m.SettingsHistory,
  })),
);

export const Route = createFileRoute(
  "/_layout/_authenticated/dashboard/settings/account/notifications",
)({
  component: RouteComponent,
});

function RouteComponent() {
  const { t } = useTranslation();

  return (
    <>
      <PageTitle title={t("settings:notificationsPage.pageTitle")} />
      <div className="w-full max-w-[960px] space-y-6">
        <div className="space-y-1.5">
          <h1 className="text-xl/7 font-semibold tracking-tight">
            {t("settings:notificationsPage.title")}
          </h1>
          <p className="text-sm/5.5 text-muted-foreground">
            {t("settings:notificationsPage.subtitle")}
          </p>
        </div>

        <Suspense fallback={null}>
          <SettingsHistory
            target={{
              kind: "self",
              audience: "staff",
              section: "notifications",
            }}
          />
        </Suspense>
        <CanonicalMentionPreference />
        <QuietHoursPreference />
        <NotificationPreferencesSettings />
      </div>
    </>
  );
}
