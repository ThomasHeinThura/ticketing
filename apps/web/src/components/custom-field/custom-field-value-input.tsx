import {
  Button,
  Calendar,
  Input,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Switch,
  Textarea,
} from "@taskdesk/ui";
import { CalendarDays, Check, X } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { DateTimePicker } from "@/components/common/date-time-picker";
import {
  PICKER_SEARCH_THRESHOLD,
  PickerPopover,
  PickerSearchList,
} from "@/components/common/picker-popover";
import {
  type CustomFieldFormat,
  type CustomFieldOption,
  formatValue,
  isValueSet,
} from "@/lib/custom-field";
import { labeledTriggerName } from "@/lib/labeled-control";
import { dayToIso, isoToDay } from "@/lib/work-item-date";

export type CustomFieldPerson = { personId: string; name: string | null };

export type CustomFieldValueInputProps = {
  id: string;
  field: {
    name: string;
    format: CustomFieldFormat;
    options: CustomFieldOption[];
  };
  value: unknown;
  /** Called with the new value (`null` clears). Text-like formats call it as the user types. */
  onChange: (value: unknown) => void;
  /** Text-like formats: the control lost focus (a row saves here). */
  onBlur?: () => void;
  disabled?: boolean;
  people?: readonly CustomFieldPerson[];
  /**
   * Inline property editor (work item panel, table cells): single choices use Kaneo's
   * popover picker. Leave unset inside forms and dialogs, which keep the `Select`.
   */
  inline?: boolean;
};

function ListChoice({
  label,
  selected,
  disabled,
  onSelect,
}: {
  label: string;
  selected: boolean;
  disabled?: boolean;
  onSelect: () => void;
}) {
  return (
    <Button
      variant="ghost"
      size="sm"
      className="w-full justify-start gap-2"
      aria-pressed={selected}
      disabled={disabled}
      onClick={onSelect}
    >
      <span className="truncate text-xs">{label}</span>
      {selected ? (
        <Check className="ml-auto size-3" aria-hidden="true" />
      ) : null}
    </Button>
  );
}

