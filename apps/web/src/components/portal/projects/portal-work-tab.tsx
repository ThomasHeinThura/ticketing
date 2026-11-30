import {
  Alert,
  AlertDescription,
  Button,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
  Frame,
  FramePanel,
  LoadingStatus,
  Skeleton,
  ToggleGroup,
  ToggleGroupItem,
  useDelayedPending,
} from "@taskdesk/ui";
import { useState } from "react";
import type { PortalCase } from "@/fetchers/portal/cases";
import type { PortalWorkCard } from "@/fetchers/portal/work";
import { usePortalWorkList } from "@/hooks/queries/portal/use-portal-work";
import { usePortalTranslation } from "@/lib/i18n/portal-translation";
import { PortalCaseTable } from "../cases/portal-case-table";
import { portalLazyContent } from "../portal-lazy-content";

type WorkView = "list" | "board";

const BoardSkeleton = (
  <Skeleton className="h-64 w-full rounded-xl" aria-hidden="true" />
);

/** The board is its own chunk: customers who stay on the list never download it. */
const PortalWorkBoard = portalLazyContent<{
  portalUserId: string;
  projectKey: string;
}>(() => import("./portal-work-board"), BoardSkeleton);

/**
 * A work card as a row of the case table, so the Work list shares its columns, links and status
 * badges. The card carries no service target, project or created date, so those stay empty.
 */
export function workCardAsCase(card: PortalWorkCard): PortalCase {
  return {
    ref: card.ref,
    source: card.source,
    title: card.title,
    requestTypeName: card.typeName,
    priority: card.priority,
    customerStatus: card.status,
    createdAt: card.updatedAt,
    updatedAt: card.updatedAt,
    project: null,
    createdBy: card.createdBy,
    isRequester: card.createdBy.isYou,
    raisedBySupport: card.raisedBySupport,
    customerVisibility: "organisation",
    sla: null,
  };
}

function WorkList({
  portalUserId,
  projectKey,
}: {
  portalUserId: string;
  projectKey: string;
}) {
  const { t } = usePortalTranslation("portal");
  const work = usePortalWorkList(portalUserId, projectKey);
  const placeholderVisible = useDelayedPending(work.isLoading);
  const items = work.data?.pages.flatMap((page) => page.items) ?? [];
  if (work.isError && !work.data)
    return (
      <Alert variant="error">
        <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
          <span>{t("projects.detail.work.loadFailed")}</span>
          <Button
            size="sm"
            variant="outline"
            onClick={() => void work.refetch()}
          >
            {t("common:actions.retry")}
          </Button>
        </AlertDescription>
      </Alert>
    );
  if (!work.data)
    return (
      <LoadingStatus
        visible={placeholderVisible}
        label={t("common:empty.loading")}
      >
        <Skeleton
          className="h-40 w-full rounded-xl"
          style={{ visibility: placeholderVisible ? "visible" : "hidden" }}
        />
      </LoadingStatus>
    );
  if (items.length === 0)
    return (
      <Frame>
        <FramePanel className="p-8">
          <Empty>
            <EmptyHeader>
              <EmptyTitle>{t("projects.detail.work.emptyTitle")}</EmptyTitle>
              <EmptyDescription>
                {t("projects.detail.work.emptyDescription")}
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        </FramePanel>
      </Frame>
    );
  return (
    <>
      <PortalCaseTable
        cases={items.map(workCardAsCase)}
        columns={["people"]}
        caption={t("projects.detail.work.title")}
      />
      {work.isFetchNextPageError ? (
        <Alert variant="error">
          <AlertDescription>
            {t("projects.detail.work.loadFailed")}
          </AlertDescription>
        </Alert>
      ) : null}
      {work.hasNextPage ? (
        <div>
          <Button
            variant="outline"
            size="sm"
            disabled={work.isFetchingNextPage}
            onClick={() => void work.fetchNextPage()}
          >
            {t("projects.detail.work.showMore")}
          </Button>
        </div>
      ) : null}
    </>
  );
}

/**
 * The project's Work tab: the items the customer may read, as a list (default) or a read-only
 * board with one column per customer status. The board loads on first use.
 */
export default function PortalWorkTab({
  portalUserId,
  projectKey,
}: {
  portalUserId: string;
  projectKey: string;
}) {
  const { t } = usePortalTranslation("portal");
  const [view, setView] = useState<WorkView>("list");
  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h2 className="font-semibold text-base">
            {t("projects.detail.work.title")}
          </h2>
          <p className="text-muted-foreground text-sm">
            {t("projects.detail.work.description")}
          </p>
        </div>
        <ToggleGroup
          variant="outline"
          size="sm"
          aria-label={t("projects.detail.work.view.label")}
          value={[view]}
          onValueChange={(next) => {
            const value = next[0];
            if (value === "list" || value === "board") setView(value);
          }}
        >
          <ToggleGroupItem value="list">
            {t("projects.detail.work.view.list")}
          </ToggleGroupItem>
          <ToggleGroupItem
            value="board"
            onPointerEnter={() =>
              void PortalWorkBoard.preload().catch(() => undefined)
            }
          >
            {t("projects.detail.work.view.board")}
          </ToggleGroupItem>
        </ToggleGroup>
      </div>
      {view === "board" ? (
        <PortalWorkBoard portalUserId={portalUserId} projectKey={projectKey} />
      ) : (
        <WorkList portalUserId={portalUserId} projectKey={projectKey} />
      )}
    </section>
  );
}
