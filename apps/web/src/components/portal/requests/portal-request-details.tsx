import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  Alert,
  AlertDescription,
  Button,
  Empty,
  EmptyDescription,
  EmptyHeader,
  PageContainer,
  Skeleton,
  useDelayedPending,
} from "@taskdesk/ui";
import { ArrowLeft, Download } from "lucide-react";
import {
  PortalCaseSeverity,
  PortalCaseStatus,
} from "@/components/portal/cases/portal-case-table";
import {
  formatPortalDateTime,
  formatPortalFileSize,
} from "@/components/portal/portal-format";
import { PortalPageTitle } from "@/components/portal/portal-page-title";
import { PortalSlaStatus } from "@/components/portal/portal-sla-status";
import {
  type PortalReplyFileFailure,
  PortalReplyForm,
} from "@/components/portal/requests/portal-reply-form";
import {
  type RailFact,
  RequestConversation,
} from "@/components/portal/requests/request-conversation";
import {
  getPortalRequest,
  getPortalRequestFiles,
  type PortalRequestDetail,
  type PortalRequestFile,
  portalRequestFileUrl,
  replyToPortalRequest,
  uploadPortalRequestFile,
} from "@/fetchers/portal/requests";
import { invalidatePortalCaseViews } from "@/hooks/queries/portal/use-portal-cases";
import { HttpError } from "@/lib/http-error";
import { usePortalTranslation } from "@/lib/i18n/portal-translation";
import { messageAuthor } from "@/lib/portal-request";
import { routes } from "@/lib/portal-route-builders";

function fieldValue(
  value: unknown,
  t: ReturnType<typeof usePortalTranslation>["t"],
) {
  if (value === true) return t("workItems:customFieldValue.yes");
  if (value === false) return t("workItems:customFieldValue.no");
  if (Array.isArray(value)) return value.join(", ");
  if (typeof value === "object" && value !== null)
    return Object.values(value).join(" ");
  return String(value ?? "");
}

/**
 * U-12 (D6): a request the team raised for the customer, opened from the case list. The same
 * Kaneo cards as the submission page: the request's facts, the public conversation, the
 * requester's files and a reply box that can carry files (A-08). Internal comments, the assignee
 * and internal fields never reach this page (CP-3, CP-4); a colleague or participant reads it
 * without replying or seeing files (CP-16).
 */
