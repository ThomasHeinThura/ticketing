import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  LoadingStatus,
  Skeleton,
  useDelayedPending,
} from "@taskdesk/ui";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
  getInstanceHealth,
  type HealthCheck,
  type HealthState,
  isOperatorAnomalyRule,
} from "@/fetchers/god-mode/instance-health";
import { formatDateTime } from "@/lib/format";
import type { Translate } from "@/lib/i18n/translate";
import { routes } from "@/lib/routes";
import { LegalHoldsPanel } from "./legal-holds-panel";
import { RotateSecretsDialog } from "./rotate-secrets-dialog";

type CheckCopy = {
  name: string;
  description: string;
  diagnosis: string;
  action?: string;
  path?:
    | typeof routes.godModeJobs.path
    | typeof routes.godModeObservability.path;
};

const CHECK_COPY: Record<string, CheckCopy> = {
  immediate_delivery: {
    name: "Immediate delivery",
    description:
      "Aged unresolved non-digest email or repeated degraded outbox-drain runs.",
    diagnosis:
      "Inspect drain outcomes, finite eligibility reasons and provider configuration. Normal quiet-hour deferrals are excluded.",
    action: "Open jobs",
    path: routes.godModeJobs.path,
  },
  stale_import: {
    name: "Stale import",
    description:
      "A running import has no visible progress after twenty-four hours.",
    diagnosis:
      "Compare preview, committed-records and engine counts before acting. The monitor never completes a run automatically.",
  },
  route_attribution: {
    name: "Route attribution",
    description:
      "Registered API successes are missing attribution, or unknown API successes exceed the calibrated noise floor.",
    diagnosis:
      "Check middleware order and the route inventory. Static, shell and preflight serving is reported separately.",
    action: "Open observability",
    path: routes.godModeObservability.path,
  },
  http_ws_burst: {
    name: "HTTP and realtime errors",
    description:
      "Server errors or failed WebSocket upgrades stayed above threshold for two windows.",
    diagnosis:
      "Split by trusted route template and finite upgrade stage. Ordinary GETs, deliberate denials and limit closes are separate.",
    action: "Open observability",
    path: routes.godModeObservability.path,
  },
  exception_fingerprint: {
    name: "Repeated exception",
    description:
      "The same sanitized error fingerprint repeated within five minutes.",
    diagnosis:
      "Use the operator log event's fixed rule and count. Raw stacks, paths and tenant details are intentionally absent.",
    action: "Open observability",
    path: routes.godModeObservability.path,
  },
  monitor_gc: {
    name: "Monitor and cleanup",
    description:
      "The anomaly sampler missed windows or attachment cleanup is repeatedly overdue or failing.",
    diagnosis:
      "Inspect job freshness and cleanup outcomes. Unknown means the collector cannot provide evidence and never clears an incident.",
    action: "Open jobs",
    path: routes.godModeJobs.path,
  },
};

const DETAIL_LABELS: Record<string, string> = {
  agedDeliveriesPending: "Aged pending deliveries",
  oldestPendingAgeSeconds: "Oldest pending age (s)",
  destinationUnresolvedCount: "Unresolved destinations",
  consecutiveDegradedDrainRuns: "Degraded drain streak",
  pendingCount: "Pending count",
  oldestAgeSeconds: "Oldest age (s)",
  consecutiveSamples: "Consecutive samples",
  staleCount: "Stale imports",
  previewCount: "Preview",
  committedCount: "Committed records",
  engineCount: "Engine",
  unknownApiSuccesses: "Unknown API successes",
  unknownApiSuccessRatePercent: "Unknown API rate (%)",
  registeredUnattributedSuccesses: "Registered unattributed",
  serverErrors: "Server errors",
  serverErrorRatePercent: "Server error rate (%)",
  failedWebSocketUpgrades: "Failed upgrades",
  webSocketFailureRatePercent: "Upgrade failure rate (%)",
  webSocketUpgradeAttempts: "Upgrade attempts",
  maxFingerprintCount: "Highest fingerprint count",
  activeFingerprintGroups: "Fingerprint groups",
  overflowFingerprintCount: "Overflow fingerprints",
  monitorSampleAgeSeconds: "Sample age (s)",
  cleanupFailed: "Cleanup failed",
  cleanupOverdue: "Cleanup overdue",
  cleanupSuccessAgeSeconds: "Last cleanup age (s)",
  suppressedEvents: "Suppressed operator events",
};

const ANOMALY_DETAIL_KEYS: Record<string, string[]> = {
  immediate_delivery: [
    "pendingCount",
    "oldestAgeSeconds",
    "destinationUnresolvedCount",
    "consecutiveDegradedDrainRuns",
  ],
  stale_import: [
    "staleCount",
    "oldestAgeSeconds",
    "previewCount",
    "committedCount",
    "engineCount",
  ],
  route_attribution: [
    "unknownApiSuccesses",
    "unknownApiSuccessRatePercent",
    "registeredUnattributedSuccesses",
  ],
  http_ws_burst: [
    "serverErrors",
    "serverErrorRatePercent",
    "failedWebSocketUpgrades",
    "webSocketFailureRatePercent",
    "webSocketUpgradeAttempts",
  ],
  exception_fingerprint: [
    "maxFingerprintCount",
    "activeFingerprintGroups",
    "overflowFingerprintCount",
  ],
  monitor_gc: [
    "monitorSampleAgeSeconds",
    "cleanupFailed",
    "cleanupOverdue",
    "cleanupSuccessAgeSeconds",
  ],
};

function copyFor(key: string): CheckCopy | undefined {
  return isOperatorAnomalyRule(key) ? CHECK_COPY[key] : undefined;
}

