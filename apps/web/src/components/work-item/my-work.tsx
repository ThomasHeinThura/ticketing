import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  Badge,
  Button,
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
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import PageTitle from "@/components/page-title";
import WorkItemList from "@/components/work-item/work-item-list";
import { refreshMyWorkQueries } from "@/components/work-item/work-item-save";
import { postWorkItemSearch } from "@/fetchers/work-item/search-work-items";
import useGetMyApprovals from "@/hooks/queries/approval/use-get-my-approvals";
import useGetProjects from "@/hooks/queries/project/use-get-projects";
import useActiveWorkspace from "@/hooks/queries/workspace/use-active-workspace";
import {
  nextRealtimeOrder,
  useNativeWorkItemRealtime,
} from "@/hooks/use-native-work-item-realtime";
import { formatDateMedium } from "@/lib/format";
import type { AgentMyWorkLens } from "@/lib/routes";
import type { WorkItemFilter } from "@/lib/work-item-filter";
import type {
  WorkItemSortDirection,
  WorkItemSortField,
} from "@/lib/work-item-list-search";

const WorkItemSidePane = lazy(
  () => import("@/components/work-item/work-item-side-pane"),
);

const OPEN_STATE_GROUPS = ["backlog", "unstarted", "started"];
const MAX_WORKSPACE_REALTIME_TOPICS = 16;
const EMPTY_PROJECTS: never[] = [];

/** A new topic is caught up only by a read started after its acknowledgement. */
function awaitsReadAfter(readOrder: number, ackOrder = 0) {
  return ackOrder === 0 || readOrder < ackOrder;
}

const LENS_FILTER: Record<"assigned" | "watching", WorkItemFilter> = {
  assigned: {
    op: "and",
    clauses: [
      { field: "assignee", op: "eq", value: "@me" },
      { field: "state.group", op: "in", value: OPEN_STATE_GROUPS },
    ],
  },
  watching: {
    op: "and",
    clauses: [
      { field: "watcher", op: "contains", value: "@me" },
      { field: "state.group", op: "in", value: OPEN_STATE_GROUPS },
    ],
  },
};

/**
 * `/agent/my-work`: the open work items assigned to or watched by the viewer across every
 * project they can reach (`POST /api/work-items/search` with `@me` and the open ADR 0011
 * state groups), shown in kaneo's work list, plus the approvals addressed to them
 * (`GET /api/me/approvals`).
 */
export default function MyWork({
  scope = "mine",
  lens,
  item,
  onLensChange,
  onItemChange,
}: {
  scope?: "mine" | "all";
  lens: AgentMyWorkLens;
  item: string | undefined;
  onLensChange: (lens: AgentMyWorkLens) => void;
  onItemChange: (item: string | undefined) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col gap-4 p-4">
      <PageTitle
        title={t(
          scope === "all"
            ? "navigation:allTasks.title"
            : "navigation:sidebar.myWork",
        )}
      />
      <h1 className="sr-only">
        {t(
          scope === "all"
            ? "navigation:allTasks.title"
            : "navigation:sidebar.myWork",
        )}
      </h1>
      {scope === "mine" ? (
        <Tabs
          value={lens}
          onValueChange={(value) => onLensChange(value as AgentMyWorkLens)}
        >
          <TabsList className="bg-sidebar gap-2">
            <TabsTrigger value="assigned">
              {t("navigation:myWork.assigned")}
            </TabsTrigger>
            <TabsTrigger value="watching">
              {t("navigation:myWork.watching")}
            </TabsTrigger>
            <TabsTrigger value="approvals">
              {t("navigation:myWork.approvals")}
            </TabsTrigger>
          </TabsList>
        </Tabs>
      ) : null}
      {lens === "approvals" && scope !== "all" ? (
        <MyApprovals />
      ) : (
        <MyWorkItems
          lens={lens === "watching" ? "watching" : "assigned"}
          scope={scope}
        />
      )}
      {item ? (
        <Suspense fallback={null}>
          <WorkItemSidePane
            itemKey={item}
            onClose={() => onItemChange(undefined)}
          />
        </Suspense>
      ) : null}
    </div>
  );
}

