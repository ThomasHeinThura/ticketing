import { Link } from "@tanstack/react-router";
import {
  Alert,
  AlertDescription,
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
  AlertTitle,
  Button,
  SaveButton,
  Skeleton,
  useDelayedPending,
} from "@taskdesk/ui";
import { ArrowLeft, RefreshCw } from "lucide-react";
import { lazy, Suspense } from "react";
import type { UseFormReturn } from "react-hook-form";
import { useTranslation } from "react-i18next";
import { NoAccessPage } from "@/components/common/page-states";
import PageTitle from "@/components/page-title";
import { CalendarDetailsCard } from "@/components/service-calendar/calendar-details-card";
import {
  CalendarUsageCard,
  CalendarUsageCounts,
} from "@/components/service-calendar/calendar-usage-card";
import { CoveragePreviewCard } from "@/components/service-calendar/coverage-preview-card";
import { HolidayListCard } from "@/components/service-calendar/holiday-list-card";
import { WeeklyCoverCard } from "@/components/service-calendar/weekly-cover-card";
import { isForbiddenError } from "@/components/settings/settings-access";
import { SettingsAccessPage } from "@/components/settings/settings-access-page";
import type { ServiceCalendar } from "@/fetchers/service-calendar";
import type {
  CalendarMetadata,
  useServiceCalendarEditor,
} from "@/hooks/use-service-calendar-editor";
import { routes } from "@/lib/routes";

const SettingsHistory = lazy(() =>
  import("@/components/settings/settings-history").then((m) => ({
    default: m.SettingsHistory,
  })),
);

type EditorState = ReturnType<typeof useServiceCalendarEditor>;

