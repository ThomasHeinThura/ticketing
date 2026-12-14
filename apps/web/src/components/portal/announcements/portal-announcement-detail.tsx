import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  Alert,
  AlertDescription,
  Button,
  Card,
  CardContent,
  LoadingStatus,
  PageContainer,
  Skeleton,
  useDelayedPending,
} from "@taskdesk/ui";
import { ArrowLeft } from "lucide-react";
import { useTranslation } from "react-i18next";
import { AnnouncementSeverityBadge } from "@/components/announcements/announcement-severity-badge";
import { PortalPageTitle } from "@/components/portal/portal-page-title";
import { getPortalAnnouncement } from "@/fetchers/portal/announcements";
import { HttpError } from "@/lib/http-error";
import { routes } from "@/lib/portal-route-builders";

import { useAnnouncementWindow } from "./portal-announcements-list";

/** Plain text only: announcement bodies never render as HTML or markdown. */
export function PortalAnnouncementDetail({
  id,
  scope,
}: {
  id: string;
  scope: string;
}) {
  const { t } = useTranslation();
  const windowOf = useAnnouncementWindow();
  const announcement = useQuery({
    queryKey: ["portal", scope, "announcement", id],
    queryFn: () => getPortalAnnouncement(id),
    retry: false,
  });
  const placeholderVisible = useDelayedPending(announcement.isPending);
  const back = (
    <Button
      variant="ghost"
      className="w-fit"
      render={<Link to={routes.portalAnnouncements.path} />}
    >
      <ArrowLeft aria-hidden="true" />
      {t("portal:announcements.backToList")}
    </Button>
  );

  if (!announcement.isError && (announcement.isPending || placeholderVisible))
    return (
      <PageContainer scroll={false} gutter="responsive" width="4xl">
        <PortalPageTitle title={t("portal:announcements.title")} />
        {/* The page keeps one h1 while loading. */}
        <h1 className="sr-only">{t("portal:announcements.title")}</h1>
        <LoadingStatus
          visible={placeholderVisible}
          label={t("common:empty.loading")}
        >
          <div className="flex flex-col gap-6">
            <Skeleton className="h-8 w-48" />
            <Skeleton className="h-32 w-full" />
          </div>
        </LoadingStatus>
      </PageContainer>
    );
  if (announcement.isError) {
    const unavailable =
      announcement.error instanceof HttpError &&
      announcement.error.status === 404;
    return (
      <PageContainer scroll={false} gutter="responsive" width="4xl">
        <PortalPageTitle title={t("portal:announcements.title")} />
        {/* The page keeps one h1 while it shows only the error. */}
        <h1 className="sr-only">{t("portal:announcements.title")}</h1>
        {back}
        <Alert variant={unavailable ? "default" : "error"}>
          <AlertDescription>
            {unavailable
              ? t("portal:announcements.unavailable")
              : t("portal:announcements.loadFailed")}
          </AlertDescription>
        </Alert>
      </PageContainer>
    );
  }

  const entry = announcement.data;
  return (
    <PageContainer scroll={false} gutter="responsive" width="4xl">
      <PortalPageTitle title={entry.title} />
      {back}
      <header className="space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="font-semibold text-xl/7">{entry.title}</h1>
          <AnnouncementSeverityBadge
            severity={entry.severity}
            label={t(`portal:announcements.severity.${entry.severity}`)}
          />
        </div>
        <p className="text-sm text-muted-foreground">{windowOf(entry)}</p>
      </header>
      <Card>
        <CardContent>
          {entry.body ? (
            <p className="whitespace-pre-wrap text-sm leading-6">
              {entry.body}
            </p>
          ) : (
            <p className="text-sm text-muted-foreground">
              {t("portal:announcements.noBody")}
            </p>
          )}
        </CardContent>
      </Card>
    </PageContainer>
  );
}
