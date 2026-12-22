import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiFetch } from "@taskdesk/libs";
import {
  Alert,
  AlertDescription,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Label,
  LoadingStatus,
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
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { getApiUrl } from "@/fetchers/get-api-url";
import {
  getEmailLinkHandoff,
  type CanonicalMentionPreference as Preference,
  type PreferenceSelector,
  saveCommentEmailPreference,
  saveMentionEmailPreference,
  saveTeamNotificationEmailPreference,
} from "@/fetchers/notification-preferences/canonical-mention-preference";
import useGetNotificationPreferences from "@/hooks/queries/notification-preferences/use-get-notification-preferences";
import { HttpError } from "@/lib/http-error";

type PreferenceKind = "mention" | "comment" | "teamNotification" | "assignment";
type ExactScope = "global" | "workspace" | "project";
type DigestCadence = "off" | "hourly" | "daily";
type EditablePreference = {
  eventKind: string;
  enabled: boolean;
  digest: DigestCadence;
  scope: ExactScope;
  scopeId: string | null;
  useHandoff?: boolean;
};
const STAFF_HANDOFF_EVENT_KINDS: ReadonlySet<string> = new Set([
  "work_item.mentioned",
  "work_item.commented",
  "automation.notification_sent",
  "report.export_ready",
  "work_item.assigned",
  "work_item.unassigned",
  "work_item.transitioned",
  "work_item.escalated",
  "work_item.due_soon",
  "work_item.overdue",
  "sla.at_risk",
  "sla.breached",
  "submission.replied",
  "submission.accepted",
  "submission.declined",
  "approval.requested",
  "approval.decided",
  "approval.expiring",
  "approval.expired",
  "approval.withdrawn",
  "webhook.auto_disabled",
  "budget.threshold_reached",
]);
const IMMEDIATE_ONLY_HANDOFF_EVENT_KINDS: ReadonlySet<string> = new Set([
  "work_item.mentioned",
  "approval.expiring",
  "sla.breached",
  "report.export_ready",
]);

function eventKindFallbackLabel(eventKind: string) {
  const words = eventKind
    .replaceAll(".", " ")
    .replaceAll("_", " ")
    .split(" ")
    .filter(Boolean);
  return words.length
    ? `${words[0][0]?.toUpperCase() ?? ""}${words[0]?.slice(1) ?? ""} ${words.slice(1).join(" ")}`
    : eventKind;
}

type PreferenceCopy = {
  enabled: string;
  digest: string;
  cadence: Record<"off" | "hourly" | "daily", string>;
  save: string;
  saved: string;
  saveFailed: string;
};

function handoffState(selector: PreferenceSelector | null | undefined): {
  enabled?: boolean;
  digest?: DigestCadence;
} {
  const value = selector as
    | (PreferenceSelector & { enabled?: unknown; digest?: unknown })
    | null
    | undefined;
  const digest = value?.digest;
  return {
    enabled: typeof value?.enabled === "boolean" ? value.enabled : undefined,
    digest:
      digest === "off" || digest === "hourly" || digest === "daily"
        ? digest
        : undefined,
  };
}
function validExactScope(selector: PreferenceSelector | null | undefined) {
  return Boolean(
    selector &&
      ((selector.scope === "global" && selector.scopeId === null) ||
        ((selector.scope === "workspace" || selector.scope === "project") &&
          typeof selector.scopeId === "string" &&
          selector.scopeId.length > 0)),
  );
}
function editablePreference(
  base: Preference,
  selector: PreferenceSelector | null | undefined,
): EditablePreference {
  const state = handoffState(selector);
  const exact = selector?.eventKind === base.eventKind;
  return {
    eventKind: base.eventKind,
    enabled: exact ? (state.enabled ?? base.enabled) : base.enabled,
    digest: exact ? (state.digest ?? base.digest) : base.digest,
    scope:
      exact && validExactScope(selector)
        ? (selector.scope as ExactScope)
        : "global",
    scopeId: exact && validExactScope(selector) ? selector.scopeId : null,
    useHandoff: exact,
  };
}
async function saveExactEmailPreference(
  preference: EditablePreference,
  input: { enabled: boolean; digest: "off" | "hourly" | "daily" },
) {
  const response = await apiFetch(getApiUrl("/notification-preferences"), {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      canonicalPreference: {
        eventKind: preference.eventKind,
        channel: "notify.email",
        scope: preference.scope,
        scopeId: preference.scopeId,
        enabled: input.enabled,
        digest: input.digest,
        useHandoff: true,
      },
    }),
  });
  if (!response.ok)
    throw new HttpError(response.status, "Unable to save email preference");
  return response.json();
}

