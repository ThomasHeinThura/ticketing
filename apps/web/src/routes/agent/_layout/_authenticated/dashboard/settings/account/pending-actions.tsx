import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  createFileRoute,
  Link,
  Outlet,
  useLocation,
  useNavigate,
} from "@tanstack/react-router";
import {
  Badge,
  Button,
  Card,
  CardContent,
  Skeleton,
  useDelayedPending,
} from "@taskdesk/ui";
import { ShieldAlert, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import PageTitle from "@/components/page-title";
import { pendingActionLabelKey } from "@/components/pending-action/pending-action-label";
import { cancelOwnPendingAction } from "@/fetchers/pending-actions";
import { ownPendingActionsQuery } from "@/hooks/queries/own-pending-actions-query";
import { ensureActiveWorkspace } from "@/lib/ensure-active-workspace";
import { parsePendingActionsSearch, routes } from "@/lib/routes";

export const Route = createFileRoute(
  "/_layout/_authenticated/dashboard/settings/account/pending-actions",
)({
  // The approval page reads the active workspace, as it did under /agent/settings.
  beforeLoad: ensureActiveWorkspace,
  validateSearch: parsePendingActionsSearch,
  component: PendingActionsRoute,
});

function PendingActionsRoute() {
  const location = useLocation();
  if (location.pathname.startsWith(`${routes.pendingActions.path}/`)) {
    return <Outlet />;
  }
  return <PendingActionsList />;
}

function PendingActionsList() {
  const { t } = useTranslation();
  const search = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  const queryClient = useQueryClient();
  const pendingActions = useQuery(ownPendingActionsQuery(search.cursor));
  const cancel = useMutation({
    mutationFn: cancelOwnPendingAction,
    onSuccess: async () =>
      queryClient.invalidateQueries({ queryKey: ["me", "pending-actions"] }),
  });
  const placeholderVisible = useDelayedPending(pendingActions.isLoading, {
    releaseNow:
      pendingActions.isSuccess && pendingActions.data.data.length === 0,
  });
  const page = pendingActions.data;

  return (
    <div className="flex w-full max-w-[960px] flex-col gap-6">
      <PageTitle title={t("pendingActions:copy.8008829bb5ed")} />
      <header className="space-y-1">
        <h1 className="text-xl/7 font-semibold tracking-tight">
          {t("pendingActions:copy.8008829bb5ed")}
        </h1>
        <p className="text-sm/5.5 text-muted-foreground">
          {t("pendingActions:copy.eeab44be9789")}
        </p>
      </header>
      {!pendingActions.isError &&
      (pendingActions.isLoading || (placeholderVisible && page)) ? (
        <div
          className="space-y-3"
          role="status"
          style={{ visibility: placeholderVisible ? "visible" : "hidden" }}
          aria-label={t("pendingActions:copy.f6f50d54eb36")}
        >
          <Skeleton className="h-24 w-full" />
          <Skeleton className="h-24 w-full" />
        </div>
      ) : pendingActions.isError || !page ? (
        <p role="alert" className="text-sm text-destructive">
          {t("pendingActions:copy.3ccd9fbc7f89")}
        </p>
      ) : page.data.length === 0 ? (
        <Card>
          <CardContent className="py-8 text-sm text-muted-foreground">
            {t("pendingActions:copy.68f8856d348a")}
          </CardContent>
        </Card>
      ) : (
        <section aria-label={t("pendingActions:copy.bc2597b55c34")}>
          <Card className="divide-y divide-border px-4 sm:px-5">
            {page.data.map((item) => {
              const email =
                typeof item.summary.email === "string"
                  ? item.summary.email
                  : null;
              const isDestructive =
                item.action === "delete" ||
                item.action === "bulk_delete" ||
                item.action === "purge";
              const Icon = isDestructive ? Trash2 : ShieldAlert;
              return (
                <div
                  key={item.id}
                  className="flex flex-col gap-3 py-4 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
                >
                  <div className="flex min-w-0 flex-1 items-start gap-2.5 sm:items-center sm:gap-3.5">
                    <span
                      aria-hidden="true"
                      className={
                        isDestructive
                          ? "grid size-8 shrink-0 place-items-center rounded-[10px] bg-destructive/10 text-destructive-foreground sm:size-9"
                          : "grid size-8 shrink-0 place-items-center rounded-[10px] bg-warning/10 text-warning-foreground sm:size-9"
                      }
                    >
                      <Icon className="size-[18px]" />
                    </span>
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <h2 className="text-sm/5 font-medium">
                          {item.action === "delete" &&
                          item.targetType === "user"
                            ? t("pendingActions:dynamic.deactivatePerson", {
                                email: email ? ` · ${email}` : "",
                              })
                            : t(pendingActionLabelKey(item))}
                        </h2>
                        <Badge variant="outline">{item.origin}</Badge>
                      </div>
                      <p className="text-xs/4.5 text-muted-foreground">
                        {t("pendingActions:dynamic.requestedFrom", {
                          origin: t(
                            `pendingActions:dynamic.origins.${item.origin}`,
                          ),
                        })}{" "}
                        {new Intl.DateTimeFormat(undefined, {
                          dateStyle: "medium",
                          timeStyle: "short",
                        }).format(new Date(item.expiresAt))}
                      </p>
                      {item.action === "delete" &&
                        item.targetType === "user" && (
                          <p className="text-xs/4.5 text-muted-foreground">
                            {t("pendingActions:copy.b7bd2b2fc798")}
                          </p>
                        )}
                    </div>
                  </div>
                  <div className="flex shrink-0 flex-wrap gap-2 self-end sm:self-center">
                    <Button
                      variant="outline"
                      size="sm"
                      render={
                        <Link
                          to={
                            routes.pendingAction.build({ id: item.id }) as never
                          }
                        />
                      }
                    >
                      {t("pendingActions:review")}
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={cancel.isPending}
                      onClick={() => cancel.mutate(item.id)}
                    >
                      {t("pendingActions:copy.77dfd2135f4d")}
                    </Button>
                  </div>
                </div>
              );
            })}
          </Card>
        </section>
      )}
      {page?.page.hasMore && page.page.nextCursor && (
        <nav
          aria-label={t("pendingActions:copy.8a1657ab9e97")}
          className="flex justify-end"
        >
          <Button
            variant="outline"
            onClick={() =>
              void navigate({
                search: { cursor: page.page.nextCursor ?? undefined },
              })
            }
          >
            {t("pendingActions:copy.4bfc194b68a3")}
          </Button>
        </nav>
      )}
      {cancel.isError && (
        <p role="alert" className="text-sm text-destructive">
          {t("pendingActions:copy.3b04d7a51cb2")}
        </p>
      )}
    </div>
  );
}
