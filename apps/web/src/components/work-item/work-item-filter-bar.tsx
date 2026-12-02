import {
  Alert,
  AlertDescription,
  Badge,
  Button,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@taskdesk/ui";
import { Plus, SlidersHorizontal, X } from "lucide-react";
import {
  Component,
  type KeyboardEvent,
  lazy,
  type ReactNode,
  Suspense,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { importWithRetry, resettableLazy } from "@/lib/lazy-retry";
import type { WorkItemFilterMode } from "@/lib/routes";
import {
  parseWorkItemFilterText,
  printWorkItemFilterText,
} from "@/lib/work-item-filter";
import {
  chipValues,
  type FilterLeaf,
  fromChips,
  toChips,
} from "@/lib/work-item-filter-chips";
import { FILTER_FIELDS, type FilterField } from "@/lib/work-item-filter-fields";

const WorkItemFilterEditor = lazy(
  () => import("@/components/work-item/work-item-filter-editor"),
);
const FilterChipPopoverBody = resettableLazy(() =>
  importWithRetry(
    () => import("@/components/work-item/work-item-filter-popovers"),
  ).then((module) => ({
    default: module.FilterChipPopoverContent,
  })),
);
const AddFilterPopoverBody = resettableLazy(() =>
  importWithRetry(
    () => import("@/components/work-item/work-item-filter-popovers"),
  ).then((module) => ({
    default: module.AddFilterPopoverContent,
  })),
);

class FilterPopoverErrorBoundary extends Component<
  { children: ReactNode; fallback: ReactNode; resetKey: boolean },
  { failed: boolean }
> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  componentDidUpdate(prevProps: Readonly<typeof this.props>) {
    if (this.state.failed && this.props.resetKey && !prevProps.resetKey) {
      this.setState({ failed: false });
    }
  }
  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

function FilterPopoverFallback({
  className,
  ariaLabel,
  message,
}: {
  className: string;
  ariaLabel: string;
  message: string;
}) {
  return (
    <PopoverContent align="start" className={className} aria-label={ariaLabel}>
      <p role="alert" className="p-2 text-xs text-muted-foreground">
        {message}
      </p>
    </PopoverContent>
  );
}

const POPUP_CLASS = "max-w-[calc(100vw-2rem)]";
const COMPARISON_GLYPHS: Record<string, string> = {
  lt: "<",
  lte: "≤",
  gt: ">",
  gte: "≥",
};

const fieldFor = (leaf: FilterLeaf): FilterField | undefined =>
  FILTER_FIELDS.find((field) => field.id === leaf.field);

const isEmpty = (leaf: FilterLeaf) => chipValues(leaf).every((v) => !v);

function FilterChip({
  leaf,
  pending = false,
  onChange,
}: {
  leaf: FilterLeaf;
  /** A just-added chip that is not part of the filter until it has a value. */
  pending?: boolean;
  onChange: (next: FilterLeaf | undefined) => void;
}) {
  const { t } = useTranslation();
  const field = fieldFor(leaf);
  const [open, setOpen] = useState(pending);
  if (!field) return null;
  const label = t(`workItems:filter.fields.${field.labelKey}`);
  const values = chipValues(leaf).filter(Boolean);
  const glyph = COMPARISON_GLYPHS[leaf.op];
  const text = values.length
    ? glyph
      ? `${label} ${glyph} ${values.join(", ")}`
      : `${label}: ${values.join(", ")}`
    : label;
  // `eq` and `in` are one choice here: the picked values decide between them.
  const operators = [
    ...new Set(field.operators.map((op) => (op === "in" ? "eq" : op))),
  ];
  // Only fields whose table allows `in` can hold several values; an `eq`-only field swaps its value.
  const multiple =
    field.operators.includes("in") && (leaf.op === "eq" || leaf.op === "in");
  const FilterChipContent = FilterChipPopoverBody.Component;
  return (
    <Badge
      variant="outline"
      size="lg"
      className="h-7 gap-0 rounded-full ps-0 pe-0 sm:h-7"
    >
      <Popover
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next && pending) onChange(undefined);
        }}
      >
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="h-full max-w-56 rounded-s-full rounded-e-none font-normal"
            data-testid="work-item-filter-chip"
          >
            <span className="truncate">{text}</span>
          </Button>
        </PopoverTrigger>
        {open ? (
          <FilterPopoverErrorBoundary
            resetKey={open}
            fallback={
              <FilterPopoverFallback
                className={`w-72 ${POPUP_CLASS}`}
                ariaLabel={label}
                message={t("common:error.messages.chunkLoad")}
              />
            }
          >
            <PopoverContent
              align="start"
              className={`w-72 ${POPUP_CLASS}`}
              aria-label={label}
            >
              <Suspense fallback={<div className="h-24" aria-busy="true" />}>
                <FilterChipContent
                  field={field}
                  leaf={leaf}
                  label={label}
                  values={values}
                  operators={operators}
                  multiple={multiple}
                  onChange={onChange}
                />
              </Suspense>
            </PopoverContent>
          </FilterPopoverErrorBoundary>
        ) : null}
      </Popover>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        className="rounded-s-none rounded-e-full"
        aria-label={t("workItems:filter.removeFilter", { field: label })}
        onClick={() => onChange(undefined)}
      >
        <X />
      </Button>
    </Badge>
  );
}

