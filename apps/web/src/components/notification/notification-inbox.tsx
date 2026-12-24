import {
  Button,
  ScrollArea,
  SplitView,
  Tabs,
  TabsList,
  TabsTrigger,
  useDelayedPending,
  useIsMobile,
} from "@taskdesk/ui";
import { Bell, Mail, MailOpen } from "lucide-react";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ActionTooltip } from "@/components/common/action-tooltip";
import {
  getNotificationContent,
  getNotificationTitle,
  isLegacyTaskNotification,
  useNotificationClick,
} from "@/components/notification/notification-content";
import { PageLoading } from "@/components/page-loading";
import PageTitle from "@/components/page-title";
import useClearNotifications from "@/hooks/mutations/notification/use-clear-notifications";
import useMarkAllNotificationsAsRead from "@/hooks/mutations/notification/use-mark-all-notifications-as-read";
import useMarkNotificationAsRead from "@/hooks/mutations/notification/use-mark-notification-as-read";
import useMarkNotificationAsUnread from "@/hooks/mutations/notification/use-mark-notification-as-unread";
import useGetNotifications from "@/hooks/queries/notification/use-get-notifications";
import { cn } from "@/lib/cn";
import { formatRelativeTime } from "@/lib/format";
import type { AgentInboxFilter } from "@/lib/routes";

type InboxFilter = AgentInboxFilter;
const NotificationClearDialog = lazy(
  () => import("@/components/notification/notification-clear-dialog"),
);

/**
 * `/agent/inbox`: kaneo's notifications as a full page, using the same API, hooks and row
 * rendering as the bell dropdown. `filter` is URL state.
 */
