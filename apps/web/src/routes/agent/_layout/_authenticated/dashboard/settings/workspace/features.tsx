import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { lazy, Suspense } from "react";
import { useTranslation } from "react-i18next";
import { NoAccessPage } from "@/components/common/page-states";
import PageTitle from "@/components/page-title";
import { FeatureFlagsPanel } from "@/components/settings/feature-flags-panel";
import {
  isForbiddenError,
  SettingsAccessGate,
  useSettingsAccess,
} from "@/components/settings/settings-access";
import { SettingsAccessPage } from "@/components/settings/settings-access-page";
import { type FeatureLevel, getFeatures } from "@/fetchers/feature-flags";
import useActiveWorkspace from "@/hooks/queries/workspace/use-active-workspace";
import type { HistoryTarget } from "@/query-client/settings-history-key";

const SettingsHistory = lazy(() =>
  import("@/components/settings/settings-history").then((m) => ({
    default: m.SettingsHistory,
  })),
);

export const Route = createFileRoute(
  "/_layout/_authenticated/dashboard/settings/workspace/features",
)({ component: WorkspaceFeatures });

const history = (workspaceId: string): HistoryTarget => ({
  kind: "entity",
  type: "workspace_features",
  id: workspaceId,
  scope: { kind: "workspace", workspaceId },
});

function WorkspaceFeatures() {
  const { t } = useTranslation();
  const { data: workspace } = useActiveWorkspace();
  const access = useSettingsAccess((permission) =>
    permission.canManageWorkspaceSettings(),
  );
  const target: FeatureLevel = {
    level: "workspace",
    workspaceId: workspace?.id ?? "",
  };
  const features = useQuery({
    queryKey: ["feature-flags", target],
    queryFn: () => getFeatures(target),
    enabled: access === "allowed" && Boolean(workspace?.id),
    retry: false,
  });
  if (access !== "allowed")
    return (
      <SettingsAccessPage
        access={access}
        titleKey="settings:workspaceFeatures.title"
        pageTitleKey="settings:workspaceFeatures.pageTitle"
        descriptionKey="settings:workspaceFeatures.subtitle"
      />
    );
  if (isForbiddenError(features.error)) return <NoAccessPage />;
  return (
    <>
      <PageTitle title={t("settings:workspaceFeatures.pageTitle")} />
      <div className="w-full max-w-[960px] space-y-6">
        <div className="space-y-1.5">
          <h1 className="text-xl/7 font-semibold tracking-tight">
            {t("settings:workspaceFeatures.title")}
          </h1>
          <p className="text-sm/5.5 text-muted-foreground">
            {t("settings:workspaceFeatures.subtitle")}
          </p>
        </div>
        {/* `GET /api/workspaces/{id}/features` needs `workspace:manage_settings`. */}
        <SettingsAccessGate access={access}>
          {workspace ? (
            <>
              <Suspense fallback={null}>
                <SettingsHistory target={history(workspace.id)} />
              </Suspense>
              <FeatureFlagsPanel
                target={{ level: "workspace", workspaceId: workspace.id }}
                history={history(workspace.id)}
              />
            </>
          ) : null}
        </SettingsAccessGate>
      </div>
    </>
  );
}
