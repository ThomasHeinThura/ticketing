import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  PageContainer,
  Skeleton,
  useDelayedPending,
} from "@taskdesk/ui";
import {
  ArrowLeft,
  CircleAlert,
  CircleCheck,
  ExternalLink,
} from "lucide-react";
import {
  getPortalProject,
  type PortalProjectDetail,
  portalProjectKeys,
} from "@/fetchers/portal/projects";
import { usePortalWorkList } from "@/hooks/queries/portal/use-portal-work";
import { HttpError } from "@/lib/http-error";
import { usePortalTranslation } from "@/lib/i18n/portal-translation";
import { routes } from "@/lib/portal-route-builders";
import type {
  PortalHomeSearch,
  PortalProjectTab,
} from "@/lib/portal-route-search";

import type { PortalCaseFilterPatch } from "../cases/portal-case-filters";
import { PortalOutstandingCases } from "../cases/portal-outstanding-cases";
import { portalLazyContent } from "../portal-lazy-content";
import { PortalNewTicketButton } from "../portal-new-ticket-button";
import { PortalPageTitle } from "../portal-page-title";
import { PortalMilestonesTab } from "./portal-milestones-tab";
import { formatPortalCalendarDate } from "./portal-project-format";
import {
  Muted,
  PortalProjectOverview,
  Section,
} from "./portal-project-overview";
import {
  PortalProjectTabs,
  resolvePortalProjectTab,
} from "./portal-project-tabs";

/** The Work tab (and its board) load when a customer reaches for them, not with the page. */
const PortalWorkTab = portalLazyContent<{
  portalUserId: string;
  projectKey: string;
}>(
  () => import("./portal-work-tab"),
  <Skeleton className="h-40 w-full rounded-xl" aria-hidden="true" />,
);