function MyWorkItems({
  lens,
  scope,
}: {
  lens: "assigned" | "watching";
  scope: "mine" | "all";
}) {
  const { t } = useTranslation();
  const {
    data: workspace,
    isError: workspaceFailed,
    refetch: refetchWorkspace,
  } = useActiveWorkspace();
  const queryClient = useQueryClient();
  const {
    data: projects = EMPTY_PROJECTS,
    isError: projectsError,
    isSuccess: projectsLoaded,
  } = useGetProjects({
    workspaceId: workspace?.id ?? "",
    refetchInterval: 30_000,
    refetchIntervalInBackground: false,
  });
  const projectIdsKey = projects
    .map((project) => project.id)
    .sort()
    .join("\0");
  const topics = useMemo(
    () =>
      projects
        .map((project) => `project:${project.id}`)
        .sort()
        .slice(0, MAX_WORKSPACE_REALTIME_TOPICS),
    [projects],
  );
  const [discoveryTopics, setDiscoveryTopics] = useState<readonly string[]>([]);
  const projectSnapshot = useRef<
    | { workspaceId: string; key?: string; topics?: readonly string[] }
    | undefined
  >(undefined);
  useEffect(() => {
    if (!workspace?.id) {
      projectSnapshot.current = undefined;
      setDiscoveryTopics((current) => (current.length ? [] : current));
      return;
    }
    if (projectSnapshot.current?.workspaceId !== workspace.id) {
      projectSnapshot.current = { workspaceId: workspace.id };
      setDiscoveryTopics((current) => (current.length ? [] : current));
    }
    if (!projectsLoaded || projectsError) return;
    const previous = projectSnapshot.current.key;
    const previousTopics = projectSnapshot.current.topics ?? [];
    projectSnapshot.current.key = projectIdsKey;
    projectSnapshot.current.topics = topics;
    if (previous !== undefined && previous !== projectIdsKey) {
      const oldTopics = new Set(previousTopics);
      const added = topics.filter((topic) => !oldTopics.has(topic));
      setDiscoveryTopics((current) =>
        [...new Set([...current, ...added])].filter((topic) =>
          topics.includes(topic),
        ),
      );
      void refreshMyWorkQueries(queryClient, workspace.id);
    }
  }, [
    projectIdsKey,
    projectsError,
    projectsLoaded,
    queryClient,
    topics,
    workspace?.id,
  ]);
  const { status: realtimeStatus, subscribedOrder } =
    useNativeWorkItemRealtime(topics);
  const [sort, setSort] = useState<WorkItemSortField>("dueDate");
  const [dir, setDir] = useState<WorkItemSortDirection>("asc");
  const sortField = sort === "position" ? "key" : sort;
  const readKey = JSON.stringify([workspace?.id, scope, lens, sortField, dir]);
  const readGeneration = useRef({ key: readKey, value: 0 });
  // A first-page read that counts only once all its pages reach the cache.
  const pendingFirstPageReadRef = useRef<{
    key: string;
    generation: number;
    order: number;
    signal: AbortSignal;
  } | null>(null);
  if (readGeneration.current.key !== readKey) {
    pendingFirstPageReadRef.current = null;
    readGeneration.current = {
      key: readKey,
      value: readGeneration.current.value + 1,
    };
  }
  const generation = readGeneration.current.value;
  const [lastRead, setLastRead] = useState({ key: readKey, order: 0 });
  const lastFirstPageReadOrder = lastRead.key === readKey ? lastRead.order : 0;
  const activeDiscoveryTopics = discoveryTopics.filter((topic) =>
    topics.includes(topic),
  );
  const needsDiscoveryReconcile = activeDiscoveryTopics.some((topic) =>
    awaitsReadAfter(lastFirstPageReadOrder, subscribedOrder.get(topic)),
  );
  useEffect(() => {
    setDiscoveryTopics((current) => {
      const remaining = current.filter(
        (topic) =>
          topics.includes(topic) &&
          awaitsReadAfter(lastFirstPageReadOrder, subscribedOrder.get(topic)),
      );
      return remaining.length === current.length ? current : remaining;
    });
  }, [lastFirstPageReadOrder, subscribedOrder, topics]);
  const results = useInfiniteQuery({
    queryKey: [
      "my-work",
      workspace?.id,
      scope === "all" ? "all" : lens,
      sortField,
      dir,
    ],
    enabled: !!workspace?.id,
    refetchInterval:
      projects.length > MAX_WORKSPACE_REALTIME_TOPICS ||
      realtimeStatus !== "available" ||
      projectsError ||
      needsDiscoveryReconcile
        ? 30_000
        : false,
    refetchIntervalInBackground: false,
    refetchOnMount: "always",
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => {
      if (
        pageParam === undefined &&
        readGeneration.current.value === generation
      )
        pendingFirstPageReadRef.current = {
          key: readKey,
          generation,
          order: nextRealtimeOrder(),
          signal,
        };
      return postWorkItemSearch({
        workspaceId: workspace?.id as string,
        ...(scope === "all" ? {} : { filter: LENS_FILTER[lens] }),
        sort: [{ field: sortField, order: dir }],
        cursor: pageParam,
        signal,
      });
    },
    getNextPageParam: (last) =>
      last.hasMore ? (last.nextCursor ?? undefined) : undefined,
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: the update times mark each settled read.
  useEffect(() => {
    // Not isFetching: a retry paused in a hidden or offline tab has not settled.
    if (results.fetchStatus !== "idle") return;
    const pending = pendingFirstPageReadRef.current;
    pendingFirstPageReadRef.current = null;
    if (
      pending?.key !== readKey ||
      pending.generation !== generation ||
      // A cancelled read restores the old data and still looks successful.
      pending.signal.aborted ||
      !results.isSuccess ||
      results.isError ||
      results.isRefetchError ||
      results.isFetchNextPageError
    )
      return;
    setLastRead((previous) => ({
      key: readKey,
      order: Math.max(
        previous.key === readKey ? previous.order : 0,
        pending.order,
      ),
    }));
  }, [
    results.fetchStatus,
    results.dataUpdatedAt,
    results.errorUpdatedAt,
    results.isSuccess,
    results.isError,
    results.isRefetchError,
    results.isFetchNextPageError,
    readKey,
    generation,
  ]);
  const items = results.data?.pages.flatMap((page) => page.items);
  return (
    <WorkItemList
      workItems={items}
      hasPartialFailure={
        results.data?.pages.some((page) => page.hasPartialFailure) ?? false
      }
      isLoading={!workspaceFailed && (results.isPending || !workspace)}
      isError={results.isError || workspaceFailed}
      isFiltered
      emptyTitle={t(
        scope === "all"
          ? "navigation:allTasks.emptyTitle"
          : `navigation:myWork.empty.${lens}Title`,
      )}
      emptyDescription={t(
        scope === "all"
          ? "navigation:allTasks.emptyDescription"
          : `navigation:myWork.empty.${lens}Description`,
      )}
      sort={sort}
      dir={dir}
      onSortChange={(nextSort, nextDir) => {
        setSort(nextSort);
        setDir(nextDir);
      }}
      onRetry={() =>
        void (workspaceFailed ? refetchWorkspace() : results.refetch())
      }
      hasMore={results.hasNextPage}
      onLoadMore={() => {
        if (results.isFetching) return;
        void results.fetchNextPage({ cancelRefetch: false });
      }}
      isLoadingMore={results.isFetchingNextPage}
      isLoadMoreDisabled={results.isFetching}
    />
  );
}

function MyApprovals() {
  const { t } = useTranslation();
  const { data, isLoading, isError, refetch } = useGetMyApprovals();
  const placeholderVisible = useDelayedPending(isLoading, {
    releaseNow: !isLoading && !isError && data?.approvals.length === 0,
  });
  if (!isError && (isLoading || placeholderVisible)) {
    return (
      <p
        className="text-muted-foreground text-sm"
        role="status"
        style={{ visibility: placeholderVisible ? "visible" : "hidden" }}
      >
        {t("common:empty.loading")}
      </p>
    );
  }
  if (isError) {
    return (
      <div className="flex items-center gap-3 text-sm" role="alert">
        <span>{t("navigation:myWork.approvalsError")}</span>
        <Button variant="outline" size="sm" onClick={() => void refetch()}>
          {t("common:actions.retry")}
        </Button>
      </div>
    );
  }
  const approvals = data?.approvals ?? [];
  if (approvals.length === 0) {
    return (
      <p className="rounded-lg border border-border py-12 text-center text-muted-foreground text-sm">
        {t("navigation:myWork.approvalsEmpty")}
      </p>
    );
  }
  return (
    <Table scrollLabel={t("navigation:myWork.approvals")}>
      <TableHeader>
        <TableRow>
          <TableHead>{t("navigation:myWork.columnItem")}</TableHead>
          <TableHead>{t("navigation:myWork.columnKind")}</TableHead>
          <TableHead>{t("navigation:myWork.columnRequestedBy")}</TableHead>
          <TableHead>{t("navigation:myWork.columnExpires")}</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {approvals.map((approval) => (
          <TableRow key={approval.id}>
            <TableCell>
              <Link
                to="/agent/work-items/$key"
                params={{ key: approval.workItemKey }}
                className="font-medium hover:underline"
              >
                {approval.workItemKey} · {approval.workItemTitle}
              </Link>
            </TableCell>
            <TableCell>
              <Badge variant="outline">
                {approval.kind === "cab"
                  ? t("navigation:myWork.kindCab")
                  : t("navigation:myWork.kindCustomer")}
              </Badge>
            </TableCell>
            <TableCell>{approval.requester.displayName ?? "—"}</TableCell>
            <TableCell>{formatDateMedium(approval.expiresAt)}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
