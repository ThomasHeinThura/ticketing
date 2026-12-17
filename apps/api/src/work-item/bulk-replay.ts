import type { BulkWorkItemResult } from "./controllers/bulk-work-items";
import { bulkWorkItemsResponseSchema } from "./response";

const REPLAY_NOT_FOUND = "Work item not found";

/**
 * Tie a cached 200 receipt to the exact unique key set the request submitted.
 *
 * Every legitimate producer is an exact partition of `new Set(workItemKeys)`:
 * the direct executor iterates that set once and records one outcome per key;
 * the zero-eligible assign/delete paths fail every unique target. Duplicates in
 * the submitted array therefore appear once here, never once per submission.
 */
export function validateBulkReplayResult(
  value: unknown,
  workItemKeys: readonly string[],
): BulkWorkItemResult | undefined {
  const parsed = bulkWorkItemsResponseSchema.safeParse(value);
  if (!parsed.success) return undefined;

  const expected = new Set(workItemKeys);
  const seen = new Set<string>();
  for (const key of parsed.data.succeeded) {
    if (!expected.has(key) || seen.has(key)) return undefined;
    seen.add(key);
  }
  for (const { id } of parsed.data.failed) {
    if (!expected.has(id) || seen.has(id)) return undefined;
    seen.add(id);
  }
  return seen.size === expected.size ? parsed.data : undefined;
}

/** Read and validate a cached replay body; malformed and unattributable bytes both fail closed. */
export async function readValidatedBulkReplayResult(
  response: Response,
  workItemKeys: readonly string[],
): Promise<BulkWorkItemResult | undefined> {
  let value: unknown;
  try {
    value = await response.clone().json();
  } catch {
    return undefined;
  }
  return validateBulkReplayResult(value, workItemKeys);
}

/**
 * Move outcomes whose row is no longer readable behind the ordinary not-found
 * reason. Existing failure order is retained unless a success has to be moved;
 * direct producers already order failures by first submitted key order, so
 * rebuilding in that same order cannot reorder a legitimate receipt.
 */
export function projectBulkReplayResult(
  result: BulkWorkItemResult,
  unreadableKeys: ReadonlySet<string>,
  workItemKeys: readonly string[],
): BulkWorkItemResult {
  if (unreadableKeys.size === 0) return result;

  const hiddenSuccesses = result.succeeded.filter((key) =>
    unreadableKeys.has(key),
  );
  const failedNeedsRedaction = result.failed.some(
    ({ id, reason }) => unreadableKeys.has(id) && reason !== REPLAY_NOT_FOUND,
  );
  if (hiddenSuccesses.length === 0 && !failedNeedsRedaction) return result;

  const succeeded = result.succeeded.filter((key) => !unreadableKeys.has(key));
  if (hiddenSuccesses.length === 0) {
    return {
      succeeded,
      failed: result.failed.map(({ id, reason }) => ({
        id,
        reason: unreadableKeys.has(id) ? REPLAY_NOT_FOUND : reason,
      })),
    };
  }

  const failures = new Map(
    result.failed.map(({ id, reason }) => [
      id,
      unreadableKeys.has(id) ? REPLAY_NOT_FOUND : reason,
    ]),
  );
  for (const key of hiddenSuccesses) failures.set(key, REPLAY_NOT_FOUND);
  return {
    succeeded,
    failed: [...new Set(workItemKeys)].flatMap((id) => {
      const reason = failures.get(id);
      return reason === undefined ? [] : [{ id, reason }];
    }),
  };
}
