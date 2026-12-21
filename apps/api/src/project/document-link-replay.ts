import { HTTPException } from "hono/http-exception";
import { utf8StoredJsonForm } from "../middleware/replay-200";
import { z } from "../openapi";
import type { createDocumentLinkBody } from "./schema";

const replayTimestamp = z.string().datetime({ offset: true });

export const replayedCreatedDocumentLink = z.strictObject({
  id: z.string(),
  projectId: z.string(),
  url: z.string(),
  title: z.string(),
  kind: z.enum(["contract", "sow", "design", "handover", "other"]),
  description: z.string().nullable(),
  customerVisible: z.boolean(),
  createdAt: replayTimestamp,
  updatedAt: replayTimestamp,
});

export type CreatedDocumentLinkReceipt = z.infer<
  typeof replayedCreatedDocumentLink
>;

export function unavailableCreatedDocumentLinkReplay(): never {
  throw new HTTPException(409, {
    message: "document_link_replay_result_unavailable",
  });
}

/**
 * node-postgres writes text parameters with Node's UTF-8 encoder (pg-protocol's
 * `addInt32PrefixedString` -> `buffer.write(value, offset, "utf-8")`), which replaces an
 * unpaired UTF-16 code unit with U+FFFD. The persisted row -- and therefore the stored
 * receipt -- carries that form, while a byte-identical retry still holds the original code
 * unit after JSON parsing. Compare in the form PostgreSQL stored so an exact retry of an
 * accepted creation replays instead of failing closed. Creation itself is untouched: the
 * same driver encoding has always decided what is persisted.
 */
const utf8StoredForm = (value: string): string =>
  utf8StoredJsonForm(value) as string;

export function createdDocumentLinkReceiptMatches(
  input: z.infer<typeof createDocumentLinkBody>,
  receipt: CreatedDocumentLinkReceipt,
  projectId: string,
): boolean {
  const expectedDescription = input.description?.trim()
    ? utf8StoredForm(input.description)
    : null;
  return (
    receipt.projectId === projectId &&
    receipt.url === utf8StoredForm(input.url) &&
    receipt.title === utf8StoredForm(input.title) &&
    receipt.kind === (input.kind ?? "other") &&
    receipt.description === expectedDescription &&
    receipt.customerVisible === (input.customerVisible ?? false)
  );
}
