import {
  type AppLocale,
  defaultLocale,
  selectableLocales,
} from "@i18n/resources";
import { createFileRoute } from "@tanstack/react-router";
import {
  Button,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Separator,
  Switch,
} from "@taskdesk/ui";
import { RotateCcw } from "lucide-react";
import { lazy, Suspense } from "react";
import { useTranslation } from "react-i18next";
import PageTitle from "@/components/page-title";
import { useDensityPreference } from "@/hooks/use-density-preference";
import { useLocale } from "@/hooks/use-locale";
import {
  isWeekStartDay,
  useUserPreferencesStore,
  WEEK_START_DAYS,
  type WeekStartDay,
} from "@/store/user-preferences";

const SettingsHistory = lazy(() =>
  import("@/components/settings/settings-history").then((m) => ({
    default: m.SettingsHistory,
  })),
);

export const Route = createFileRoute(
  "/_layout/_authenticated/dashboard/settings/account/preferences",
)({
  component: RouteComponent,
});

function getLocaleLabel(locale: AppLocale) {
  try {
    const localeObj = new Intl.Locale(locale);
    const languageDisplayNames = new Intl.DisplayNames([locale], {
      type: "language",
    });
    return languageDisplayNames.of(localeObj.language) ?? locale;
  } catch {
    return locale;
  }
}