export function PortalRequestDetails({
  portalUserId,
  requestRef,
}: {
  portalUserId: string | undefined;
  requestRef: string;
}) {
  const { t, i18n } = usePortalTranslation("portal");
  const locale = i18n?.resolvedLanguage || i18n?.language || undefined;
  const queryClient = useQueryClient();
  const queryKey = ["portal", portalUserId, "request", requestRef] as const;
  const page = useQuery({
    queryKey,
    queryFn: () => getPortalRequest(requestRef),
    retry: (count, error) =>
      !(error instanceof HttpError && error.status === 404) && count < 2,
  });
  const request = page.data;
  const files = useQuery({
    queryKey: [...queryKey, "files"],
    queryFn: () => getPortalRequestFiles(requestRef),
    enabled: request?.canViewAttachments === true,
  });
  const placeholderVisible = useDelayedPending(page.isLoading, {
    releaseNow:
      page.isSuccess &&
      request?.canViewAttachments === true &&
      (files.isError ||
        (files.isSuccess &&
          files.data.every((file) => file.state !== "ready"))),
  });
  const notFound = page.error instanceof HttpError && page.error.status === 404;

  const refresh = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey }),
      portalUserId
        ? invalidatePortalCaseViews(queryClient, portalUserId)
        : undefined,
    ]);

  return (
    <PageContainer scroll={false} gutter="responsive" width="5xl">
      <PortalPageTitle
        title={
          notFound
            ? t("requestPage.notFound.title")
            : request
              ? `${request.title || request.requestTypeName} · ${request.ref}`
              : requestRef
        }
      />
      <div>
        <Button
          variant="ghost"
          size="sm"
          render={<Link to={routes.portalRequests.path} />}
        >
          <ArrowLeft aria-hidden="true" />
          {t("requestPage.back")}
        </Button>
      </div>
      {notFound ? (
        <section className="flex flex-col gap-1">
          <h1 className="font-semibold text-xl/7">
            {t("requestPage.notFound.title")}
          </h1>
          <p className="text-sm/5.5 text-muted-foreground">
            {t("requestPage.notFound.description")}
          </p>
        </section>
      ) : page.isError ? (
        <>
          <h1 className="sr-only">
            {requestRef || t("requestPage.loadFailed")}
          </h1>
          <Alert variant="error">
            <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
              <span>{t("requestPage.loadFailed")}</span>
              <Button
                size="sm"
                variant="outline"
                onClick={() => void page.refetch()}
              >
                {t("common:actions.tryAgain")}
              </Button>
            </AlertDescription>
          </Alert>
        </>
      ) : !request || placeholderVisible ? (
        <>
          <h1 className="sr-only">{requestRef || t("common:empty.loading")}</h1>
          <div
            className="flex flex-col gap-4"
            role="status"
            style={{ visibility: placeholderVisible ? "visible" : "hidden" }}
          >
            <span className="sr-only">{t("common:empty.loading")}</span>
            <Skeleton className="h-8 w-2/3" />
            <Skeleton className="h-40 w-full" />
            <Skeleton className="h-24 w-full" />
          </div>
        </>
      ) : (
        <RequestConversation
          header={{
            title: request.title || request.requestTypeName,
            ref: request.ref,
            subtitle: request.requestTypeName,
          }}
          notices={
            request.canReply ? null : (
              <Alert variant="info">
                <AlertDescription>{t("request.readOnly")}</AlertDescription>
              </Alert>
            )
          }
          description={
            request.description ? (
              <p className="whitespace-pre-wrap break-words text-sm">
                {request.description}
              </p>
            ) : null
          }
          thread={request.messages.map((message) => {
            const author = messageAuthor(message);
            return {
              id: message.id,
              author: "name" in author ? author.name : t(author.key),
              createdAt: message.createdAt,
              body: message.body,
            };
          })}
          files={
            request.canViewAttachments ? (
              <Files
                requestRef={request.ref}
                files={files.data}
                loading={files.isLoading}
                failed={files.isError}
                onRetry={() => void files.refetch()}
                locale={locale}
              />
            ) : null
          }
          canReply={request.canReply}
          composer={
            <PortalReplyForm
              canUpload={request.canUpload}
              send={(input) => sendRequestReply(request.ref, input)}
              onSent={refresh}
            />
          }
          rail={requestRail(request, locale, t)}
          locale={locale}
        />
      )}
    </PageContainer>
  );
}

function requestRail(
  request: PortalRequestDetail,
  locale: string | undefined,
  t: ReturnType<typeof usePortalTranslation>["t"],
): RailFact[] {
  return [
    {
      key: "requester",
      label: t("cases.columns.requester"),
      value: request.createdBy.isYou
        ? t("request.author.you")
        : (request.createdBy.name ??
          (request.raisedBySupport
            ? t("cases.supportTeam")
            : t("request.author.colleague"))),
    },
    ...(request.raisedBySupport
      ? [
          {
            key: "raisedBy",
            label: t("cases.raisedBy"),
            value: t("cases.supportTeam"),
          },
        ]
      : []),
    {
      key: "status",
      label: t("cases.columns.status"),
      value: (
        <span className="flex flex-col items-start gap-1.5">
          <PortalCaseStatus status={request.customerStatus} />
          <PortalSlaStatus sla={request.sla} />
        </span>
      ),
    },
    {
      key: "priority",
      label: t("cases.columns.severity"),
      value: <PortalCaseSeverity priority={request.priority} />,
    },
    ...(request.project
      ? [
          {
            key: "project",
            label: t("cases.columns.project"),
            value: request.project.name,
          },
        ]
      : []),
    {
      key: "updated",
      label: t("cases.columns.updated"),
      value: (
        <time className="tabular-nums" dateTime={request.updatedAt}>
          {formatPortalDateTime(request.updatedAt, locale)}
        </time>
      ),
    },
    ...request.customFields.map((field) => ({
      key: `field-${field.key}`,
      label: field.label,
      value: fieldValue(field.value, t),
    })),
  ];
}

