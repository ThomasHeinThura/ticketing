import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Card,
  CardContent,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
  LoadingStatus,
  PageContainer,
  Skeleton,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Tabs,
  TabsList,
  TabsTrigger,
  useDelayedPending,
} from "@taskdesk/ui";
import { SearchIcon } from "lucide-react";
import { useState } from "react";
import {
  getPortalProjects,
  type PortalProjectOption,
  portalProjectKeys,
} from "@/fetchers/portal/projects";
import { usePortalTranslation } from "@/lib/i18n/portal-translation";
import { routes } from "@/lib/portal-route-builders";
import type { PortalProjectsSearch } from "@/lib/portal-route-search";

import { PortalPageTitle } from "../portal-page-title";
import {
  PortalProjectHealthBadge,
  PortalProjectStatusBadge,
} from "./portal-project-format";

type Tab = "all" | "projects" | "services";

/** CP-11: with this many items or fewer the type tabs and search add nothing and stay hidden. */
const FILTER_THRESHOLD = 5;

function matchesTab(project: PortalProjectOption, tab: Tab) {
  if (tab === "projects") return project.kind === "project";
  if (tab === "services") return project.kind === "managed_service";
  return true;
}

function matchesQuery(project: PortalProjectOption, query: string) {
  if (!query) return true;
  const needle = query.toLocaleLowerCase();
  return (
    project.key.toLocaleLowerCase().includes(needle) ||
    project.name.toLocaleLowerCase().includes(needle)
  );
}

/**
 * The organisation's projects and managed services (S4c, WSO2 "Projects" table): tabs by type,
 * a key/name search, and per-project action-required and outstanding counts. Tab and search are
 * URL state (`?tab=`, `?q=`), so the view survives reload, Back and a shared link. With five or
 * fewer items both are hidden and ignored (CP-11).
 */