function RouteComponent() {
  const { t } = useTranslation();
  const { locale, setLocale } = useLocale();
  const {
    theme,
    setTheme,
    weekStartsOn,
    setWeekStartsOn,
    viewMode,
    setViewMode,
    showTaskNumbers,
    setShowTaskNumbers,
    showAssignees,
    setShowAssignees,
    showDueDates,
    setShowDueDates,
    showLabels,
    setShowLabels,
    showPriority,
    setShowPriority,
    resetDisplayPreferences,
    sidebarDefaultOpen,
    setSidebarDefaultOpen,
  } = useUserPreferencesStore();
  const { density, setDensity } = useDensityPreference();

  const themeLabels: Record<string, string> = {
    light: t("settings:preferencesPage.themeLight"),
    dark: t("settings:preferencesPage.themeDark"),
    system: t("settings:preferencesPage.themeSystem"),
  };

  const viewLabels: Record<string, string> = {
    board: t("settings:preferencesPage.board"),
    list: t("settings:preferencesPage.list"),
  };
  const weekStartLabels: Record<WeekStartDay, string> = {
    0: t("settings:preferencesPage.weekStartsOnSunday"),
    1: t("settings:preferencesPage.weekStartsOnMonday"),
    6: t("settings:preferencesPage.weekStartsOnSaturday"),
  };

  const densityLabels: Record<"comfortable" | "compact", string> = {
    comfortable: t("settings:preferencesPage.densityComfortable"),
    compact: t("settings:preferencesPage.densityCompact"),
  };

  const selectedLocale: AppLocale = locale ?? defaultLocale;

  return (
    <div className="w-full max-w-[960px] space-y-6">
      <PageTitle title={t("settings:preferencesPage.title")} />
      <div className="space-y-1.5">
        <h1 className="text-xl/7 font-semibold tracking-tight">
          {t("settings:preferencesPage.title")}
        </h1>
        <p className="text-sm/5.5 text-muted-foreground">
          {t("settings:preferencesPage.subtitle")}
        </p>
      </div>

      <Suspense fallback={null}>
        <SettingsHistory
          target={{ kind: "self", audience: "staff", section: "preferences" }}
        />
      </Suspense>
      <div className="space-y-6">
        <div className="space-y-1">
          <h2 className="text-md font-medium">
            {t("settings:preferencesPage.appearanceTitle")}
          </h2>
          <p className="text-xs text-muted-foreground">
            {t("settings:preferencesPage.appearanceSubtitle")}
          </p>
        </div>

        <div className="space-y-4 border border-border rounded-md p-4 bg-sidebar">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
            <div className="space-y-0.5">
              <Label htmlFor="preference-theme" className="text-sm font-medium">
                {t("settings:preferencesPage.theme")}
              </Label>
              <p className="text-xs text-muted-foreground">
                {t("settings:preferencesPage.themeDescription")}
              </p>
            </div>
            <Select
              value={theme}
              onValueChange={(value) => value && setTheme(value)}
            >
              <SelectTrigger
                id="preference-theme"
                size="sm"
                className="w-full sm:w-40"
              >
                <SelectValue
                  placeholder={t("settings:preferencesPage.selectTheme")}
                >
                  {themeLabels[theme]}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="light">
                  {t("settings:preferencesPage.themeLight")}
                </SelectItem>
                <SelectItem value="dark">
                  {t("settings:preferencesPage.themeDark")}
                </SelectItem>
                <SelectItem value="system">
                  {t("settings:preferencesPage.themeSystem")}
                </SelectItem>
              </SelectContent>
            </Select>
          </div>

          <Separator />

          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
            <div className="space-y-0.5">
              <Label
                htmlFor="preference-language"
                className="text-sm font-medium"
              >
                {t("settings:preferencesPage.language")}
              </Label>
              <p className="text-xs text-muted-foreground">
                {t("settings:preferencesPage.languageDescription")}
              </p>
            </div>
            <Select
              value={selectedLocale}
              onValueChange={(value) => {
                if (value) {
                  void setLocale(value as AppLocale);
                }
              }}
            >
              <SelectTrigger
                id="preference-language"
                size="sm"
                className="w-full sm:w-40"
              >
                <SelectValue
                  placeholder={t("settings:preferencesPage.selectLanguage")}
                >
                  {getLocaleLabel(selectedLocale)}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                {selectableLocales(selectedLocale).map((supportedLocale) => (
                  <SelectItem key={supportedLocale} value={supportedLocale}>
                    {getLocaleLabel(supportedLocale)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <Separator />

          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
            <div className="space-y-0.5">
              <Label
                htmlFor="preference-week-start"
                className="text-sm font-medium"
              >
                {t("settings:preferencesPage.firstDayOfWeek")}
              </Label>
              <p className="text-xs text-muted-foreground">
                {t("settings:preferencesPage.firstDayOfWeekDescription")}
              </p>
            </div>
            <Select
              value={String(weekStartsOn)}
              onValueChange={(value) => {
                if (!value) {
                  return;
                }

                const parsedWeekStart = Number(value);

                if (isWeekStartDay(parsedWeekStart)) {
                  setWeekStartsOn(parsedWeekStart);
                }
              }}
            >
              <SelectTrigger
                id="preference-week-start"
                size="sm"
                className="w-full sm:w-40"
              >
                <SelectValue
                  placeholder={t(
                    "settings:preferencesPage.selectFirstDayOfWeek",
                  )}
                >
                  {weekStartLabels[weekStartsOn]}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                {WEEK_START_DAYS.map((day) => (
                  <SelectItem key={day} value={String(day)}>
                    {weekStartLabels[day]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          <Separator />

          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
            <div className="space-y-0.5">
              <Label
                htmlFor="preference-default-view"
                className="text-sm font-medium"
              >
                {t("settings:preferencesPage.defaultView")}
              </Label>
              <p className="text-xs text-muted-foreground">
                {t("settings:preferencesPage.defaultViewDescription")}
              </p>
            </div>
            <Select
              value={viewMode}
              onValueChange={(value) => value && setViewMode(value)}
            >
              <SelectTrigger
                id="preference-default-view"
                size="sm"
                className="w-full sm:w-40"
              >
                <SelectValue
                  placeholder={t("settings:preferencesPage.selectViewMode")}
                >
                  {viewLabels[viewMode]}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="board">
                  {t("settings:preferencesPage.board")}
                </SelectItem>
                <SelectItem value="list">
                  {t("settings:preferencesPage.list")}
                </SelectItem>
              </SelectContent>
            </Select>
          </div>

          <Separator />

          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
            <div className="space-y-0.5">
              <Label
                htmlFor="preference-density"
                className="text-sm font-medium"
              >
                {t("settings:preferencesPage.density")}
              </Label>
              <p className="text-xs text-muted-foreground">
                {t("settings:preferencesPage.densityDescription")}
              </p>
            </div>
            <Select
              value={density}
              onValueChange={(value) => {
                if (value) {
                  setDensity(value === "compact" ? "compact" : "comfortable");
                }
              }}
            >
              <SelectTrigger
                size="sm"
                className="w-full sm:w-40"
                data-testid="density-select"
                id="preference-density"
              >
                <SelectValue
                  placeholder={t("settings:preferencesPage.selectDensity")}
                >
                  {densityLabels[density]}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="comfortable">
                  {densityLabels.comfortable}
                </SelectItem>
                <SelectItem value="compact">{densityLabels.compact}</SelectItem>
              </SelectContent>
            </Select>
          </div>

          <Separator />

          <div className="flex items-center justify-between">
            <div className="space-y-0.5">
              <Label
                htmlFor="preference-sidebar-default"
                className="text-sm font-medium"
              >
                {t("settings:preferencesPage.sidebarDefault")}
              </Label>
              <p className="text-xs text-muted-foreground">
                {t("settings:preferencesPage.sidebarDefaultDescription")}
              </p>
            </div>
            <Switch
              id="preference-sidebar-default"
              checked={sidebarDefaultOpen}
              onCheckedChange={setSidebarDefaultOpen}
            />
          </div>
        </div>
      </div>

      <div className="space-y-6">
        <div className="flex flex-col items-start gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
          <div className="space-y-1">
            <h2 className="text-md font-medium">
              {t("settings:preferencesPage.displayOptions")}
            </h2>
            <p className="text-xs text-muted-foreground">
              {t("settings:preferencesPage.displayOptionsDescription")}
            </p>
          </div>
          <Button
            variant="outline"
            size="xs"
            onClick={resetDisplayPreferences}
            className="flex items-center gap-2"
          >
            <RotateCcw className="h-4 w-4" />
            {t("common:actions.reset")}
          </Button>
        </div>

        <div className="space-y-4 border border-border rounded-md p-4 bg-sidebar">
          <div className="flex items-center justify-between">
            <div className="space-y-0.5">
              <Label
                htmlFor="preference-task-numbers"
                className="text-sm font-medium"
              >
                {t("settings:preferencesPage.taskNumbers")}
              </Label>
              <p className="text-xs text-muted-foreground">
                {t("settings:preferencesPage.taskNumbersDescription")}
              </p>
            </div>
            <Switch
              id="preference-task-numbers"
              checked={showTaskNumbers}
              onCheckedChange={setShowTaskNumbers}
            />
          </div>

          <Separator />

          <div className="flex items-center justify-between">
            <div className="space-y-0.5">
              <Label
                htmlFor="preference-assignees"
                className="text-sm font-medium"
              >
                {t("settings:preferencesPage.assignees")}
              </Label>
              <p className="text-xs text-muted-foreground">
                {t("settings:preferencesPage.assigneesDescription")}
              </p>
            </div>
            <Switch
              id="preference-assignees"
              checked={showAssignees}
              onCheckedChange={setShowAssignees}
            />
          </div>

          <Separator />

          <div className="flex items-center justify-between">
            <div className="space-y-0.5">
              <Label
                htmlFor="preference-due-dates"
                className="text-sm font-medium"
              >
                {t("settings:preferencesPage.dueDates")}
              </Label>
              <p className="text-xs text-muted-foreground">
                {t("settings:preferencesPage.dueDatesDescription")}
              </p>
            </div>
            <Switch
              id="preference-due-dates"
              checked={showDueDates}
              onCheckedChange={setShowDueDates}
            />
          </div>

          <Separator />

          <div className="flex items-center justify-between">
            <div className="space-y-0.5">
              <Label
                htmlFor="preference-labels"
                className="text-sm font-medium"
              >
                {t("settings:preferencesPage.labels")}
              </Label>
              <p className="text-xs text-muted-foreground">
                {t("settings:preferencesPage.labelsDescription")}
              </p>
            </div>
            <Switch
              id="preference-labels"
              checked={showLabels}
              onCheckedChange={setShowLabels}
            />
          </div>

          <Separator />

          <div className="flex items-center justify-between">
            <div className="space-y-0.5">
              <Label
                htmlFor="preference-priority"
                className="text-sm font-medium"
              >
                {t("settings:preferencesPage.priority")}
              </Label>
              <p className="text-xs text-muted-foreground">
                {t("settings:preferencesPage.priorityDescription")}
              </p>
            </div>
            <Switch
              id="preference-priority"
              checked={showPriority}
              onCheckedChange={setShowPriority}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
