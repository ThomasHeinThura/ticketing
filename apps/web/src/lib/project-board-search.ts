import {
  defaultParseSearch,
  defaultStringifySearch,
} from "@tanstack/react-router";
import type { SortDirection, SortField } from "./sort-tasks";
import {
  parseWorkItemDetailSectionsSearch,
  type WorkItemDetailSectionsSearch,
} from "./work-item-detail-sections-search";
import {
  parseWorkItemHierarchySearch,
  type WorkItemHierarchySearch,
} from "./work-item-hierarchy-search";
import { isValidWorkItemKeyParam } from "./work-item-list-search";
import {
  parseWorkItemRelationsSearch,
  type WorkItemRelationsSearch,
} from "./work-item-relations-search";

export type ProjectBoardLayout = "board" | "list";

export type ProjectViewFilters = {
  status?: string[];
  priority?: string[];
  assignee?: string[];
  dueDate?: string[];
  labels?: string[];
};

export type BoardFilters = {
  status: string[] | null;
  priority: string[] | null;
  assignee: string[] | null;
  dueDate: string[] | null;
  labels: string[] | null;
};

export const DUE_DATE_FILTER_VALUES = {
  dueNextWeek: "dueNextWeek",
  dueThisWeek: "dueThisWeek",
  noDueDate: "noDueDate",
} as const;

/** `VW-13`: board grouping. `state` is the default; custom fields use `cf.<key>`. */
export const WORK_ITEM_GROUPS = [
  "state",
  "assignee",
  "priority",
  "label",
] as const;
export type WorkItemGroup = (typeof WORK_ITEM_GROUPS)[number] | `cf.${string}`;

const CUSTOM_FIELD_GROUP = /^cf\.[a-z][a-z0-9_]{0,63}$/u;

export function parseWorkItemGroup(value: unknown): WorkItemGroup | undefined {
  return typeof value === "string" &&
    ((WORK_ITEM_GROUPS as readonly string[]).includes(value) ||
      CUSTOM_FIELD_GROUP.test(value))
    ? (value as WorkItemGroup)
    : undefined;
}

/**
 * `VW-27`: the timeline may also group by module (`feature.modules`) or epic. Only the timeline
 * offers the epic option; the board's own grouping (`parseWorkItemGroup`) remains unchanged and
 * also accepts live custom-field keys (`cf.<key>`).
 */
export type ProjectViewGroup = WorkItemGroup | "module" | "epic";

export function parseProjectViewGroup(
  value: unknown,
): ProjectViewGroup | undefined {
  return value === "module" || value === "epic"
    ? value
    : parseWorkItemGroup(value);
}

/** `VW-28`: `deps=1` draws the timeline's dependency arrows. Off (absent) by default. */
export function parseTimelineDependencies(value: unknown): "1" | undefined {
  return value === "1" || value === 1 || value === true ? "1" : undefined;
}

export type TimelineScale = "weeks" | "months";

export function parseTimelineScale(value: unknown): TimelineScale | undefined {
  return value === "weeks" || value === "months" ? value : undefined;
}

/** `VW-25`: the calendar's range. `month` is the default and is never written. */
export const CALENDAR_VIEWS = ["month", "week", "day"] as const;
export type CalendarView = (typeof CALENDAR_VIEWS)[number];

export function parseCalendarView(value: unknown): CalendarView | undefined {
  return typeof value === "string" &&
    (CALENDAR_VIEWS as readonly string[]).includes(value)
    ? (value as CalendarView)
    : undefined;
}

/** A real calendar day, `YYYY-MM-DD`; the anchor of the week and day views. */
export function parseCalendarDay(value: unknown): value is string {
  if (typeof value !== "string" || !/^[1-9]\d{3}-\d{2}-\d{2}$/u.test(value))
    return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

export type ProjectViewSearch = ProjectViewFilters &
  WorkItemHierarchySearch &
  WorkItemRelationsSearch &
  WorkItemDetailSectionsSearch & {
    filter?: string;
    taskId?: string;
    layout?: ProjectBoardLayout;
    month?: string;
    q?: string;
    sort?: SortField;
    dir?: SortDirection;
    group?: ProjectViewGroup;
    deps?: "1";
    scale?: TimelineScale;
    calendarView?: CalendarView;
    date?: string;
  };

export type ProjectBoardSearch = ProjectViewSearch;
export type ProjectBacklogSearch = ProjectViewSearch;
export type ProjectCalendarSearch = ProjectViewSearch;

const SORT_FIELDS: readonly SortField[] = [
  "position",
  "createdAt",
  "priority",
  "dueDate",
  "title",
  "number",
];
const SORT_DIRECTIONS: readonly SortDirection[] = ["asc", "desc"];
const FILTER_KEYS = [
  "status",
  "priority",
  "assignee",
  "dueDate",
  "labels",
] as const;
const SCALAR_KEYS = [
  "filter",
  "taskId",
  "month",
  "q",
  "sort",
  "dir",
  "group",
  "deps",
  "scale",
  "calendarView",
  "date",
] as const;

// A value the router's default codec typed as a number or boolean is read back as its
// string form, so a project view never drops `q=123` when the search was parsed for
// another route (see `createRouterParseSearch`). The exact text of forms such as `1e3`
// is only kept when the project codec parsed the search.
function searchString(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value === "boolean") return String(value);
  return undefined;
}

