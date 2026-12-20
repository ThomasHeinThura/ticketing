export type WorkItemPriority = "low" | "medium" | "high" | "urgent";

const VALID_PRIORITIES: ReadonlySet<string> = new Set([
  "low",
  "medium",
  "high",
  "urgent",
]);

const KEY_SHAPE = /^(.+)-(\d+)$/;

export function hasValidKey(key: unknown, number: unknown): key is string {
  if (typeof key !== "string") return false;
  const match = KEY_SHAPE.exec(key);
  if (!match) return false;
  if (typeof number !== "number" || !Number.isFinite(number)) return false;
  return Number(match[2]) === number;
}

export function hasValidTitle(title: unknown): title is string {
  return typeof title === "string" && title.trim().length > 0;
}

export function hasValidPriority(
  priority: unknown,
): priority is WorkItemPriority | null {
  return (
    priority === null ||
    (typeof priority === "string" && VALID_PRIORITIES.has(priority))
  );
}

export function hasValidDueDate(dueDate: unknown): dueDate is string | null {
  if (dueDate === null) return true;
  return typeof dueDate === "string" && !Number.isNaN(Date.parse(dueDate));
}
