import { useQuery } from "@tanstack/react-query";
import {
  Accordion,
  AccordionItem,
  AccordionPanel,
  AccordionTrigger,
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Card,
  Frame,
  LoadingStatus,
  Skeleton,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  useDelayedPending,
} from "@taskdesk/ui";
import { useTranslation } from "react-i18next";
import { GodModeSection } from "@/components/god-mode/god-mode-surface";
import { getMcpUsage, type McpUsageKey } from "@/fetchers/god-mode/mcp-usage";
import { formatDateTime } from "@/lib/format";
import { HttpError } from "@/lib/http-error";

type ToolUsage = McpUsageKey["clientReportedTools"][number];

function ToolUsageTable({
  tools,
  percent,
  duration,
}: {
  tools: ToolUsage[];
  percent: Intl.NumberFormat;
  duration: Intl.NumberFormat;
}) {
  const { t } = useTranslation("godModeMcpUsage");
  if (tools.length === 0) return <p>{t("toolsEmpty")}</p>;
  return (
    <Frame className="min-w-0">
      <Table scrollLabel={t("toolsTitle")} className="tabular-nums">
        <TableHeader>
          <TableRow>
            {(
              [
                "tool",
                "calls",
                "errors",
                "errorRate",
                "meanDuration",
                "maxDuration",
                "lastReported",
              ] as const
            ).map((column) => (
              <TableHead key={column}>{t(`toolColumns.${column}`)}</TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {tools.map((tool) => (
            <TableRow key={tool.toolName}>
              <TableCell>
                <code>{tool.toolName}</code>
              </TableCell>
              <TableCell>{tool.callCount}</TableCell>
              <TableCell>{tool.errorCount}</TableCell>
              <TableCell>{percent.format(tool.errorRate)}</TableCell>
              <TableCell>{duration.format(tool.meanDurationMs)}</TableCell>
              <TableCell>{duration.format(tool.maxDurationMs)}</TableCell>
              <TableCell>{formatDateTime(tool.lastReportedAt)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </Frame>
  );
}

export function McpUsagePanel() {
  const { t, i18n } = useTranslation("godModeMcpUsage");
  const percent = new Intl.NumberFormat(i18n?.resolvedLanguage || "en-US", {
    style: "percent",
    maximumFractionDigits: 1,
  });
  const duration = new Intl.NumberFormat(i18n?.resolvedLanguage || "en-US", {
    maximumFractionDigits: 1,
  });
  const query = useQuery({
    queryKey: ["god-mode", "mcp-usage"],
    queryFn: getMcpUsage,
    retry: false,
  });

  const placeholderVisible = useDelayedPending(query.isPending, {
    releaseNow: query.isSuccess && query.data.keys.length === 0,
  });
  if (!query.isError && (query.isPending || (placeholderVisible && query.data)))
    return (
      <LoadingStatus
        visible={placeholderVisible}
        label={t("common:empty.loading")}
      >
        <Skeleton
          className="h-64 w-full"
          style={{ visibility: placeholderVisible ? "visible" : "hidden" }}
        />
      </LoadingStatus>
    );
  if (query.error instanceof HttpError && query.error.status === 403)
    return (
      <Alert variant="info">
        <AlertTitle>{t("forbiddenTitle")}</AlertTitle>
        <AlertDescription>{t("forbiddenDescription")}</AlertDescription>
      </Alert>
    );
  if (query.isError)
    return (
      <Alert variant="error">
        <AlertTitle>{t("loadErrorTitle")}</AlertTitle>
        <AlertDescription>{t("loadErrorDescription")}</AlertDescription>
      </Alert>
    );

  const { keys } = query.data;
  return (
    <div className="min-w-0 space-y-6">
      <p className="text-sm text-muted-foreground">
        {t("period", {
          start: formatDateTime(query.data.periodStart),
          end: formatDateTime(query.data.periodEnd),
        })}
      </p>
      <Alert variant="info">
        <AlertTitle>{t("metricsLimitTitle")}</AlertTitle>
        <AlertDescription>{t("metricsLimitDescription")}</AlertDescription>
      </Alert>
      <GodModeSection>
        {keys.length === 0 ? (
          <p className="py-8 text-center text-sm text-muted-foreground">
            {t("empty")}
          </p>
        ) : (
          <div className="-mx-4 min-w-0 px-4 py-2 sm:-mx-5 sm:px-5">
            <Table scrollLabel={t("title")} className="tabular-nums">
              <TableHeader>
                <TableRow>
                  <TableHead>{t("columns.key")}</TableHead>
                  <TableHead>{t("columns.state")}</TableHead>
                  <TableHead>{t("columns.recordedRequests")}</TableHead>
                  <TableHead>{t("columns.lastRecorded")}</TableHead>
                  <TableHead>{t("columns.autoDisabled")}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {keys.map((key) => (
                  <TableRow key={key.id}>
                    <TableCell className="min-w-40">
                      <div className="flex min-w-0 flex-col gap-1">
                        <span className="break-words font-medium">
                          {key.name || t("unnamedKey")}
                        </span>
                        {key.prefix ? (
                          <code className="text-xs text-muted-foreground">
                            {key.prefix}…
                          </code>
                        ) : null}
                      </div>
                    </TableCell>
                    <TableCell>
                      <Badge variant={key.enabled ? "success" : "secondary"}>
                        {key.enabled ? t("enabled") : t("disabled")}
                      </Badge>
                    </TableCell>
                    <TableCell>{key.recordedRequestCount}</TableCell>
                    <TableCell>
                      {key.lastRecordedAt
                        ? formatDateTime(key.lastRecordedAt)
                        : t("notRecorded")}
                    </TableCell>
                    <TableCell>
                      {key.autoDisabledAt
                        ? formatDateTime(key.autoDisabledAt)
                        : t("notAutoDisabled")}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </GodModeSection>
      {keys.length > 0 ? (
        <section
          className="min-w-0 space-y-2.5"
          aria-labelledby="mcp-client-tools-title"
        >
          <h2
            id="mcp-client-tools-title"
            className="text-base/6 font-semibold tracking-tight"
          >
            {t("toolsTitle")}
          </h2>
          <Card className="px-4 py-1 sm:px-5">
            <Accordion multiple>
              {keys.map((key) => {
                const clientTools = [
                  ...key.clientReportedTools,
                  ...(key.additionalTools ?? [])
                    .filter(({ source }) => source === "client")
                    .map(({ name, ...usage }) => ({
                      toolName: name,
                      ...usage,
                    })),
                ];
                const serverTools = [
                  ...key.serverObservedTools,
                  ...(key.additionalTools ?? [])
                    .filter(({ source }) => source === "server")
                    .map(({ name, ...usage }) => ({
                      toolName: name,
                      ...usage,
                    })),
                ];
                return (
                  <AccordionItem key={key.id} value={key.id}>
                    <AccordionTrigger className="min-w-0">
                      <span className="min-w-0 break-words">
                        {key.name || t("unnamedKey")}
                      </span>
                    </AccordionTrigger>
                    <AccordionPanel>
                      <div className="space-y-2">
                        <h4 className="text-sm font-medium">
                          {t("clientToolsTitle")}
                        </h4>
                        <ToolUsageTable
                          tools={clientTools}
                          percent={percent}
                          duration={duration}
                        />
                      </div>
                      {serverTools.length > 0 ? (
                        <div className="mt-4 space-y-2">
                          <h4 className="text-sm font-medium">
                            {t("serverToolsTitle")}
                          </h4>
                          <ToolUsageTable
                            tools={serverTools}
                            percent={percent}
                            duration={duration}
                          />
                        </div>
                      ) : null}
                    </AccordionPanel>
                  </AccordionItem>
                );
              })}
            </Accordion>
          </Card>
        </section>
      ) : null}
      {query.data.hasMore ? (
        <p className="text-sm text-muted-foreground">{t("boundedList")}</p>
      ) : null}
    </div>
  );
}