function Files({
  requestRef,
  files,
  loading,
  failed,
  onRetry,
  locale,
}: {
  requestRef: string;
  files: PortalRequestFile[] | undefined;
  loading: boolean;
  failed: boolean;
  onRetry: () => void;
  locale: string | undefined;
}) {
  const { t } = usePortalTranslation("portal");
  const ready = (files ?? []).filter((file) => file.state === "ready");
  const placeholderVisible = useDelayedPending(loading, {
    releaseNow:
      !loading && !failed && files !== undefined && ready.length === 0,
  });
  return (
    <section className="flex flex-col gap-3" aria-labelledby="request-files">
      <h2 id="request-files" className="font-medium">
        {t("intake.attachments")}
      </h2>
      {!failed && (loading || placeholderVisible) ? (
        <p
          role="status"
          className="text-muted-foreground text-sm"
          style={{ visibility: placeholderVisible ? "visible" : "hidden" }}
        >
          {t("common:empty.loading")}
        </p>
      ) : failed ? (
        <Alert variant="error">
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
            <span>{t("intake.attachmentListError")}</span>
            <Button size="sm" variant="outline" onClick={onRetry}>
              {t("common:actions.retry")}
            </Button>
          </AlertDescription>
        </Alert>
      ) : ready.length === 0 ? (
        <Empty>
          <EmptyHeader>
            <EmptyDescription>{t("request.attachmentsEmpty")}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <ul className="flex flex-col gap-2">
          {ready.map((file) => (
            <li
              key={file.id}
              className="flex min-w-0 items-center justify-between gap-3 rounded-lg border border-border p-3"
            >
              <span className="flex min-w-0 flex-col gap-0.5">
                <span className="truncate font-medium text-sm">
                  {file.filename}
                </span>
                <span className="text-muted-foreground text-xs">
                  {[
                    formatPortalFileSize(file.size),
                    file.mine
                      ? t("request.author.you")
                      : t("requestPage.sharedByTeam"),
                    formatPortalDateTime(file.createdAt, locale),
                  ].join(" · ")}
                </span>
                {file.downloadable ? null : (
                  <span className="text-muted-foreground text-xs">
                    {t("requestPage.fileNotDownloadable")}
                  </span>
                )}
              </span>
              {/* A file the portal cannot serve yet (still uploading) is listed without a download. */}
              {file.downloadable ? (
                <Button
                  variant="outline"
                  size="sm"
                  aria-label={t("requestPage.download", {
                    name: file.filename,
                  })}
                  render={
                    <a href={portalRequestFileUrl(requestRef, file.id)} />
                  }
                >
                  <Download aria-hidden="true" />
                  {t("intake.download")}
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** A-08: post the reply, then attach each staged file to it; a file that fails is reported. */
async function sendRequestReply(
  ref: string,
  input: { body: string; files: File[] },
): Promise<PortalReplyFileFailure[]> {
  const posted = await replyToPortalRequest({ ref, body: input.body });
  const failures: PortalReplyFileFailure[] = [];
  for (const file of input.files) {
    try {
      await uploadPortalRequestFile({
        ref,
        commentId: posted.message.id,
        file,
      });
    } catch (error) {
      failures.push({
        name: file.name,
        reason:
          error instanceof HttpError && error.status < 500 && error.message
            ? error.message
            : null,
      });
    }
  }
  return failures;
}
