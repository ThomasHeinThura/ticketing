import { createHash } from "node:crypto";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import db from "../../database";
import { IMPORT_PLUGIN_IDS } from "../../database/schema-imports";
import { z } from "../../openapi";
import {
  importActor,
  requireImportInstanceAdmin,
  requireImportWorkspaceRead,
} from "../access";
import { sha256Canonical } from "../content";
import {
  INLINE_TEXT_KEYS,
  redactSourceConfig,
  SECRET_LIKE_KEY,
} from "./source-config";
import { loadSourceCreateReplayConnection } from "./source-replay.repository";

const jsonObject = z.record(z.string(), z.unknown());
const createSourceReplayInputSchema = z.object({
  workspaceId: z.string().min(1),
  pluginId: z.enum(IMPORT_PLUGIN_IDS),
  name: z.string().min(1),
  credential: z.string().min(1).optional(),
});
const createSourceReceiptSchema = z
  .object({
    id: z.string().min(1),
    workspaceId: z.string().min(1),
    pluginId: z.enum(IMPORT_PLUGIN_IDS),
    name: z.string().min(1),
    config: jsonObject,
    inline: z.record(
      z.string(),
      z.object({ bytes: z.number().int().min(0).safe() }).strict(),
    ),
    hasCredential: z.boolean(),
    readOnly: z.literal(true),
    createdAt: z.string().datetime(),
  })
  .strict();
type CreateSourceReceipt = z.infer<typeof createSourceReceiptSchema>;
const SOURCE_CREATE_RECEIPT_REFERENCE = "import-source-create-reference-v1";
const createSourceReceiptReferenceSchema = z
  .object({
    receipt: z.literal(SOURCE_CREATE_RECEIPT_REFERENCE),
    sourceId: z.string().min(1),
    responseSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  })
  .strict();

function sha256Utf8(value: string) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function serializedReceiptSha256(receipt: CreateSourceReceipt) {
  return sha256Utf8(JSON.stringify(receipt));
}

export function createSourceCreationReplayReference(
  sourceId: string,
  serializedReceipt: string,
) {
  return {
    receipt: SOURCE_CREATE_RECEIPT_REFERENCE,
    sourceId,
    responseSha256: sha256Utf8(serializedReceipt),
  };
}

function unavailable(): never {
  throw new HTTPException(409, {
    message: "Import retry result is unavailable",
  });
}

function parseReplayConfig(value: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    unavailable();
  }
  const object = jsonObject.safeParse(parsed);
  if (!object.success) unavailable();
  return object.data;
}

function redactionIsIntact(receipt: CreateSourceReceipt) {
  return (
    Object.keys(receipt.config).every(
      (key) =>
        !(INLINE_TEXT_KEYS as readonly string[]).includes(key) &&
        !SECRET_LIKE_KEY.test(key),
    ) &&
    Object.keys(receipt.inline).every((key) =>
      (INLINE_TEXT_KEYS as readonly string[]).includes(key),
    )
  );
}

type SourceReplayRow = NonNullable<
  Awaited<ReturnType<typeof loadSourceCreateReplayConnection>>
>;

function receiptFromRow(row: SourceReplayRow): CreateSourceReceipt {
  if (!row.readOnly) unavailable();
  const redacted = redactSourceConfig(parseReplayConfig(row.configJson));
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    pluginId: row.pluginId,
    name: row.name,
    config: redacted.config,
    inline: redacted.inline,
    hasCredential: row.hasCredential,
    readOnly: true,
    createdAt: row.createdAt.toISOString(),
  };
}

async function withLiveReceipt<T>(
  c: Context,
  input: z.infer<typeof createSourceReplayInputSchema>,
  sourceId: string,
  validate: (current: CreateSourceReceipt) => T,
) {
  const actor = importActor(c);
  return db.transaction(async (tx) => {
    await requireImportInstanceAdmin(tx, actor, "POST /api/import-sources");
    await requireImportWorkspaceRead(tx, actor, input.workspaceId);
    const row = await loadSourceCreateReplayConnection(
      tx,
      sourceId,
      input.workspaceId,
    );
    if (!row) unavailable();
    return validate(receiptFromRow(row));
  });
}

export async function revalidateCreateSourceConnectionReplay(
  c: Context,
  receipt: unknown,
): Promise<CreateSourceReceipt | undefined> {
  const input = createSourceReplayInputSchema.safeParse(await c.req.json());
  if (!input.success) unavailable();

  const reference = createSourceReceiptReferenceSchema.safeParse(receipt);
  if (reference.success) {
    return withLiveReceipt(
      c,
      input.data,
      reference.data.sourceId,
      (reconstructed) => {
        if (
          reconstructed.id !== reference.data.sourceId ||
          reconstructed.workspaceId !== input.data.workspaceId ||
          reconstructed.pluginId !== input.data.pluginId ||
          reconstructed.name !== input.data.name ||
          reconstructed.hasCredential !==
            (input.data.credential !== undefined) ||
          serializedReceiptSha256(reconstructed) !==
            reference.data.responseSha256
        )
          unavailable();
        return reconstructed;
      },
    );
  }

  const body = createSourceReceiptSchema.safeParse(receipt);
  if (!body.success) unavailable();
  if (!redactionIsIntact(body.data)) unavailable();
  if (
    body.data.workspaceId !== input.data.workspaceId ||
    body.data.pluginId !== input.data.pluginId ||
    body.data.name !== input.data.name ||
    body.data.hasCredential !== (input.data.credential !== undefined)
  )
    unavailable();

  await withLiveReceipt(c, input.data, body.data.id, (current) => {
    if (
      current.id !== body.data.id ||
      current.workspaceId !== body.data.workspaceId ||
      current.pluginId !== body.data.pluginId ||
      current.name !== body.data.name ||
      current.readOnly !== body.data.readOnly ||
      current.hasCredential !== body.data.hasCredential ||
      current.createdAt !== body.data.createdAt ||
      sha256Canonical(current.config) !== sha256Canonical(body.data.config) ||
      sha256Canonical(current.inline) !== sha256Canonical(body.data.inline)
    )
      unavailable();
  });
  return undefined;
}
