import { createFileRoute, Outlet } from "@tanstack/react-router";
import { ScrollOwnerProvider } from "@taskdesk/ui";
import { useTranslation } from "react-i18next";
import { IdentityAccessDenied } from "@/components/god-mode/identity-access-denied";
import { InstanceSettingsFrame } from "@/components/settings/instance-settings-frame";
import { SETTINGS_CONTENT_ID } from "@/components/settings/settings-content-id";
import { SettingsShell } from "@/components/settings/settings-shell";
import { useInstanceAdminSignal } from "@/hooks/use-instance-admin-signal";

/**
 * God Mode at the agent host root (L-03, product decision, 30 Oct, option A). The parent `_authenticated`
 * guard sends a signed-out visitor to `/god-mode/sign-in` and still enforces MFA enrolment; a
 * signed-in non-admin sees the access-denied screen. The API (`requireCurrentInstanceAdmin`,
 * `instance:admin`, session only) stays the authority for every request.
 */
export const Route = createFileRoute("/_layout/_authenticated/god-mode")({
  component: InstanceSettingsRoute,
});
function InstanceSettingsRoute() {
  const { t } = useTranslation();
  const isAdmin = useInstanceAdminSignal();
  return (
    <SettingsShell scope="instance" hasSidebar={isAdmin}>
      {isAdmin ? (
        <InstanceSettingsFrame>
          <Outlet />
        </InstanceSettingsFrame>
      ) : (
        <section
          id={SETTINGS_CONTENT_ID}
          // biome-ignore lint/a11y/noNoninteractiveTabindex: a scroll region must be focusable to scroll by keyboard
          tabIndex={0}
          data-scroll-owner="page"
          aria-label={t("navigation:sidebar.godMode")}
          className="mx-auto h-full min-h-0 w-full max-w-[1440px] overflow-y-auto px-1 pb-6 sm:px-2 lg:px-0 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background"
        >
          <ScrollOwnerProvider>
            <IdentityAccessDenied asHeading />
          </ScrollOwnerProvider>
        </section>
      )}
    </SettingsShell>
  );
}
