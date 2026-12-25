import { constants, realpathSync } from "node:fs";
import { open, realpath, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { and, eq, isNull, or, sql } from "drizzle-orm";
import db, { getDatabasePool, schema } from "../src/database";
import { lockInstanceAdminSerialization } from "../src/instance/users/repository";
import { suppressHistoricalImmediateEmailBacklog } from "../src/notification/historical-backlog.repository";
import { heldImmediateEmailBacklog } from "../src/notification/immediate-runtime.repository";

type Manifest = { cutoff: string | null; deliveryIds: string[] };

/** A refusal whose fixed message is safe to print; every other failure stays generic. */
export class BacklogCommandError extends Error {}

const USAGE =
  "Invalid arguments. Use --dry-run [--out <file>], or --dismiss --manifest <file> --actor-email <email> --reason <text>.";
const UNTRUSTED_MANIFEST =
  "Refusing the manifest: it must be a regular file you own that is not group or world writable, in a directory owned by you or root that is not group or world writable, on a path without symlinks.";

/** Microsecond text, because a JavaScript Date would round PostgreSQL's cutoff. */
const CUTOFF_TEXT = sql<
  string | null
>`to_char(${schema.instanceSettingTable.immediateEmailParityCutoffAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

export async function reviewHeldEmailBacklog() {
  return db.transaction(
    async (tx) => {
      const [setting] = await tx
        .select({ cutoff: CUTOFF_TEXT })
        .from(schema.instanceSettingTable)
        .where(eq(schema.instanceSettingTable.id, "singleton"))
        .limit(1);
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
        cutoff: setting?.cutoff ?? null,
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
    (manifest.cutoff !== null && typeof manifest.cutoff !== "string") ||
    !Array.isArray(manifest.deliveryIds) ||
    !manifest.deliveryIds.every(
      (id) => typeof id === "string" && id.length > 0 && id.length <= 1024,
    )
  )
    throw new BacklogCommandError(
      "The manifest is not a valid dry-run manifest.",
    );
  if (!actorEmail.trim() || !reason.trim() || reason.length > 1024)
    throw new BacklogCommandError(
      "An actor email and a reason of 1 to 1024 characters are required.",
    );
  return db.transaction(async (tx) => {
    await lockInstanceAdminSerialization(tx);
    // Same live condition as online authority: admin role, active staff person, not suspended.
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
          or(
            isNull(schema.userTable.banned),
            eq(schema.userTable.banned, false),
          ),
        ),
      )
      .limit(1);
    if (!actor)
      throw new BacklogCommandError(
        "The actor must be an active, unsuspended staff instance administrator.",
      );
    const [setting] = await tx
      .select({ cutoff: CUTOFF_TEXT })
      .from(schema.instanceSettingTable)
      .where(eq(schema.instanceSettingTable.id, "singleton"))
      .for("share")
      .limit(1);
    if (!setting?.cutoff)
      throw new BacklogCommandError(
        "No historical backlog cutoff is set, so there is nothing to dismiss.",
      );
    if (setting.cutoff !== manifest.cutoff)
      throw new BacklogCommandError(
        "The manifest cutoff does not match the current cutoff.",
      );
    if (!manifest.deliveryIds.length)
      return { suppressed: 0, auditId: null, auditIds: [] };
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
    return {
      suppressed: result.suppressed,
      auditId: result.auditId,
      auditIds: result.auditIds,
    };
  });
}

/**
 * Reads a reviewed manifest through one descriptor that follows no symlink, and only when nobody
 * but its owner could have rewritten or replaced it.
 */
export async function readBacklogManifest(path: string): Promise<Manifest> {
  const uid = process.getuid?.();
  const untrusted = () => new BacklogCommandError(UNTRUSTED_MANIFEST);
  // macOS links /tmp to /private/tmp; no other part of the path may be a symlink.
  const manifest = resolve(path).replace(/^\/tmp(?=\/)/u, () =>
    realpathSync("/tmp"),
  );
  const parent = dirname(manifest);
  const directory = await realpath(parent)
    .then((real) => (real === parent ? stat(parent) : null))
    .catch(() => null);
  if (
    !directory ||
    (directory.uid !== uid && directory.uid !== 0) ||
    directory.mode & 0o022
  )
    throw untrusted();
  // O_NONBLOCK keeps a FIFO from hanging the open; it has no effect on a regular file.
  const handle = await open(
    manifest,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch(() => {
    throw untrusted();
  });
  try {
    const file = await handle.stat();
    if (!file.isFile() || file.uid !== uid || file.mode & 0o022)
      throw untrusted();
    const text = await handle.readFile("utf8");
    try {
      return JSON.parse(text) as Manifest;
    } catch {
      throw new BacklogCommandError(
        "The manifest is not a valid dry-run manifest.",
      );
    }
  } finally {
    await handle.close();
  }
}

function readArguments(args: string[]) {
  try {
    return parseArgs({
      args,
      options: {
        "dry-run": { type: "boolean" },
        dismiss: { type: "boolean" },
        out: { type: "string" },
        manifest: { type: "string" },
        "actor-email": { type: "string" },
        reason: { type: "string" },
      },
      strict: true,
    }).values;
  } catch {
    throw new BacklogCommandError(USAGE);
  }
}

async function main() {
  const values = readArguments(process.argv.slice(2));
  if (values.dismiss) {
    if (
      values["dry-run"] ||
      values.out ||
      !values.manifest ||
      !values["actor-email"] ||
      !values.reason
    )
      throw new BacklogCommandError(USAGE);
    const result = await dismissHeldEmailBacklog(
      await readBacklogManifest(values.manifest),
      values["actor-email"],
      values.reason,
    );
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } else {
    if (values.manifest || values["actor-email"] || values.reason)
      throw new BacklogCommandError(USAGE);
    const { cutoff, total, breakdown, deliveryIds } =
      await reviewHeldEmailBacklog();
    if (values.out)
      await writeFile(
        values.out,
        `${JSON.stringify({ cutoff, deliveryIds }, null, 2)}\n`,
        { mode: 0o600, flag: "wx" },
      ).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "EEXIST") throw error;
        throw new BacklogCommandError(
          "The --out file already exists; choose a new path.",
        );
      });
    process.stdout.write(`${JSON.stringify({ cutoff, total, breakdown })}\n`);
  }
}

// `.ts` from source, `.js` as bundled into the runtime image.
if (/held-email-backlog\.(?:ts|js)$/u.test(process.argv[1] ?? ""))
  main()
    .catch((error: unknown) => {
      process.stderr.write(
        `${error instanceof BacklogCommandError ? error.message : "Held email backlog command failed."}\n`,
      );
      process.exitCode = 1;
    })
    .finally(async () => getDatabasePool().end());
