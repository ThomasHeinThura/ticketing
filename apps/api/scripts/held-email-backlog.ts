import { readFile, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { and, eq, sql } from "drizzle-orm";
import db, { getDatabasePool, schema } from "../src/database";
import { lockInstanceAdminSerialization } from "../src/instance/users/repository";
import { suppressHistoricalImmediateEmailBacklog } from "../src/notification/historical-backlog.repository";
import { heldImmediateEmailBacklog } from "../src/notification/immediate-runtime.repository";

type Manifest = { cutoff: string; deliveryIds: string[] };

export async function reviewHeldEmailBacklog() {
  return db.transaction(
    async (tx) => {
      const [setting] = await tx
        .select({
          cutoff: schema.instanceSettingTable.immediateEmailParityCutoffAt,
        })
        .from(schema.instanceSettingTable)
        .where(eq(schema.instanceSettingTable.id, "singleton"))
        .limit(1);
      if (!setting?.cutoff)
        throw new Error("Historical backlog cutoff is unavailable");
      const result =
        await tx.execute(sql`SELECT d.id, o.kind FROM notification_delivery d
      JOIN outbox o ON o.event_id = d.event_id
      WHERE d.state = 'pending' AND d.digest_id IS NULL AND ${heldImmediateEmailBacklog()}
      ORDER BY d.id`);
      const rows = result.rows as Array<{ id: string; kind: string }>;
      const breakdown: Record<string, number> = {};
      for (const row of rows)
        breakdown[row.kind] = (breakdown[row.kind] ?? 0) + 1;
      return {
        cutoff: setting.cutoff.toISOString(),
        total: rows.length,
        breakdown,
        deliveryIds: rows.map((row) => row.id),
      };
    },
    { accessMode: "read only", isolationLevel: "repeatable read" },
  );
}

export async function dismissHeldEmailBacklog(
  manifest: Manifest,
  actorEmail: string,
  reason: string,
) {
  if (
    !manifest ||
    typeof manifest.cutoff !== "string" ||
    !Array.isArray(manifest.deliveryIds) ||
    !manifest.deliveryIds.every(
      (id) => typeof id === "string" && id.length > 0,
    ) ||
    !actorEmail.trim() ||
    !reason.trim()
  )
    throw new TypeError("Invalid dismissal request");
  return db.transaction(async (tx) => {
    await lockInstanceAdminSerialization(tx);
    const [actor] = await tx
      .select({ id: schema.userTable.id })
      .from(schema.userTable)
      .innerJoin(
        schema.personTable,
        and(
          eq(schema.personTable.userId, schema.userTable.id),
          eq(schema.personTable.side, "staff"),
          eq(schema.personTable.active, true),
        ),
      )
      .where(
        and(
          eq(schema.userTable.email, actorEmail),
          eq(schema.userTable.role, "admin"),
        ),
      )
      .limit(1);
    if (!actor) throw new Error("Active staff instance administrator required");
    const [setting] = await tx
      .select({
        cutoff: schema.instanceSettingTable.immediateEmailParityCutoffAt,
      })
      .from(schema.instanceSettingTable)
      .where(eq(schema.instanceSettingTable.id, "singleton"))
      .for("share")
      .limit(1);
    if (!setting?.cutoff || setting.cutoff.toISOString() !== manifest.cutoff)
      throw new Error("Manifest cutoff does not match current cutoff");
    if (!manifest.deliveryIds.length) return { suppressed: 0, auditId: null };
    const result = await suppressHistoricalImmediateEmailBacklog(
      {
        cutoff: setting.cutoff,
        deliveryIds: manifest.deliveryIds,
        actorId: actor.id,
        reason,
        eventKind: null,
      },
      tx,
    );
    return { suppressed: result.suppressed, auditId: result.auditId };
  });
}

async function main() {
  const { values } = parseArgs({
    options: {
      "dry-run": { type: "boolean" },
      dismiss: { type: "boolean" },
      out: { type: "string" },
      manifest: { type: "string" },
      "actor-email": { type: "string" },
      reason: { type: "string" },
    },
    strict: true,
  });
  if (values.dismiss) {
    if (
      values["dry-run"] ||
      values.out ||
      !values.manifest ||
      !values["actor-email"] ||
      !values.reason
    )
      throw new Error(
        "Dismissal requires --manifest, --actor-email and --reason",
      );
    const manifest: unknown = JSON.parse(
      await readFile(values.manifest, "utf8"),
    );
    const result = await dismissHeldEmailBacklog(
      manifest as Manifest,
      values["actor-email"],
      values.reason,
    );
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } else {
    if (values.manifest || values["actor-email"] || values.reason)
      throw new Error("Dismissal arguments require --dismiss");
    const { cutoff, total, breakdown, deliveryIds } =
      await reviewHeldEmailBacklog();
    if (values.out)
      await writeFile(
        values.out,
        `${JSON.stringify({ cutoff, deliveryIds }, null, 2)}\n`,
        { mode: 0o600, flag: "wx" },
      );
    process.stdout.write(`${JSON.stringify({ cutoff, total, breakdown })}\n`);
  }
}

if (process.argv[1]?.endsWith("held-email-backlog.ts"))
  main()
    .catch(() => {
      process.stderr.write("Held email backlog command failed.\n");
      process.exitCode = 1;
    })
    .finally(async () => getDatabasePool().end());