function detailEntries(check: HealthCheck) {
  const preferred = ANOMALY_DETAIL_KEYS[check.key];
  return Object.entries(check.detail)
    .filter(([key, value]) => {
      if (value === null || key === "incidentOpen") return false;
      if (key === "suppressedEvents") return value !== 0;
      return preferred === undefined || preferred.includes(key);
    })
    .sort(([left], [right]) => {
      if (!preferred) return 0;
      return preferred.indexOf(left) - preferred.indexOf(right);
    });
}

const BADGE: Record<
  HealthState,
  "success" | "warning" | "destructive" | "secondary"
> = {
  ok: "success",
  degraded: "warning",
  failing: "destructive",
  unknown: "secondary",
};

function detailLine(t: Translate, check: HealthCheck) {
  return detailEntries(check)
    .map(([key, value]) =>
      typeof value === "boolean"
        ? `${t(`details.${key}`, { defaultValue: DETAIL_LABELS[key] ?? key })}: ${t(value ? "yes" : "no")}`
        : `${t(`details.${key}`, { defaultValue: DETAIL_LABELS[key] ?? key })}: ${value}`,
    )
    .join(" · ");
}

/** God Mode landing page: what is working and what is not, at a glance, plus active legal holds. */
export function InstanceHealthPanel() {
  const { t } = useTranslation("godModeHealth");
  const query = useQuery({
    queryKey: ["instance", "health"],
    queryFn: getInstanceHealth,
    retry: false,
  });
  const [rotating, setRotating] = useState(false);
  const placeholderVisible = useDelayedPending(query.isPending);
  if (!query.isError && (query.isPending || (placeholderVisible && query.data)))
    return (
      <LoadingStatus
        visible={placeholderVisible}
        label={t("common:empty.loading")}
      >
        <Skeleton
          className="h-48 w-full"
          style={{ visibility: placeholderVisible ? "visible" : "hidden" }}
        />
      </LoadingStatus>
    );
  if (query.isError)
    return (
      <Alert variant="error">
        <AlertTitle>{t("unavailable")}</AlertTitle>
        <AlertDescription>{t("loadFailed")}</AlertDescription>
        <Button variant="outline" onClick={() => void query.refetch()}>
          {t("retry")}
        </Button>
      </Alert>
    );
  const health = query.data;
  const activeLegalHolds = health.legalHolds?.activeCount;
  const holdsAvailable =
    health.legalHolds?.state === "ok" && activeLegalHolds != null;
  return (
    <div className="min-w-0 space-y-6">
      <Card>
        <CardHeader>
          <div className="flex flex-wrap items-center gap-3">
            <CardTitle>{t("overall")}</CardTitle>
            <Badge variant={BADGE[health.state]}>
              {t(`states.${health.state}`)}
            </Badge>
            <Badge
              variant={
                holdsAvailable && activeLegalHolds > 0 ? "warning" : "secondary"
              }
            >
              {holdsAvailable
                ? t("legalHolds.activeBadge", { count: activeLegalHolds })
                : t("legalHolds.unavailableBadge")}
            </Badge>
          </div>
          <CardDescription>
            <span className="block">
              {t("checkedAt", { when: formatDateTime(health.checkedAt) })}
            </span>
            <span className="block">
              {t("processLocalScope", {
                defaultValue:
                  "Anomaly detectors use this API process's rolling windows with bounded shared database reads.",
              })}
            </span>
          </CardDescription>
        </CardHeader>
        <CardContent>
          <ul className="divide-y divide-border">
            {health.checks.map((check) => (
              <li
                key={check.key}
                className="flex flex-col gap-1 py-3 sm:flex-row sm:items-start sm:justify-between"
              >
                <div className="min-w-0 space-y-1">
                  <p className="font-medium text-sm">
                    {t(`checks.${check.key}.name`, {
                      defaultValue: copyFor(check.key)?.name ?? check.key,
                    })}
                  </p>
                  <p className="text-muted-foreground text-xs">
                    {t(`checks.${check.key}.description`, {
                      defaultValue: copyFor(check.key)?.description ?? "",
                    })}
                  </p>
                  <p className="text-muted-foreground text-xs">
                    <span className="block">{detailLine(t, check)}</span>
                    {check.state !== "ok" && copyFor(check.key)?.diagnosis ? (
                      <span className="mt-1 block">
                        {t(`checks.${check.key}.diagnosis`, {
                          defaultValue: copyFor(check.key)?.diagnosis,
                        })}
                      </span>
                    ) : null}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  {copyFor(check.key)?.path &&
                  copyFor(check.key)?.action &&
                  check.state !== "ok" ? (
                    <Button
                      variant="outline"
                      size="sm"
                      render={
                        <Link to={copyFor(check.key)?.path ?? "/god-mode"} />
                      }
                    >
                      {t(`checks.${check.key}.action`, {
                        defaultValue: copyFor(check.key)?.action,
                      })}
                    </Button>
                  ) : null}
                  {check.key === "secrets_encryption" &&
                  check.detail.keyConfigured === true &&
                  check.detail.rekeyComplete !== true ? (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => setRotating(true)}
                    >
                      {t("rotateSecrets.action")}
                    </Button>
                  ) : null}
                  <Badge variant={BADGE[check.state]}>
                    {t(`states.${check.state}`)}
                  </Badge>
                </div>
              </li>
            ))}
          </ul>
          <div className="pt-4">
            <Button
              variant="outline"
              size="sm"
              disabled={query.isFetching}
              onClick={() => void query.refetch()}
            >
              {t("refresh")}
            </Button>
          </div>
        </CardContent>
        {rotating ? (
          <RotateSecretsDialog onClose={() => setRotating(false)} />
        ) : null}
      </Card>
      <LegalHoldsPanel />
    </div>
  );
}
