import { useQuery } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { PageContainer, useDelayedPending } from "@taskdesk/ui";
import { PageLoading } from "@/components/page-loading";
import type { PortalCaseFilterPatch } from "@/components/portal/cases/portal-case-filters";
import { PortalOutstandingCases } from "@/components/portal/cases/portal-outstanding-cases";
import { PortalHomeKpis } from "@/components/portal/portal-home-kpis";
import { PortalNewTicketButton } from "@/components/portal/portal-new-ticket-button";
import { PortalOrientation } from "@/components/portal/portal-orientation";
import { PortalPageTitle } from "@/components/portal/portal-page-title";
import { PortalProjectsCards } from "@/components/portal/projects/portal-projects-cards";
import { outstandingCasesQuery } from "@/hooks/queries/portal/outstanding-cases-query";
import { portalProjectsOptions } from "@/hooks/queries/portal/portal-projects-options";
import {
  usePortalCases,
  usePortalHome,
} from "@/hooks/queries/portal/use-portal-cases";
import { usePortalTranslation } from "@/lib/i18n/portal-translation";
import { importWithRetry } from "@/lib/lazy-retry";
import {
  type PortalHomeSearch,
  parsePortalHomeSearch,
  portalProjectSearchMiddlewares,
} from "@/lib/portal-route-search";

import queryClient from "@/query-client";

export const Route = createFileRoute("/")({
  validateSearch: parsePortalHomeSearch,
  search: { middlewares: portalProjectSearchMiddlewares },
  loaderDeps: ({ search }) => ({
    project: search.project,
    scope: search.scope,
    status: search.status,
    priority: search.priority,
  }),
  loader: ({ context, deps, cause }) => {
    const { portalUserId, portalState } = context as unknown as {
      portalUserId?: string;
      portalState?: unknown;
    };
    if (cause === "enter" && portalUserId && !portalState) {
      // Prefetch is optional: the page queries fetch normally if its module is unavailable.
      void importWithRetry(
        () => import("@/hooks/queries/portal/prefetch-portal-home"),
      )
        .then(({ prefetchPortalHome }) =>
          prefetchPortalHome(queryClient, portalUserId, deps),
        )
        .catch(() => undefined);
    }
  },
  component: PortalHome,
});

/**
 * The organisation's dashboard (S4b). The top-bar project selector writes `?project=KEY`; the
 * figures, the project cards and the outstanding cases then all show that project only, the
 * same numbers as its Project Details (U-11).
 */
function PortalHome() {
  const { t } = usePortalTranslation("portal");
  const { portalUserId } = Route.useRouteContext();
  const search = Route.useSearch();
  const navigate = useNavigate({ from: Route.fullPath });
  const { project } = search;
  const home = usePortalHome(portalUserId, project, true);
  const projects = useQuery({
    ...portalProjectsOptions(portalUserId),
    refetchOnMount: false,
  });
  const cases = usePortalCases(
    portalUserId,
    outstandingCasesQuery(search, project),
    { prefetched: true },
  );
  const pending = home.isLoading || projects.isLoading || cases.isLoading;
  const placeholderVisible = useDelayedPending(pending);
  const update = (patch: PortalCaseFilterPatch) =>
    void navigate({
      search: (previous: PortalHomeSearch) => ({ ...previous, ...patch }),
      replace: true,
    });

  if (
    !home.isError &&
    !projects.isError &&
    !cases.isError &&
    (pending || placeholderVisible)
  )
    return (
      <div style={{ visibility: placeholderVisible ? "visible" : "hidden" }}>
        <PageLoading portal />
      </div>
    );

  return (
    <PageContainer scroll={false} gutter="responsive" width="6xl">
      <PortalPageTitle title={t("home.dashboardTitle")} />
      <header className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="font-semibold text-xl">{t("home.dashboardTitle")}</h1>
          <p className="text-sm/5.5 text-muted-foreground">
            {t("home.dashboardDescription")}
          </p>
        </div>
        <PortalNewTicketButton
          portalUserId={portalUserId}
          projectKey={project}
        />
      </header>
      <PortalOrientation portalUserId={portalUserId} />
      <PortalHomeKpis
        prefetched
        portalUserId={portalUserId}
        project={project}
        label={t("home.dashboardTitle")}
      />
      <PortalProjectsCards
        portalUserId={portalUserId}
        projectKey={project}
        prefetched
      />
      <PortalOutstandingCases
        prefetched
        portalUserId={portalUserId}
        filters={search}
        project={project}
        onChange={update}
      />
    </PageContainer>
  );
}
