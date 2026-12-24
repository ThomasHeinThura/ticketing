import { createFileRoute } from "@tanstack/react-router";
import { lazy, Suspense } from "react";
import { useTranslation } from "react-i18next";
import { CanonicalMentionPreference } from "@/components/account/canonical-mention-preference";
import { QuietHoursPreference } from "@/components/account/quiet-hours-preference";
import PageTitle from "@/components/page-title";

const NotificationPreferencesSettings = lazy(() =>
  import("@/components/account/notification-preferences-settings").then(
    (m) => ({
      default: m.NotificationPreferencesSettings,
    }),
  ),
);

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
        <section id="what-notifies-you" className="space-y-4">
          <h2 className="text-lg font-semibold">
            {t("settings:notificationsPage.sectionWhatNotifies")}
          </h2>
          <CanonicalMentionPreference />
          <QuietHoursPreference />
          <Suspense fallback={null}>
            <NotificationPreferencesSettings />
          </Suspense>
        </section>
      </div>
    </>
  );
}
