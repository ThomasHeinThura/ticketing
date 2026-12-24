import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  INSTANCE_ONLY_FEATURES,
  NO_PROJECT_OVERRIDE_FEATURES,
} from "@taskdesk/permissions";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Card,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Label,
  LoadingStatus,
  Skeleton,
  Switch,
  useDelayedPending,
} from "@taskdesk/ui";
import {
  Banknote,
  BookOpen,
  CalendarDays,
  ChartColumn,
  ChartNoAxesGantt,
  CheckCheck,
  Clock3,
  Files,
  Globe,
  Import,
  Inbox,
  Layers,
  LayoutGrid,
  Link2,
  ListChecks,
  Lock,
  type LucideIcon,
  Plug,
  RefreshCw,
  Ruler,
  Settings2,
  ShieldCheck,
  Timer,
  Users,
  Workflow,
} from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  FailureAlert,
  StepUpFields,
} from "@/components/god-mode/step-up-fields";
import {
  type FeatureChange,
  FeatureConflictError,
  type FeatureLevel,
  type FeatureRow,
  getFeatures,
  patchFeatures,
} from "@/fetchers/feature-flags";
import { useStepUpAction } from "@/hooks/use-step-up-action";
import { cn } from "@/lib/cn";
import { formatDateTime } from "@/lib/format";
import { HttpError } from "@/lib/http-error";
import type { HistoryTarget } from "@/query-client/settings-history-key";

type FeatureGroupId =
  | "planning"
  | "workManagement"
  | "serviceDelivery"
  | "collaboration"
  | "integrations"
  | "other";

type FeatureGroupSpec = {
  id: Exclude<FeatureGroupId, "other">;
  tileClass: string;
  flags: ReadonlyArray<readonly [string, LucideIcon]>;
};

const FEATURE_GROUPS: readonly FeatureGroupSpec[] = [
  {
    id: "planning",
    tileClass: "bg-info/10 text-info-foreground",
    flags: [
      ["feature.cycles", RefreshCw],
      ["feature.modules", Layers],
      ["feature.estimates", Ruler],
      ["feature.timeline", ChartNoAxesGantt],
      ["feature.calendar", CalendarDays],
    ],
  },
  {
    id: "workManagement",
    tileClass: "bg-success/10 text-success-foreground",
    flags: [
      ["feature.time_tracking", Timer],
      ["feature.cost_tracking", Banknote],
      ["feature.approvals", CheckCheck],
      ["feature.automations", Workflow],
      ["feature.reports", ChartColumn],
    ],
  },
  {
    id: "serviceDelivery",
    tileClass: "bg-warning/10 text-warning-foreground",
    flags: [
      ["feature.intake", Inbox],
      ["feature.sla", Clock3],
      ["feature.knowledge_base", BookOpen],
      ["feature.service_catalogue", ListChecks],
      ["feature.customer_portal", Globe],
    ],
  },
  {
    id: "collaboration",
    tileClass: "bg-muted text-foreground",
    flags: [
      ["feature.pages", Files],
      ["feature.public_boards", LayoutGrid],
      ["feature.dev_links", Link2],
      ["feature.import", Import],
      ["feature.security_confirmation", ShieldCheck],
    ],
  },
  {
    id: "integrations",
    tileClass: "bg-muted text-foreground",
    flags: [
      ["feature.mcp", Plug],
      ["feature.scim", Users],
    ],
  },
];

const FLAG_META = new Map<
  string,
  { groupId: FeatureGroupId; icon: LucideIcon; tileClass: string }
>(
  FEATURE_GROUPS.flatMap((group) =>
    group.flags.map(([key, icon]) => [
      key,
      { groupId: group.id, icon, tileClass: group.tileClass },
    ]),
  ),
);

/**
 * The feature switches of one level (`ST-1`, `ST-2`, `ST-4`, `ST-5`). Instance administrators
 * set the value and the lock; a workspace or project either inherits the value or overrides
 * it, and the panel says which. Each toggle is a change that takes effect immediately.
 */