/**
 * The Notion-style chip layer over the one filter AST (`SV-11`): a chip per simple condition,
 * applied live, and the form editor behind "Advanced". A filter chips cannot show (OR, groups,
 * unlisted fields) is one "Advanced filter" chip, so nothing the URL or a saved view carries is
 * lost (`SV-12`). Filter text nobody edits is never rewritten.
 */
export default function WorkItemFilterBar({
  filter,
  mode,
  apiError,
  autoFocus = false,
  onClose,
  onModeChange,
  onApply,
}: {
  filter: string;
  mode: WorkItemFilterMode;
  apiError?: string;
  /** Focus "+ Filter" on mount (the user just opened the surface). */
  autoFocus?: boolean;
  /** Escape outside a popover closes the surface. */
  onClose?: () => void;
  onModeChange: (mode: WorkItemFilterMode) => void;
  /** `replace` is false for the first change of a filter session and for Advanced applies. */
  onApply: (filter: string, options?: { replace?: boolean }) => void;
}) {
  const { t } = useTranslation();
  const addRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (autoFocus) addRef.current?.focus();
  }, [autoFocus]);
  const [addOpen, setAddOpen] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [pending, setPending] = useState<FilterLeaf>();
  const chips = useMemo(() => {
    try {
      return toChips(parseWorkItemFilterText(filter));
    } catch {
      return null;
    }
  }, [filter]);

  // The first live chip change pushes a history entry so Back restores the earlier view; the
  // rest of the session replaces it, so Back does not step through every click (`VW-1`).
  const pushedRef = useRef(false);
  // A filter the bar did not apply itself (Back, Forward, a link) starts a new session.
  const appliedRef = useRef(filter);
  useEffect(() => {
    if (filter !== appliedRef.current) {
      pushedRef.current = false;
      appliedRef.current = filter;
    }
  }, [filter]);
  // The pending chip stays rendered until the URL carries its field, so its popover is not remounted.
  const shown = useMemo(
    () =>
      pending && !chips?.some((leaf) => leaf.field === pending.field)
        ? [...(chips ?? []), pending]
        : (chips ?? []),
    [chips, pending],
  );
  useEffect(() => {
    if (pending && chips?.some((leaf) => leaf.field === pending.field))
      setPending(undefined);
  }, [chips, pending]);
  const apply = (leaves: readonly FilterLeaf[]) => {
    try {
      const text = printWorkItemFilterText(fromChips(leaves));
      onApply(text, { replace: pushedRef.current });
      pushedRef.current = true;
      appliedRef.current = text;
    } catch {
      // A value the grammar refuses is never applied; the input marks itself invalid.
    }
  };
  const update = (index: number, next: FilterLeaf | undefined) => {
    const leaves = [...(chips ?? [])];
    if (next) leaves[index] = next;
    else leaves.splice(index, 1);
    apply(leaves);
  };
  const updatePending = (next: FilterLeaf | undefined) => {
    setPending(next);
    if (next && !isEmpty(next)) apply([...(chips ?? []), next]);
  };
  const addField = (id: string) => {
    const field = FILTER_FIELDS.find((candidate) => candidate.id === id);
    if (!field) return;
    setAddOpen(false);
    const op = field.operators[0] ?? "eq";
    // "Me" has nothing left to choose, so it applies at once.
    if (field.fixedValue)
      apply([...(chips ?? []), { field: id, op, value: field.fixedValue }]);
    else setPending({ field: id, op, value: "" });
  };

  const AddFilterContent = AddFilterPopoverBody.Component;
  const advancedLabel = t("workItems:filter.advancedFilter");
  const editor = (
    <PopoverContent
      align="start"
      className={`w-[40rem] max-h-[70vh] overflow-y-auto ${POPUP_CLASS}`}
      aria-label={t("workItems:filter.advancedFilter")}
    >
      <Suspense fallback={<div className="h-24" aria-busy="true" />}>
        <WorkItemFilterEditor
          filter={filter}
          mode={mode}
          fallbackSurface="card"
          onModeChange={onModeChange}
          onApply={(next) => {
            onApply(next, { replace: false });
            pushedRef.current = true;
            appliedRef.current = next;
            setAdvancedOpen(false);
          }}
        />
      </Suspense>
    </PopoverContent>
  );

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // A popover uses Escape to close itself, and its events bubble through React.
    if (
      event.key === "Escape" &&
      !event.defaultPrevented &&
      !(event.target as Element).closest(
        '[data-slot="popover-popup"], [role="listbox"], [role="option"], [aria-expanded="true"]',
      )
    )
      onClose?.();
  };

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: Escape bubbles from the controls inside.
    <div
      className="flex min-w-0 max-w-full flex-col gap-1"
      onKeyDown={handleKeyDown}
    >
      <div className="flex min-w-0 items-center gap-1.5">
        <fieldset
          aria-label={t("workItems:filter.chipsLabel")}
          className="m-0 flex min-w-0 items-center gap-1.5 overflow-x-auto border-0 p-0"
        >
          {chips === null ? (
            <Popover open={advancedOpen} onOpenChange={setAdvancedOpen}>
              <Badge
                variant="outline"
                size="lg"
                className="h-7 gap-0 rounded-full ps-0 pe-0 sm:h-7"
              >
                <PopoverTrigger asChild>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    className="h-full rounded-s-full rounded-e-none font-normal"
                    data-testid="work-item-filter-chip"
                  >
                    {advancedLabel}
                  </Button>
                </PopoverTrigger>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  className="rounded-s-none rounded-e-full"
                  aria-label={t("workItems:filter.removeFilter", {
                    field: advancedLabel,
                  })}
                  onClick={() => onApply("")}
                >
                  <X />
                </Button>
              </Badge>
              {advancedOpen ? editor : null}
            </Popover>
          ) : (
            // The pending chip is the last row, so once it has a value it becomes the same
            // element and its popover stays open for more values.
            shown.map((leaf, index) => (
              <FilterChip
                // biome-ignore lint/suspicious/noArrayIndexKey: a chip has no id; its position is its identity.
                key={`${leaf.field}:${index}`}
                leaf={leaf}
                pending={index === chips.length}
                onChange={(next) =>
                  index === chips.length
                    ? updatePending(next)
                    : update(index, next)
                }
              />
            ))
          )}
        </fieldset>
        {chips ? (
          <Popover open={addOpen} onOpenChange={setAddOpen}>
            <PopoverTrigger asChild>
              <Button
                ref={addRef}
                type="button"
                variant="ghost"
                size="xs"
                className="shrink-0"
              >
                <Plus />
                {t("workItems:filter.addFilter")}
              </Button>
            </PopoverTrigger>
            {addOpen ? (
              <FilterPopoverErrorBoundary
                resetKey={addOpen}
                fallback={
                  <FilterPopoverFallback
                    className={`w-64 p-0 ${POPUP_CLASS}`}
                    ariaLabel={t("workItems:filter.addFilter")}
                    message={t("common:error.messages.chunkLoad")}
                  />
                }
              >
                <PopoverContent
                  align="start"
                  className={`w-64 p-0 ${POPUP_CLASS}`}
                  aria-label={t("workItems:filter.addFilter")}
                >
                  <Suspense
                    fallback={<div className="h-24" aria-busy="true" />}
                  >
                    <AddFilterContent
                      selectedFields={chips.map((leaf) => leaf.field)}
                      onSelect={addField}
                    />
                  </Suspense>
                </PopoverContent>
              </FilterPopoverErrorBoundary>
            ) : null}
          </Popover>
        ) : null}
        {chips ? (
          <Popover open={advancedOpen} onOpenChange={setAdvancedOpen}>
            <PopoverTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="shrink-0"
              >
                <SlidersHorizontal />
                {t("workItems:filter.advanced")}
              </Button>
            </PopoverTrigger>
            {advancedOpen ? editor : null}
          </Popover>
        ) : null}
      </div>
      {apiError ? (
        <Alert
          variant="error"
          role="alert"
          data-testid="work-item-search-error"
        >
          <AlertDescription>{apiError}</AlertDescription>
        </Alert>
      ) : null}
    </div>
  );
}
