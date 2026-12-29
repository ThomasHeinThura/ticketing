import {
  createFileRoute,
  Link,
  Outlet,
  useLocation,
  useNavigate,
} from "@tanstack/react-router";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Card,
  CardContent,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  PageContainer,
  PageHeader,
  Skeleton,
  useDelayedPending,
} from "@taskdesk/ui";
import { ChevronLeft, ChevronRight, Play, Plus, RefreshCw } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { NoAccessPage } from "@/components/common/page-states";
import PageTitle from "@/components/page-title";
import { isForbiddenError } from "@/components/settings/settings-access";
import { WorkspaceFeatureGate } from "@/components/settings/workspace-feature-gate";
import { ApplySlaOpenDialog } from "@/components/sla-policy/apply-sla-open-dialog";
import { SlaPolicySummaryCard } from "@/components/sla-policy/sla-policy-summary-card";
import { useSlaPolicies } from "@/hooks/queries/sla-policy/use-sla-policies";
import useActiveWorkspace from "@/hooks/queries/workspace/use-active-workspace";
import { useWorkspacePermission } from "@/hooks/use-workspace-permission";
import { parseSlaPolicyListSearch, routes } from "@/lib/routes";

export const Route = createFileRoute(
  "/_layout/_authenticated/dashboard/settings/workspace/sla-policies",
)({
  validateSearch: parseSlaPolicyListSearch,
  component: SlaPoliciesRoute,
});

/** P4R2-M1: the list and its detail routes exist only while `feature.sla` is on. */
function SlaPoliciesRoute() {
  const { t } = useTranslation("slaPolicies");
  return (
    <WorkspaceFeatureGate
      feature="feature.sla"
      off="sla"
      title={t("list.title")}
      description={t("list.description")}
    >
      <SlaPoliciesRouteContent />
    </WorkspaceFeatureGate>
  );
}

function SlaPoliciesRouteContent() {
  const { t } = useTranslation("slaPolicies");
  const location = useLocation();
  const navigate = useNavigate({ from: Route.fullPath });
  const { cursor } = Route.useSearch();
  const { data: workspace, isLoading: isWorkspaceLoading } =
    useActiveWorkspace();
  const {
    data: policies,
    isLoading,
    isError,
    error,
    refetch,
  } = useSlaPolicies(workspace?.id ?? "", cursor);
  const { canManageSlaPolicies, isCheckingPermissions } =
    useWorkspacePermission(workspace?.id);
  const canManage = canManageSlaPolicies();
  const [applying, setApplying] = useState(false);

  const onChildRoute = location.pathname.startsWith(
    `${routes.slaPolicies.path}/`,
  );
  const loading = isWorkspaceLoading || isLoading;
  const placeholderVisible = useDelayedPending(!onChildRoute && loading, {
    releaseNow: !loading && !isError && policies?.data.length === 0,
  });
  if (onChildRoute) {
    return <Outlet />;
  }

  if (isForbiddenError(error)) return <NoAccessPage />;
  const resetToFirstPage = () =>
    void navigate({
      to: routes.slaPolicies.path,
      search: { cursor: undefined },
    });

  return (
    <>
      <PageTitle title={t("list.title")} />
      <PageContainer>
        <PageHeader
          title={t("list.title")}
          description={t("list.description")}
          actions={
            canManage && !isCheckingPermissions ? (
              <div className="flex flex-wrap gap-2">
                {policies?.data.length ? (
                  <Button variant="outline" onClick={() => setApplying(true)}>
                    <Play aria-hidden="true" />
                    {t("apply.action")}
                  </Button>
                ) : null}
                <Button
                  render={
                    <Link
                      to={routes.slaPolicyEditor.path}
                      params={{ id: "new" }}
                    />
                  }
                  disabled={!workspace}
                >
                  <Plus aria-hidden="true" />
                  {t("list.new")}
                </Button>
              </div>
            ) : undefined
          }
        />

        {!canManage && !isCheckingPermissions ? (
          <Alert variant="info">
            <AlertTitle>{t("list.readOnlyTitle")}</AlertTitle>
            <AlertDescription>{t("list.readOnlyDescription")}</AlertDescription>
          </Alert>
        ) : null}

        {!isError && (loading || placeholderVisible) ? (
          <div
            className="space-y-3"
            role="status"
            style={{ visibility: placeholderVisible ? "visible" : "hidden" }}
            aria-label={t("list.loading")}
          >
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-16 w-full" />
          </div>
        ) : isError ? (
          <Alert variant="error">
            <AlertTitle>{t("list.loadErrorTitle")}</AlertTitle>
            <AlertDescription>
              {t("list.loadErrorDescription")}
              <Button className="w-fit" onClick={() => void refetch()}>
                <RefreshCw aria-hidden="true" />
                {t("list.retry")}
              </Button>
              {cursor ? (
                <Button
                  className="w-fit"
                  variant="outline"
                  onClick={resetToFirstPage}
                >
                  {t("common:actions.reset")}
                </Button>
              ) : null}
            </AlertDescription>
          </Alert>
        ) : policies?.data.length ? (
          <section className="grid gap-3" aria-label={t("list.label")}>
            {policies.data.map((policy) => (
              <SlaPolicySummaryCard key={policy.id} policy={policy} />
            ))}
          </section>
        ) : (
          <Card>
            <CardContent className="p-0">
              <Empty>
                <EmptyHeader>
                  <EmptyTitle>{t("list.emptyTitle")}</EmptyTitle>
                  <EmptyDescription>
                    {t("list.emptyDescription")}
                  </EmptyDescription>
                </EmptyHeader>
                {canManage && !isCheckingPermissions ? (
                  <Button
                    render={
                      <Link
                        to={routes.slaPolicyEditor.path}
                        params={{ id: "new" }}
                      />
                    }
                  >
                    <Plus aria-hidden="true" />
                    {t("list.new")}
                  </Button>
                ) : null}
              </Empty>
            </CardContent>
          </Card>
        )}
        {!loading && !placeholderVisible && !isError && policies ? (
          <nav
            aria-label={t("common:pagination.label")}
            className="flex items-center justify-between"
          >
            <Button
              variant="outline"
              disabled={!policies.page.previousCursor}
              onClick={() =>
                void navigate({
                  to: routes.slaPolicies.path,
                  search: { cursor: policies.page.previousCursor ?? undefined },
                })
              }
            >
              <ChevronLeft aria-hidden="true" />
              {t("list.previous")}
            </Button>
            <Button
              variant="outline"
              disabled={!policies.page.hasMore || !policies.page.nextCursor}
              onClick={() =>
                void navigate({
                  to: routes.slaPolicies.path,
                  search: { cursor: policies.page.nextCursor ?? undefined },
                })
              }
            >
              {t("list.next")}
              <ChevronRight aria-hidden="true" />
            </Button>
          </nav>
        ) : null}
      </PageContainer>
      {applying && canManage && workspace ? (
        <ApplySlaOpenDialog
          workspaceId={workspace.id}
          onClose={() => setApplying(false)}
        />
      ) : null}
    </>
  );
}
