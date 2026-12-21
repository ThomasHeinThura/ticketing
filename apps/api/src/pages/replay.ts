import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import {
  parseReplayBody,
  replayResultUnavailable,
  revalidateIdempotent200,
  sameJson,
  utf8StoredForm,
  utf8StoredJsonForm,
} from "../middleware/replay-200";
import { z } from "../openapi";
import { authorisePages, PAGE_NOT_FOUND, type PageScope } from "./access";
import { cleanBody, findPage } from "./repository";
import { pageSchema } from "./response";
import { restorePageBody, updatePageBody } from "./schema";

const replayTimestamp = z.string().datetime({ offset: true });

/** The mutation response as it exists after JSON serialization (timestamps are strings). */
export const replayedPageSchema = z.strictObject({
  ...pageSchema.shape,
  createdAt: replayTimestamp,
  updatedAt: replayTimestamp,
});
export type ReplayedPage = z.infer<typeof replayedPageSchema>;

export function unavailablePageReplay(): never {
  replayResultUnavailable("page_replay_result_unavailable");
}

function baseReceiptMatches(
  receipt: ReplayedPage,
  scope: PageScope,
  id: string,
): boolean {
  return (
    receipt.id === id &&
    receipt.projectId === scope.projectId &&
    receipt.canEdit === true
  );
}

export function updatedPageReceiptMatches(
  input: z.infer<typeof updatePageBody>,
  receipt: ReplayedPage,
  scope: PageScope,
  id: string,
): boolean {
  if (!baseReceiptMatches(receipt, scope, id)) return false;
  if (receipt.version !== input.expectedVersion + 1) return false;
  if (
    input.title !== undefined &&
    receipt.title !== utf8StoredForm(input.title)
  )
    return false;
  if (input.parentId !== undefined && receipt.parentId !== input.parentId)
    return false;
  if (input.body !== undefined) {
    const cleaned = cleanBody(input.body);
    if (!sameJson(receipt.body, utf8StoredJsonForm(cleaned.doc))) return false;
  }
  return true;
}

export function restoredPageReceiptMatches(
  input: z.infer<typeof restorePageBody>,
  receipt: ReplayedPage,
  scope: PageScope,
  id: string,
): boolean {
  return (
    baseReceiptMatches(receipt, scope, id) &&
    receipt.version === input.expectedVersion + 1
  );
}

export function undeletedPageReceiptMatches(
  receipt: ReplayedPage,
  scope: PageScope,
  id: string,
): boolean {
  return baseReceiptMatches(receipt, scope, id);
}

function receipt(receipt: unknown): ReplayedPage {
  const parsed = replayedPageSchema.safeParse(receipt);
  if (!parsed.success) unavailablePageReplay();
  return parsed.data;
}

async function requireLivePage(scope: PageScope, id: string) {
  if (!(await findPage(scope, id)))
    throw new HTTPException(404, { message: PAGE_NOT_FOUND });
}

async function validateUpdate(c: Context, value: unknown) {
  const { scope } = await authorisePages(c, "project:update");
  const input = await parseReplayBody(c, updatePageBody, unavailablePageReplay);
  const id = c.req.param("id") ?? "";
  const parsed = receipt(value);
  if (!updatedPageReceiptMatches(input, parsed, scope, id))
    unavailablePageReplay();
  await requireLivePage(scope, id);
}

async function validateRestore(c: Context, value: unknown) {
  const { scope } = await authorisePages(c, "project:update");
  const input = await parseReplayBody(
    c,
    restorePageBody,
    unavailablePageReplay,
  );
  const id = c.req.param("id") ?? "";
  const parsed = receipt(value);
  if (!restoredPageReceiptMatches(input, parsed, scope, id))
    unavailablePageReplay();
  await requireLivePage(scope, id);
}

async function validateUndelete(c: Context, value: unknown) {
  const { scope } = await authorisePages(c, "project:update");
  const id = c.req.param("id") ?? "";
  const parsed = receipt(value);
  if (!undeletedPageReceiptMatches(parsed, scope, id)) unavailablePageReplay();
  await requireLivePage(scope, id);
}

export const revalidateUpdatePageReplay = revalidateIdempotent200(
  unavailablePageReplay,
  validateUpdate,
);
export const revalidateRestorePageReplay = revalidateIdempotent200(
  unavailablePageReplay,
  validateRestore,
);
export const revalidateUndeletePageReplay = revalidateIdempotent200(
  unavailablePageReplay,
  validateUndelete,
);
