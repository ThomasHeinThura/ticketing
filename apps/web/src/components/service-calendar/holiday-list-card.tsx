import {
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@taskdesk/ui";
import { Plus } from "lucide-react";
import { useTranslation } from "react-i18next";
import { HolidayFields } from "@/components/service-calendar/holiday-fields";
import { HolidayImportPanel } from "@/components/service-calendar/holiday-import-panel";
import { HolidayPresetPanel } from "@/components/service-calendar/holiday-preset-panel";
import type { Holiday, ServiceCalendar } from "@/fetchers/service-calendar";

export function HolidayListCard({
  holidays,
  holidayIds,
  onAdd,
  onChange,
  onPatch,
  onRemove,
  calendar,
  canImport,
  onImported,
  disabled = false,
  holidayError,
}: {
  holidays: Holiday[];
  holidayIds: string[];
  onAdd: () => void;
  onChange: (index: number, holiday: Holiday) => void;
  onPatch: (index: number, patch: Partial<Holiday>) => void;
  onRemove: (index: number) => void;
  calendar?: ServiceCalendar;
  canImport: boolean;
  onImported: (holidays: Holiday[]) => void;
  disabled?: boolean;
  holidayError?: string;
}) {
  const { t } = useTranslation("serviceCalendars");
  return (
    <Card>
      <CardHeader className="flex-row items-start justify-between gap-3">
        <div className="space-y-1">
          <CardTitle
            render={(props) => <h2 {...props} />}
            className="tracking-normal"
          >
            {t("holidays.title")}
          </CardTitle>
          <CardDescription>{t("holidays.description")}</CardDescription>
          <p className="text-xs text-muted-foreground">
            {t("holidays.pastWarning")}
          </p>
        </div>
        {!disabled ? (
          <Button type="button" variant="outline" size="sm" onClick={onAdd}>
            <Plus aria-hidden="true" />
            {t("holidays.add")}
          </Button>
        ) : null}
      </CardHeader>
      <CardContent className="space-y-4">
        {calendar && canImport ? (
          <>
            <HolidayPresetPanel calendar={calendar} onImported={onImported} />
            <HolidayImportPanel calendar={calendar} onImported={onImported} />
          </>
        ) : null}
        {holidays.length ? (
          holidays.map((holiday, index) => (
            <HolidayFields
              key={holidayIds[index]}
              holiday={holiday}
              index={index}
              disabled={disabled}
              onChange={(next) => onChange(index, next)}
              onPatch={(patch) => onPatch(index, patch)}
              onRemove={() => onRemove(index)}
            />
          ))
        ) : (
          <p className="text-sm text-muted-foreground">{t("holidays.none")}</p>
        )}
        {holidayError ? (
          <p className="text-sm text-destructive" role="alert">
            {holidayError}
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}