function parseStringList(
  value: unknown,
  dueDate = false,
): string[] | undefined {
  const values = new Set<string>();
  for (const raw of Array.isArray(value) ? value : [value]) {
    const entry = searchString(raw);
    if (entry && (!dueDate || Object.hasOwn(DUE_DATE_FILTER_VALUES, entry)))
      values.add(entry);
  }
  return values.size ? [...values] : undefined;
}

export function parseProjectViewSearch(
  raw: unknown,
  calendar = false,
): ProjectViewSearch {
  const candidate = (raw ?? {}) as Record<string, unknown>;
  const search: ProjectViewSearch = {
    ...parseWorkItemHierarchySearch(candidate),
    ...parseWorkItemRelationsSearch(candidate),
    ...parseWorkItemDetailSectionsSearch(candidate),
  };
  if (!candidate.taskId && isValidWorkItemKeyParam(candidate.item))
    search.taskId = candidate.item;
  for (const key of SCALAR_KEYS) {
    const value = searchString(candidate[key]);
    if (
      value &&
      (key !== "sort" || SORT_FIELDS.includes(value as SortField)) &&
      (key !== "dir" || SORT_DIRECTIONS.includes(value as SortDirection)) &&
      (key !== "group" || parseProjectViewGroup(value)) &&
      (key !== "deps" || parseTimelineDependencies(value)) &&
      (key !== "scale" || parseTimelineScale(value)) &&
      (key !== "calendarView" || parseCalendarView(value)) &&
      (key !== "date" || parseCalendarDay(value)) &&
      (!calendar || key !== "month" || parseMonth(value))
    )
      search[key] = value as never;
  }
  if (candidate.layout === "board" || candidate.layout === "list")
    search.layout = candidate.layout;
  for (const key of FILTER_KEYS) {
    const values = parseStringList(candidate[key], key === "dueDate");
    if (values) search[key] = values;
  }
  return search;
}

export function parseMonth(value: unknown): value is string {
  return (
    typeof value === "string" && /^[1-9]\d{3}-(0[1-9]|1[0-2])$/u.test(value)
  );
}

export function parseProjectCalendarSearch(
  raw: unknown,
): ProjectCalendarSearch {
  return parseProjectViewSearch(raw, true);
}

function parseProjectSearchValue(value: string): unknown {
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed === null ||
      typeof parsed === "number" ||
      typeof parsed === "boolean"
      ? value
      : parsed;
  } catch {
    return value;
  }
}

export function parseProjectRouterSearch(search: string) {
  const parsed = defaultParseSearch(search) as Record<string, unknown>;
  const params = new URLSearchParams(search);
  for (const key of SCALAR_KEYS) {
    const values = params.getAll(key);
    const value = values.at(-1);
    if (value !== undefined) parsed[key] = parseProjectSearchValue(value);
  }
  const layout = params.getAll("layout");
  const value = layout.at(-1);
  if (value !== undefined) parsed.layout = parseProjectSearchValue(value);
  for (const key of FILTER_KEYS) {
    const values = params.getAll(key);
    if (values.length) {
      const parsedValues = values.map(parseProjectSearchValue);
      parsed[key] = values.length === 1 ? parsedValues[0] : parsedValues;
    }
  }
  return parsed;
}

const PROJECT_VIEW_PATHNAME =
  /^\/dashboard\/workspace\/[^/]+\/project\/[^/]+\/(?:backlog|board|calendar|gantt)\/?$/u;

export function isProjectViewPathname(pathname: string | undefined): boolean {
  return pathname !== undefined && PROJECT_VIEW_PATHNAME.test(pathname);
}

/**
 * The router-wide `parseSearch`. Only the four legacy project view routes get the
 * string-preserving codec; every other route keeps TanStack's default parsing so its
 * search typing is unchanged (for example a numeric-looking `q` on another screen is
 * still the number the default codec produces). The pathname is the current browser
 * location: on initial load and history traversal that is the destination, but a
 * programmatic `navigate` parses the destination search before the location moves, so
 * the pathname can belong to the route being left. `parseProjectViewSearch` therefore
 * also accepts numbers and booleans as their string form.
 */
export function createRouterParseSearch(
  getPathname: () => string | undefined,
): (search: string) => Record<string, unknown> {
  return (search) =>
    isProjectViewPathname(getPathname())
      ? parseProjectRouterSearch(search)
      : (defaultParseSearch(search) as Record<string, unknown>);
}

export function parseProjectViewSearchFromParams(
  params: URLSearchParams,
  parseSearch = parseProjectViewSearch,
): ProjectViewSearch {
  return parseSearch(parseProjectRouterSearch(params.toString()));
}

function stringifyProjectSearchValue(key: string, value: string): string {
  return (
    new URLSearchParams(defaultStringifySearch({ [key]: value })).get(key) ??
    value
  );
}

export function appendProjectViewSearchParams(
  params: URLSearchParams,
  raw: unknown,
  parseSearch = parseProjectViewSearch,
) {
  const search = parseSearch(raw);
  for (const [key, value] of Object.entries({
    layout: search.layout,
    ...search,
  })) {
    if (Array.isArray(value)) {
      for (const entry of value)
        params.append(key, stringifyProjectSearchValue(key, entry));
    } else if (value && typeof value === "object") {
      params.set(key, JSON.stringify(value));
    } else if (value) {
      params.set(key, stringifyProjectSearchValue(key, value));
    }
  }
}

export function parseProjectBoardSearch(raw: unknown) {
  return parseProjectViewSearch(raw) satisfies ProjectBoardSearch;
}

export function parseProjectBacklogSearch(raw: unknown) {
  return parseProjectViewSearch(raw) satisfies ProjectBacklogSearch;
}