export function PortalProjectsList({
  search,
  portalUserId,
}: {
  search: PortalProjectsSearch;
  portalUserId: string;
}) {
  const { t } = usePortalTranslation("portal");
  const navigate = useNavigate();
  const projects = useQuery({
    queryKey: portalProjectKeys.list(portalUserId),
    queryFn: getPortalProjects,
    staleTime: 60_000,
    refetchOnMount: "always",
  });
  const all = projects.isError ? [] : (projects.data?.data ?? []);
  // Hidden controls never filter: an old `?tab=`/`?q=` link must not leave a short list narrowed
  // with no way to clear it.
  const filterable = all.length > FILTER_THRESHOLD;
  const tab: Tab = filterable ? (search.tab ?? "all") : "all";
  const [draft, setDraft] = useState({ from: search.q, value: search.q ?? "" });
  const query = filterable
    ? draft.from === search.q
      ? draft.value
      : (search.q ?? "")
    : "";
  const visible = all.filter(
    (project) =>
      matchesTab(project, tab) && matchesQuery(project, query.trim()),
  );

  function update(next: { tab?: Tab; q?: string }) {
    const nextTab = next.tab ?? tab;
    const nextQ = (next.q ?? query).trim();
    void navigate({
      to: routes.portalProjects.path,
      search: (previous: Record<string, unknown>) => ({
        ...previous,
        tab: nextTab === "all" ? undefined : nextTab,
        q: nextQ || undefined,
      }),
      replace: true,
    });
  }

  const placeholderVisible = useDelayedPending(projects.isLoading, {
    releaseNow: projects.isSuccess && visible.length === 0,
  });

  return (
    <PageContainer scroll={false} gutter="responsive" width="6xl">
      <PortalPageTitle title={t("projects.title")} />
      <header className="flex flex-col gap-1 border-b border-border pb-4">
        <h1 className="font-semibold text-xl/7">{t("projects.title")}</h1>
        <p className="text-sm/5.5 text-muted-foreground">
          {t("projects.description")}
        </p>
      </header>

      {filterable ? (
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <Tabs
            value={tab}
            onValueChange={(value) => update({ tab: value as Tab })}
          >
            <TabsList
              aria-label={t("projects.tabs.label")}
              className="w-max max-w-full overflow-x-auto"
            >
              <TabsTrigger value="all">{t("projects.tabs.all")}</TabsTrigger>
              <TabsTrigger value="services">
                {t("projects.tabs.services")}
              </TabsTrigger>
              <TabsTrigger value="projects">
                {t("projects.tabs.projects")}
              </TabsTrigger>
            </TabsList>
          </Tabs>
          <InputGroup className="h-8 sm:max-w-72">
            <InputGroupAddon>
              <SearchIcon aria-hidden="true" />
            </InputGroupAddon>
            <InputGroupInput
              type="search"
              size="sm"
              value={query}
              onChange={(event) => {
                setDraft({ from: search.q, value: event.target.value });
                update({ q: event.target.value });
              }}
              placeholder={t("projects.search.placeholder")}
              aria-label={t("projects.search.label")}
            />
          </InputGroup>
        </div>
      ) : null}

      {projects.isError ? (
        <Alert variant="error">
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
            <span>{t("projects.loadFailed")}</span>
            <Button
              size="sm"
              variant="outline"
              onClick={() => void projects.refetch()}
            >
              {t("common:actions.tryAgain")}
            </Button>
          </AlertDescription>
        </Alert>
      ) : projects.isLoading || placeholderVisible ? (
        <LoadingStatus
          visible={placeholderVisible}
          label={t("common:empty.loading")}
        >
          <Card>
            <CardContent className="flex flex-col gap-3 p-4">
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
            </CardContent>
          </Card>
        </LoadingStatus>
      ) : visible.length === 0 ? (
        <Card>
          <CardContent className="p-8">
            <Empty>
              <EmptyHeader>
                <EmptyTitle>
                  {all.length === 0
                    ? t("projects.empty.title")
                    : t("projects.noMatches.title")}
                </EmptyTitle>
                <EmptyDescription>
                  {all.length === 0
                    ? t("projects.empty.description")
                    : t("projects.noMatches.description")}
                </EmptyDescription>
              </EmptyHeader>
              {query ? (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setDraft({ from: search.q, value: "" });
                    update({ q: "" });
                  }}
                >
                  {t("projects.search.clear")}
                </Button>
              ) : null}
            </Empty>
          </CardContent>
        </Card>
      ) : (
        <div className="rounded-md border border-border">
          <Table scrollLabel={t("projects.title")}>
            <TableHeader>
              <TableRow>
                <TableHead className="w-px whitespace-nowrap">
                  {t("projects.columns.key")}
                </TableHead>
                <TableHead className="min-w-0">
                  {t("projects.columns.name")}
                </TableHead>
                <TableHead className="w-px whitespace-nowrap">
                  {t("projects.columns.type")}
                </TableHead>
                <TableHead className="w-px whitespace-nowrap">
                  {t("projects.columns.status")}
                </TableHead>
                <TableHead className="w-px whitespace-nowrap text-right">
                  {t("projects.columns.actionRequired")}
                </TableHead>
                <TableHead className="w-px whitespace-nowrap text-right">
                  {t("projects.columns.outstanding")}
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {visible.map((project) => (
                <TableRow key={project.key}>
                  <TableCell className="w-px whitespace-nowrap">
                    <Badge variant="outline" className="font-mono">
                      {project.key}
                    </Badge>
                  </TableCell>
                  <TableCell className="min-w-0 font-medium">
                    <Link
                      to={routes.portalProject.path}
                      params={{ projectKey: project.key }}
                      className="rounded-sm underline-offset-4 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      {project.name}
                    </Link>
                  </TableCell>
                  <TableCell className="w-px whitespace-nowrap text-muted-foreground text-sm">
                    {t(`projects.kind.${project.kind}`)}
                  </TableCell>
                  <TableCell className="w-px whitespace-nowrap">
                    <span className="flex flex-wrap items-center gap-1.5">
                      <PortalProjectStatusBadge status={project.status} />
                      <PortalProjectHealthBadge health={project.health} />
                    </span>
                  </TableCell>
                  <TableCell className="w-px whitespace-nowrap text-right tabular-nums">
                    {project.counts.actionRequired > 0 ? (
                      <Badge variant="warning">
                        {project.counts.actionRequired}
                      </Badge>
                    ) : (
                      <span className="text-muted-foreground">0</span>
                    )}
                  </TableCell>
                  <TableCell className="w-px whitespace-nowrap text-right tabular-nums">
                    {project.counts.outstanding}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </PageContainer>
  );
}
