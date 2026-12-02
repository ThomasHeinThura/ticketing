import {
  Calendar,
  Checkbox,
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
  Input,
  Label,
} from "@taskdesk/ui";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  PickerPopover,
  PickerSearchList,
} from "@/components/common/picker-popover";
import { printWorkItemFilterText } from "@/lib/work-item-filter";
import {
  chipValues,
  type FilterLeaf,
  withOperator,
  withValues,
} from "@/lib/work-item-filter-chips";
import {
  FILTER_FIELDS,
  type FilterField,
  operatorKey,
} from "@/lib/work-item-filter-fields";
import { useUserPreferencesStore } from "@/store/user-preferences";

const toIsoDate = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

function ValueChecklist({
  options,
  selected,
  multiple,
  onChange,
}: {
  options: readonly string[];
  selected: readonly string[];
  multiple: boolean;
  onChange: (values: string[]) => void;
}) {
  const { t } = useTranslation();
  const label = t("workItems:filter.searchValues");
  const items = useMemo(() => options.map((value) => ({ value })), [options]);
  return (
    <Command
      items={items}
      filter={(item: unknown, query: string) =>
        (item as { value: string }).value
          .toLowerCase()
          .includes(query.trim().toLowerCase())
      }
    >
      <CommandInput aria-label={label} placeholder={label} maxLength={200} />
      <CommandEmpty>{t("common:picker.noResults")}</CommandEmpty>
      <CommandList className="max-h-60 overflow-y-auto">
        {(option: { value: string }) => {
          const checked = selected.includes(option.value);
          return (
            <CommandItem
              key={option.value}
              value={option.value}
              aria-selected={checked}
              className="flex items-center gap-2"
              onClick={() =>
                onChange(
                  multiple
                    ? checked
                      ? selected.filter((v) => v !== option.value)
                      : [...selected, option.value]
                    : [option.value],
                )
              }
            >
              <Checkbox
                checked={checked}
                tabIndex={-1}
                aria-hidden="true"
                className="pointer-events-none"
              />
              <span className="truncate text-sm">{option.value}</span>
            </CommandItem>
          );
        }}
      </CommandList>
    </Command>
  );
}

function ValueInput({
  leaf,
  field,
  onChange,
}: {
  leaf: FilterLeaf;
  field: FilterField;
  onChange: (next: FilterLeaf) => void;
}) {
  const { t } = useTranslation();
  const weekStartsOn = useUserPreferencesStore((state) => state.weekStartsOn);
  const current = chipValues(leaf)[0] ?? "";
  const [draft, setDraft] = useState(current);
  const [invalid, setInvalid] = useState(false);
  // Back/Forward can change the applied value while the popover is open; follow it.
  useEffect(() => {
    setDraft(current);
    setInvalid(false);
  }, [current]);
  const isDate = field.id === "dueDate" || field.id === "createdAt";
  const commit = (value: string) => {
    const next = { ...leaf, value };
    try {
      printWorkItemFilterText(next);
    } catch {
      setInvalid(true);
      return;
    }
    setInvalid(false);
    setDraft(value);
    if (value !== current) onChange(next);
  };
  const selected = /^\d{4}-\d{2}-\d{2}$/u.test(current)
    ? new Date(`${current}T00:00:00`)
    : undefined;
  return (
    <div className="grid gap-2">
      <Input
        aria-label={t("workItems:filter.valueFor", {
          field: t(`workItems:filter.fields.${field.labelKey}`),
        })}
        aria-invalid={invalid}
        value={draft}
        maxLength={100}
        placeholder={
          isDate
            ? t("workItems:filter.datePlaceholder")
            : t("workItems:filter.valuePlaceholder")
        }
        onChange={(event) => {
          setDraft(event.target.value);
          setInvalid(false);
        }}
        onBlur={() => {
          if (draft.trim()) commit(draft.trim());
          else {
            setDraft(current);
            setInvalid(false);
          }
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" && draft.trim()) commit(draft.trim());
        }}
      />
      {isDate ? (
        <Calendar
          mode="single"
          selected={selected}
          defaultMonth={selected}
          weekStartsOn={weekStartsOn}
          onSelect={(date) => date && commit(toIsoDate(date))}
        />
      ) : null}
    </div>
  );
}

/** Lazy-loaded chip value popover body so Calendar/Command/PickerPopover stay off initial work-list LCP. */
export function FilterChipPopoverContent({
  field,
  leaf,
  label,
  values,
  operators,
  multiple,
  onChange,
}: {
  field: FilterField;
  leaf: FilterLeaf;
  label: string;
  values: readonly string[];
  operators: readonly string[];
  multiple: boolean;
  onChange: (next: FilterLeaf | undefined) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="grid gap-2">
      {operators.length > 1 ? (
        <PickerPopover
          value={leaf.op === "in" ? "eq" : leaf.op}
          ariaLabel={t("workItems:filter.operatorFor", { field: label })}
          searchable={false}
          options={operators.map((op) => ({
            value: op,
            label: operatorKey(op) ? t(`workItems:filter.operators.${op}`) : op,
          }))}
          onChange={(op) => onChange(withOperator(leaf, op))}
        />
      ) : null}
      {field.fixedValue ? (
        <Label className="flex items-center gap-2 text-sm">
          <Checkbox
            checked={values.length > 0}
            onCheckedChange={(checked) =>
              onChange(
                checked
                  ? { ...leaf, value: field.fixedValue ?? "" }
                  : undefined,
              )
            }
          />
          {t("workItems:filter.me")}
        </Label>
      ) : field.values ? (
        <ValueChecklist
          options={field.values}
          selected={values}
          multiple={multiple}
          onChange={(next) =>
            onChange(
              multiple
                ? withValues(leaf, next)
                : { ...leaf, value: next[0] ?? "" },
            )
          }
        />
      ) : (
        <ValueInput leaf={leaf} field={field} onChange={onChange} />
      )}
    </div>
  );
}

/** Lazy-loaded field picker popover body for "+ Filter". */
export function AddFilterPopoverContent({
  selectedFields,
  onSelect,
}: {
  selectedFields: readonly string[];
  onSelect: (id: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <PickerSearchList
      searchLabel={t("workItems:filter.searchFields")}
      options={FILTER_FIELDS.map((field) => ({
        value: field.id,
        label: t(`workItems:filter.fields.${field.labelKey}`),
      }))}
      isSelected={(id) => selectedFields.includes(id)}
      onSelect={onSelect}
    />
  );
}
