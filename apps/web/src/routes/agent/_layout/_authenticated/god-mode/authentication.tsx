import {
  createFileRoute,
  Link,
  Outlet,
  useLocation,
} from "@tanstack/react-router";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  Skeleton,
  useDelayedPending,
} from "@taskdesk/ui";
import { Building2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  GOD_MODE_PAGE_CLASS,
  GodModeRow,
  GodModeSection,
} from "@/components/god-mode/god-mode-surface";
import { IdentityAccessDenied } from "@/components/god-mode/identity-access-denied";
import { LocalSignInMethodsCard } from "@/components/god-mode/local-sign-in-methods-card";
import PageTitle from "@/components/page-title";
import { identityAdminFailureKind } from "@/fetchers/god-mode/identity-admin-error";
import { useIdentityConnections } from "@/hooks/queries/god-mode/use-identity-connections";
import { useInstanceAdminSignal } from "@/hooks/use-instance-admin-signal";
import { routes } from "@/lib/routes";

export const Route = createFileRoute(
  "/_layout/_authenticated/god-mode/authentication",
)({ component: IdentityConnectionsRoute });

function IdentityConnectionsRoute() {
  const { t } = useTranslation("identityConnections");
  const location = useLocation();
  const isAdmin = useInstanceAdminSignal();
  const connections = useIdentityConnections(isAdmin);
  const placeholderVisible = useDelayedPending(
    isAdmin && connections.isPending,
    { releaseNow: connections.isSuccess && connections.data.length === 0 },
  );

  if (location.pathname.startsWith(`${routes.identityConnections.path}/`))
    return <Outlet />;

  if (!isAdmin)
    return (
      <>
        <PageTitle title={t("list.title")} />
        <div className={GOD_MODE_PAGE_CLASS}>
          <h1 className="text-xl/7 font-semibold tracking-tight">
            {t("list.title")}
          </h1>
          <IdentityAccessDenied />
        </div>
      </>
    );

  const kind = connections.isError
    ? identityAdminFailureKind(connections.error)
    : null;

  return (
    <>
      <PageTitle title={t("list.title")} />
      <div className={GOD_MODE_PAGE_CLASS}>
        <header className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-1">
            <h1 className="text-xl/7 font-semibold tracking-tight">
              {t("list.title")}
            </h1>
            <p className="max-w-3xl text-sm/5.5 text-muted-foreground">
              {t("list.description")}
            </p>
          </div>
          {connections.isSuccess ? (
            <Button
              render={
                <Link
                  params={{ id: "new" }}
                  to="/god-mode/authentication/$id"
                />
              }
            >
              {t("list.add")}
            </Button>
          ) : null}
        </header>

        {!connections.isError &&
        (connections.isPending || placeholderVisible) ? (
          <div
            aria-label={t("list.loading")}
            style={{ visibility: placeholderVisible ? "visible" : "hidden" }}
            className="space-y-3"
            role="status"
          >
            <Skeleton className="h-20 w-full" />
            <Skeleton className="h-20 w-full" />
          </div>
        ) : null}

        {connections.isError ? (
          <Alert variant="error">
            <AlertTitle>
              {kind === "denied"
                ? t("list.deniedTitle")
                : t("list.unavailable")}
            </AlertTitle>
            <AlertDescription>
              <p>
                {kind === "denied"
                  ? t("errors.denied")
                  : kind === "unavailable"
                    ? t("list.storedInvalid")
                    : t("list.loadFailed")}
              </p>
              {kind !== "denied" ? (
                <Button
                  onClick={() => void connections.refetch()}
                  type="button"
                  variant="outline"
                >
                  {t("common.retry")}
                </Button>
              ) : null}
            </AlertDescription>
          </Alert>
        ) : null}

        {!placeholderVisible &&
        connections.isSuccess &&
        connections.data.length === 0 ? (
          <Empty>
            <EmptyHeader>
              <EmptyTitle>{t("list.emptyTitle")}</EmptyTitle>
              <EmptyDescription>{t("list.empty")}</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : null}

        {!placeholderVisible &&
        connections.isSuccess &&
        connections.data.length > 0 ? (
          <GodModeSection>
            <section
              aria-label={t("list.configured")}
              className="divide-y divide-border"
            >
              {connections.data.map((connection) => {
                const staff = connection.portalScope === "agent";
                return (
                  <GodModeRow
                    key={connection.id}
                    icon={Building2}
                    tone={staff ? "info" : "muted"}
                    title={<h2>{connection.displayName}</h2>}
                    tag={
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant="outline">
                          {staff
                            ? t("list.staffPortal")
                            : t("list.customerPortal")}
                        </Badge>
                        <Badge
                          variant={connection.enabled ? "success" : "secondary"}
                        >
                          {connection.enabled
                            ? t("list.enabled")
                            : t("list.disabled")}
                        </Badge>
                        {connection.healthState === "invalid" ? (
                          <Badge variant="error">
                            {t("list.healthInvalid")}
                          </Badge>
                        ) : connection.healthState === "degraded" ? (
                          <Badge variant="warning">
                            {t("list.healthDegraded")}
                          </Badge>
                        ) : null}
                      </div>
                    }
                    description={
                      <div className="space-y-1">
                        <p>{t("list.provider")}</p>
                        {staff ? null : <p>{t("list.customerManaged")}</p>}
                      </div>
                    }
                  >
                    <Button
                      render={
                        staff || !connection.organisationId ? (
                          <Link
                            params={{ id: connection.id }}
                            to="/god-mode/authentication/$id"
                          />
                        ) : (
                          <Link
                            params={{ id: connection.organisationId }}
                            to="/god-mode/organisations/$id/identity"
                          />
                        )
                      }
                      variant="outline"
                    >
                      {staff ? t("list.manage") : t("list.view")}
                    </Button>
                  </GodModeRow>
                );
              })}
            </section>
          </GodModeSection>
        ) : null}

        <LocalSignInMethodsCard />
      </div>
    </>
  );
}
