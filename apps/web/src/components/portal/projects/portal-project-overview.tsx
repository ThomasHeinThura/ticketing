import { Link } from "@tanstack/react-router";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardDescription,
  CardHeader,
  CardTitle,
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
  cn,
  LoadingStatus,
  Progress,
  ProgressIndicator,
  ProgressTrack,
  Skeleton,
  useDelayedPending,
} from "@taskdesk/ui";
import {
  ChevronDown,
  CircleCheck,
  CircleDashed,
  Mail,
  TriangleAlert,
} from "lucide-react";
import type { ReactNode } from "react";
import { LinkifiedText } from "@/components/common/linkified-text";
import type { PortalProjectDetail } from "@/fetchers/portal/projects";
import {
  usePortalCases,
  usePortalHome,
} from "@/hooks/queries/portal/use-portal-cases";
import { formatDateMedium } from "@/lib/format";
import { usePortalTranslation } from "@/lib/i18n/portal-translation";
import { routes } from "@/lib/portal-route-builders";

import { PortalCaseTable } from "../cases/portal-case-table";
import { PortalHomeKpis } from "../portal-home-kpis";
import {
  formatPortalCalendarDate,
  formatPortalHours,
  PortalProjectHealthBadge,
  PortalProjectStatusBadge,
} from "./portal-project-format";

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <dt className="text-muted-foreground text-xs">{label}</dt>
      <dd className="min-w-0 break-words text-sm">{children}</dd>
    </div>
  );
}

export function Section({
  title,
  description,
  children,
  className,
}: {
  title: string;
  description?: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <Card className={cn("min-w-0", className)}>
      <CardHeader className="flex flex-col gap-1 border-b py-3">
        <CardTitle
          render={(props) => <h2 {...props} />}
          className="font-semibold text-sm"
        >
          {title}
        </CardTitle>
        {description ? (
          <CardDescription className="text-xs">{description}</CardDescription>
        ) : null}
      </CardHeader>
      <div className="flex flex-col gap-3 px-4 py-3 text-sm sm:px-6">
        {children}
      </div>
    </Card>
  );
}

export function Muted({ children }: { children: ReactNode }) {
  return <p className="text-muted-foreground text-sm">{children}</p>;
}

function InformationCard({ project }: { project: PortalProjectDetail }) {
  const { t } = usePortalTranslation("portal");
  const notSet = (
    <span className="text-muted-foreground">
      {t("projects.detail.information.notSet")}
    </span>
  );
  return (
    <Section
      title={t("projects.detail.information.title")}
      className="lg:col-span-2"
    >
      <dl className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
        <Fact label={t("projects.detail.information.name")}>
          {project.name}
        </Fact>
        <Fact label={t("projects.detail.information.key")}>
          <Badge variant="outline" className="font-mono">
            {project.key}
          </Badge>
        </Fact>
        <Fact label={t("projects.columns.type")}>
          {t(`projects.kind.${project.kind}`)}
        </Fact>
        <Fact label={t("projects.detail.information.createdOn")}>
          {formatDateMedium(project.createdAt)}
        </Fact>
        <Fact label={t("projects.detail.information.supportTier")}>
          {project.supportLevel ?? notSet}
        </Fact>
        <Fact label={t("projects.detail.information.goLive")}>
          {project.goLive ? (
            <span className="flex flex-wrap items-center gap-1.5">
              {formatPortalCalendarDate(project.goLive.date)}
              {project.goLive.reached ? (
                <Badge variant="success">
                  {t("projects.detail.information.live")}
                </Badge>
              ) : null}
            </span>
          ) : (
            notSet
          )}
        </Fact>
        <Fact label={t("projects.detail.information.serviceHours")}>
          {project.serviceCalendarName ?? notSet}
        </Fact>
        <Fact label={t("projects.columns.status")}>
          <span className="flex flex-wrap items-center gap-1.5">
            <PortalProjectStatusBadge status={project.status} />
            <PortalProjectHealthBadge health={project.health} />
          </span>
        </Fact>
      </dl>
      {project.description ? (
        <p className="whitespace-pre-line text-muted-foreground text-sm">
          {project.description}
        </p>
      ) : null}
    </Section>
  );
}