export function ServiceCalendarEditorView({
  state,
  isNew,
  year,
  form,
  onYearChange,
}: {
  state: EditorState;
  isNew: boolean;
  year: number;
  form: UseFormReturn<CalendarMetadata>;
  onYearChange: (year: number) => void;
}) {
  const { t } = useTranslation("serviceCalendars");
  const { calendar, loading, isCalendarError, refetchCalendar, saving } = state;

  const placeholderVisible = useDelayedPending(loading);
  if (isForbiddenError(state.calendarError)) {
    if (state.capabilityCheckFailed || state.isCheckingPermissions)
      return (
        <SettingsAccessPage
          access={state.capabilityCheckFailed ? "error" : "checking"}
          titleKey="serviceCalendars:editor.pageTitle"
          title={isNew ? t("editor.newTitle") : calendar?.name}
        />
      );
    return <NoAccessPage />;
  }

  if (
    !isCalendarError &&
    (loading || (placeholderVisible && (isNew || calendar)))
  ) {
    return (
      <div className="flex h-full w-full min-w-0 flex-col gap-4 overflow-y-auto p-6">
        <PageTitle title={t("editor.pageTitle")} />
        <h1 className="sr-only">
          {isNew ? t("editor.newTitle") : t("editor.pageTitle")}
        </h1>
        <div
          role="status"
          aria-label={t("editor.loading")}
          style={{ visibility: placeholderVisible ? "visible" : "hidden" }}
        >
          <Skeleton className="h-12 w-2/3" />
          <Skeleton className="mt-4 h-72 w-full" />
        </div>
      </div>
    );
  }

  if (!isNew && (isCalendarError || !calendar)) {
    return (
      <div className="flex h-full w-full min-w-0 flex-col gap-4 overflow-y-auto p-6">
        <PageTitle title={t("editor.pageTitle")} />
        <h1 className="sr-only">{t("editor.loadErrorTitle")}</h1>
        <Alert variant="error">
          <AlertTitle>{t("editor.loadErrorTitle")}</AlertTitle>
          <AlertDescription>
            {t("editor.loadErrorDescription")}
            <Button className="w-fit" onClick={() => void refetchCalendar()}>
              <RefreshCw aria-hidden="true" />
              {t("editor.retry")}
            </Button>
            <Button
              className="w-fit"
              render={<Link to={routes.serviceCalendars.path} />}
              variant="outline"
            >
              {t("editor.back")}
            </Button>
          </AlertDescription>
        </Alert>
      </div>
    );
  }

  return (
    <>
      <PageTitle
        title={
          isNew
            ? t("editor.newTitle")
            : (calendar?.name ?? t("editor.pageTitle"))
        }
      />
      <div className="flex h-full w-full min-w-0 flex-col gap-6 overflow-y-auto p-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="space-y-2">
            <Button
              render={<Link to={routes.serviceCalendars.path} />}
              variant="ghost"
              size="sm"
            >
              <ArrowLeft aria-hidden="true" />
              {t("editor.allCalendars")}
            </Button>
            <h1 className="text-2xl font-semibold">
              {isNew
                ? t("editor.newTitle")
                : (calendar?.name ?? t("editor.pageTitle"))}
            </h1>
          </div>
          {state.canManageCalendars && !state.isCheckingPermissions ? (
            <SaveButton
              type="submit"
              form="service-calendar-form"
              pending={saving}
              success={!isNew && state.saveSucceeded}
              announceSuccess={false}
              savedLabel={t("common:actions.saved")}
              workingLabel={t("common:actions.saving")}
              disabled={
                (state.calendarConflict !== null &&
                  state.conflictRefreshState !== "ready") ||
                !state.workspace ||
                !state.canManageCalendars ||
                state.isCheckingPermissions
              }
            >
              {isNew ? t("editor.create") : t("editor.save")}
            </SaveButton>
          ) : null}
        </div>

        {state.retroactiveImpact > 0 ? (
          <Alert variant="warning" role="status">
            <AlertTitle>{t("editor.retroactiveTitle")}</AlertTitle>
            <AlertDescription>
              {t("editor.retroactiveDescription", {
                count: state.retroactiveImpact,
              })}
            </AlertDescription>
          </Alert>
        ) : null}

        {state.calendarConflict ? (
          <Alert variant="error" role="alert">
            <AlertTitle>{t("editor.conflictTitle")}</AlertTitle>
            <AlertDescription>
              {t("editor.conflictDescription", {
                version: state.calendarConflict.currentVersion,
              })}
              {state.conflictRefreshState === "refreshing" ? (
                <p role="status">{t("editor.conflictRefreshing")}</p>
              ) : null}
              {state.conflictRefreshState === "error" ? (
                <div role="alert" className="space-y-2">
                  <p>{t("editor.conflictRefreshFailed")}</p>
                  <Button
                    type="button"
                    variant="outline"
                    onClick={() => void state.refreshConflictState()}
                  >
                    {t("editor.retry")}
                  </Button>
                </div>
              ) : null}
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  variant="outline"
                  disabled={state.conflictRefreshState !== "ready"}
                  onClick={state.reloadLatest}
                >
                  {t("editor.discardReload")}
                </Button>
                <Button
                  type="button"
                  disabled={state.conflictRefreshState !== "ready"}
                  onClick={state.keepDraft}
                >
                  {t("editor.keepDraft")}
                </Button>
              </div>
            </AlertDescription>
          </Alert>
        ) : null}
        <EditorNotices
          isNew={isNew}
          calendar={calendar}
          hasCover={state.hasCover}
        />
        {!state.canManageCalendars && !state.isCheckingPermissions ? (
          <Alert variant="info">
            <AlertTitle>{t("editor.readOnlyTitle")}</AlertTitle>
            <AlertDescription>
              {t("editor.readOnlyDescription")}
            </AlertDescription>
          </Alert>
        ) : null}

        <form
          id="service-calendar-form"
          className="grid gap-6 xl:grid-cols-[minmax(0,1fr)_20rem]"
          onSubmit={form.handleSubmit(state.handleSave)}
        >
          <fieldset
            disabled={!state.canManageCalendars || state.isCheckingPermissions}
            className="m-0 min-w-0 border-0 p-0"
          >
            <legend className="sr-only">{t("editor.editableLegend")}</legend>
            <div className="space-y-6">
              <CalendarDetailsCard
                form={form}
                isNew={isNew}
                disabled={
                  !state.canManageCalendars || state.isCheckingPermissions
                }
              />
              <WeeklyCoverCard
                disabled={
                  !state.canManageCalendars || state.isCheckingPermissions
                }
                windows={state.windows}
                windowIds={state.windowIds}
                windowError={state.windowError}
                onDragEnd={state.handleWindowDragEnd}
                onChange={state.updateWindow}
                onAdd={state.addWindow}
                onRemove={state.removeWindow}
              />
              <HolidayListCard
                disabled={
                  !state.canManageCalendars || state.isCheckingPermissions
                }
                holidayError={state.holidayError}
                holidays={state.holidays}
                holidayIds={state.holidayIds}
                calendar={calendar}
                canImport={state.canManageCalendars && !isNew}
                onImported={state.applyImportedHolidays}
                onAdd={state.addHoliday}
                onChange={state.replaceHoliday}
                onPatch={state.patchHoliday}
                onRemove={state.removeHoliday}
              />
            </div>
          </fieldset>
          <aside className="space-y-4 xl:sticky xl:top-6 xl:self-start">
            <CoveragePreviewCard
              calendar={calendar}
              isNew={isNew}
              year={year}
              preview={state.preview}
              onYearChange={onYearChange}
            />
            {!isNew && calendar ? (
              <CalendarUsageCard
                calendarId={calendar.id}
                usage={state.usage}
                canManage={
                  state.canManageCalendars && !state.isCheckingPermissions
                }
              />
            ) : null}
          </aside>
        </form>
        {!isNew && calendar ? (
          <Suspense fallback={null}>
            <SettingsHistory
              target={{
                kind: "entity",
                type: "service_calendar",
                id: calendar.id,
                scope: { kind: "workspace", workspaceId: calendar.workspaceId },
              }}
            />
          </Suspense>
        ) : null}
        <AlertDialog
          open={state.timezoneConfirmationOpen}
          onOpenChange={(open) => {
            if (!open) state.cancelTimezoneChange();
          }}
        >
          <AlertDialogPopup>
            <AlertDialogHeader>
              <AlertDialogTitle>{t("editor.timezoneTitle")}</AlertDialogTitle>
              <AlertDialogDescription className="text-foreground">
                {t("editor.timezoneDescription")}
              </AlertDialogDescription>
              {state.usage.data ? (
                <div className="space-y-2 text-sm text-foreground">
                  <p>{t("editor.timezoneCount")}</p>
                  <CalendarUsageCounts counts={state.usage.data.counts} />
                </div>
              ) : (
                <p className="text-sm text-foreground">
                  {t("editor.timezoneCountUnavailable")}
                </p>
              )}
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogClose
                render={
                  <Button type="button" variant="outline">
                    {t("editor.cancel")}
                  </Button>
                }
              />
              <Button
                type="button"
                disabled={saving}
                onClick={() => void state.confirmTimezoneChange()}
              >
                {t("editor.confirmSave")}
              </Button>
            </AlertDialogFooter>
          </AlertDialogPopup>
        </AlertDialog>
      </div>
    </>
  );
}