export function FeatureFlagsPanel({
  target,
  history,
  readOnly = false,
}: {
  target: FeatureLevel;
  /** The History these switches write to, refreshed on save; the instance level has none. */
  history?: HistoryTarget;
  readOnly?: boolean;
}) {
  const { t } = useTranslation("featureFlags");
  const queryClient = useQueryClient();
  const [overridesOnly, setOverridesOnly] = useState(false);
  const [confirmation, setConfirmation] = useState<FeatureChange | null>(null);
  const confirmationTrigger = useRef<HTMLElement | null>(null);
  const queryKey = ["feature-flags", target] as const;
  const query = useQuery({
    queryKey,
    queryFn: () => getFeatures(target),
    retry: false,
  });
  const save = useMutation({
    mutationFn: ({
      change,
      token,
    }: {
      change: FeatureChange;
      token?: string;
    }) =>
      token
        ? patchFeatures(target, [change], token)
        : patchFeatures(target, [change]),
    meta: { audits: { targets: () => (history ? [history] : []) } },
    onSuccess: (features) => {
      queryClient.setQueryData(queryKey, features);
      // The effective values every screen reads: the workspace's (navigation, Knowledge base,
      // Triage, Reports) and each project's (Pages, agile tabs). An instance or workspace change
      // reaches every workspace and project below it, so both are refreshed by prefix.
      void queryClient.invalidateQueries({ queryKey: ["features"] });
      void queryClient.invalidateQueries({ queryKey: ["agile", "features"] });
    },
    onError: async (error) => {
      if (error instanceof FeatureConflictError)
        await queryClient.invalidateQueries({ queryKey });
    },
  });

  const rows = useMemo(() => {
    const data = query.data ?? [];
    return target.level === "instance"
      ? data
      : data.filter(
          (row) =>
            !(INSTANCE_ONLY_FEATURES as ReadonlySet<string>).has(row.key) &&
            (target.level !== "project" ||
              !(NO_PROJECT_OVERRIDE_FEATURES as ReadonlySet<string>).has(
                row.key,
              )),
        );
  }, [query.data, target.level]);

  const overriddenCount = useMemo(
    () =>
      target.level === "instance"
        ? 0
        : rows.filter((row) => row.override != null).length,
    [rows, target.level],
  );
  const showOverridesOnly = overridesOnly && overriddenCount > 0;
  const visibleRows = useMemo(
    () =>
      showOverridesOnly ? rows.filter((row) => row.override != null) : rows,
    [rows, showOverridesOnly],
  );

  const groupedRows = useMemo(() => {
    const byKey = new Map(visibleRows.map((row) => [row.key, row]));
    const assigned = new Set<string>();
    const groups: Array<{
      id: FeatureGroupId;
      tileClass: string;
      items: Array<{ row: FeatureRow; icon: LucideIcon }>;
    }> = [];

    for (const spec of FEATURE_GROUPS) {
      const items: Array<{ row: FeatureRow; icon: LucideIcon }> = [];
      for (const [key, icon] of spec.flags) {
        const row = byKey.get(key as FeatureRow["key"]);
        if (row) {
          assigned.add(row.key);
          items.push({ row, icon });
        }
      }
      if (items.length > 0) {
        groups.push({ id: spec.id, tileClass: spec.tileClass, items });
      }
    }

    const fallbackItems = visibleRows
      .filter((row) => !assigned.has(row.key))
      .map((row) => ({
        row,
        icon: FLAG_META.get(row.key)?.icon ?? Settings2,
      }));
    if (fallbackItems.length > 0) {
      groups.push({
        id: "other",
        tileClass: "bg-muted text-foreground",
        items: fallbackItems,
      });
    }

    return groups;
  }, [visibleRows]);

  const queryPlaceholderVisible = useDelayedPending(query.isPending);
  if (
    !query.isError &&
    (query.isPending || (queryPlaceholderVisible && query.data))
  )
    return (
      <LoadingStatus
        visible={queryPlaceholderVisible}
        label={t("common:empty.loading")}
      >
        <Skeleton
          className="h-64 w-full"
          style={{ visibility: queryPlaceholderVisible ? "visible" : "hidden" }}
        />
      </LoadingStatus>
    );
  // The server decides who may read or change features (`workspace:manage_settings`, or
  // `project:manage_settings` at the project, including a project-only grant), so a refusal says
  // so instead of reading as a failed load.
  if (query.error instanceof HttpError && query.error.status === 403)
    return (
      <Alert variant="info">
        <AlertTitle>{t("forbiddenTitle")}</AlertTitle>
        <AlertDescription>{t("forbidden")}</AlertDescription>
      </Alert>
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

  const conflict =
    save.error instanceof FeatureConflictError ? save.error : null;

  return (
    <div className="space-y-6">
      {confirmation && (
        <FeatureConfirmation
          change={confirmation}
          onClose={() => setConfirmation(null)}
          trigger={confirmationTrigger}
          onSave={async (token) => {
            try {
              return await save.mutateAsync({ change: confirmation, token });
            } catch (error) {
              if (
                error instanceof FeatureConflictError &&
                error.code === "version_conflict"
              )
                setConfirmation(null);
              throw error;
            }
          }}
        />
      )}
      {conflict ? (
        <Alert variant="warning" role="alert">
          <AlertTitle>
            {t(
              conflict.code === "feature_locked"
                ? "lockedConflictTitle"
                : "versionConflictTitle",
            )}
          </AlertTitle>
          <AlertDescription>
            {t(
              conflict.code === "feature_locked"
                ? "lockedConflict"
                : "versionConflict",
            )}
          </AlertDescription>
        </Alert>
      ) : save.isError ? (
        <Alert variant="error" role="alert">
          <AlertDescription>{t("saveFailed")}</AlertDescription>
        </Alert>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <p className="text-sm/5 font-medium text-foreground">
            {t(`${target.level}.title`)}
          </p>
          <p className="text-xs/4.5 text-muted-foreground">
            {t(`${target.level}.description`)}
          </p>
        </div>
        {target.level !== "instance" && overriddenCount > 0 ? (
          <Button
            type="button"
            variant={showOverridesOnly ? "secondary" : "outline"}
            size="sm"
            aria-pressed={showOverridesOnly}
            onClick={() => setOverridesOnly((current) => !current)}
          >
            <Layers className="size-4" aria-hidden="true" />
            {t("settings:featureFlagFilter.overridesOnly", {
              count: overriddenCount,
              defaultValue: `Overrides (${overriddenCount})`,
            })}
          </Button>
        ) : null}
      </div>

      {groupedRows.map((group) => {
        const headingId = `feature-group-${group.id}`;
        return (
          <section
            key={group.id}
            aria-labelledby={headingId}
            className="space-y-2.5"
          >
            <h2
              id={headingId}
              className="text-base/6 font-semibold tracking-tight"
            >
              {t(`settings:featureFlagGroups.${group.id}`)}
            </h2>
            <Card className="border border-border px-4 sm:px-5">
              <ul className="divide-y divide-border">
                {group.items.map(({ row, icon }) => (
                  <FeatureRowItem
                    key={row.key}
                    row={row}
                    icon={icon}
                    tileClass={group.tileClass}
                    level={target.level}
                    busy={save.isPending}
                    readOnly={readOnly}
                    onChange={(change, trigger) => {
                      if (
                        target.level === "instance" &&
                        row.key === "feature.security_confirmation" &&
                        ((row.enabled && change.enabled === false) ||
                          (row.locked && change.locked === false) ||
                          (!row.enabled && change.locked === true))
                      ) {
                        confirmationTrigger.current = trigger;
                        setConfirmation(change);
                      } else save.mutate({ change });
                    }}
                  />
                ))}
              </ul>
            </Card>
          </section>
        );
      })}
    </div>
  );
}

function FeatureRowItem({
  row,
  icon: Icon,
  tileClass,
  level,
  busy,
  readOnly,
  onChange,
}: {
  row: FeatureRow;
  icon: LucideIcon;
  tileClass: string;
  level: FeatureLevel["level"];
  busy: boolean;
  readOnly: boolean;
  onChange: (change: FeatureChange, trigger: HTMLElement | null) => void;
}) {
  const toggleRef = useRef<HTMLElement | null>(null);
  const lockRef = useRef<HTMLElement | null>(null);
  const { t } = useTranslation("featureFlags");
  const toggleId = `feature-${row.key}`;
  const lockId = `feature-lock-${row.key}`;
  // Base UI puts `id` on the hidden input, so the visible switch is named by aria-labelledby.
  const nameId = `feature-name-${row.key}`;
  const lockLabelId = `feature-lock-label-${row.key}`;
  const lockedBelow = level !== "instance" && row.locked;
  const securityInheritedOn =
    level === "workspace" &&
    row.key === "feature.security_confirmation" &&
    row.inherited?.enabled === true;
  const overridden = level !== "instance" && row.override != null;
  const lastChanged = row.updatedAt
    ? t("lastChanged", {
        who: row.updatedBy?.name ?? t("system"),
        when: formatDateTime(row.updatedAt),
      })
    : null;

  return (
    <li className="flex flex-col gap-3 py-4 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
      <div className="flex min-w-0 flex-1 items-start gap-3 sm:items-center sm:gap-3.5">
        <span
          aria-hidden="true"
          className={cn(
            "grid size-8 shrink-0 place-items-center rounded-[10px] sm:size-9",
            tileClass,
          )}
        >
          <Icon className="size-[18px]" />
        </span>
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <Label
              id={nameId}
              htmlFor={toggleId}
              className="text-sm/5 font-medium"
            >
              {t(`flags.${row.key}.name`)}
            </Label>
            {lockedBelow ? (
              <Badge variant="warning" size="sm">
                <Lock aria-hidden="true" />
                {t("lockedByInstance")}
              </Badge>
            ) : null}
            {level !== "instance" && !lockedBelow && overridden ? (
              <Badge variant="info" size="sm">
                {t("overridden")}
              </Badge>
            ) : null}
          </div>
          <p className="text-xs/4.5 text-muted-foreground">
            {t(`flags.${row.key}.description`)}
            {securityInheritedOn
              ? ` ${t("securityConfirmationInheritedOn")}`
              : null}
          </p>
          {lastChanged ? (
            <p className="text-xs/4.5 text-muted-foreground tabular-nums">
              {lastChanged}
            </p>
          ) : null}
        </div>
      </div>

      <div className="flex w-full shrink-0 flex-wrap items-center justify-end gap-3 pl-11 sm:w-auto sm:justify-end sm:gap-4 sm:pl-0">
        {level === "instance" ? (
          <div className="flex items-center gap-2">
            <Switch
              id={lockId}
              ref={lockRef}
              aria-labelledby={`${lockLabelId} ${nameId}`}
              checked={row.locked}
              disabled={busy || readOnly}
              onCheckedChange={(locked) =>
                onChange(
                  {
                    key: row.key,
                    locked,
                    expectedVersion: row.version,
                  },
                  lockRef.current,
                )
              }
            />
            <Label
              id={lockLabelId}
              htmlFor={lockId}
              className="text-xs/4.5 text-muted-foreground"
            >
              {t("lock")}
            </Label>
          </div>
        ) : overridden ? (
          <Button
            variant="ghost"
            size="sm"
            disabled={busy || readOnly || lockedBelow}
            onClick={() =>
              onChange(
                {
                  key: row.key,
                  enabled: null,
                  expectedVersion: row.version,
                },
                null,
              )
            }
          >
            {t("useInherited")}
          </Button>
        ) : !lockedBelow ? (
          <span className="mr-auto text-xs/4.5 text-muted-foreground sm:mr-0">
            {t("inheritedFrom", {
              source: t(`sources.${row.inherited?.source ?? "default"}`),
            })}
          </span>
        ) : null}
        <div className="flex items-center gap-2">
          <Switch
            id={toggleId}
            ref={toggleRef}
            aria-labelledby={nameId}
            checked={row.enabled}
            disabled={busy || readOnly || lockedBelow || securityInheritedOn}
            onCheckedChange={(enabled) =>
              onChange(
                { key: row.key, enabled, expectedVersion: row.version },
                toggleRef.current,
              )
            }
          />
          <Label
            htmlFor={toggleId}
            aria-hidden="true"
            className="min-w-6 text-xs/4.5 text-muted-foreground"
          >
            {t(row.enabled ? "stateOn" : "stateOff")}
          </Label>
        </div>
      </div>
    </li>
  );
}

function FeatureConfirmation({
  change,
  onClose,
  onSave,
  trigger,
}: {
  change: FeatureChange;
  onClose: () => void;
  trigger: React.RefObject<HTMLElement | null>;
  onSave: (token: string) => Promise<FeatureRow[]>;
}) {
  const { t } = useTranslation("identityConnections");
  const { t: featureText } = useTranslation("featureFlags");
  const action = useStepUpAction({
    operation: "instance_features_update",
    forceStepUpRequired: true,
  });
  async function submit() {
    const result = await action.run(
      { operation: "instance_features_update", changes: [change] },
      onSave,
    );
    if (result.ok) onClose();
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !action.busy) onClose();
      }}
    >
      <DialogContent
        closeLabel={t("signInMethods.cancel")}
        finalFocus={trigger}
      >
        <DialogHeader>
          <DialogTitle>
            {featureText("flags.feature.security_confirmation.name")}:{" "}
            {t("stepUp.title")}
          </DialogTitle>
          <DialogDescription>{t("stepUp.description")}</DialogDescription>
        </DialogHeader>
        <div className="space-y-4 px-6">
          <StepUpFields action={action} idPrefix="feature-confirmation" />
          <FailureAlert
            failure={action.failure}
            title={t("signInMethods.failed")}
          />
        </div>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={action.busy}
            onClick={onClose}
          >
            {t("signInMethods.cancel")}
          </Button>
          <Button
            type="button"
            disabled={!action.canRun || action.busy}
            onClick={() => void submit()}
          >
            {t("signInMethods.confirm")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
