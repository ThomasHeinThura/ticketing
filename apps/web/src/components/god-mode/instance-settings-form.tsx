import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Input,
  Label,
  LoadingStatus,
  SAVE_FEEDBACK_HOLD_MS,
  SaveButton,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  Switch,
  useDelayedPending,
} from "@taskdesk/ui";
import {
  lazy,
  Suspense,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { SettingsRow } from "@/components/settings/settings-row";
import { TerminologyEditor } from "@/components/settings/terminology-editor";
import {
  getInstanceSettings,
  type InstanceSettings,
  InstanceSettingsConflictError,
  type InstanceSettingsResponse,
  patchInstanceSettings,
} from "@/fetchers/god-mode/instance-settings";
import type { HistoryTarget } from "@/hooks/queries/settings/use-settings-history";
import { authClient } from "@/lib/auth-client";
import { formatDateTime } from "@/lib/format";

const SettingsHistory = lazy(() =>
  import("@/components/settings/settings-history").then((m) => ({
    default: m.SettingsHistory,
  })),
);

/** Prefix of every browser session's settings entry. */
const queryKey = ["instance", "settings"] as const;

/** The IANA zones this browser knows, with UTC first. */
function timezoneOptions(current: string): string[] {
  const supported =
    typeof Intl.supportedValuesOf === "function"
      ? Intl.supportedValuesOf("timeZone")
      : [];
  return [...new Set(["UTC", current, ...supported])];
}

type Draft = Record<
  Exclude<
    keyof InstanceSettings,
    | "attachmentAllowedExtensions"
    | "timezone"
    | "anonymousRateLimitWindowMs"
    | "cspMode"
    | "workspaceManagersMayCreateOrganisations"
  >,
  string
> & {
  workspaceManagersMayCreateOrganisations: boolean;
  timezone: string;
  attachmentAllowedExtensions: string;
  anonymousRateLimitWindowMinutes: string;
  cspMode: InstanceSettings["cspMode"];
};

function toDraft(settings: InstanceSettings): Draft {
  return {
    approvalDefaultExpiryDays: String(settings.approvalDefaultExpiryDays),
    clarificationWindowDays: String(settings.clarificationWindowDays),
    reopenWindowDays: String(settings.reopenWindowDays),
    notificationRetentionDays: String(settings.notificationRetentionDays),
    cspMode: settings.cspMode,
    invitationLifetimeHours: String(settings.invitationLifetimeHours),
    customerInvitationCreateWindowMinutes: String(
      settings.customerInvitationCreateWindowMinutes,
    ),
    customerInvitationPerInviterLimit: String(
      settings.customerInvitationPerInviterLimit,
    ),
    customerInvitationPerOrganisationLimit: String(
      settings.customerInvitationPerOrganisationLimit,
    ),
    customerInvitationResendCooldownSeconds: String(
      settings.customerInvitationResendCooldownSeconds,
    ),
    anonymousRateLimitWindowMinutes: String(
      settings.anonymousRateLimitWindowMs / 60_000,
    ),
    anonymousRateLimitMax: String(settings.anonymousRateLimitMax),
    mcpWriteCeilingPerMinute: String(settings.mcpWriteCeilingPerMinute),
    apiKeyBurstThreshold: String(settings.apiKeyBurstThreshold),
    portalSubmissionDailyCap: String(settings.portalSubmissionDailyCap),
    workspaceManagersMayCreateOrganisations:
      settings.workspaceManagersMayCreateOrganisations,
    workspaceOrganisationCap: String(settings.workspaceOrganisationCap),
    timezone: settings.timezone,
    attachmentMaxBytes: String(settings.attachmentMaxBytes),
    attachmentMaxPerItem: String(settings.attachmentMaxPerItem),
    attachmentAllowedExtensions:
      settings.attachmentAllowedExtensions.join(", "),
  };
}

const numericKeys = [
  "approvalDefaultExpiryDays",
  "clarificationWindowDays",
  "reopenWindowDays",
  "notificationRetentionDays",
  "invitationLifetimeHours",
  "customerInvitationCreateWindowMinutes",
  "customerInvitationPerInviterLimit",
  "customerInvitationPerOrganisationLimit",
  "customerInvitationResendCooldownSeconds",
  "anonymousRateLimitMax",
  "mcpWriteCeilingPerMinute",
  "apiKeyBurstThreshold",
  "portalSubmissionDailyCap",
  "workspaceOrganisationCap",
  "attachmentMaxBytes",
  "attachmentMaxPerItem",
] as const;

/** Only the keys that differ from what was loaded are sent. */
function diff(
  original: InstanceSettings,
  draft: Draft,
): Partial<InstanceSettings> {
  const changes: Partial<InstanceSettings> = {};
  for (const key of numericKeys) {
    const value = Number(draft[key]);
    if (value !== original[key]) changes[key] = value;
  }
  const windowMs = Number(draft.anonymousRateLimitWindowMinutes) * 60_000;
  if (windowMs !== original.anonymousRateLimitWindowMs)
    changes.anonymousRateLimitWindowMs = windowMs;
  if (draft.timezone !== original.timezone) changes.timezone = draft.timezone;
  if (draft.cspMode !== original.cspMode) changes.cspMode = draft.cspMode;
  if (
    draft.workspaceManagersMayCreateOrganisations !==
    original.workspaceManagersMayCreateOrganisations
  )
    changes.workspaceManagersMayCreateOrganisations =
      draft.workspaceManagersMayCreateOrganisations;
  const extensions = draft.attachmentAllowedExtensions
    .split(/[\s,]+/u)
    .map((value) => value.trim().replace(/^\./u, "").toLowerCase())
    .filter(Boolean);
  if (extensions.join(",") !== original.attachmentAllowedExtensions.join(","))
    changes.attachmentAllowedExtensions = extensions;
  return changes;
}

type SettingsScope = { userId: string; sessionId: string };

/**
 * The browser user and session the settings belong to: they scope the read, the write result and
 * the draft, so another session's answer or draft can never stand in for this one's.
 */
function useSettingsScope(): SettingsScope | null {
  const { data: session } = authClient.useSession();
  const userId = session?.user?.id;
  const sessionId = session?.session?.id;
  return userId && sessionId ? { userId, sessionId } : null;
}

const scopeKey = (scope: SettingsScope | null) =>
  scope ? `${scope.userId}:${scope.sessionId}` : null;

export function InstanceSettingsForm() {
  const { t } = useTranslation("godModeSettings");
  const scope = useSettingsScope();
  const scopeId = scopeKey(scope);
  // Which scope the Saved feedback belongs to: a late answer for another session never shows here.
  const [completedFor, setCompletedFor] = useState<string | null>(null);
  const completed = completedFor !== null && completedFor === scopeId;
  // The conflict notice outlives the fields remount a newer version causes; it clears at the next edit or save.
  const [conflictFor, setConflictFor] = useState<string | null>(null);
  const conflict = conflictFor !== null && conflictFor === scopeId;
  // Callbacks of an earlier session's save run with stale closures: they are admitted by the scope that is committed when they run.
  const currentScope = useRef(scopeId);
  useLayoutEffect(() => {
    currentScope.current = scopeId;
  }, [scopeId]);
  const ifCurrent =
    (setter: (scope: string | null) => void) => (saved: string | null) => {
      if (saved === currentScope.current) setter(saved);
    };
  useEffect(() => {
    if (!completedFor) return;
    const timer = setTimeout(
      () => setCompletedFor(null),
      SAVE_FEEDBACK_HOLD_MS,
    );
    return () => clearTimeout(timer);
  }, [completedFor]);
  const settingsKey = [
    ...queryKey,
    scope?.userId ?? null,
    scope?.sessionId ?? null,
  ] as const;
  const query = useQuery({
    queryKey: settingsKey,
    queryFn: getInstanceSettings,
    // No read without a browser session: the identity scopes the entry.
    enabled: scope !== null,
    retry: false,
  });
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
  return (
    <div className="space-y-6">
      <SettingsFields
        key={`${scopeId}:${query.data.updatedAt}`}
        loaded={query.data}
        scopeId={scopeId}
        settingsKey={settingsKey}
        completed={completed}
        conflict={conflict}
        onStart={() => {
          setCompletedFor(null);
          setConflictFor(null);
        }}
        onEdit={() => setConflictFor(null)}
        onSaved={ifCurrent(setCompletedFor)}
        onConflict={ifCurrent(setConflictFor)}
      />
      {/* Mounted only after the settings read succeeded; outside the keyed fields so a save does not remount it. */}
      <Suspense fallback={null}>
        <SettingsHistory
          target={{
            kind: "entity",
            type: "instance",
            id: "singleton",
            scope: { kind: "instance" },
          }}
        />
      </Suspense>
      <TerminologyEditor target={{ scope: "instance" }} />
    </div>
  );
}

type SaveVariables = {
  scopeId: string | null;
  settingsKey: readonly unknown[];
};

function SettingsFields({
  loaded,
  scopeId,
  settingsKey,
  completed,
  conflict,
  onStart,
  onEdit,
  onSaved,
  onConflict,
}: {
  loaded: InstanceSettingsResponse;
  scopeId: string | null;
  settingsKey: readonly unknown[];
  completed: boolean;
  conflict: boolean;
  onStart: () => void;
  onEdit: () => void;
  onSaved: (scopeId: string | null) => void;
  onConflict: (scopeId: string | null) => void;
}) {
  const { t } = useTranslation("godModeSettings");
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState(() => toDraft(loaded.settings));
  const zones = useMemo(
    () => timezoneOptions(loaded.settings.timezone),
    [loaded.settings.timezone],
  );
  const cspModeOptions = [
    {
      value: "report_only" as const,
      label: t("cspModeOptions.reportOnly"),
    },
    { value: "enforce" as const, label: t("cspModeOptions.enforce") },
  ];
  const changes = diff(loaded.settings, draft);
  const dirty = Object.keys(changes).length > 0;
  const capValue = Number(draft.workspaceOrganisationCap);
  const capInvalid =
    !Number.isInteger(capValue) || capValue < 1 || capValue > 1000;
  const save = useMutation({
    // The session scope is captured when the write starts, so a later session change cannot
    // redirect the result or the Saved feedback.
    meta: {
      audits: {
        targets: (): HistoryTarget[] => [
          {
            kind: "entity",
            type: "instance",
            id: "singleton",
            scope: { kind: "instance" },
          },
        ],
      },
    },
    mutationFn: (_captured: SaveVariables) =>
      patchInstanceSettings({ expectedUpdatedAt: loaded.updatedAt, changes }),
    onSuccess: (next, { scopeId: savedScope, settingsKey: savedKey }) => {
      queryClient.setQueryData(savedKey, next);
      void queryClient.invalidateQueries({ queryKey: ["config"] });
      onSaved(savedScope);
    },
    // Only the submitting session's entry: a late conflict must not refetch another session's form.
    onError: (error, { settingsKey: savedKey, scopeId: savedScope }) => {
      if (error instanceof InstanceSettingsConflictError) {
        onConflict(savedScope);
        void queryClient.invalidateQueries({
          queryKey: savedKey,
          exact: true,
        });
      }
    },
  });

  function set<K extends keyof Draft>(key: K, value: Draft[K]) {
    setDraft((previous) => ({ ...previous, [key]: value }));
    save.reset();
    onEdit();
  }
  function numberField(
    key: (typeof numericKeys)[number],
    min: number,
    max?: number,
  ) {
    return (
      <SettingsRow
        label={t(`fields.${key}.label`)}
        description={t(`fields.${key}.help`)}
        htmlFor={`setting-${key}`}
      >
        <Input
          id={`setting-${key}`}
          type="number"
          min={min}
          max={max}
          value={draft[key]}
          disabled={save.isPending}
          onChange={(event) => set(key, event.target.value)}
        />
      </SettingsRow>
    );
  }

  return (
    <form
      className="space-y-6 xl:grid xl:grid-cols-[12rem_minmax(0,1fr)] xl:gap-6 xl:space-y-0"
      onSubmit={(event) => {
        event.preventDefault();
        if (dirty && !capInvalid && !save.isPending) {
          onStart();
          save.mutate({ scopeId, settingsKey });
        }
      }}
    >
      <nav aria-label={t("general.title")} className="hidden xl:block">
        <ul className="sticky top-4 space-y-2 text-sm">
          {[
            ["locale", "general.title"],
            ["security", "contentSecurityPolicy.title"],
            ["access", "anonymousRateLimit.title"],
            ["invitations", "invitationLimits.title"],
            ["organisations", "workspaceOrganisations.title"],
            ["integrations", "mcpRateLimit.title"],
            ["windows", "windows.title"],
            ["attachments", "attachments.title"],
          ].map(([id, key]) => (
            <li key={id}>
              <a
                className="text-muted-foreground hover:text-foreground"
                href={`#${id}`}
              >
                {t(key)}
              </a>
            </li>
          ))}
        </ul>
      </nav>
      <div className="min-w-0 space-y-6">
        {conflict ? (
          <Alert variant="warning" role="alert">
            <AlertTitle>{t("conflictTitle")}</AlertTitle>
            <AlertDescription>{t("conflict")}</AlertDescription>
          </Alert>
        ) : save.isError ? (
          <Alert variant="error" role="alert">
            <AlertDescription>{t("saveFailed")}</AlertDescription>
          </Alert>
        ) : null}

        <Card id="locale">
          <CardHeader>
            <CardTitle>{t("general.title")}</CardTitle>
            <CardDescription>{t("general.description")}</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="setting-timezone">
                {t("fields.timezone.label")}
              </Label>
              <Select
                value={draft.timezone}
                onValueChange={(value) => value && set("timezone", value)}
                disabled={save.isPending}
              >
                <SelectTrigger id="setting-timezone">
                  <SelectValue>{draft.timezone}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {zones.map((zone) => (
                    <SelectItem key={zone} value={zone}>
                      {zone}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-muted-foreground text-xs">
                {t("fields.timezone.help")}
              </p>
            </div>
            {numberField("notificationRetentionDays", 1)}
          </CardContent>
        </Card>

        <Card id="security">
          <CardHeader>
            <CardTitle>{t("contentSecurityPolicy.title")}</CardTitle>
            <CardDescription>
              {t("contentSecurityPolicy.description")}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="max-w-xl space-y-2">
              <Label htmlFor="setting-cspMode">
                {t("fields.cspMode.label")}
              </Label>
              <Select
                items={cspModeOptions}
                value={draft.cspMode}
                onValueChange={(value) => {
                  if (value === "report_only" || value === "enforce")
                    set("cspMode", value);
                }}
                disabled={save.isPending}
              >
                <SelectTrigger id="setting-cspMode">
                  <SelectValue>
                    {t(
                      draft.cspMode === "report_only"
                        ? "cspModeOptions.reportOnly"
                        : "cspModeOptions.enforce",
                    )}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="report_only">
                    {t("cspModeOptions.reportOnly")}
                  </SelectItem>
                  <SelectItem value="enforce">
                    {t("cspModeOptions.enforce")}
                  </SelectItem>
                </SelectContent>
              </Select>
              <p className="text-muted-foreground text-xs">
                {t("fields.cspMode.help")}
              </p>
            </div>
          </CardContent>
        </Card>

        <Card id="access">
          <CardHeader>
            <CardTitle>{t("anonymousRateLimit.title")}</CardTitle>
            <CardDescription>
              {t("anonymousRateLimit.description")}
            </CardDescription>
          </CardHeader>
          <CardContent className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="setting-anonymousRateLimitWindowMinutes">
                {t("fields.anonymousRateLimitWindowMinutes.label")}
              </Label>
              <Input
                id="setting-anonymousRateLimitWindowMinutes"
                type="number"
                min={1}
                max={1440}
                step={1}
                value={draft.anonymousRateLimitWindowMinutes}
                disabled={save.isPending}
                onChange={(event) =>
                  set("anonymousRateLimitWindowMinutes", event.target.value)
                }
              />
              <p className="text-muted-foreground text-xs">
                {t("fields.anonymousRateLimitWindowMinutes.help")}
              </p>
            </div>
            {numberField("anonymousRateLimitMax", 1, 10_000)}
          </CardContent>
        </Card>

        <Card id="invitations">
          <CardHeader>
            <CardTitle>{t("invitationLimits.title")}</CardTitle>
            <CardDescription>
              {t("invitationLimits.description")}
            </CardDescription>
          </CardHeader>
          <CardContent className="grid gap-4 sm:grid-cols-2">
            {numberField("invitationLifetimeHours", 1, 720)}
            {numberField("customerInvitationCreateWindowMinutes", 1, 1440)}
            {numberField("customerInvitationPerInviterLimit", 1, 10_000)}
            {numberField("customerInvitationPerOrganisationLimit", 1, 10_000)}
            {numberField("customerInvitationResendCooldownSeconds", 1, 86_400)}
          </CardContent>
        </Card>

        <Card id="organisations">
          <CardHeader>
            <CardTitle>{t("workspaceOrganisations.title")}</CardTitle>
            <CardDescription>
              {t("workspaceOrganisations.description")}
            </CardDescription>
          </CardHeader>
          <CardContent className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-2">
              <div className="flex items-center gap-3">
                <Switch
                  id="setting-workspaceManagersMayCreateOrganisations"
                  checked={draft.workspaceManagersMayCreateOrganisations}
                  disabled={save.isPending}
                  onCheckedChange={(checked) =>
                    set("workspaceManagersMayCreateOrganisations", checked)
                  }
                />
                <Label htmlFor="setting-workspaceManagersMayCreateOrganisations">
                  {t("fields.workspaceManagersMayCreateOrganisations.label")}
                </Label>
              </div>
              <p className="text-muted-foreground text-xs">
                {t("fields.workspaceManagersMayCreateOrganisations.help")}
              </p>
            </div>
            <div className="space-y-2">
              <Label htmlFor="setting-workspaceOrganisationCap">
                {t("fields.workspaceOrganisationCap.label")}
              </Label>
              <Input
                id="setting-workspaceOrganisationCap"
                type="number"
                min={1}
                max={1000}
                value={draft.workspaceOrganisationCap}
                aria-invalid={capInvalid}
                disabled={save.isPending}
                onChange={(event) =>
                  set("workspaceOrganisationCap", event.target.value)
                }
              />
              <p
                className={
                  capInvalid
                    ? "text-destructive text-xs"
                    : "text-muted-foreground text-xs"
                }
              >
                {t(
                  capInvalid
                    ? "fields.workspaceOrganisationCap.invalid"
                    : "fields.workspaceOrganisationCap.help",
                )}
              </p>
            </div>
          </CardContent>
        </Card>

        <Card id="integrations">
          <CardHeader>
            <CardTitle>{t("mcpRateLimit.title")}</CardTitle>
            <CardDescription>{t("mcpRateLimit.description")}</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-4 sm:grid-cols-2">
            {numberField("mcpWriteCeilingPerMinute", 1, 100)}
            {numberField("apiKeyBurstThreshold", 1, 100_000)}
          </CardContent>
        </Card>

        <Card id="windows">
          <CardHeader>
            <CardTitle>{t("windows.title")}</CardTitle>
            <CardDescription>{t("windows.description")}</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-4 sm:grid-cols-3">
            {numberField("approvalDefaultExpiryDays", 1)}
            {numberField("clarificationWindowDays", 1)}
            {numberField("reopenWindowDays", 1)}
            {numberField("portalSubmissionDailyCap", 1, 1000)}
          </CardContent>
        </Card>

        <Card id="attachments">
          <CardHeader>
            <CardTitle>{t("attachments.title")}</CardTitle>
            <CardDescription>{t("attachments.description")}</CardDescription>
          </CardHeader>
          <CardContent className="grid gap-4 sm:grid-cols-2">
            {numberField("attachmentMaxBytes", 1024)}
            {numberField("attachmentMaxPerItem", 1)}
            <div className="space-y-2 sm:col-span-2">
              <Label htmlFor="setting-extensions">
                {t("fields.attachmentAllowedExtensions.label")}
              </Label>
              <Input
                id="setting-extensions"
                value={draft.attachmentAllowedExtensions}
                disabled={save.isPending}
                onChange={(event) =>
                  set("attachmentAllowedExtensions", event.target.value)
                }
              />
              <p className="text-muted-foreground text-xs">
                {t("fields.attachmentAllowedExtensions.help")}
              </p>
            </div>
          </CardContent>
        </Card>

        <div className="flex flex-wrap items-center gap-3">
          <SaveButton
            type="submit"
            disabled={(!dirty || capInvalid) && !save.isPending}
            pending={save.isPending}
            success={completed}
            retainedSuccess
            savedLabel={t("common:actions.saved")}
            workingLabel={t("common:actions.saving")}
          >
            {t("save")}
          </SaveButton>
          <p className="text-muted-foreground text-xs">
            {t("lastChanged", { when: formatDateTime(loaded.updatedAt) })}
          </p>
        </div>
      </div>
    </form>
  );
}