function PrerequisitesCard({ project }: { project: PortalProjectDetail }) {
  const { t } = usePortalTranslation("portal");
  return (
    <Section
      title={t("projects.detail.prerequisites.title")}
      description={t("projects.detail.prerequisites.description")}
    >
      {project.prerequisites.length === 0 ? (
        <Muted>{t("projects.detail.prerequisites.none")}</Muted>
      ) : (
        <ul className="flex flex-col gap-2">
          {project.prerequisites.map((item) => {
            const done = item.completedAt !== null;
            return (
              <li key={item.id} className="flex items-start gap-2">
                {done ? (
                  <CircleCheck
                    aria-hidden="true"
                    className="mt-0.5 size-4 shrink-0 text-success-foreground"
                  />
                ) : (
                  <CircleAlert
                    aria-hidden="true"
                    className="mt-0.5 size-4 shrink-0 text-warning-foreground"
                  />
                )}
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="break-words text-sm">{item.title}</span>
                  <span className="text-muted-foreground text-xs">
                    {done
                      ? t("projects.detail.prerequisites.done")
                      : item.dueDate
                        ? t("projects.detail.prerequisites.due", {
                            date: formatPortalCalendarDate(item.dueDate),
                          })
                        : t("projects.detail.prerequisites.open")}
                  </span>
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </Section>
  );
}

/** Only http(s) links are rendered as links; anything else is shown as plain text. */
function safeHref(url: string) {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:"
      ? parsed.toString()
      : null;
  } catch {
    return null;
  }
}

function DocumentsCard({ project }: { project: PortalProjectDetail }) {
  const { t } = usePortalTranslation("portal");
  return (
    <Section title={t("projects.detail.documents.title")}>
      {project.documents.length === 0 ? (
        <Muted>{t("projects.detail.documents.none")}</Muted>
      ) : (
        <ul className="flex flex-col gap-3">
          {project.documents.map((document) => {
            const href = safeHref(document.url);
            const kindLabel = t(
              `projects.detail.documents.kinds.${document.kind}`,
            );
            // The type badge adds nothing when the title already says it.
            const showKind =
              kindLabel.toLocaleLowerCase() !==
              document.title.trim().toLocaleLowerCase();
            return (
              <li
                key={document.id}
                className="flex flex-col gap-1 text-sm"
                data-testid="portal-project-document"
              >
                <div className="flex flex-wrap items-center gap-2">
                  {href ? (
                    <a
                      href={href}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1.5 rounded-sm text-primary underline-offset-4 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <span className="break-words">{document.title}</span>
                      <ExternalLink
                        className="size-3.5 shrink-0"
                        aria-hidden="true"
                      />
                      <span className="sr-only">
                        ({t("projects.detail.documents.opensInNewTab")})
                      </span>
                    </a>
                  ) : (
                    <span className="break-words">{document.title}</span>
                  )}
                  {showKind ? (
                    <Badge variant="outline">{kindLabel}</Badge>
                  ) : null}
                </div>
                {document.description ? (
                  <p className="whitespace-pre-line break-words text-muted-foreground">
                    {document.description}
                  </p>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </Section>
  );
}

function DetailsSkeleton() {
  const { t } = usePortalTranslation("portal");
  return (
    <div
      role="status"
      aria-label={t("projects.detail.information.title")}
      className="grid gap-4 lg:grid-cols-3"
    >
      <Skeleton className="h-40 lg:col-span-2" />
      <Skeleton className="h-40" />
      <Skeleton className="h-28" />
      <Skeleton className="h-28" />
    </div>
  );
}

/**
 * Project Details (S4c): the engagement's own workspace (U-11), in URL-driven tabs. Overview
 * leads with the dashboard's figures scoped to this project (`GET /api/portal/home?project=KEY`),
 * then the project's facts; Requests lists every case of the project
 * (`GET /api/portal/requests?project=KEY`); Milestones and Documents (with what the team needs
 * from the customer) come from `GET /api/portal/projects/{key}`, the customer view only. A tab
 * with no content hides itself. The scoped reads wait for the project to load, so an unknown key
 * asks for nothing else.
 */
export function PortalProjectDetails({
  projectKey,
  portalUserId,
  caseFilters,
  onCaseFiltersChange,
  tab,
  onTabChange,
}: {
  projectKey: string;
  portalUserId: string;
  caseFilters: Pick<PortalHomeSearch, "scope" | "status" | "priority">;
  onCaseFiltersChange: (patch: PortalCaseFilterPatch) => void;
  tab?: PortalProjectTab;
  onTabChange: (tab: PortalProjectTab) => void;
}) {
  const { t } = usePortalTranslation("portal");
  const query = useQuery({
    queryKey: portalProjectKeys.detail(portalUserId, projectKey),
    queryFn: () => getPortalProject(projectKey),
    retry: (count, error) =>
      !(error instanceof HttpError && [401, 403, 404].includes(error.status)) &&
      count < 2,
    refetchOnMount: "always",
  });
  const placeholderVisible = useDelayedPending(query.isLoading);
  const project = query.isError ? undefined : query.data;
  const notFound =
    query.error instanceof HttpError && query.error.status === 404;
  // The first page of work decides whether the tab shows; the tab reads the same cached pages.
  // While it loads, a Work tab asked for in the URL stays selected rather than flashing Overview.
  const work = usePortalWorkList(
    portalUserId,
    projectKey,
    project !== undefined,
  );
  const visible = {
    overview: true,
    requests: true,
    work:
      work.isPending || (work.isError && !work.data)
        ? tab === "work"
        : (work.data?.pages[0]?.items.length ?? 0) > 0,
    milestones: (project?.milestones.length ?? 0) > 0,
    documents:
      (project?.documents.length ?? 0) + (project?.prerequisites.length ?? 0) >
      0,
  };
  const activeTab = resolvePortalProjectTab(tab, visible);

  return (
    <PageContainer scroll={false} gutter="responsive" width="6xl">
      <PortalPageTitle
        title={
          notFound
            ? t("projects.detail.notFound.title")
            : project
              ? `${project.name} · ${project.key}`
              : projectKey
        }
      />
      <div>
        <Button
          variant="ghost"
          size="sm"
          render={<Link to={routes.portalProjects.path} />}
        >
          <ArrowLeft aria-hidden="true" />
          {t("projects.detail.back")}
        </Button>
      </div>
      {notFound ? (
        <section className="flex flex-col gap-1">
          <h1 className="font-semibold text-xl/7">
            {t("projects.detail.notFound.title")}
          </h1>
          <p className="text-sm/5.5 text-muted-foreground">
            {t("projects.detail.notFound.description")}
          </p>
        </section>
      ) : query.isError ? (
        <>
          <h1 className="sr-only">
            {projectKey || t("projects.detail.loadFailed")}
          </h1>
          <Alert variant="error">
            <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
              <span>{t("projects.detail.loadFailed")}</span>
              <Button
                size="sm"
                variant="outline"
                onClick={() => void query.refetch()}
              >
                {t("common:actions.tryAgain")}
              </Button>
            </AlertDescription>
          </Alert>
        </>
      ) : !project || placeholderVisible ? (
        <>
          <h1 className="sr-only">{projectKey || t("common:empty.loading")}</h1>
          <div
            style={{ visibility: placeholderVisible ? "visible" : "hidden" }}
          >
            <DetailsSkeleton />
          </div>
        </>
      ) : (
        <>
          <header className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
            <div className="flex min-w-0 flex-col gap-1">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="break-words font-semibold text-xl/7">
                  {project.name}
                </h1>
                <Badge variant="outline" className="font-mono">
                  {project.key}
                </Badge>
              </div>
              <p className="text-muted-foreground text-sm">
                {t(`projects.kind.${project.kind}`)}
              </p>
            </div>
          </header>
          <PortalProjectTabs
            tab={activeTab}
            onTab={onTabChange}
            visible={visible}
            onIntent={(name) => {
              if (name === "work")
                void PortalWorkTab.preload().catch(() => undefined);
            }}
          >
            {activeTab === "requests" ? (
              <div className="flex flex-col gap-4">
                <div className="flex justify-end">
                  <PortalNewTicketButton
                    portalUserId={portalUserId}
                    projectKey={project.key}
                  />
                </div>
                <PortalOutstandingCases
                  mode="all"
                  portalUserId={portalUserId}
                  filters={caseFilters}
                  project={project.key}
                  onChange={onCaseFiltersChange}
                />
              </div>
            ) : activeTab === "work" ? (
              <PortalWorkTab
                portalUserId={portalUserId}
                projectKey={project.key}
              />
            ) : activeTab === "milestones" ? (
              <PortalMilestonesTab project={project} />
            ) : activeTab === "documents" ? (
              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                <DocumentsCard project={project} />
                <PrerequisitesCard project={project} />
              </div>
            ) : (
              <PortalProjectOverview
                project={project}
                portalUserId={portalUserId}
              />
            )}
          </PortalProjectTabs>
        </>
      )}
    </PageContainer>
  );
}