function EditorNotices({
  isNew,
  calendar,
  hasCover,
}: {
  isNew: boolean;
  calendar?: ServiceCalendar;
  hasCover: boolean;
}) {
  const { t } = useTranslation("serviceCalendars");
  return (
    <>
      <Alert variant="warning">
        <AlertTitle>{t("editor.changesTitle")}</AlertTitle>
        <AlertDescription className="text-foreground">
          {t("editor.changesDescription")}
        </AlertDescription>
      </Alert>
      {!isNew && calendar && !hasCover ? (
        <Alert variant="warning">
          <AlertTitle>{t("editor.zeroWeeklyTitle")}</AlertTitle>
          <AlertDescription className="text-foreground">
            {t("editor.zeroWeeklyDescription")}
          </AlertDescription>
        </Alert>
      ) : null}
      {isNew && !hasCover ? (
        <Alert variant="warning">
          <AlertTitle>{t("editor.zeroTitle")}</AlertTitle>
          <AlertDescription className="text-foreground">
            {t("editor.zeroDescription")}
          </AlertDescription>
        </Alert>
      ) : null}
      <Alert variant="info">
        <AlertTitle>{t("editor.limitedTitle")}</AlertTitle>
        <AlertDescription>{t("editor.limitedDescription")}</AlertDescription>
      </Alert>
    </>
  );
}