/** A popover list of choices for `multi_select` / `multi_user`; selection toggles. */
function MultiChoice({
  id,
  label,
  choices,
  selected,
  disabled,
  summary,
  onChange,
}: {
  id: string;
  label: string;
  choices: { key: string; label: string }[];
  selected: string[];
  disabled?: boolean;
  summary: string;
  onChange: (next: string[]) => void;
}) {
  const { t } = useTranslation();
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          id={id}
          variant="outline"
          size="sm"
          className="w-full min-w-0 max-w-full justify-start font-normal"
          disabled={disabled}
        >
          <span className="min-w-0 truncate">
            {summary || t("workItems:customFieldValue.notSet")}
          </span>
        </Button>
      </PopoverTrigger>
      <PopoverContent
        aria-label={label}
        className={
          choices.length > PICKER_SEARCH_THRESHOLD ? "w-64 p-0" : "w-56 p-1"
        }
        align="start"
      >
        {choices.length > PICKER_SEARCH_THRESHOLD ? (
          <PickerSearchList
            options={choices.map((choice) => ({
              value: choice.key,
              label: choice.label,
            }))}
            isSelected={(key) => selected.includes(key)}
            onSelect={(key) =>
              onChange(
                selected.includes(key)
                  ? selected.filter((candidate) => candidate !== key)
                  : [...selected, key],
              )
            }
          />
        ) : (
          <div className="flex max-h-60 flex-col overflow-y-auto">
            {choices.length === 0 ? (
              <p className="px-2 py-1.5 text-muted-foreground text-xs">
                {t("workItems:customFieldValue.noChoices")}
              </p>
            ) : (
              choices.map((choice) => (
                <ListChoice
                  key={choice.key}
                  label={choice.label}
                  selected={selected.includes(choice.key)}
                  onSelect={() =>
                    onChange(
                      selected.includes(choice.key)
                        ? selected.filter((key) => key !== choice.key)
                        : [...selected, choice.key],
                    )
                  }
                />
              ))
            )}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}

/**
 * One control per custom field format (CF formats), built from `@taskdesk/ui`. Used by the
 * work item properties panel and the create form so a field edits the same way in both.
 */
export function CustomFieldValueInput({
  id,
  field,
  value,
  onChange,
  onBlur,
  disabled,
  people = [],
  inline = false,
}: CustomFieldValueInputProps) {
  const { t, i18n } = useTranslation();
  const [dateOpen, setDateOpen] = useState(false);
  const peopleNames = new Map(
    people.map((person) => [person.personId, person.name ?? ""]),
  );
  const unavailablePersonLabel = t("workItems:customFieldValue.notOnProject");

  switch (field.format) {
    case "text":
    case "email":
    case "url":
      return (
        <Input
          id={id}
          className="w-full min-w-0 max-w-full"
          type={field.format === "text" ? "text" : field.format}
          maxLength={field.format === "text" ? 500 : 2000}
          value={typeof value === "string" ? value : ""}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
          onBlur={onBlur}
        />
      );
    case "long_text":
      return (
        <Textarea
          id={id}
          className="w-full min-w-0 max-w-full"
          rows={3}
          maxLength={20000}
          value={typeof value === "string" ? value : ""}
          disabled={disabled}
          onChange={(event) => onChange(event.target.value)}
          onBlur={onBlur}
        />
      );
    case "number":
    case "decimal":
      return (
        <Input
          id={id}
          className="w-full min-w-0 max-w-full"
          type="number"
          step={field.format === "number" ? 1 : "any"}
          value={typeof value === "number" ? String(value) : ""}
          disabled={disabled}
          onChange={(event) =>
            onChange(
              event.target.value === "" ? null : Number(event.target.value),
            )
          }
          onBlur={onBlur}
        />
      );
    case "currency": {
      const current = (value ?? {}) as { amount?: number; currency?: string };
      const update = (next: { amount?: number | null; currency?: string }) => {
        const amount = next.amount === undefined ? current.amount : next.amount;
        const currency = next.currency ?? current.currency ?? "";
        onChange(
          amount === null || amount === undefined
            ? null
            : { amount, currency: currency.toUpperCase() },
        );
      };
      return (
        <div className="flex min-w-0 max-w-full flex-wrap gap-1">
          <Input
            id={id}
            className="min-w-0 max-w-full basis-20 flex-1"
            type="number"
            step="any"
            aria-label={t("workItems:customFieldValue.amount")}
            value={typeof current.amount === "number" ? current.amount : ""}
            disabled={disabled}
            onChange={(event) =>
              update({
                amount:
                  event.target.value === "" ? null : Number(event.target.value),
              })
            }
            onBlur={onBlur}
          />
          <Input
            type="text"
            maxLength={3}
            className="w-16 min-w-0 max-w-full"
            aria-label={t("workItems:customFieldValue.currencyCode")}
            placeholder="USD"
            value={current.currency ?? ""}
            disabled={disabled}
            onChange={(event) => update({ currency: event.target.value })}
            onBlur={onBlur}
          />
        </div>
      );
    }
    case "date": {
      const day = typeof value === "string" ? isoToDay(value) : undefined;
      const displayText = isValueSet(value)
        ? formatValue({ ...field, format: "date" }, value)
        : t("workItems:customFieldValue.notSet");
      const triggerLabel = labeledTriggerName(
        field.name,
        displayText,
        i18n?.resolvedLanguage || i18n?.language,
      );
      return (
        <Popover open={dateOpen} onOpenChange={setDateOpen}>
          <PopoverTrigger asChild>
            <Button
              id={id}
              variant="outline"
              size="sm"
              aria-label={triggerLabel}
              className="w-full min-w-0 max-w-full justify-start font-normal"
              disabled={disabled}
            >
              <CalendarDays
                className="size-4 text-muted-foreground"
                aria-hidden="true"
              />
              <span className="min-w-0 truncate">{displayText}</span>
            </Button>
          </PopoverTrigger>
          <PopoverContent className="p-0" align="start" aria-label={field.name}>
            <Calendar
              mode="single"
              selected={day}
              onSelect={(selected) => {
                onChange(
                  selected
                    ? (dayToIso(selected, null) ?? "").slice(0, 10)
                    : null,
                );
                setDateOpen(false);
              }}
              className="w-full bg-popover"
            />
            {isValueSet(value) ? (
              <div className="border-border border-t pt-2">
                <Button
                  variant="ghost"
                  size="sm"
                  className="w-full justify-start gap-2 text-muted-foreground hover:text-foreground"
                  onClick={() => {
                    onChange(null);
                    setDateOpen(false);
                  }}
                >
                  <X className="h-4 w-4" aria-hidden="true" />
                  {t("workItems:customFieldValue.clear")}
                </Button>
              </div>
            ) : null}
          </PopoverContent>
        </Popover>
      );
    }
    case "datetime": {
      return (
        <DateTimePicker
          id={id}
          label={field.name}
          value={typeof value === "string" ? value : null}
          disabled={disabled}
          onChange={onChange}
        />
      );
    }
    case "boolean":
      return (
        <Switch
          id={id}
          checked={value === true}
          disabled={disabled}
          aria-label={field.name}
          onCheckedChange={(checked) => onChange(checked)}
        />
      );
    case "select":
      if (inline) {
        const known = field.options.some((option) => option.key === value);
        return (
          <PickerPopover
            id={id}
            value={typeof value === "string" ? value : undefined}
            placeholder={t("workItems:customFieldValue.notSet")}
            disabled={disabled}
            className="w-full min-w-0 max-w-full"
            onChange={(next) => onChange(next)}
            options={[
              ...field.options.map((option) => ({
                value: option.key,
                label: option.label,
              })),
              ...(typeof value === "string" && !known
                ? [{ value, label: formatValue(field, value) }]
                : []),
            ]}
          />
        );
      }
      return (
        <Select
          value={typeof value === "string" ? value : null}
          disabled={disabled}
          onValueChange={(next) => onChange(next ?? null)}
        >
          <SelectTrigger id={id} className="w-full min-w-0 max-w-full">
            <SelectValue>
              {typeof value === "string"
                ? formatValue(field, value)
                : t("workItems:customFieldValue.notSet")}
            </SelectValue>
          </SelectTrigger>
          <SelectContent>
            {field.options.map((option) => (
              <SelectItem key={option.key} value={option.key}>
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      );
    case "multi_select":
      return (
        <MultiChoice
          id={id}
          label={field.name}
          choices={field.options}
          selected={Array.isArray(value) ? (value as string[]) : []}
          disabled={disabled}
          summary={formatValue(field, value)}
          onChange={(next) => onChange(next.length ? next : null)}
        />
      );
    case "user":
      if (inline) {
        const known = people.some((person) => person.personId === value);
        return (
          <PickerPopover
            id={id}
            value={typeof value === "string" ? value : undefined}
            placeholder={t("workItems:customFieldValue.notSet")}
            disabled={disabled}
            className="w-full min-w-0 max-w-full"
            onChange={(next) => onChange(next)}
            options={[
              ...people.map((person) => ({
                value: person.personId,
                label: person.name ?? unavailablePersonLabel,
              })),
              ...(typeof value === "string" && !known
                ? [{ value, label: unavailablePersonLabel }]
                : []),
            ]}
          />
        );
      }
      return (
        <Select
          value={typeof value === "string" ? value : null}
          disabled={disabled}
          onValueChange={(next) => onChange(next ?? null)}
        >
          <SelectTrigger id={id} className="w-full min-w-0 max-w-full">
            <SelectValue>
              {typeof value === "string"
                ? peopleNames.get(value) || unavailablePersonLabel
                : t("workItems:customFieldValue.notSet")}
            </SelectValue>
          </SelectTrigger>
          <SelectContent>
            {people.map((person) => (
              <SelectItem key={person.personId} value={person.personId}>
                {person.name ?? unavailablePersonLabel}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      );
    case "multi_user": {
      const selected = Array.isArray(value) ? (value as string[]) : [];
      const knownPeople = new Set(people.map((person) => person.personId));
      const choices = [
        ...people.map((person) => ({
          key: person.personId,
          label: person.name ?? unavailablePersonLabel,
        })),
        ...selected
          .filter((personId) => !knownPeople.has(personId))
          .map((personId) => ({
            key: personId,
            label: unavailablePersonLabel,
          })),
      ];
      const summary = selected.length
        ? selected
            .map(
              (personId) => peopleNames.get(personId) || unavailablePersonLabel,
            )
            .join(", ")
        : t("workItems:customFieldValue.notSet");
      return (
        <MultiChoice
          id={id}
          label={field.name}
          choices={choices}
          selected={selected}
          disabled={disabled}
          summary={summary}
          onChange={(next) => onChange(next.length ? next : null)}
        />
      );
    }
    default:
      return null;
  }
}