export function CanonicalMentionPreference() {
  const { t } = useTranslation("notificationProvider");
  const preferences = useGetNotificationPreferences();
  const placeholderVisible = useDelayedPending(preferences.isLoading);
  const [notices, setNotices] = useState<Record<PreferenceKind, string | null>>(
    {
      mention: null,
      comment: null,
      teamNotification: null,
      assignment: null,
    },
  );
  const [announcement, setAnnouncement] = useState<{
    kind: PreferenceKind;
    message: string;
  } | null>(null);
  function updateNotice(kind: PreferenceKind, message: string | null) {
    setNotices((current) => ({ ...current, [kind]: message }));
    setAnnouncement((current) =>
      message ? { kind, message } : current?.kind === kind ? null : current,
    );
  }
  const handoff = useQuery({
    queryKey: ["notification-preferences", "email-link-handoff"],
    queryFn: getEmailLinkHandoff,
    retry: false,
    staleTime: 0,
  });
  const mentionTarget = useRef<HTMLDivElement>(null);
  const commentTarget = useRef<HTMLDivElement>(null);
  const teamNotificationTarget = useRef<HTMLDivElement>(null);
  const handoffOnlyTarget = useRef<HTMLDivElement>(null);
  const selector = handoff.data;
  const supportedHandoff = Boolean(
    selector &&
      STAFF_HANDOFF_EVENT_KINDS.has(selector.eventKind) &&
      selector.channel === "notify.email" &&
      validExactScope(selector) &&
      !(
        selector.eventKind === "report.export_ready" &&
        selector.scope === "global" &&
        selector.scopeId === null
      ),
  );
  useEffect(() => {
    if (supportedHandoff && !preferences.isLoading) {
      const target =
        selector?.eventKind === "work_item.commented"
          ? commentTarget.current
          : selector?.eventKind === "automation.notification_sent"
            ? teamNotificationTarget.current
            : selector?.eventKind === "work_item.mentioned"
              ? mentionTarget.current
              : handoffOnlyTarget.current;
      target?.focus({ preventScroll: true });
      target?.scrollIntoView?.({ block: "center" });
    }
  }, [supportedHandoff, preferences.isLoading, selector?.eventKind]);
  const preference = preferences.data?.canonicalPreferences?.find(
    (row) =>
      row.eventKind === "work_item.mentioned" &&
      row.channel === "notify.email" &&
      row.scope === "global" &&
      row.scopeId === null,
  );
  const commentPreference = preferences.data?.canonicalPreferences?.find(
    (row) =>
      row.eventKind === "work_item.commented" &&
      row.channel === "notify.email" &&
      row.scope === "global" &&
      row.scopeId === null,
  );
  const teamNotificationPreference =
    preferences.data?.canonicalPreferences?.find(
      (row) =>
        row.eventKind === "automation.notification_sent" &&
        row.channel === "notify.email" &&
        row.scope === "global" &&
        row.scopeId === null,
    );
  const exactSelector = supportedHandoff ? selector : null;
  const editableMentionPreference = preference
    ? editablePreference(preference, exactSelector)
    : null;
  const editableCommentPreference = commentPreference
    ? editablePreference(commentPreference, exactSelector)
    : null;
  const editableTeamNotificationPreference = teamNotificationPreference
    ? editablePreference(teamNotificationPreference, exactSelector)
    : null;
  const handoffOnlyState = handoffState(exactSelector);
  const handoffOnlyPreference =
    exactSelector &&
    exactSelector.eventKind !== "work_item.mentioned" &&
    exactSelector.eventKind !== "work_item.commented" &&
    exactSelector.eventKind !== "automation.notification_sent"
      ? {
          eventKind: exactSelector.eventKind,
          enabled: handoffOnlyState.enabled ?? true,
          digest: handoffOnlyState.digest ?? ("off" as const),
          scope: exactSelector.scope as ExactScope,
          scopeId: exactSelector.scopeId,
          useHandoff: true,
        }
      : null;
  const handoffOnlyKind = exactSelector?.eventKind ?? "";
  const handoffOnlyLabel = eventKindFallbackLabel(handoffOnlyKind);
  const handoffOnlyCopy: PreferenceCopy =
    handoffOnlyKind === "work_item.assigned"
      ? {
          enabled: t("settings:notificationsPage.eventTaskAssignments"),
          digest: t("comment.digest"),
          cadence: {
            off: t("comment.digestCadence.off"),
            hourly: t("comment.digestCadence.hourly"),
            daily: t("comment.digestCadence.daily"),
          },
          save: t("settings:notificationsPage.saveChanges"),
          saved: t("settings:notificationsPage.toastPreferencesSaved"),
          saveFailed: t(
            "settings:notificationsPage.toastPreferencesSaveFailed",
          ),
        }
      : {
          enabled: t(`emailEvent.${handoffOnlyKind}.enabled`, {
            defaultValue: `Email for ${handoffOnlyLabel}`,
          }),
          digest: t("comment.digest"),
          cadence: {
            off: t("comment.digestCadence.off"),
            hourly: t("comment.digestCadence.hourly"),
            daily: t("comment.digestCadence.daily"),
          },
          save: t("settings:notificationsPage.saveChanges"),
          saved: t("settings:notificationsPage.toastPreferencesSaved"),
          saveFailed: t(
            "settings:notificationsPage.toastPreferencesSaveFailed",
          ),
        };
  return (
    <div className="space-y-4">
      <LoadingStatus
        visible={
          placeholderVisible &&
          !preferences.isError &&
          (preferences.isLoading ||
            Boolean(
              preference || teamNotificationPreference || commentPreference,
            ))
        }
        label={t("common:empty.loading")}
      >
        {null}
      </LoadingStatus>
      <span className="sr-only" role="status" aria-atomic="true">
        {announcement?.message ?? ""}
      </span>
      {handoffOnlyPreference ? (
        <div
          ref={handoffOnlyTarget}
          tabIndex={-1}
          className="rounded-lg ring-2 ring-ring"
        >
          <Card>
            <CardHeader className="p-4">
              <CardTitle>
                {handoffOnlyKind === "work_item.assigned"
                  ? t("settings:notificationsPage.eventTaskAssignments")
                  : t(`emailEvent.${handoffOnlyKind}.title`, {
                      defaultValue: `${handoffOnlyLabel} emails`,
                    })}
              </CardTitle>
              <CardDescription>
                {handoffOnlyKind === "work_item.assigned"
                  ? t("settings:notificationsPage.eventPreferencesDescription")
                  : t(`emailEvent.${handoffOnlyKind}.description`, {
                      defaultValue: `Choose how ${handoffOnlyLabel} email is delivered.`,
                    })}
              </CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <MentionEmailForm
                key={`${handoffOnlyPreference.scope}:${handoffOnlyPreference.scopeId ?? ""}:${handoffOnlyPreference.enabled}:${handoffOnlyPreference.digest}`}
                preference={handoffOnlyPreference}
                kind="assignment"
                notice={notices.assignment}
                onNotice={(message) => updateNotice("assignment", message)}
                copyOverride={handoffOnlyCopy}
              />
            </CardContent>
          </Card>
        </div>
      ) : null}
      <div
        ref={mentionTarget}
        tabIndex={-1}
        className={
          supportedHandoff && selector?.eventKind === "work_item.mentioned"
            ? "rounded-lg ring-2 ring-ring"
            : undefined
        }
      >
        <Card>
          <CardHeader className="p-4">
            <CardTitle>{t("mention.title")}</CardTitle>
            <CardDescription>{t("mention.description")}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            {selector &&
              !supportedHandoff &&
              selector.eventKind !== "report.export_ready" && (
                <Alert>
                  <AlertDescription>
                    {t("mention.unsupported")}
                  </AlertDescription>
                </Alert>
              )}
            {handoff.isError && (
              <Alert>
                <AlertDescription>
                  {t("mention.linkUnavailable")}
                </AlertDescription>
              </Alert>
            )}
            {!preferences.isError &&
            (preferences.isLoading || (placeholderVisible && preference)) ? (
              <Skeleton
                aria-hidden="true"
                className="h-12 w-full"
                style={{
                  visibility: placeholderVisible ? "visible" : "hidden",
                }}
              />
            ) : preferences.isError || !editableMentionPreference ? (
              <Alert variant="error">
                <AlertDescription>{t("mention.unavailable")}</AlertDescription>
                <Button
                  variant="outline"
                  onClick={() => void preferences.refetch()}
                >
                  {t("retry")}
                </Button>
              </Alert>
            ) : (
              <MentionEmailForm
                key={`${editableMentionPreference.scope}:${editableMentionPreference.scopeId ?? ""}:${editableMentionPreference.enabled}:${editableMentionPreference.digest}`}
                preference={editableMentionPreference}
                kind="mention"
                notice={notices.mention}
                onNotice={(message) => updateNotice("mention", message)}
              />
            )}
          </CardContent>
        </Card>
      </div>
      <div
        ref={teamNotificationTarget}
        tabIndex={-1}
        className={
          supportedHandoff &&
          selector?.eventKind === "automation.notification_sent"
            ? "rounded-lg ring-2 ring-ring"
            : undefined
        }
      >
        <Card>
          <CardHeader className="p-4">
            <CardTitle>{t("teamNotification.title")}</CardTitle>
            <CardDescription>
              {t("teamNotification.description")}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            {!preferences.isError &&
            (preferences.isLoading ||
              (placeholderVisible && teamNotificationPreference)) ? (
              <Skeleton
                aria-hidden="true"
                className="h-12 w-full"
                style={{
                  visibility: placeholderVisible ? "visible" : "hidden",
                }}
              />
            ) : preferences.isError || !editableTeamNotificationPreference ? (
              <Alert variant="error">
                <AlertDescription>{t("mention.unavailable")}</AlertDescription>
              </Alert>
            ) : (
              <MentionEmailForm
                key={`${editableTeamNotificationPreference.scope}:${editableTeamNotificationPreference.scopeId ?? ""}:${editableTeamNotificationPreference.enabled}:${editableTeamNotificationPreference.digest}`}
                preference={editableTeamNotificationPreference}
                kind="teamNotification"
                notice={notices.teamNotification}
                onNotice={(message) =>
                  updateNotice("teamNotification", message)
                }
              />
            )}
          </CardContent>
        </Card>
      </div>
      <div
        ref={commentTarget}
        tabIndex={-1}
        className={
          supportedHandoff && selector?.eventKind === "work_item.commented"
            ? "rounded-lg ring-2 ring-ring"
            : undefined
        }
      >
        <Card>
          <CardHeader className="p-4">
            <CardTitle>{t("comment.title")}</CardTitle>
            <CardDescription>{t("comment.description")}</CardDescription>
          </CardHeader>
          <CardContent>
            {!preferences.isError &&
            (preferences.isLoading ||
              (placeholderVisible && commentPreference)) ? (
              <Skeleton
                aria-hidden="true"
                className="h-12 w-full"
                style={{
                  visibility: placeholderVisible ? "visible" : "hidden",
                }}
              />
            ) : preferences.isError || !editableCommentPreference ? (
              <Alert variant="error">
                <AlertDescription>{t("mention.unavailable")}</AlertDescription>
              </Alert>
            ) : (
              <MentionEmailForm
                key={`${editableCommentPreference.scope}:${editableCommentPreference.scopeId ?? ""}:${editableCommentPreference.enabled}:${editableCommentPreference.digest}`}
                preference={editableCommentPreference}
                kind="comment"
                notice={notices.comment}
                onNotice={(message) => updateNotice("comment", message)}
              />
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
function MentionEmailForm({
  preference,
  kind,
  notice,
  onNotice,
  copyOverride,
}: {
  preference: EditablePreference;
  kind: PreferenceKind;
  notice: string | null;
  onNotice: (message: string | null) => void;
  copyOverride?: PreferenceCopy;
}) {
  const { t } = useTranslation("notificationProvider");
  const queryClient = useQueryClient();
  const [enabled, setEnabled] = useState(preference.enabled);
  const [digest, setDigest] = useState(preference.digest);
  const copy = copyOverride ?? {
    enabled: t(`${kind}.enabled`),
    digest: t(`${kind}.digest`),
    cadence: {
      off: t(`${kind}.digestCadence.off`),
      hourly: t(`${kind}.digestCadence.hourly`),
      daily: t(`${kind}.digestCadence.daily`),
    },
    save: t(`${kind}.save`),
    saved: t(`${kind}.saved`),
    saveFailed: t(`${kind}.saveFailed`),
  };
  const exactSave = (input: {
    enabled: boolean;
    digest: "off" | "hourly" | "daily";
  }) => saveExactEmailPreference(preference, input);
  const digestEditable = !IMMEDIATE_ONLY_HANDOFF_EVENT_KINDS.has(
    preference.eventKind,
  );
  const savePreference = preference.useHandoff
    ? exactSave
    : preference.eventKind === "work_item.commented"
      ? saveCommentEmailPreference
      : preference.eventKind === "automation.notification_sent"
        ? saveTeamNotificationEmailPreference
        : saveMentionEmailPreference;
  const mutation = useMutation({
    mutationFn: (input: {
      enabled: boolean;
      digest: "off" | "hourly" | "daily";
    }) => savePreference(input),
    meta: {
      audits: {
        targets: () => [
          { kind: "self", audience: "staff", section: "notifications" },
        ],
      },
    },
  });
  return (
    <form
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (mutation.isPending) return;
        mutation.mutate(
          { enabled, digest },
          {
            onSuccess: async () => {
              await queryClient.invalidateQueries({
                queryKey: ["notification-preferences"],
              });
              onNotice(copy.saved);
            },
          },
        );
      }}
    >
      <div className="flex items-center gap-3">
        <Switch
          id={`${kind}-email-enabled`}
          checked={enabled}
          disabled={mutation.isPending}
          onCheckedChange={(value) => {
            setEnabled(value);
            onNotice(null);
          }}
        />
        <Label htmlFor={`${kind}-email-enabled`}>{copy.enabled}</Label>
      </div>
      {digestEditable ? (
        <div className="space-y-2">
          <Label htmlFor={`${kind}-email-digest`}>{copy.digest}</Label>
          <Select
            value={digest}
            onValueChange={(value) => {
              if (value === "off" || value === "hourly" || value === "daily") {
                setDigest(value);
                onNotice(null);
              }
            }}
            disabled={mutation.isPending || !enabled}
          >
            <SelectTrigger id={`${kind}-email-digest`}>
              <SelectValue>{copy.cadence[digest]}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="off">{copy.cadence.off}</SelectItem>
              <SelectItem value="hourly">{copy.cadence.hourly}</SelectItem>
              <SelectItem value="daily">{copy.cadence.daily}</SelectItem>
            </SelectContent>
          </Select>
        </div>
      ) : kind === "mention" ? (
        <p className="text-sm text-muted-foreground">
          {t("mention.urgentBypass")}
        </p>
      ) : null}
      <p className="text-sm text-muted-foreground">
        {t("mention.providerRequired")}
      </p>
      {mutation.isError && (
        <p role="alert" className="text-sm text-destructive">
          {copy.saveFailed}
        </p>
      )}
      {notice && <p className="text-sm">{notice}</p>}
      <SaveButton
        type="submit"
        pending={mutation.isPending}
        success={mutation.isSuccess}
        savedLabel={t("common:actions.saved")}
        workingLabel={t("common:actions.saving")}
        announceSuccess={false}
        disabled={
          !mutation.isPending &&
          enabled === preference.enabled &&
          digest === preference.digest
        }
      >
        {copy.save}
      </SaveButton>
    </form>
  );
}
