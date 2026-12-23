import { Link } from "@tanstack/react-router";
import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Card,
  Frame,
  FrameHeader,
  Skeleton,
} from "@taskdesk/ui";
import { useState } from "react";
import {
  getPortalWorkBoard,
  type PortalWorkBoardColumn,
  type PortalWorkCard,
  type PortalWorkStatus,
} from "@/fetchers/portal/work";
import { usePortalWorkBoard } from "@/hooks/queries/portal/use-portal-work";
import { usePortalTranslation } from "@/lib/i18n/portal-translation";
import { routes } from "@/lib/portal-route-builders";
import { PortalCaseSeverity } from "../cases/portal-case-table";
import { formatPortalCalendarDate } from "./portal-project-format";

const LINK_CLASS =
  "rounded-sm font-medium text-sm outline-none after:absolute after:inset-0 hover:underline focus-visible:ring-2 focus-visible:ring-ring";

function WorkCard({ card }: { card: PortalWorkCard }) {
  const { t } = usePortalTranslation("portal");
  const title = card.title || card.typeName;
  return (
    <Card className="relative">
      <div className="flex flex-col gap-2 p-3">
        <span className="text-muted-foreground text-xs tabular-nums">
          {card.ref}
        </span>
        {/* The whole card is the link (the title's pseudo element covers it), like a board card. */}
        {card.source === "submission" ? (
          <Link
            to={routes.portalSubmission.path}
            params={{ ref: card.ref }}
            className={LINK_CLASS}
          >
            <span className="line-clamp-3 break-words">{title}</span>
          </Link>
        ) : (
          <Link
            to={routes.portalRequest.path}
            params={{ ref: card.ref }}
            className={LINK_CLASS}
          >
            <span className="line-clamp-3 break-words">{title}</span>
          </Link>
        )}
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          {card.priority ? (
            <PortalCaseSeverity priority={card.priority} />
          ) : null}
          {card.dueDate ? (
            <time
              dateTime={card.dueDate}
              className="text-muted-foreground text-xs"
            >
              {t("projects.detail.work.board.due", {
                date: formatPortalCalendarDate(card.dueDate),
              })}
            </time>
          ) : null}
        </div>
      </div>
    </Card>
  );
}

/** One customer status: its count and cards, and a button for the next cards of this column. */
function BoardColumn({
  projectKey,
  column,
}: {
  projectKey: string;
  column: PortalWorkBoardColumn;
}) {
  const { t } = usePortalTranslation("portal");
  const [more, setMore] = useState<{
    items: PortalWorkCard[];
    nextCursor: string | null;
  }>({ items: [], nextCursor: column.nextCursor });
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const items = [...column.items, ...more.items];
  const showMore = async () => {
    if (!more.nextCursor) return;
    setLoading(true);
    setFailed(false);
    try {
      const next = await getPortalWorkBoard(projectKey, {
        status: column.status as PortalWorkStatus,
        cursor: more.nextCursor,
      });
      const page = next.columns[0];
      setMore((current) => ({
        items: [...current.items, ...(page?.items ?? [])],
        nextCursor: page?.nextCursor ?? null,
      }));
    } catch {
      setFailed(true);
    } finally {
      setLoading(false);
    }
  };
  const label = t(`request.status.${column.status}`);
  return (
    <li className="h-full w-72 shrink-0">
      <Frame role="group" aria-label={label} className="h-full">
        <FrameHeader className="flex-row items-center justify-between gap-2 py-3">
          <h3 className="font-medium text-sm">{label}</h3>
          <Badge variant="outline">{column.count}</Badge>
        </FrameHeader>
        <div
          className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-1 pb-1"
          data-scroll-owner="board-column"
        >
          <ul className="flex flex-col gap-2">
            {items.map((card) => (
              <li key={`${card.source}:${card.ref}`}>
                <WorkCard card={card} />
              </li>
            ))}
          </ul>
          {items.length === 0 ? (
            <p className="px-2 py-2 text-muted-foreground text-xs">
              {t("projects.detail.work.board.empty")}
            </p>
          ) : null}
          {failed ? (
            <p className="px-2 text-destructive-foreground text-xs">
              {t("projects.detail.work.loadFailed")}
            </p>
          ) : null}
          {more.nextCursor ? (
            <Button
              variant="ghost"
              size="sm"
              className="w-full"
              disabled={loading}
              onClick={() => void showMore()}
            >
              {t("projects.detail.work.showMore")}
            </Button>
          ) : null}
        </div>
      </Frame>
    </li>
  );
}

/**
 * The read-only board: one column per customer status (never the project's own workflow
 * states), no drag and drop. A column shows at most 25 cards and pages itself.
 */
export default function PortalWorkBoard({
  portalUserId,
  projectKey,
}: {
  portalUserId: string;
  projectKey: string;
}) {
  const { t } = usePortalTranslation("portal");
  const board = usePortalWorkBoard(portalUserId, projectKey);
  if (board.isError)
    return (
      <Alert variant="error">
        <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
          <span>{t("projects.detail.work.loadFailed")}</span>
          <Button
            size="sm"
            variant="outline"
            onClick={() => void board.refetch()}
          >
            {t("common:actions.retry")}
          </Button>
        </AlertDescription>
      </Alert>
    );
  if (!board.data)
    return <Skeleton className="h-64 w-full rounded-xl" aria-hidden="true" />;
  return (
    <ol
      aria-label={t("projects.detail.work.title")}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable region must take focus so the keyboard can scroll it (axe scrollable-region-focusable)
      tabIndex={0}
      className="flex max-h-[70vh] items-stretch gap-3 overflow-x-auto pb-2 focus-visible:outline-2 focus-visible:outline-ring"
    >
      {board.data.columns.map((column) => (
        <BoardColumn
          // A refetched first page restarts the column's own paging.
          key={`${column.status}:${column.count}:${column.nextCursor ?? ""}`}
          projectKey={projectKey}
          column={column}
        />
      ))}
    </ol>
  );
}