function ContactsCard({ project }: { project: PortalProjectDetail }) {
  const { t } = usePortalTranslation("portal");
  return (
    <Section title={t("projects.detail.contacts.title")}>
      {project.contacts.length === 0 ? (
        <Muted>{t("projects.detail.contacts.none")}</Muted>
      ) : (
        <ul className="flex flex-col divide-y divide-border">
          {project.contacts.map((contact) => {
            const name = contact.name ?? t("projects.detail.contacts.unnamed");
            return (
              <li
                // Contacts carry no person id (none is exposed to customers).
                key={`${contact.kind}|${contact.role ?? ""}|${contact.email ?? contact.name ?? ""}`}
                className="flex flex-col gap-0.5 py-2 first:pt-0 last:pb-0"
              >
                <span className="text-muted-foreground text-xs">
                  {contact.kind === "manager"
                    ? t("projects.detail.contacts.manager")
                    : contact.role}
                </span>
                <span className="font-medium text-sm">{name}</span>
                {contact.email ? (
                  <a
                    href={`mailto:${contact.email}`}
                    // WCAG 2.5.3: the name contains the visible address.
                    aria-label={`${t("projects.detail.contacts.emailLabel", {
                      name,
                    })}: ${contact.email}`}
                    className="flex w-fit items-center gap-1.5 rounded-sm text-primary text-sm underline-offset-4 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <Mail className="size-3.5" aria-hidden="true" />
                    <span className="break-all">{contact.email}</span>
                  </a>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </Section>
  );
}

function SubscriptionCard({ project }: { project: PortalProjectDetail }) {
  const { t } = usePortalTranslation("portal");
  const contract = project.contract;
  return (
    <Section title={t("projects.detail.subscription.title")}>
      {!contract ? (
        <Muted>{t("projects.detail.subscription.none")}</Muted>
      ) : (
        <>
          <Progress
            value={contract.period.elapsedPct}
            aria-label={t("projects.detail.subscription.progressLabel")}
          >
            <ProgressTrack className="h-2">
              <ProgressIndicator />
            </ProgressTrack>
          </Progress>
          <div className="flex flex-wrap items-start justify-between gap-3 text-sm">
            <div className="flex flex-col">
              <span className="text-muted-foreground text-xs">
                {t("projects.detail.subscription.start")}
              </span>
              <span>{formatPortalCalendarDate(contract.startDate)}</span>
            </div>
            <span className="self-center font-medium tabular-nums">
              {contract.period.state === "upcoming"
                ? t("projects.detail.subscription.upcoming", {
                    date: formatPortalCalendarDate(contract.startDate),
                  })
                : contract.period.state === "ended"
                  ? t("projects.detail.subscription.ended", {
                      date: formatPortalCalendarDate(contract.endDate),
                    })
                  : t("projects.detail.subscription.remaining", {
                      count: contract.period.daysRemaining,
                    })}
            </span>
            <div className="flex flex-col text-right">
              <span className="text-muted-foreground text-xs">
                {t("projects.detail.subscription.end")}
              </span>
              <span>{formatPortalCalendarDate(contract.endDate)}</span>
            </div>
          </div>
        </>
      )}
    </Section>
  );
}

function HoursCard({ project }: { project: PortalProjectDetail }) {
  const { t, i18n } = usePortalTranslation("portal");
  const locale = i18n.resolvedLanguage ?? i18n.language;
  const hours = project.contract?.hours;
  return (
    <Section title={t("projects.detail.hours.title")}>
      {!hours ? (
        <Muted>{t("projects.detail.hours.none")}</Muted>
      ) : (
        <>
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <span className="font-medium text-sm">
              {t("projects.detail.hours.usedOf", {
                used: formatPortalHours(hours.usedMinutes, locale),
                total: formatPortalHours(hours.contractedMinutes, locale),
              })}
            </span>
            <span className="text-muted-foreground text-xs tabular-nums">
              {t("projects.detail.hours.percentUsed", {
                percent: hours.usedPct,
              })}
            </span>
          </div>
          <Progress
            value={Math.min(100, hours.usedPct)}
            aria-label={t("projects.detail.hours.progressLabel")}
          >
            <ProgressTrack className="h-2">
              <ProgressIndicator
                className={cn(
                  hours.usedPct >= 100
                    ? "bg-destructive"
                    : hours.usedPct >= 80
                      ? "bg-warning"
                      : undefined,
                )}
              />
            </ProgressTrack>
          </Progress>
          <span
            className={cn(
              "text-sm tabular-nums",
              hours.remainingMinutes < 0
                ? "text-destructive-foreground"
                : "text-muted-foreground",
            )}
          >
            {hours.remainingMinutes < 0
              ? t("projects.detail.hours.overdrawn", {
                  hours: formatPortalHours(-hours.remainingMinutes, locale),
                })
              : t("projects.detail.hours.remaining", {
                  hours: formatPortalHours(hours.remainingMinutes, locale),
                })}
          </span>
        </>
      )}
    </Section>
  );
}

function SummaryCard({ project }: { project: PortalProjectDetail }) {
  const { t } = usePortalTranslation("portal");
  const fields = (
    ["objective", "inScope", "outOfScope", "successCriteria"] as const
  ).filter((field) => project.summary[field]);
  // Collapsed by default: the summary is reference text, not a status figure.
  return (
    <Collapsible>
      <Card className="min-w-0">
        <CollapsibleTrigger
          className="flex w-full items-center justify-between gap-2 rounded-xl px-4 py-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring sm:px-6"
          data-testid="portal-project-summary-toggle"
        >
          <span className="font-semibold text-sm">
            {t("projects.detail.summary.title")}
          </span>
          <ChevronDown
            className="size-4 text-muted-foreground"
            aria-hidden="true"
          />
        </CollapsibleTrigger>
        <CollapsiblePanel>
          <div className="flex flex-col gap-3 border-t px-4 py-3 text-sm sm:px-6">
            {fields.length === 0 ? (
              <Muted>{t("projects.detail.summary.none")}</Muted>
            ) : (
              <dl className="flex flex-col gap-3">
                {fields.map((field) => (
                  <div key={field} className="flex flex-col gap-0.5">
                    <dt className="font-medium text-xs">
                      {t(`projects.detail.summary.${field}`)}
                    </dt>
                    <dd className="whitespace-pre-line text-muted-foreground text-sm">
                      <LinkifiedText
                        text={project.summary[field] ?? ""}
                        newTabLabel={t(
                          "projects.detail.documents.opensInNewTab",
                        )}
                      />
                    </dd>
                  </div>
                ))}
              </dl>
            )}
          </div>
        </CollapsiblePanel>
      </Card>
    </Collapsible>
  );
}

/** The next milestones still ahead, by date. */
const NEXT_MILESTONES = 3;

/** All milestones, or with `upcoming` only the next three that are not reached yet. */
export function MilestonesCard({
  project,
  upcoming = false,
}: {
  project: PortalProjectDetail;
  upcoming?: boolean;
}) {
  const { t } = usePortalTranslation("portal");
  const milestones = upcoming
    ? project.milestones
        .filter((milestone) => milestone.reachedAt === null)
        .sort((a, b) => a.date.localeCompare(b.date))
        .slice(0, NEXT_MILESTONES)
    : project.milestones;
  return (
    <Section
      title={
        upcoming
          ? t("projects.detail.overview.nextMilestones")
          : t("projects.detail.milestones.title")
      }
    >
      {milestones.length === 0 ? (
        <Muted>
          {upcoming
            ? t("projects.detail.overview.noUpcoming")
            : t("projects.detail.milestones.none")}
        </Muted>
      ) : (
        <ol className="flex flex-col gap-2">
          {milestones.map((milestone) => {
            const reached = milestone.reachedAt !== null;
            const Icon = reached ? CircleCheck : CircleDashed;
            return (
              <li key={milestone.id} className="flex items-start gap-2">
                <Icon
                  aria-hidden="true"
                  className={cn(
                    "mt-0.5 size-4 shrink-0",
                    reached
                      ? "text-success-foreground"
                      : "text-muted-foreground",
                  )}
                />
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="break-words text-sm">{milestone.name}</span>
                  <span className="text-muted-foreground text-xs">
                    {formatPortalCalendarDate(milestone.date)}
                    {" · "}
                    {reached
                      ? t("projects.detail.milestones.reached")
                      : t("projects.detail.milestones.planned")}
                  </span>
                </span>
              </li>
            );
          })}
        </ol>
      )}
    </Section>
  );
}

/** Requests awaiting the customer, from the figures the KPI cards already load. */
function AttentionStrip({
  portalUserId,
  project,
}: {
  portalUserId: string;
  project: string;
}) {
  const { t } = usePortalTranslation("portal");
  const figures = usePortalHome(portalUserId, project).data?.actionRequired;
  if (!figures || figures.total === 0) return null;
  const link = "underline-offset-4 hover:underline focus-visible:underline";
  return (
    <Alert variant="warning" role="status">
      <TriangleAlert aria-hidden="true" />
      <AlertTitle>{t("projects.detail.overview.attention")}</AlertTitle>
      <AlertDescription className="flex-row flex-wrap gap-x-4 gap-y-1">
        {figures.cases > 0 ? (
          <Link
            to={routes.portalRequests.path}
            search={{ scope: "all", status: "need_more_info", project }}
            className={link}
          >
            {t("cases.kpi.actionRequiredCases", { cases: figures.cases })}
          </Link>
        ) : null}
        {figures.approvals > 0 ? (
          <Link
            to={routes.portalApprovals.path}
            search={{ project }}
            className={link}
          >
            {t("cases.kpi.actionRequiredApprovals", {
              approvals: figures.approvals,
            })}
          </Link>
        ) : null}
      </AlertDescription>
    </Alert>
  );
}

/** How many recently updated requests Overview lists. */
const RECENT_REQUESTS = 5;

function RecentRequests({
  portalUserId,
  project,
}: {
  portalUserId: string;
  project: string;
}) {
  const { t } = usePortalTranslation("portal");
  const cases = usePortalCases(portalUserId, {
    scope: "all",
    project,
    limit: RECENT_REQUESTS,
  });
  const placeholderVisible = useDelayedPending(cases.isLoading, {
    releaseNow: cases.isSuccess && cases.data.cases.length === 0,
  });
  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold text-base">
          {t("projects.detail.overview.recent")}
        </h2>
        <Button
          variant="ghost"
          size="sm"
          render={
            <Link
              to={routes.portalProject.path}
              params={{ projectKey: project }}
              search={{ tab: "requests", scope: "all" }}
            />
          }
        >
          {t("cases.viewAll")}
        </Button>
      </div>
      {cases.isError ? (
        <Muted>{t("cases.loadFailed")}</Muted>
      ) : !cases.data || placeholderVisible ? (
        <LoadingStatus
          visible={placeholderVisible}
          label={t("common:empty.loading")}
        >
          <Skeleton
            className="h-32 w-full rounded-xl"
            style={{ visibility: placeholderVisible ? "visible" : "hidden" }}
          />
        </LoadingStatus>
      ) : cases.data.cases.length === 0 ? (
        <Muted>{t("cases.emptyNoneDescription")}</Muted>
      ) : (
        <PortalCaseTable
          cases={cases.data.cases}
          columns={["people"]}
          caption={t("projects.detail.overview.recent")}
        />
      )}
    </section>
  );
}

/**
 * Overview, the project page's default tab: the figures, what needs the customer, then the
 * project's facts. Requests, milestones and documents have their own tabs.
 */
export function PortalProjectOverview({
  project,
  portalUserId,
}: {
  project: PortalProjectDetail;
  portalUserId: string;
}) {
  const { t } = usePortalTranslation("portal");
  return (
    <>
      <AttentionStrip portalUserId={portalUserId} project={project.key} />
      <PortalHomeKpis
        portalUserId={portalUserId}
        project={project.key}
        label={t("projects.detail.figures")}
      />
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <InformationCard project={project} />
        <ContactsCard project={project} />
      </div>
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
        <MilestonesCard project={project} upcoming />
        <SubscriptionCard project={project} />
        <HoursCard project={project} />
      </div>
      <RecentRequests portalUserId={portalUserId} project={project.key} />
      <SummaryCard project={project} />
    </>
  );
}
