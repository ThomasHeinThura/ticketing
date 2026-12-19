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

function redactionIsIntact(receipt: z.infer<typeof createSourceReceiptSchema>) {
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

export async function revalidateCreateSourceConnectionReplay(
  c: Context,
  receipt: unknown,
) {
  const input = createSourceReplayInputSchema.safeParse(await c.req.json());
  const body = createSourceReceiptSchema.safeParse(receipt);
  if (!input.success || !body.success) unavailable();
  if (!redactionIsIntact(body.data)) unavailable();
  if (
    body.data.workspaceId !== input.data.workspaceId ||
    body.data.pluginId !== input.data.pluginId ||
    body.data.name !== input.data.name ||
    body.data.hasCredential !== (input.data.credential !== undefined)
  )
    unavailable();

  const actor = importActor(c);
  await db.transaction(async (tx) => {
    await requireImportInstanceAdmin(tx, actor, "POST /api/import-sources");
    await requireImportWorkspaceRead(tx, actor, body.data.workspaceId);
    const row = await loadSourceCreateReplayConnection(
      tx,
      body.data.id,
      body.data.workspaceId,
    );
    if (!row) unavailable();
    const redacted = redactSourceConfig(parseReplayConfig(row.configJson));
    if (
      row.workspaceId !== body.data.workspaceId ||
      row.pluginId !== body.data.pluginId ||
      row.name !== body.data.name ||
      row.readOnly !== body.data.readOnly ||
      row.hasCredential !== body.data.hasCredential ||
      row.createdAt.toISOString() !== body.data.createdAt ||
      sha256Canonical(redacted.config) !== sha256Canonical(body.data.config) ||
      sha256Canonical(redacted.inline) !== sha256Canonical(body.data.inline)
    )
      unavailable();
  });
}