export default function NotificationInbox({
  filter,
  onFilterChange,
}: {
  filter: InboxFilter;
  onFilterChange: (filter: InboxFilter) => void;
}) {
  const { t } = useTranslation();
  const tabListRef = useRef<HTMLDivElement>(null);
  const {
    data: notifications,
    isLoading,
    isError,
    refetch,
    hasNextPage,
    fetchNextPage,
    isFetchingNextPage,
  } = useGetNotifications(filter);
  const { mutate: markAllAsRead, isPending: isMarkingAll } =
    useMarkAllNotificationsAsRead();
  const { mutate: markAsRead } = useMarkNotificationAsRead();
  const { mutate: markAsUnread } = useMarkNotificationAsUnread();
  const openNotification = useNotificationClick();
  const [clearOpen, setClearOpen] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const isCompact = useIsMobile(1280);
  const clearRead = useClearNotifications();

  const unreadCount = notifications?.pages[0]?.unreadCount ?? 0;
  const visible = notifications?.pages.flatMap((page) => page.data) ?? [];
  const selected = selectedId
    ? (visible.find((notification) => notification.id === selectedId) ?? null)
    : null;
  useEffect(() => {
    if (
      !isLoading &&
      selectedId !== null &&
      !visible.some((item) => item.id === selectedId)
    ) {
      setSelectedId(null);
      // The row and the preview went together, so keyboard focus has nothing to return to.
      requestAnimationFrame(() => {
        if (!document.activeElement || document.activeElement === document.body)
          tabListRef.current
            ?.querySelector<HTMLElement>(`[data-filter="${filter}"]`)
            ?.focus();
      });
    }
  }, [filter, isLoading, selectedId, visible]);
  const placeholderVisible = useDelayedPending(isLoading, {
    releaseNow:
      !isLoading && !isError && Boolean(notifications) && visible.length === 0,
  });
  const emptyKey = {
    all: "notifications:emptyTitle",
    unread: "navigation:inbox.emptyUnread",
    mentions: "navigation:inbox.emptyMentions",
    assignments: "navigation:inbox.emptyAssignments",
    read: "navigation:inbox.emptyRead",
  }[filter];

  // A filter opened from a link (?filter=assignments) may sit past a phone's edge.
  useEffect(() => {
    setSelectedId(null);
    tabListRef.current
      ?.querySelector<HTMLElement>(`[data-filter="${filter}"]`)
      ?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [filter]);

  if (!isError && (isLoading || placeholderVisible))
    return (
      <>
        <PageTitle title={t("navigation:sidebar.inbox")} />
        <h1 className="sr-only">{t("navigation:sidebar.inbox")}</h1>
        <div style={{ visibility: placeholderVisible ? "visible" : "hidden" }}>
          <PageLoading frame="inbox" />
        </div>
      </>
    );

  return (
    <div className="flex flex-col gap-4 p-4">
      <PageTitle title={t("navigation:sidebar.inbox")} />
      <h1 className="sr-only">{t("navigation:sidebar.inbox")}</h1>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Tabs
          value={filter}
          onValueChange={(value) => {
            setSelectedId(null);
            onFilterChange(value as InboxFilter);
          }}
          className="min-w-0 max-w-full"
        >
          {/* Four filters are wider than a phone; the list scrolls instead of being cut off,
              with the project view strip's edge fade. The selected or focused filter is
              scrolled clear of the 1.5rem fade, and the frame's focus ring is drawn on the
              root because the fade's mask clips anything outside the scroll frame. */}
          <ScrollArea
            scrollFade
            className="h-auto w-fit max-w-full rounded-lg has-[[data-slot=scroll-area-viewport]:focus-visible]:ring-2 has-[[data-slot=scroll-area-viewport]:focus-visible]:ring-ring has-[[data-slot=scroll-area-viewport]:focus-visible]:ring-offset-1 has-[[data-slot=scroll-area-viewport]:focus-visible]:ring-offset-background"
            data-testid="inbox-filter-scroll"
            onFocusCapture={(event) => {
              if (event.target instanceof HTMLElement)
                event.target.scrollIntoView?.({
                  block: "nearest",
                  inline: "nearest",
                });
            }}
          >
            <TabsList
              ref={tabListRef}
              className="bg-sidebar gap-2 *:data-[slot=tabs-tab]:scroll-mx-6"
            >
              <TabsTrigger value="all" data-filter="all">
                {t("navigation:inbox.all")}
              </TabsTrigger>
              <TabsTrigger value="unread" data-filter="unread">
                {t("navigation:inbox.unread", { count: unreadCount })}
              </TabsTrigger>
              <TabsTrigger value="read" data-filter="read">
                {t("navigation:inbox.read")}
              </TabsTrigger>
              <TabsTrigger value="mentions" data-filter="mentions">
                {t("navigation:inbox.mentions")}
              </TabsTrigger>
              <TabsTrigger value="assignments" data-filter="assignments">
                {t("navigation:inbox.assignments")}
              </TabsTrigger>
            </TabsList>
          </ScrollArea>
        </Tabs>
        {unreadCount > 0 ? (
          <Button
            variant="outline"
            size="sm"
            disabled={isMarkingAll}
            onClick={() => markAllAsRead()}
          >
            {t("common:actions.markAllRead")}
          </Button>
        ) : null}
        {filter === "read" && visible.length > 0 ? (
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              clearRead.reset();
              setClearOpen(true);
            }}
          >
            {t("navigation:inbox.clearRead")}
          </Button>
        ) : null}
      </div>

      {isError ? (
        <div className="flex items-center gap-3 text-sm" role="alert">
          <span>{t("navigation:inbox.loadError")}</span>
          <Button variant="outline" size="sm" onClick={() => void refetch()}>
            {t("common:actions.retry")}
          </Button>
        </div>
      ) : visible.length === 0 ? (
        <div className="flex flex-col items-center gap-1 rounded-lg border border-border py-16 text-center">
          <Bell className="mb-1 size-5 text-muted-foreground" />
          <p className="text-muted-foreground text-sm">{t(emptyKey)}</p>
          <p className="text-muted-foreground text-xs">
            {t("notifications:emptySubtitle")}
          </p>
        </div>
      ) : (
        <SplitView
          breakpoint="xl"
          mobileMode="sheet"
          detail={
            selected ? (
              <section
                className="rounded-lg border border-border bg-card p-4"
                aria-label={t("navigation:inbox.preview")}
              >
                <div className="flex items-start justify-between gap-3">
                  <h2 className="min-w-0 font-semibold">
                    {getNotificationTitle(selected, t)}
                  </h2>
                  {!isCompact ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="hidden xl:inline-flex"
                      onClick={() => setSelectedId(null)}
                    >
                      {t("common:actions.close")}
                    </Button>
                  ) : null}
                </div>
                <p className="mt-2 text-xs text-muted-foreground">
                  {formatRelativeTime(selected.createdAt)}
                </p>
                <p className="mt-4 whitespace-pre-wrap text-sm">
                  {getNotificationContent(selected, t) ||
                    t("notifications:unavailable")}
                </p>
                <div className="mt-5 flex flex-wrap gap-2">
                  <Button size="sm" onClick={() => openNotification(selected)}>
                    {t("navigation:inbox.openTarget")}
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() =>
                      selected.isRead
                        ? markAsUnread(selected.id)
                        : markAsRead(selected.id)
                    }
                  >
                    {selected.isRead
                      ? t("common:actions.markUnread")
                      : t("common:actions.markRead")}
                  </Button>
                  {selected.type === "budget_threshold_reached" ? (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => openNotification(selected)}
                    >
                      {t("navigation:inbox.projectBudget")}
                    </Button>
                  ) : null}
                </div>
              </section>
            ) : null
          }
          detailLabel={t("navigation:inbox.preview")}
          onCloseDetail={() => setSelectedId(null)}
          closeLabel={t("common:actions.close")}
        >
          <ul className="divide-y divide-border rounded-lg border border-border">
            {visible.map((notification) => {
              const content = getNotificationContent(notification, t);
              const toggleLabel = notification.isRead
                ? t("common:actions.markUnread")
                : t("common:actions.markRead");
              return (
                <li key={notification.id} className="group relative">
                  <Button
                    variant="ghost"
                    onClick={() => setSelectedId(notification.id)}
                    aria-pressed={selected?.id === notification.id}
                    className="h-auto w-full sm:h-auto items-start justify-start gap-3 whitespace-normal rounded-none px-4 py-3 pr-14 text-left font-normal hover:bg-accent/50"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span
                          className={cn(
                            "truncate text-sm",
                            notification.isRead
                              ? "text-muted-foreground"
                              : "font-medium text-foreground",
                          )}
                        >
                          {getNotificationTitle(notification, t)}
                        </span>
                        <span className="ml-auto shrink-0 text-[11px] text-muted-foreground">
                          {formatRelativeTime(notification.createdAt)}
                        </span>
                        {!notification.isRead && (
                          <span className="size-1.5 shrink-0 rounded-full bg-info" />
                        )}
                      </div>
                      {content ? (
                        <p className="mt-0.5 line-clamp-2 text-muted-foreground text-xs">
                          {content}
                        </p>
                      ) : null}
                      {isLegacyTaskNotification(notification) ? (
                        <p className="mt-0.5 text-muted-foreground text-xs italic">
                          {t("notifications:unavailable")}
                        </p>
                      ) : null}
                    </div>
                  </Button>
                  <ActionTooltip label={toggleLabel}>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={toggleLabel}
                      className="absolute top-2 right-3 text-muted-foreground opacity-0 pointer-coarse:opacity-100 focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100"
                      onClick={() =>
                        notification.isRead
                          ? markAsUnread(notification.id)
                          : markAsRead(notification.id)
                      }
                    >
                      {notification.isRead ? (
                        <Mail className="size-4" />
                      ) : (
                        <MailOpen className="size-4" />
                      )}
                    </Button>
                  </ActionTooltip>
                </li>
              );
            })}
          </ul>
        </SplitView>
      )}
      {hasNextPage ? (
        <div className="flex justify-center">
          <Button
            variant="outline"
            size="sm"
            disabled={isFetchingNextPage}
            onClick={() => void fetchNextPage()}
          >
            {isFetchingNextPage
              ? t("common:empty.loading")
              : t("workItems:list.loadMore")}
          </Button>
        </div>
      ) : null}
      {clearOpen ? (
        <Suspense fallback={null}>
          <NotificationClearDialog
            open={clearOpen}
            onOpenChange={(open) => {
              if (open) clearRead.reset();
              setClearOpen(open);
            }}
            filter="read"
            isPending={clearRead.isPending}
            error={clearRead.isError}
            onConfirm={() => {
              void clearRead
                .mutateAsync("read")
                .then(() => {
                  setSelectedId(null);
                  setClearOpen(false);
                })
                .catch(() => {});
            }}
          />
        </Suspense>
      ) : null}
    </div>
  );
}
