import { createHash, randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { TaskDeskApiError, type TaskDeskClient } from "../taskdesk/client.js";
import {
  errorResult,
  errorResultWithDetail,
  explainFailure,
  textResult,
} from "../utils/mcp-result.js";
import { textToDoc } from "../utils/rich-text.js";
import {
  isSafeTimestamp,
  isSafeToken,
  UNTRUSTED_OUTPUT_NOTICE,
  untrustedContent,
  wrapUntrusted,
} from "../utils/untrusted.js";
import { registerImportBundleTools } from "./import-bundle.js";
import {
  PENDING_DELETION_NOTICE,
  requestPendingDeletion,
} from "./pending-deletion.js";
import {
  PENDING_WORKSPACE_ACCESS_NOTICE,
  requestPendingWorkspaceAccess,
} from "./pending-workspace-access.js";

/**
 * The canonical TaskDesk tool set (mcp-server.md "Tools", `MC-1`..`MC-22`).
 *
 * This server is a thin client over the public API: every tool below is one documented
 * route, so the route's own policy, reach checks, capability intersection with the key's
 * subset, rate limits and audit apply unchanged (`MC-19`). There is no MCP-specific
 * authority. Three rules shape every tool:
 *
 * - `MC-5`: every write tool requires an `idempotencyKey`, sent as the `Idempotency-Key`
 *   header, so a retry after a timeout returns the original result instead of repeating
 *   the write. The model supplies it (a fresh random value per call would not survive the
 *   retry it exists for).
 * - `MC-7` / `MC-17`: no tool directly deletes or decides, except
 *   `remove_project_member`, the immediate `200` direct-grant roster-revocation
 *   exception. Every other destructive tool only asks the canonical route for a pending
 *   action; the key's owner approves in the web app.
 * - `MC-15`: output is wrapped as untrusted content at the output boundary (`run`).
 *
 * Not offered, because the API route they would call does not exist yet: `list_my_work`,
 * `create_submission`. `list_workspaces` calls `GET /api/mcp/workspaces`, because the
 * browser-session-only `GET /api/workspace` refuses keys.
 */

const nonEmptyString = z.string().trim().min(1);
const mcpId = nonEmptyString
  .max(128)
  .refine(
    (value) => !value.includes("\u0000"),
    "IDs must not contain NUL bytes",
  );
const pathSegmentId = mcpId.refine(
  (id) => id !== "." && id !== ".." && !id.includes("/") && !id.includes("\\"),
  "Expected a single path segment ID",
);
const projectReadId = mcpId.refine(
  (id) => id !== "." && id !== "..",
  "Expected a project ID",
);
const prioritySchema = z.enum(["low", "medium", "high", "urgent"]);
const isoDateTimeSchema = z.string().datetime({ offset: true });
const MAX_PAGE_SIZE = 50;

const IDEMPOTENCY_KEY_PATTERN = /^[\x21-\x7E]{1,255}$/;
const idempotencyKeySchema = z
  .string()
  .regex(IDEMPOTENCY_KEY_PATTERN, "1 to 255 printable characters, no spaces")
  .describe(
    "Required. A unique id you choose for this change, e.g. a UUID. Repeating the same request as the same actor with the SAME key within the 24-hour retention window replays without re-running the write; most tools return the original result, while bounded roster-write and shared-reorder receipts hydrate the current live state without reapplying the mutation (legacy saved reorder receipts return stored rows filtered by current reach). Use a NEW key for a different change.",
  );
const importIdempotencyKeySchema = idempotencyKeySchema.max(200);

const WRITE_NOTICE =
  "This changes data. It needs a key that was created with write access (keys are read-only by default); a read-only key is refused. Not approval-gated, but audited as an agent action and rate limited.";
const IMPORT_WRITE_NOTICE =
  "This changes data. It needs a write-enabled key (keys are read-only by default), is audited as an agent action and rate limited. Chunks over 50 records or links require approval by the API key owner in TaskDesk; this tool cannot approve them.";

/**
 * MC-15: every successful tool response passes through `wrapUntrusted` here, at the output
 * boundary, so user-authored fields reach the model only inside `untrusted_content`. A
 * bare string body (a non-JSON response) is wholly user-controllable and is wrapped too.
 */
function run(
  fn: () => Promise<unknown>,
  options: { paged?: boolean } = {},
): Promise<CallToolResult> {
  return fn()
    .then((data) => {
      if (typeof data === "string")
        return textResult(untrustedContent(data, "customer"));
      const wrapped = wrapUntrusted(data);
      // The paging hint is written here, after wrapping and overwriting any server field of
      // the same name, so it is trusted text only the tool can produce.
      return textResult(
        options.paged && hasNextPage(data) && isRecord(wrapped)
          ? { ...wrapped, pagingHint: PAGING_HINT }
          : wrapped,
      );
    })
    .catch((e: unknown) =>
      e instanceof TaskDeskApiError
        ? errorResultWithDetail(explainFailure(e.status, e.detail), e.detail)
        : errorResult(e instanceof Error ? e.message : String(e)),
    );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function renameStakeholderRole(value: unknown): unknown {
  if (!isRecord(value) || !("role" in value)) return value;
  const { role, ...response } = value;
  return { ...response, stakeholderRole: role };
}

/**
 * MC-9: responses are compact. Long descriptions are dropped unless the caller asks for
 * them; a work item's full text is one explicit `includeDescription` away.
 */
function compact(value: unknown, includeDescription: boolean): unknown {
  if (includeDescription) return value;
  if (Array.isArray(value))
    return value.map((item) => compact(item, includeDescription));
  if (value === null || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(value)) {
    if (key === "description") continue;
    out[key] = compact(field, includeDescription);
  }
  return out;
}

/** MC-9 / edge case "Agent requests 10,000 work items": the cap is hard, and the reply says how to page. */
const PAGING_HINT = `There are more results. Call this tool again with cursor set to the nextCursor value (at most ${MAX_PAGE_SIZE} per page).`;

function hasNextPage(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const page = value.page;
  return (
    typeof value.nextCursor === "string" ||
    (isRecord(page) && typeof page.nextCursor === "string")
  );
}

function enc(value: string): string {
  return encodeURIComponent(value);
}

function writeInit(
  method: "POST" | "PUT" | "PATCH" | "DELETE",
  idempotencyKey: string,
  body?: unknown,
  headers: Record<string, string> = {},
): RequestInit {
  return {
    method,
    headers: { ...headers, "Idempotency-Key": idempotencyKey },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  };
}

function versionedHeaders(
  expectedVersion: number | undefined,
): Record<string, string> {
  return expectedVersion === undefined
    ? {}
    : { "If-Match": `"${expectedVersion}"` };
}

function scopedIdempotencyKey(key: string, operation: string): string {
  const digest = createHash("sha256")
    .update(`${operation}\0${key}`)
    .digest("hex");
  return `mcp-import-${digest}`;
}

function deterministicChunkId(key: string): string {
  return createHash("sha256")
    .update(`bulk_create_work_items:chunk\0${key}`)
    .digest("hex");
}

const importItemSchema = z
  .object({
    typeId: nonEmptyString,
    title: nonEmptyString.max(500),
    description: z.unknown().optional(),
    priority: prioritySchema.optional(),
    startDate: isoDateTimeSchema.nullable().optional(),
    dueDate: isoDateTimeSchema.nullable().optional(),
    labelIds: z
      .array(nonEmptyString)
      .max(100)
      .refine((ids) => new Set(ids).size === ids.length, "Duplicate labels")
      .optional(),
    assigneeId: nonEmptyString.optional(),
  })
  .strict();

// Record schema v2 (P6): every member below is optional, so a v1 record parses exactly as before.
// The shapes and caps mirror apps/api/src/imports/schema.ts; the API stays the authority.
const noNul = (value: unknown) => !JSON.stringify(value)?.includes("\\u0000");
const opaqueString = (max: number) =>
  z
    .string()
    .min(1)
    .max(max)
    .refine((value) =>
      [...value].every((character) => {
        const code = character.codePointAt(0) ?? 0;
        return code >= 32 && code !== 127;
      }),
    );
const importSourceEmail = z.string().email().max(320);
const importPersonName = z
  .string()
  .min(1)
  .max(200)
  .refine((value) => !value.includes("\u0000"));
const importHttpsUrl = z
  .string()
  .url()
  .max(2048)
  .refine((value) => {
    try {
      const url = new URL(value);
      return url.protocol === "https:" && !url.username && !url.password;
    } catch {
      return false;
    }
  });
const importSourceRefSchema = z
  .object({ sourceType: opaqueString(80), sourceId: opaqueString(512) })
  .strict();
const importCommentSchema = z
  .object({
    sourceId: opaqueString(512),
    authorEmail: importSourceEmail.optional(),
    authorName: importPersonName.optional(),
    createdAt: isoDateTimeSchema.optional(),
    updatedAt: isoDateTimeSchema.optional(),
    visibility: z.enum(["public", "internal"]).optional(),
    body: z.union([
      z
        .string()
        .min(1)
        .max(100_000)
        .refine((value) => !value.includes("\u0000")),
      z
        .object({ type: z.literal("doc") })
        .passthrough()
        .refine(noNul)
        .refine((value) => JSON.stringify(value).length <= 256 * 1024),
    ]),
  })
  .strict();
const importAttachmentSchema = z
  .object({
    sourceId: opaqueString(512),
    url: importHttpsUrl,
    filename: z
      .string()
      .min(1)
      .max(255)
      .refine(
        (value) =>
          !value.includes("/") &&
          !value.includes("\\") &&
          [...value].every(
            (character) => (character.codePointAt(0) ?? 0) >= 32,
          ),
      ),
    mimeType: z.string().min(1).max(200).optional(),
    size: z.number().int().nonnegative().safe().optional(),
    authorEmail: importSourceEmail.optional(),
    authorName: importPersonName.optional(),
    createdAt: isoDateTimeSchema.optional(),
  })
  .strict();
const importRelationSchema = z
  .object({
    type: z.enum(["relates", "blocks", "duplicates", "precedes", "requires"]),
    target: importSourceRefSchema,
  })
  .strict();
const importHistoryValue = z.union([
  z.string().max(2000),
  z.number().finite(),
  z.boolean(),
  z.null(),
]);
const importHistorySchema = z
  .object({
    sourceId: opaqueString(512),
    at: isoDateTimeSchema,
    authorEmail: importSourceEmail.optional(),
    authorName: importPersonName.optional(),
    field: opaqueString(120),
    from: importHistoryValue.optional(),
    to: importHistoryValue.optional(),
  })
  .strict();
const importCustomFieldSchema = z
  .object({ key: opaqueString(120), value: z.unknown().refine(noNul) })
  .strict();

const importRecordSchema = z
  .object({
    sourceType: nonEmptyString.max(80),
    sourceId: nonEmptyString.max(512),
    sourceUrl: z
      .string()
      .url()
      .max(2048)
      .refine((value) => {
        try {
          const url = new URL(value);
          return url.protocol === "https:" && !url.username && !url.password;
        } catch {
          return false;
        }
      })
      .optional(),
    sourceHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/u)
      .optional(),
    sourceCreatedAt: isoDateTimeSchema.optional(),
    sourceUpdatedAt: isoDateTimeSchema.optional(),
    sourceResolvedAt: isoDateTimeSchema.optional(),
    sourceAuthorEmail: z.string().email().max(320).optional(),
    sourceAuthorName: importPersonName.optional(),
    assigneeEmail: importSourceEmail.optional(),
    stateId: opaqueString(128).optional(),
    parent: importSourceRefSchema.optional(),
    comments: z.array(importCommentSchema).max(500).optional(),
    attachments: z.array(importAttachmentSchema).max(100).optional(),
    relations: z.array(importRelationSchema).max(200).optional(),
    customFields: z.array(importCustomFieldSchema).max(100).optional(),
    history: z.array(importHistorySchema).max(1000).optional(),
    item: importItemSchema,
  })
  .strict();

const importRecordsSchema = z
  .array(importRecordSchema)
  .min(1)
  .max(500)
  .superRefine((records, context) => {
    const seen = new Set<string>();
    records.forEach((record, index) => {
      const key = JSON.stringify([record.sourceType, record.sourceId]);
      if (seen.has(key))
        context.addIssue({
          code: "custom",
          path: [index, "sourceId"],
          message: "Duplicate source identity in import chunk",
        });
      seen.add(key);
    });
  });

const bulkPreviewSchema = z
  .object({
    action: z.literal("preview"),
    idempotencyKey: idempotencyKeySchema,
    workspaceId: nonEmptyString.max(128),
    projectId: nonEmptyString.max(128),
    sourceRef: nonEmptyString.max(200),
    profileId: nonEmptyString.optional(),
    records: importRecordsSchema,
  })
  .strict();

const bulkExecuteSchema = z
  .object({
    action: z.literal("execute"),
    idempotencyKey: idempotencyKeySchema,
    runId: nonEmptyString.max(128),
    chunkId: nonEmptyString.max(128),
    expectedVersion: z.number().int().positive().safe(),
    previewDigest: z.string().regex(/^[a-f0-9]{64}$/u),
    records: importRecordsSchema,
  })
  .strict();

const bulkFinishSchema = z
  .object({
    action: z.literal("finish"),
    idempotencyKey: idempotencyKeySchema,
    runId: nonEmptyString.max(128),
    expectedVersion: z.number().int().positive().safe(),
  })
  .strict();

const importLinkSchema = z
  .object({
    sourceType: nonEmptyString.max(80),
    sourceId: nonEmptyString.max(512),
    targetType: z.literal("work_item"),
    targetId: nonEmptyString.max(128),
    sourceHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/u)
      .optional(),
  })
  .strict();

type VersionedItem = { version?: unknown };

/** One finished tool call, as reported to a server-side telemetry callback. */
export type ToolInvocation = {
  invocationId: string;
  toolName: string;
  durationMs: number;
  outcome: "success" | "error";
};

export function registerTools(
  server: McpServer,
  ctx: {
    client: TaskDeskClient;
    /** Default true (stdio). The remote server has no local files, so it passes false. */
    includeLocalImport?: boolean;
    /** Replaces the client-reported `POST /api/mcp/tool-reports` (remote server). */
    telemetry?: (invocation: ToolInvocation) => void;
    /** Remote OAuth transport only: registers the six session-lifted workspace tools. */
    includeRemoteOAuthOnly?: boolean;
  },
): void {
  const { client } = ctx;

  // MC-15: the tool descriptions say, in words the model reads, that output is untrusted.
  const registerTool = ((
    name: string,
    config: { description?: string },
    cb: unknown,
  ) => {
    const tracked = async (...args: unknown[]) => {
      const invocationId = randomUUID();
      const startedAt = performance.now();
      let outcome: "success" | "error" = "error";
      try {
        const result = await (
          cb as (...callbackArgs: unknown[]) => Promise<unknown>
        )(...args);
        outcome =
          isRecord(result) && result.isError === true ? "error" : "success";
        return result;
      } finally {
        const durationMs = Math.max(
          0,
          Math.min(600_000, Math.floor(performance.now() - startedAt)),
        );
        const invocation = {
          invocationId,
          toolName: name,
          durationMs,
          outcome,
        };
        if (ctx.telemetry) {
          try {
            ctx.telemetry(invocation);
          } catch {
            // Telemetry never affects a tool result.
          }
        } else {
          void client.reportToolInvocation(invocation).catch(() => undefined);
        }
      }
    };
    return server.registerTool(
      name,
      {
        ...config,
        description:
          `${config.description ?? ""} ${UNTRUSTED_OUTPUT_NOTICE}`.trim(),
      } as never,
      tracked as never,
    );
  }) as McpServer["registerTool"];

  /** Registers `name` and any older names kept as aliases for two minor releases. */
  const registerWithAliases = (
    names: readonly string[],
    config: { description?: string; inputSchema?: unknown },
    cb: unknown,
  ) => {
    for (const name of names) registerTool(name, config as never, cb as never);
  };

  async function readVersion(key: string): Promise<number> {
    const item = await client.json<VersionedItem>(
      `/api/work-items/${enc(key)}`,
      {
        method: "GET",
      },
    );
    if (typeof item.version !== "number")
      throw new Error(
        `Could not read the current version of work item ${key}; nothing was changed.`,
      );
    return item.version;
  }

  /** `PATCH /api/work-items/{key}` needs the item's version in `If-Match` (WI-7). */
  async function patchWorkItem(
    key: string,
    idempotencyKey: string,
    body: Record<string, unknown>,
    expectedVersion: number | undefined,
  ) {
    const version = expectedVersion ?? (await readVersion(key));
    return client.json(
      `/api/work-items/${enc(key)}`,
      writeInit("PATCH", idempotencyKey, body, {
        "If-Match": `"${version}"`,
      }),
    );
  }

  /* ---------------------------------------------------------------- *
   * Read tools
   * ---------------------------------------------------------------- */

  registerTool(
    "whoami",
    {
      description:
        "Return the authenticated TaskDesk user's own staff identity and credential type (GET /api/me/identity). Read-only; no session token or permissions are returned.",
      inputSchema: z.object({}),
    },
    async () => run(() => client.json("/api/me/identity", { method: "GET" })),
  );

  registerTool(
    "get_my_permissions",
    {
      description:
        "List your canonical MCP capability names for a workspace or a reachable project. Use projectId for project actions. Capabilities include implications for canonical project writes; legacy summary, health and milestone writes additionally need workspace-role project:update authority and literal project:update key scope. Feature flags, field restrictions and API checks still apply.",
      inputSchema: z
        .object({
          workspaceId: nonEmptyString,
          projectId: nonEmptyString.optional(),
        })
        .strict(),
    },
    async (args) =>
      run(() => {
        const query = new URLSearchParams({ workspaceId: args.workspaceId });
        if (args.projectId) query.set("projectId", args.projectId);
        return client.json(`/api/capabilities/effective?${query}`, {
          method: "GET",
        });
      }),
  );

  registerTool(
    "list_workspaces",
    {
      description:
        "List the workspaces this key can reach: id and name only (GET /api/mcp/workspaces). Read-only. The result is the key owner's own reach, narrowed by the key's capabilities; use an id from here as workspaceId in the other tools.",
      inputSchema: z.object({}),
    },
    async () =>
      run(() => client.json("/api/mcp/workspaces", { method: "GET" })),
  );

  registerTool(
    "list_projects",
    {
      description:
        "List the projects of a workspace that this key can reach (GET /api/project). Read-only; needs project:read.",
      inputSchema: z.object({
        workspaceId: nonEmptyString.describe("Workspace ID"),
        includeArchived: z.boolean().optional(),
      }),
    },
    async (args) => {
      const qs = new URLSearchParams({ workspaceId: args.workspaceId });
      if (args.includeArchived === true) qs.set("includeArchived", "true");
      return run(() =>
        client.json(`/api/project?${qs.toString()}`, { method: "GET" }),
      );
    },
  );

  registerTool(
    "get_project",
    {
      description:
        "Get one project (GET /api/project/{id}). Read-only; needs project:read.",
      inputSchema: z.object({ projectId: projectReadId }),
    },
    async (args) =>
      run(() =>
        client.json(`/api/project/${enc(args.projectId)}`, { method: "GET" }),
      ),
  );

  const projectReadTools: ReadonlyArray<
    readonly [toolName: string, endpoint: string, action: string]
  > = [
    ["get_project_overview", "overview", "Get project overview"],
    ["get_project_health", "health", "Get project health"],
    ["get_project_contract", "contract", "Get project contract"],
    ["list_milestones", "milestones", "List milestones"],
  ];

  for (const [toolName, endpoint, action] of projectReadTools) {
    registerTool(
      toolName,
      {
        description: `${action} (GET /api/project/{id}/${endpoint}). Read-only; needs project:read.`,
        inputSchema: z.object({ projectId: projectReadId }).strict(),
      },
      async (args) =>
        run(() =>
          client.json(`/api/project/${enc(args.projectId)}/${endpoint}`, {
            method: "GET",
          }),
        ),
    );
  }

  for (const [toolName, resource, description] of [
    [
      "list_project_prerequisites",
      "prerequisites",
      "List project prerequisites",
    ],
    [
      "list_project_stakeholders",
      "stakeholders",
      "List project stakeholders and escalation order",
    ],
    [
      "list_project_document_links",
      "document-links",
      "List stored project document links",
    ],
  ] as const) {
    registerTool(
      toolName,
      {
        description: `${description}. Needs project:read. Use nextCursor to continue.`,
        annotations: { readOnlyHint: true, openWorldHint: false },
        inputSchema: z.strictObject({
          projectId: projectReadId,
          cursor: z.string().min(1).max(128).optional(),
          limit: z.number().int().min(1).max(100).optional(),
        }),
      },
      async ({ projectId, cursor, limit }) => {
        const query = new URLSearchParams();
        if (limit !== undefined) query.set("limit", String(limit));
        if (cursor !== undefined) query.set("cursor", cursor);
        const suffix = query.size ? `?${query.toString()}` : "";
        return run(() =>
          client.json(
            `/api/project/${enc(projectId)}/resources/${resource}${suffix}`,
            { method: "GET" },
          ),
        );
      },
    );
  }

  for (const [toolName, memberPath, description, permission] of [
    [
      "list_project_members",
      "members/page",
      "List project members",
      "project:read",
    ],
    [
      "list_project_member_candidates",
      "members/candidates/page",
      "List users who can be added to the project",
      "project:manage_members",
    ],
  ] as const) {
    registerTool(
      toolName,
      {
        description: `${description}. Needs ${permission}. Use nextCursor to continue.`,
        annotations: { readOnlyHint: true, openWorldHint: false },
        inputSchema: z.strictObject({
          projectId: projectReadId,
          cursor: z.string().min(1).max(128).optional(),
          limit: z.number().int().min(1).max(100).optional(),
        }),
      },
      async ({ projectId, cursor, limit }) => {
        const query = new URLSearchParams();
        if (limit !== undefined) query.set("limit", String(limit));
        if (cursor !== undefined) query.set("cursor", cursor);
        const suffix = query.size ? `?${query.toString()}` : "";
        return run(() =>
          client.json(
            `/api/projects/${enc(projectId)}/${memberPath}${suffix}`,
            { method: "GET" },
          ),
        );
      },
    );
  }

  const updateProjectSummaryFieldsSchema = z
    .object({
      objective: z.string().max(4000).nullable().optional(),
      inScope: z.string().max(4000).nullable().optional(),
      outOfScope: z.string().max(4000).nullable().optional(),
      successCriteria: z.string().max(4000).nullable().optional(),
      statusNote: z.string().max(2000).nullable().optional(),
      status: z.enum(["planning", "active", "on_hold", "closed"]).optional(),
    })
    .strict()
    .refine((fields) => Object.keys(fields).length > 0, {
      message: "at least one summary field is required",
    });

  registerTool(
    "update_project_summary",
    {
      description:
        "Update project summary fields with optimistic concurrency. changes contains replacement values. Use null to clear text. Requires project:update. expected must contain the same non-empty keys with their current values.",
      inputSchema: z
        .object({
          projectId: projectReadId,
          idempotencyKey: idempotencyKeySchema,
          changes: updateProjectSummaryFieldsSchema,
          expected: updateProjectSummaryFieldsSchema,
        })
        .strict()
        .refine(({ changes, expected }) => {
          const keys = Object.keys(changes);
          return (
            keys.length === Object.keys(expected).length &&
            keys.every((key) => Object.hasOwn(expected, key))
          );
        }, "changes and expected must contain identical keys"),
    },
    async (args) =>
      run(() => {
        return client.json(
          `/api/project/${enc(args.projectId)}/summary`,
          writeInit("PATCH", args.idempotencyKey, {
            changes: args.changes,
            expected: args.expected,
          }),
        );
      }),
  );

  const projectHealthShapeSchema = z.strictObject({
    health: z.enum(["red", "amber", "green"]).nullable(),
  });

  registerTool(
    "update_project_health",
    {
      description:
        "Update project health using project:update. Pass the current health in expected. After a conflict, reread it and submit a new request with a new key.",
      inputSchema: z.strictObject({
        projectId: projectReadId,
        idempotencyKey: idempotencyKeySchema,
        changes: projectHealthShapeSchema,
        expected: projectHealthShapeSchema,
      }),
    },
    async ({ projectId, idempotencyKey, changes, expected }) =>
      run(() =>
        client.json(
          `/api/project/${enc(projectId)}/health`,
          writeInit("PATCH", idempotencyKey, {
            changes: { health: changes.health },
            expected: { health: expected.health },
          }),
        ),
      ),
  );

  registerTool(
    "create_milestone",
    {
      description:
        "Create a milestone using project:update. Specify whether customers can see it. Reuse the key on retry.",
      inputSchema: z.strictObject({
        projectId: projectReadId,
        idempotencyKey: idempotencyKeySchema,
        name: nonEmptyString.max(200),
        date: isoDateTimeSchema,
        customerVisible: z.boolean(),
      }),
    },
    async ({ projectId, idempotencyKey, name, date, customerVisible }) =>
      run(() =>
        client.json(
          `/api/project/${enc(projectId)}/milestones`,
          writeInit("POST", idempotencyKey, { name, date, customerVisible }),
        ),
      ),
  );

  registerTool(
    "update_milestone",
    {
      description:
        "Edit a milestone using project:update. Read it with list_milestones first and copy its name, date, reachedAt and customerVisible values into expected. After a conflict, reread and submit a new request with a new key.",
      inputSchema: z.strictObject({
        projectId: projectReadId,
        milestoneId: projectReadId,
        idempotencyKey: idempotencyKeySchema,
        changes: z
          .strictObject({
            name: nonEmptyString.max(200).optional(),
            date: isoDateTimeSchema.optional(),
            reached: z.boolean().optional(),
            customerVisible: z.boolean().optional(),
          })
          .refine(
            (changes) => Object.keys(changes).length > 0,
            "Send at least one field",
          ),
        expected: z.strictObject({
          name: z.string(),
          date: isoDateTimeSchema,
          reachedAt: isoDateTimeSchema.nullable(),
          customerVisible: z.boolean(),
        }),
      }),
    },
    async ({ projectId, milestoneId, idempotencyKey, changes, expected }) =>
      run(() =>
        client.json(
          `/api/project/${enc(projectId)}/milestones/${enc(milestoneId)}`,
          writeInit("PATCH", idempotencyKey, { changes, expected }),
        ),
      ),
  );

  registerTool(
    "create_project_prerequisite",
    {
      description: `Create one durable prerequisite row on a live project (POST /api/project/{id}/prerequisites; needs project:update). ${WRITE_NOTICE} ownerSide declares who must satisfy it; omit isBlocking for false and omit dueDate or use null for no due date. Retry the same request with the same key; use a new key for a different prerequisite.`,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
      inputSchema: z.strictObject({
        projectId: projectReadId,
        idempotencyKey: idempotencyKeySchema,
        title: nonEmptyString.max(200),
        ownerSide: z.enum(["us", "customer", "both"]),
        dueDate: isoDateTimeSchema.nullable().optional(),
        isBlocking: z.boolean().optional(),
      }),
    },
    async ({
      projectId,
      idempotencyKey,
      title,
      ownerSide,
      dueDate,
      isBlocking,
    }) =>
      run(() =>
        client.json(
          `/api/project/${enc(projectId)}/prerequisites`,
          writeInit("POST", idempotencyKey, {
            title,
            ownerSide,
            ...(dueDate !== undefined ? { dueDate } : {}),
            ...(isBlocking !== undefined ? { isBlocking } : {}),
          }),
        ),
      ),
  );

  registerTool(
    "update_project_prerequisite",
    {
      description:
        "Edit a prerequisite using project:update. Read it with list_project_prerequisites first and copy title, ownerSide, dueDate, isBlocking, completedAt, and updatedAt into expected; use the data value of any untrusted_content wrapper. completed:true stamps the current completion date, completed:false clears it, and omitting completed preserves it. Retry the same request with the same key; after a conflict, reread and submit a new request with a new key.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
      inputSchema: z.strictObject({
        projectId: projectReadId,
        prerequisiteId: projectReadId,
        idempotencyKey: idempotencyKeySchema,
        changes: z
          .strictObject({
            title: nonEmptyString.max(200).optional(),
            ownerSide: z.enum(["us", "customer", "both"]).optional(),
            dueDate: isoDateTimeSchema.nullable().optional(),
            isBlocking: z.boolean().optional(),
            completed: z.boolean().optional(),
          })
          .refine(
            (changes) => Object.keys(changes).length > 0,
            "Send at least one field",
          ),
        expected: z.strictObject({
          title: z.string(),
          ownerSide: z.enum(["us", "customer", "both"]),
          dueDate: isoDateTimeSchema.nullable(),
          isBlocking: z.boolean(),
          completedAt: isoDateTimeSchema.nullable(),
          updatedAt: isoDateTimeSchema,
        }),
      }),
    },
    async ({ projectId, prerequisiteId, idempotencyKey, changes, expected }) =>
      run(() =>
        client.json(
          `/api/project/${enc(projectId)}/prerequisites/${enc(prerequisiteId)}/conditional?expectedUpdatedAt=${enc(expected.updatedAt)}`,
          writeInit("PATCH", idempotencyKey, changes),
        ),
      ),
  );

  const documentLinkKindSchema = z.enum([
    "contract",
    "sow",
    "design",
    "handover",
    "other",
  ]);
  const documentLinkUrlInputSchema = z
    .string()
    .max(2048)
    .refine((value) => !value.includes("\u0000"))
    .refine((value) => {
      try {
        return ["http:", "https:"].includes(new URL(value).protocol);
      } catch {
        return false;
      }
    }, "must be an http(s) URL");
  const documentLinkDescriptionInputSchema = z
    .string()
    .max(2000)
    .refine((value) => !value.includes("\u0000"))
    .nullable();
  const documentLinkChangesSchema = z
    .strictObject({
      url: documentLinkUrlInputSchema.optional(),
      title: nonEmptyString.max(200).optional(),
      kind: documentLinkKindSchema.optional(),
      description: documentLinkDescriptionInputSchema.optional(),
      customerVisible: z.boolean().optional(),
    })
    .refine((changes) => Object.keys(changes).length > 0, {
      message: "Send at least one field",
    });

  registerTool(
    "create_project_document_link",
    {
      description: `Add one link to a project's Documents register (POST /api/project/{id}/document-links; needs project:update). ${WRITE_NOTICE} The address is stored as a link only and is never fetched by TaskDesk; use http or https. kind defaults to other, description may be null, and customerVisible defaults false. Retry the same request with the same key; use a new key for a different document link.`,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
      inputSchema: z.strictObject({
        projectId: projectReadId,
        idempotencyKey: idempotencyKeySchema,
        url: documentLinkUrlInputSchema,
        title: nonEmptyString.max(200),
        kind: documentLinkKindSchema.optional(),
        description: documentLinkDescriptionInputSchema.optional(),
        customerVisible: z.boolean().optional(),
      }),
    },
    async ({
      projectId,
      idempotencyKey,
      url,
      title,
      kind,
      description,
      customerVisible,
    }) =>
      run(() =>
        client.json(
          `/api/project/${enc(projectId)}/document-links`,
          writeInit("POST", idempotencyKey, {
            url,
            title,
            ...(kind !== undefined ? { kind } : {}),
            ...(description !== undefined ? { description } : {}),
            ...(customerVisible !== undefined ? { customerVisible } : {}),
          }),
        ),
      ),
  );

  registerTool(
    "update_project_document_link",
    {
      description: `Edit one link in a project's Documents register (PATCH /api/project/{id}/document-links/{documentLinkId}; needs project:update). ${WRITE_NOTICE} The address is stored as a link only and is never fetched by TaskDesk. This route has no optimistic-concurrency precondition: reread with list_project_document_links before editing, and retry the same request only with the same key.`,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
      inputSchema: z.strictObject({
        projectId: projectReadId,
        documentLinkId: projectReadId,
        idempotencyKey: idempotencyKeySchema,
        changes: documentLinkChangesSchema,
      }),
    },
    async ({ projectId, documentLinkId, idempotencyKey, changes }) =>
      run(() =>
        client.json(
          `/api/project/${enc(projectId)}/document-links/${enc(documentLinkId)}`,
          writeInit("PATCH", idempotencyKey, changes),
        ),
      ),
  );

  registerTool(
    "delete_project_document_link",
    {
      description: `Request deletion of one project document link (DELETE /api/project/{id}/document-links/{documentLinkId} → 202 pending action; needs project:update). ${PENDING_DELETION_NOTICE}`,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: false,
      },
      inputSchema: z.strictObject({
        projectId: projectReadId,
        documentLinkId: projectReadId,
        idempotencyKey: idempotencyKeySchema,
      }),
    },
    async ({ projectId, documentLinkId, idempotencyKey }) =>
      run(() =>
        requestPendingDeletion(
          client,
          `/api/project/${enc(projectId)}/document-links/${enc(documentLinkId)}`,
          "the project document link",
          idempotencyKey,
        ),
      ),
  );

  registerTool(
    "delete_project_prerequisite",
    {
      description: `Request deletion of one project prerequisite (DELETE /api/project/{id}/prerequisites/{prerequisiteId} → 202 pending action; needs project:update). ${PENDING_DELETION_NOTICE}`,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: false,
      },
      inputSchema: z.strictObject({
        projectId: projectReadId,
        prerequisiteId: projectReadId,
        idempotencyKey: idempotencyKeySchema,
      }),
    },
    async ({ projectId, prerequisiteId, idempotencyKey }) =>
      run(() =>
        requestPendingDeletion(
          client,
          `/api/project/${enc(projectId)}/prerequisites/${enc(prerequisiteId)}`,
          "the project prerequisite",
          idempotencyKey,
        ),
      ),
  );

  registerTool(
    "delete_milestone",
    {
      description: `Request deletion of one project milestone (DELETE /api/project/{id}/milestones/{milestoneId} → 202 pending action; needs project:update). ${PENDING_DELETION_NOTICE}`,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: false,
      },
      inputSchema: z.strictObject({
        projectId: projectReadId,
        milestoneId: projectReadId,
        idempotencyKey: idempotencyKeySchema,
      }),
    },
    async ({ projectId, milestoneId, idempotencyKey }) =>
      run(() =>
        requestPendingDeletion(
          client,
          `/api/project/${enc(projectId)}/milestones/${enc(milestoneId)}`,
          "the project milestone",
          idempotencyKey,
        ),
      ),
  );

  const stakeholderFieldsSchema = z.strictObject({
    role: nonEmptyString.max(100),
    escalationOrder: z.number().int().min(0).max(2_147_483_647),
    escalationWaitMinutes: z
      .number()
      .int()
      .min(0)
      .max(2_147_483_647)
      .optional(),
  });

  registerTool(
    "add_project_stakeholder",
    {
      description: `Add one stakeholder and escalation step to a project (POST /api/project/{id}/stakeholders; needs project:update). ${WRITE_NOTICE} personId identifies a person in the workspace's organisation; escalationOrder is zero-based ordering, and escalationWaitMinutes may be omitted. Retry the same request with the same key.`,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
      inputSchema: stakeholderFieldsSchema.extend({
        projectId: projectReadId,
        idempotencyKey: idempotencyKeySchema,
        personId: mcpId,
      }),
    },
    async ({ projectId, idempotencyKey, ...body }) =>
      run(() =>
        client
          .json(
            `/api/project/${enc(projectId)}/stakeholders`,
            writeInit("POST", idempotencyKey, body),
          )
          .then(renameStakeholderRole),
      ),
  );

  registerTool(
    "update_project_stakeholder",
    {
      description: `Edit one project stakeholder (PATCH /api/project/{id}/stakeholders/{stakeholderId}; needs project:update). ${WRITE_NOTICE} changes may contain role, escalationOrder or escalationWaitMinutes. This route has no optimistic-concurrency precondition: reread with list_project_stakeholders before editing, and retry the same request only with the same key.`,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
      inputSchema: z.strictObject({
        projectId: projectReadId,
        stakeholderId: projectReadId,
        idempotencyKey: idempotencyKeySchema,
        changes: stakeholderFieldsSchema
          .partial()
          .refine(
            (changes) => Object.keys(changes).length > 0,
            "Send at least one field",
          ),
      }),
    },
    async ({ projectId, stakeholderId, idempotencyKey, changes }) =>
      run(() =>
        client
          .json(
            `/api/project/${enc(projectId)}/stakeholders/${enc(stakeholderId)}`,
            writeInit("PATCH", idempotencyKey, changes),
          )
          .then(renameStakeholderRole),
      ),
  );

  registerTool(
    "stand_down_project_stakeholder",
    {
      description: `Stand down one project stakeholder without deleting their history (POST /api/project/{id}/stakeholders/{stakeholderId}/stand-down; needs project:update). ${WRITE_NOTICE} They are removed from counts and pickers while past escalation history is kept. Retry the same request with the same key.`,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
      inputSchema: z.strictObject({
        projectId: projectReadId,
        stakeholderId: projectReadId,
        idempotencyKey: idempotencyKeySchema,
      }),
    },
    async ({ projectId, stakeholderId, idempotencyKey }) =>
      run(() =>
        client
          .json(
            `/api/project/${enc(projectId)}/stakeholders/${enc(stakeholderId)}/stand-down`,
            writeInit("POST", idempotencyKey),
          )
          .then(renameStakeholderRole),
      ),
  );

  for (const [toolName, action, endpoint] of [
    ["archive_project", "Archive", "archive"],
    ["unarchive_project", "Unarchive", "unarchive"],
  ] as const) {
    registerTool(
      toolName,
      {
        description: `${action} a project (PUT /api/project/{id}/${endpoint}; needs project:archive and the route's retained project:update workspace authority). For API keys and OAuth grants, literal project:update must also be in scope; project:archive alone is not enough. ${WRITE_NOTICE} Archiving hides the project from default lists without deleting it; unarchiving makes it visible again. Retry the same request with the same key.`,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          openWorldHint: false,
        },
        inputSchema: z.strictObject({
          projectId: projectReadId,
          idempotencyKey: idempotencyKeySchema,
        }),
      },
      async ({ projectId, idempotencyKey }) =>
        run(() =>
          client.json(
            `/api/project/${enc(projectId)}/${endpoint}`,
            writeInit("PUT", idempotencyKey),
          ),
        ),
    );
  }

  registerTool(
    "restore_project",
    {
      description: `Restore a soft-deleted project during its recovery window (PUT /api/project/{id}/restore; needs project:archive and the route's retained project:update workspace authority). For API keys and OAuth grants, literal project:update must also be in scope; project:archive alone is not enough. ${WRITE_NOTICE} A deleted or archived parent must be restored first. Restoring preserves the project's previous archive state. Retry the same request with the same key.`,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
      inputSchema: z.strictObject({
        projectId: projectReadId,
        idempotencyKey: idempotencyKeySchema,
      }),
    },
    async ({ projectId, idempotencyKey }) =>
      run(() =>
        client.json(
          `/api/project/${enc(projectId)}/restore`,
          writeInit("PUT", idempotencyKey),
        ),
      ),
  );

  registerTool(
    "reorder_projects",
    {
      description: `Set the shared workspace order of reachable projects in one workspace (PUT /api/project/reorder; needs project:update). ${WRITE_NOTICE} This is the workspace's shared project order, not a personal sidebar arrangement. Send every project you mean to order with a nonnegative integer position; unreachable projects are unchanged. API and MCP keys can submit at most 50 projects and make at most 50 effective position changes per call; use the TaskDesk browser UI for larger reorders. Retry the same request with the same key.`,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
      inputSchema: z.strictObject({
        workspaceId: mcpId,
        idempotencyKey: idempotencyKeySchema,
        projects: z
          .array(
            z.strictObject({
              id: mcpId,
              position: z.number().int().min(0),
            }),
          )
          .min(1)
          .max(50),
      }),
    },
    async ({ workspaceId, idempotencyKey, projects }) =>
      run(() =>
        client.json(
          `/api/project/reorder?workspaceId=${enc(workspaceId)}`,
          writeInit("PUT", idempotencyKey, { projects }),
        ),
      ),
  );

  registerTool(
    "list_project_state_templates",
    {
      description:
        "List the workspace state templates a project can adopt, including whether the project already uses each one (GET /api/projects/{projectId}/state-templates; needs project:read). Read-only.",
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: z.strictObject({ projectId: projectReadId }),
    },
    async ({ projectId }) =>
      run(() =>
        client.json(`/api/projects/${enc(projectId)}/state-templates`, {
          method: "GET",
        }),
      ),
  );

  registerTool(
    "create_project_state",
    {
      description: `Create a concrete project state from an adoptable workspace state template (POST /api/projects/{projectId}/states; needs project:manage_settings). ${WRITE_NOTICE} Use list_project_state_templates first; a template with no outbound workflow transition is refused. Retry the same request with the same key.`,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
      inputSchema: z.strictObject({
        projectId: projectReadId,
        idempotencyKey: idempotencyKeySchema,
        stateTemplateId: mcpId,
      }),
    },
    async ({ projectId, idempotencyKey, stateTemplateId }) =>
      run(() =>
        client.json(
          `/api/projects/${enc(projectId)}/states`,
          writeInit("POST", idempotencyKey, { stateTemplateId }),
        ),
      ),
  );

  registerTool(
    "update_project_state",
    {
      description: `Move a project state or make it the default (PATCH /api/projects/{projectId}/states/{stateId}; needs project:manage_settings). ${WRITE_NOTICE} changes.position is zero-based; changes.isDefault can only be true because a default is replaced rather than unset. Retry the same request with the same key.`,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
      inputSchema: z.strictObject({
        projectId: projectReadId,
        stateId: projectReadId,
        idempotencyKey: idempotencyKeySchema,
        changes: z
          .strictObject({
            position: z.number().int().min(0).max(1000).optional(),
            isDefault: z.literal(true).optional(),
          })
          .refine((changes) => Object.keys(changes).length > 0, {
            message: "Send at least one field",
          }),
      }),
    },
    async ({ projectId, stateId, idempotencyKey, changes }) =>
      run(() =>
        client.json(
          `/api/projects/${enc(projectId)}/states/${enc(stateId)}`,
          writeInit("PATCH", idempotencyKey, changes),
        ),
      ),
  );

  registerTool(
    "archive_project_state",
    {
      description: `Archive one concrete state for one project without changing other projects (PUT /api/projects/{projectId}/states/{stateId}/archive; needs project:manage_settings). ${WRITE_NOTICE} The route refuses the default state, the last active state, or a state still used by work items. Retry the same request with the same key.`,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
      inputSchema: z.strictObject({
        projectId: projectReadId,
        stateId: projectReadId,
        idempotencyKey: idempotencyKeySchema,
      }),
    },
    async ({ projectId, stateId, idempotencyKey }) =>
      run(() =>
        client.json(
          `/api/projects/${enc(projectId)}/states/${enc(stateId)}/archive`,
          writeInit("PUT", idempotencyKey),
        ),
      ),
  );

  registerTool(
    "preview_project_ownership",
    {
      description:
        "Preview who gains, loses or changes project access if the project is re-parented (GET /api/projects/{projectId}/ownership/preview; needs project:manage_members on the project and prospective parent). Read-only. Omit parentId to preview making it a root project.",
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: z.strictObject({
        projectId: projectReadId,
        parentId: mcpId.optional(),
      }),
    },
    async ({ projectId, parentId }) => {
      const query = new URLSearchParams();
      if (parentId !== undefined) query.set("parentId", parentId);
      const suffix = query.size ? `?${query.toString()}` : "";
      return run(() =>
        client.json(
          `/api/projects/${enc(projectId)}/ownership/preview${suffix}`,
          { method: "GET" },
        ),
      );
    },
  );

  registerTool(
    "update_project_ownership",
    {
      description: `Set or clear a project's parent or owning team (PATCH /api/projects/{projectId}/ownership; needs project:manage_members on the project and prospective parent). ${WRITE_NOTICE} changes.parentId null makes it a root project; changes.ownerTeamId null clears the owning team. Use preview_project_ownership before re-parenting. Retry the same request with the same key.`,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
      inputSchema: z.strictObject({
        projectId: projectReadId,
        idempotencyKey: idempotencyKeySchema,
        changes: z
          .strictObject({
            parentId: mcpId.nullable().optional(),
            ownerTeamId: mcpId.nullable().optional(),
          })
          .refine(
            (changes) =>
              changes.parentId !== undefined ||
              changes.ownerTeamId !== undefined,
            "parentId or ownerTeamId is required",
          ),
      }),
    },
    async ({ projectId, idempotencyKey, changes }) =>
      run(() =>
        client.json(
          `/api/projects/${enc(projectId)}/ownership`,
          writeInit("PATCH", idempotencyKey, changes),
        ),
      ),
  );

  registerTool(
    "add_project_member",
    {
      description: `Add an active workspace staff person to a project roster with a project-scope role (POST /api/projects/{projectId}/members; needs project:manage_members). ${WRITE_NOTICE} Use list_project_member_candidates for personId and list_project_members for available roleKey values. The role may not exceed the caller's rank. Retry the same request with the same key.`,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
      inputSchema: z.strictObject({
        projectId: projectReadId,
        idempotencyKey: idempotencyKeySchema,
        personId: mcpId,
        roleKey: mcpId,
      }),
    },
    async ({ projectId, idempotencyKey, personId, roleKey }) =>
      run(() =>
        client.json(
          `/api/projects/${enc(projectId)}/members`,
          writeInit("POST", idempotencyKey, { personId, roleKey }),
        ),
      ),
  );

  registerTool(
    "update_project_member",
    {
      description: `Change a project roster member's role (PATCH /api/projects/{projectId}/members/{personId}; needs project:manage_members). ${WRITE_NOTICE} On an inherited member this writes the explicit child row overriding the inherited role; the role may not exceed the caller's rank. Retry the same request with the same key.`,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
      inputSchema: z.strictObject({
        projectId: projectReadId,
        personId: projectReadId.max(128),
        idempotencyKey: idempotencyKeySchema,
        roleKey: mcpId,
      }),
    },
    async ({ projectId, personId, idempotencyKey, roleKey }) =>
      run(() =>
        client.json(
          `/api/projects/${enc(projectId)}/members/${enc(personId)}`,
          writeInit("PATCH", idempotencyKey, { roleKey }),
        ),
      ),
  );

  registerTool(
    "remove_project_member",
    {
      description: `Remove a person's direct project roster row immediately (DELETE /api/projects/{projectId}/members/{personId}; needs project:manage_members). ${WRITE_NOTICE} This is the canonical route's immediate 200 roster update, not a pending deletion: inherited rows must be removed at the named ancestor and externally managed rows are refused. Retry the same request with the same key.`,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: false,
      },
      inputSchema: z.strictObject({
        projectId: projectReadId,
        personId: projectReadId.max(128),
        idempotencyKey: idempotencyKeySchema,
      }),
    },
    async ({ projectId, personId, idempotencyKey }) =>
      run(() =>
        client.json(
          `/api/projects/${enc(projectId)}/members/${enc(personId)}`,
          writeInit("DELETE", idempotencyKey),
        ),
      ),
  );

  const projectContractDateSchema = z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, "Use a calendar date in YYYY-MM-DD format");

  const projectContractSchema = z.strictObject({
    startDate: projectContractDateSchema,
    endDate: projectContractDateSchema,
    contractedMinutes: z.number().int().min(1).max(60_000_000),
    coverage: z.enum(["9x5", "12x5", "24x7"]),
    kickoffStatus: z.enum(["pending", "scheduled", "completed"]),
    kickoffDate: projectContractDateSchema.nullable(),
  });

  const projectContractChangesSchema = projectContractSchema
    .partial()
    .refine((changes) => Object.keys(changes).length > 0, {
      message: "changes must contain at least one contract field",
    });

  registerTool(
    "update_project_contract",
    {
      description:
        "Create or update a project's contract fields. Runtime requires the project:manage_settings permission. Pass the complete current contract fields as expected (omit updatedAt), or null when creating the contract. If the contract changed, reread it and use a new key for the revised edit. If the key is in flight or the result is uncertain, wait and retry the same request with the same key.",
      inputSchema: z.strictObject({
        projectId: projectReadId,
        idempotencyKey: idempotencyKeySchema,
        changes: projectContractChangesSchema,
        expected: projectContractSchema.nullable(),
      }),
    },
    async (input) =>
      run(() =>
        client.json(
          `/api/project/${enc(input.projectId)}/contract`,
          writeInit("PUT", input.idempotencyKey, {
            changes: input.changes,
            expected: input.expected,
          }),
        ),
      ),
  );

  const inheritanceSettingSchema = z.discriminatedUnion("mode", [
    z.object({ mode: z.literal("inherit") }).strict(),
    z
      .object({
        mode: z.literal("override"),
        id: nonEmptyString.nullable(),
      })
      .strict(),
  ]);

  registerTool(
    "create_project",
    {
      description:
        "Create a project or managed service using project:create. A managed service needs a supportLevel and a service calendar that resolves at runtime: pass a serviceCalendarId from list_service_calendars, or confirm an inherited calendar is available. If neither exists, create or select one first; the server still validates the final binding. Reuse the same key for the same request after a timeout.",
      inputSchema: z
        .object({
          idempotencyKey: idempotencyKeySchema,
          name: nonEmptyString,
          workspaceId: nonEmptyString,
          icon: nonEmptyString,
          slug: z
            .string()
            .regex(/^[A-Z]{2,15}$/, "Use 2 to 15 uppercase letters"),
          kind: z.enum(["project", "managed_service"]),
          supportLevel: z.enum(["L1", "L2", "L3"]).nullable().optional(),
          serviceCalendarId: nonEmptyString.nullable().optional(),
          organisationId: nonEmptyString.nullable().optional(),
        })
        .strict(),
    },
    async ({ idempotencyKey, ...body }) =>
      run(() =>
        client.json("/api/project", writeInit("POST", idempotencyKey, body)),
      ),
  );

  registerTool(
    "get_project_settings_inheritance",
    {
      description:
        "Read effective SLA, calendar and state-set settings, including both versions. Requires project:read.",
      inputSchema: z
        .object({
          projectId: projectReadId,
        })
        .strict(),
    },
    async ({ projectId }) =>
      run(() =>
        client.json(`/api/projects/${enc(projectId)}/settings/inheritance`, {
          method: "GET",
        }),
      ),
  );

  registerTool(
    "update_project_settings_inheritance",
    {
      description:
        "Set project SLA or service calendar inheritance using project:manage_settings. Read both settings versions first. After a conflict, reread and use a new key for the revised request.",
      inputSchema: z
        .object({
          idempotencyKey: idempotencyKeySchema,
          projectId: projectReadId,
          expectedProjectVersion: z.number().int().min(1).max(2_147_483_647),
          expectedWorkspaceVersion: z.number().int().min(1).max(2_147_483_647),
          slaPolicy: inheritanceSettingSchema.optional(),
          serviceCalendar: inheritanceSettingSchema.optional(),
        })
        .strict()
        .refine(
          (body) =>
            body.slaPolicy !== undefined || body.serviceCalendar !== undefined,
          "At least one project setting must be provided",
        ),
    },
    async ({ idempotencyKey, projectId, ...body }) =>
      run(() =>
        client.json(
          `/api/projects/${enc(projectId)}/settings/inheritance`,
          writeInit("PATCH", idempotencyKey, body),
        ),
      ),
  );

  const projectGeneralChanges = z.strictObject({
    name: nonEmptyString.optional(),
    icon: z.string().optional(),
    slug: z
      .string()
      .regex(/^[A-Z]{2,15}$/)
      .optional(),
    description: z.string().optional(),
  });
  const projectGeneralExpected = z.strictObject({
    name: z.string().optional(),
    icon: z.string().nullable().optional(),
    slug: z.string().optional(),
    description: z.string().nullable().optional(),
  });
  const projectSettingsFields = z.strictObject({
    kind: z.enum(["project", "managed_service"]).optional(),
    supportLevel: z.enum(["L1", "L2", "L3"]).nullable().optional(),
    managerId: nonEmptyString.nullable().optional(),
    defaultAssigneeId: nonEmptyString.nullable().optional(),
    startDate: projectContractDateSchema.nullable().optional(),
    endDate: projectContractDateSchema.nullable().optional(),
    defaultCommentVisibility: z.enum(["public", "internal"]).optional(),
  });

  for (const tool of [
    {
      name: "update_project",
      description:
        "Set basic project fields using project:update. Use a separate summary tool for objectives, scope or lifecycle status.",
      changes: projectGeneralChanges,
      expected: projectGeneralExpected,
    },
    {
      name: "update_project_settings",
      description:
        "Set project kind, support level, manager, dates, default assignee or comment visibility using project:manage_settings. For a managed service, provide a supportLevel and make sure a service calendar resolves through the project inheritance settings or the workspace/organisation default; if none exists, create or select one first. Use the inheritance tool for serviceCalendarId and inherited SLA settings.",
      changes: projectSettingsFields,
      expected: projectSettingsFields,
    },
  ]) {
    registerTool(
      tool.name,
      {
        description:
          tool.description +
          " Read the project first and provide current values for each changed field. On stale data, reread and use a new key for the revised edit. For an in-flight or uncertain reply, wait and retry with the same key.",
        inputSchema: z
          .strictObject({
            projectId: projectReadId,
            idempotencyKey: idempotencyKeySchema,
            changes: tool.changes,
            expected: tool.expected,
          })
          .refine(({ changes, expected }) => {
            const names = Object.keys(changes);
            return (
              names.length > 0 &&
              names.length === Object.keys(expected).length &&
              names.every((name) => Object.hasOwn(expected, name))
            );
          }, "changes and expected must contain the same nonempty keys"),
      },
      async ({ projectId, idempotencyKey, changes, expected }) =>
        run(() =>
          client.json(
            `/api/project/${enc(projectId)}/fields`,
            writeInit("PATCH", idempotencyKey, { changes, expected }),
          ),
        ),
    );
  }

  registerTool(
    "search_work_items",
    {
      description: `Search work items in a workspace (POST /api/work-items/search; needs work_item:read, results limited to what this key can reach). Read-only. Returns at most ${MAX_PAGE_SIZE} per page without descriptions; set includeDescription to get them. 'filter' is the API's structured filter document (api-design.md, Work-item search v1).`,
      inputSchema: z.object({
        workspaceId: nonEmptyString,
        filter: z.record(z.string(), z.unknown()).optional(),
        sort: z
          .object({ field: nonEmptyString, order: z.enum(["asc", "desc"]) })
          .optional(),
        limit: z.number().int().min(1).max(MAX_PAGE_SIZE).optional(),
        cursor: nonEmptyString.optional(),
        includeDescription: z.boolean().optional(),
      }),
    },
    async (args) =>
      run(
        async () =>
          compact(
            await client.json("/api/work-items/search", {
              method: "POST",
              body: JSON.stringify({
                workspaceId: args.workspaceId,
                query: {
                  entity: "work_item",
                  ...(args.filter ? { filter: args.filter } : {}),
                  ...(args.sort ? { sort: [args.sort] } : {}),
                },
                limit: args.limit ?? 25,
                ...(args.cursor ? { cursor: args.cursor } : {}),
              }),
            }),
            args.includeDescription === true,
          ),
        { paged: true },
      ),
  );

  registerTool(
    "get_work_item",
    {
      description:
        "Get a work item by its permanent key, e.g. PROJ-123 (GET /api/work-items/{key}; needs work_item:read). Read-only. The description is left out unless includeDescription is true. The 'version' is what update_work_item needs.",
      inputSchema: z.object({
        key: nonEmptyString.describe("Work item key, e.g. PROJ-123"),
        includeDescription: z.boolean().optional(),
      }),
    },
    async (args) =>
      run(async () =>
        compact(
          await client.json(`/api/work-items/${enc(args.key)}`, {
            method: "GET",
          }),
          args.includeDescription === true,
        ),
      ),
  );

  registerWithAliases(
    ["get_work_item_activity", "list_work_item_activity"],
    {
      description:
        'A work item\'s combined activity and comment stream, newest first (GET /api/work-items/{key}/activity; needs work_item:read). Read-only. Rows with kind "comment" carry the comment ids delete_comment accepts. (list_work_item_activity is the older name of this tool.)',
      inputSchema: z.object({
        key: nonEmptyString.describe("Work item key, e.g. PROJ-123"),
        cursor: nonEmptyString
          .optional()
          .describe("Opaque cursor from a previous page"),
        limit: z.number().int().min(1).max(MAX_PAGE_SIZE).optional(),
      }),
    },
    async (args: { key: string; cursor?: string; limit?: number }) => {
      const qs = new URLSearchParams();
      if (args.cursor) qs.set("cursor", args.cursor);
      qs.set("limit", String(args.limit ?? 25));
      return run(
        () =>
          client.json(
            `/api/work-items/${enc(args.key)}/activity?${qs.toString()}`,
            { method: "GET" },
          ),
        { paged: true },
      );
    },
  );

  registerTool(
    "list_states",
    {
      description:
        "List a project's states (GET /api/projects/{projectId}/states; needs project:read). Read-only. To move a work item use list_work_item_transitions, which gives the ids transition_work_item needs.",
      inputSchema: z.object({ projectId: nonEmptyString }),
    },
    async (args) =>
      run(() =>
        client.json(`/api/projects/${enc(args.projectId)}/states`, {
          method: "GET",
        }),
      ),
  );

  registerTool(
    "list_time_activities",
    {
      description:
        "List a workspace's time activity types (GET /api/time-activities; needs time_entry:create). Read-only. Each id is the activityId log_time needs.",
      inputSchema: z.object({ workspaceId: nonEmptyString }),
    },
    async (args) =>
      run(() =>
        client.json(
          `/api/time-activities?workspaceId=${enc(args.workspaceId)}`,
          { method: "GET" },
        ),
      ),
  );

  registerTool(
    "list_work_item_transitions",
    {
      description:
        "List the transitions currently available for a work item (GET /api/work-items/{key}/transitions; needs work_item:read). Read-only. Each entry's toStateTemplateId is what transition_work_item takes.",
      inputSchema: z.object({ key: nonEmptyString }),
    },
    async (args) =>
      run(() =>
        client.json(`/api/work-items/${enc(args.key)}/transitions`, {
          method: "GET",
        }),
      ),
  );

  registerTool(
    "list_work_item_types",
    {
      description:
        "List a workspace's work item types (GET /api/workspace/{workspaceId}/work-item-types; needs workspace:read). Read-only. Each type's id is the typeId create_work_item needs.",
      inputSchema: z.object({ workspaceId: nonEmptyString }),
    },
    async (args) =>
      run(() =>
        client.json(`/api/workspace/${enc(args.workspaceId)}/work-item-types`, {
          method: "GET",
        }),
      ),
  );

  registerTool(
    "list_request_types",
    {
      description:
        "List the request types of a workspace (GET /api/request-types; needs request_type:read). Read-only.",
      inputSchema: z.object({ workspaceId: nonEmptyString }),
    },
    async (args) =>
      run(() =>
        client.json(`/api/request-types?workspaceId=${enc(args.workspaceId)}`, {
          method: "GET",
        }),
      ),
  );

  registerTool(
    "list_people",
    {
      description:
        "List the people who can be assigned work in a project (GET /api/projects/{projectId}/assignable; needs work_item:read). Read-only. The ids are what assign_work_item takes.",
      inputSchema: z.object({ projectId: nonEmptyString }),
    },
    async (args) =>
      run(() =>
        client.json(`/api/projects/${enc(args.projectId)}/assignable`, {
          method: "GET",
        }),
      ),
  );

  registerTool(
    "get_sla_status",
    {
      description:
        "Get a work item's SLA status (GET /api/work-items/{key}/sla; needs work_item:read). Read-only.",
      inputSchema: z.object({ key: nonEmptyString }),
    },
    async (args) =>
      run(() =>
        client.json(`/api/work-items/${enc(args.key)}/sla`, { method: "GET" }),
      ),
  );

  registerTool(
    "list_approvals",
    {
      description:
        "List the approvals waiting for this key's owner (GET /api/me/approvals). Read-only. You cannot decide them: approvals are decided by a person in the TaskDesk web app.",
      inputSchema: z.object({}),
    },
    async () => run(() => client.json("/api/me/approvals", { method: "GET" })),
  );

  registerTool(
    "list_saved_views",
    {
      description:
        "List saved views (GET /api/views; needs saved_view:read). Read-only.",
      inputSchema: z.object({ workspaceId: nonEmptyString }),
    },
    async (args) =>
      run(() =>
        client.json(`/api/views?workspaceId=${enc(args.workspaceId)}`, {
          method: "GET",
        }),
      ),
  );

  registerTool(
    "list_work_item_relations",
    {
      description:
        "List a work item's relations (GET /api/work-items/{key}/relations; needs work_item:read). Read-only. The returned relation ids are the ones delete_relation accepts.",
      inputSchema: z.object({ key: nonEmptyString }),
    },
    async (args) =>
      run(() =>
        client.json(`/api/work-items/${enc(args.key)}/relations`, {
          method: "GET",
        }),
      ),
  );

  registerTool(
    "get_import_link",
    {
      description:
        "List source-to-work-item links for one import run (GET /api/imports/{id}/links; needs instance:admin plus work_item:read on the run's project). Read-only. Unreachable targets are returned without target identifiers. Use cursor from the response to continue; at most 100 links are returned per page.",
      inputSchema: z
        .object({
          runId: nonEmptyString.max(128),
          sourceType: nonEmptyString.max(80).optional(),
          sourceId: nonEmptyString.max(512).optional(),
          cursor: nonEmptyString.max(128).optional(),
          limit: z.number().int().min(1).max(100).optional(),
        })
        .strict(),
    },
    async (args) => {
      const query = new URLSearchParams();
      if (args.sourceType) query.set("sourceType", args.sourceType);
      if (args.sourceId) query.set("sourceId", args.sourceId);
      if (args.cursor) query.set("cursor", args.cursor);
      if (args.limit !== undefined) query.set("limit", String(args.limit));
      const suffix = query.size > 0 ? `?${query.toString()}` : "";
      return run(
        async () =>
          compact(
            await client.json(
              `/api/imports/${enc(args.runId)}/links${suffix}`,
              { method: "GET" },
            ),
            false,
          ),
        { paged: true },
      );
    },
  );

  registerTool(
    "get_pending_action",
    {
      description:
        "Poll one of your own pending actions (GET /api/me/pending-actions/{id}) to learn whether a human approved, denied or let it expire, and whether it executed. Read-only: this tool cannot approve, deny or cancel anything.",
      inputSchema: z.object({ pendingActionId: nonEmptyString }),
    },
    async (args) =>
      run(() =>
        client.json(`/api/me/pending-actions/${enc(args.pendingActionId)}`, {
          method: "GET",
        }),
      ),
  );

  /* ---------------------------------------------------------------- *
   * Write tools (MC-5: idempotencyKey required; MC-7a: audited, bounded)
   * ---------------------------------------------------------------- */

  registerTool(
    "bulk_create_work_items",
    {
      description: `Create work items through the canonical import run and chunk API (POST /api/imports, /dry-run, then /records; needs instance:admin and project work_item:create). ${IMPORT_WRITE_NOTICE} This tool has three explicit actions. First call action "preview" with workspaceId, projectId, sourceRef, and records. Review the row outcomes. To write, call action "execute" with the returned runId, chunkId, runVersion as expectedVersion, previewDigest, and the exact same records. Each POST has a deterministic idempotency key derived from your required idempotencyKey. A chunk holds at most 500 records. After your final chunk, call action "finish" with the runId and the run version returned by your last execute as expectedVersion: finish is the explicit terminal operation that closes the records run; a run is never treated as complete without it. More than 50 records returns a pending human approval request; this tool cannot approve it and has no confirm flag. Record schema v2 members (comments, attachments, relations, custom fields, history, parent, state, authorship and source timestamps) are optional; a record without them behaves exactly as before, and anything the writer cannot persist is reported as a loss.`,
      inputSchema: z.discriminatedUnion("action", [
        bulkPreviewSchema,
        bulkExecuteSchema,
        bulkFinishSchema,
      ]),
    },
    async (args) =>
      run(async () => {
        if (args.action === "preview") {
          const created = await client.json<unknown>(
            "/api/imports",
            writeInit(
              "POST",
              scopedIdempotencyKey(args.idempotencyKey, "create-run"),
              {
                workspaceId: args.workspaceId,
                projectId: args.projectId,
                pluginId: "import.mcp",
                sourceRef: args.sourceRef,
                ...(args.profileId === undefined
                  ? {}
                  : { profileId: args.profileId }),
              },
            ),
          );
          if (
            !isRecord(created) ||
            typeof created.id !== "string" ||
            !Number.isSafeInteger(created.version) ||
            (created.version as number) < 1
          )
            throw new Error(
              "TaskDesk did not return a usable import run. The run may exist; check import runs before retrying.",
            );
          const chunkId = deterministicChunkId(args.idempotencyKey);
          const preview = await client.json<unknown>(
            `/api/imports/${enc(created.id)}/dry-run`,
            writeInit(
              "POST",
              scopedIdempotencyKey(args.idempotencyKey, "preview-chunk"),
              {
                chunkId,
                expectedVersion: created.version,
                records: args.records,
              },
            ),
          );
          if (
            !isRecord(preview) ||
            preview.runId !== created.id ||
            preview.chunkId !== chunkId ||
            typeof preview.previewDigest !== "string" ||
            !Number.isSafeInteger(preview.runVersion)
          )
            throw new Error(
              "TaskDesk did not return a complete import preview. Do not execute this chunk; inspect the import run before retrying.",
            );
          return {
            action: "preview",
            status: "previewed_no_items_written",
            runId: created.id,
            chunkId,
            runVersion: preview.runVersion,
            previewDigest: preview.previewDigest,
            expiresAt: preview.expiresAt ?? null,
            counts: preview.counts ?? null,
            rows: preview.rows ?? [],
            warnings: preview.warnings ?? [],
            nextStep:
              "Review all preview rows. To execute, call bulk_create_work_items with action=execute, this runId/chunkId, runVersion copied to expectedVersion, this previewDigest, and the exact same records. No work items have been written yet.",
          };
        }

        if (args.action === "finish") {
          const finished = await client.json<unknown>(
            `/api/imports/${enc(args.runId)}/finish`,
            writeInit(
              "POST",
              scopedIdempotencyKey(args.idempotencyKey, "finish-run"),
              { expectedVersion: args.expectedVersion },
            ),
          );
          if (!isRecord(finished) || finished.state !== "completed")
            throw new Error(
              "TaskDesk did not confirm the import run finished. Check the import run before retrying.",
            );
          return compact(
            {
              action: "finish",
              status: "completed",
              runId: finished.id ?? args.runId,
              runVersion: finished.version ?? null,
              counts: finished.stats ?? null,
              nextStep:
                "The import run is finished. Further chunks for this run will be rejected; create a new run for more records.",
            },
            false,
          );
        }

        const result = await client.json<unknown>(
          `/api/imports/${enc(args.runId)}/records`,
          writeInit(
            "POST",
            scopedIdempotencyKey(args.idempotencyKey, "execute-chunk"),
            {
              chunkId: args.chunkId,
              expectedVersion: args.expectedVersion,
              previewDigest: args.previewDigest,
              records: args.records,
            },
          ),
        );
        if (!isRecord(result))
          throw new Error(
            "TaskDesk returned an unreadable import result. Check the import run before retrying.",
          );
        if (result.kind === "pending_approval") {
          if (typeof result.pendingActionId !== "string")
            throw new Error(
              "TaskDesk requested approval but did not return a pending action id. Check the import run before retrying.",
            );
          return {
            status: "pending_human_approval",
            executed: false,
            pendingActionId: result.pendingActionId,
            runId: result.runId,
            chunkId: result.chunkId,
            runVersion: result.runVersion,
            nextStep:
              "No records were executed by this tool call. The API key owner must approve the pending action in TaskDesk; this MCP tool cannot approve it. After the owner responds, call get_pending_action with this pendingActionId to check the outcome.",
          };
        }
        if (result.kind !== "committed")
          throw new Error(
            "TaskDesk returned an unrecognized import result. Check the import run before retrying.",
          );
        return compact(
          {
            status: "committed",
            runId: result.runId,
            chunkId: result.chunkId,
            runVersion: result.runVersion,
            counts: result.counts,
            rows: result.rows,
          },
          false,
        );
      }),
  );

  registerTool(
    "create_import_link",
    {
      description: `Create or confirm source identity links to existing work items (POST /api/imports/{id}/links; needs instance:admin and project work_item:create on the import run). ${IMPORT_WRITE_NOTICE} Submit 1–500 links from this run; targetId must be a work item id in the run's project. The operation is idempotent for the same source and target. The tool has no confirm flag.`,
      inputSchema: z
        .object({
          idempotencyKey: importIdempotencyKeySchema,
          runId: nonEmptyString.max(128),
          links: z.array(importLinkSchema).min(1).max(500),
        })
        .strict(),
    },
    async (args) =>
      run(async () => {
        const result = await client.json<unknown>(
          `/api/imports/${enc(args.runId)}/links`,
          writeInit("POST", args.idempotencyKey, { links: args.links }),
        );
        if (isRecord(result) && result.kind === "pending_approval") {
          if (typeof result.pendingActionId !== "string")
            throw new Error(
              "TaskDesk requested approval but did not return a pending action id. Check the import run before retrying.",
            );
          return {
            status: "pending_human_approval",
            executed: false,
            pendingActionId: result.pendingActionId,
            runId: result.runId,
            chunkId: result.chunkId,
            runVersion: result.runVersion,
            nextStep:
              "No links were created by this tool call. The API key owner must approve the pending action in TaskDesk; this MCP tool cannot approve it. After the owner responds, call get_pending_action with this pendingActionId to check the outcome.",
          };
        }
        return compact(result, false);
      }),
  );

  if (ctx.includeLocalImport !== false)
    registerImportBundleTools({
      client,
      registerTool,
      run: (fn) => run(fn),
      writeInit,
      scopedKey: scopedIdempotencyKey,
    });

  registerTool(
    "create_work_item",
    {
      description: `Create one work item in a project (POST /api/projects/{projectId}/work-items; needs work_item:create). ${WRITE_NOTICE} The typeId comes from list_work_item_types. Description is plain text.`,
      inputSchema: z.object({
        idempotencyKey: idempotencyKeySchema,
        projectId: nonEmptyString,
        typeId: nonEmptyString,
        title: nonEmptyString.max(500),
        description: z.string().max(50_000).optional(),
        priority: prioritySchema.optional(),
        startDate: isoDateTimeSchema.nullable().optional(),
        dueDate: isoDateTimeSchema.nullable().optional(),
        labelIds: z.array(nonEmptyString).max(100).optional(),
        assigneeId: nonEmptyString.optional(),
        templateId: nonEmptyString.optional(),
        customFields: z.record(z.string(), z.unknown()).optional(),
      }),
    },
    async (args) => {
      const { idempotencyKey, projectId, description, ...fields } = args;
      return run(() =>
        client.json(
          `/api/projects/${enc(projectId)}/work-items`,
          writeInit("POST", idempotencyKey, {
            ...fields,
            ...(description === undefined
              ? {}
              : { description: textToDoc(description) }),
          }),
        ),
      );
    },
  );

  registerTool(
    "update_work_item",
    {
      description: `Change a work item's title, description, priority or dates (PATCH /api/work-items/{key}; needs work_item:update, plus work_item:set_priority to change priority). ${WRITE_NOTICE} The change is refused if the item changed since expectedVersion (default: the version read just now). Use transition_work_item, assign_work_item, add_label and set_custom_field for those changes.`,
      inputSchema: z.object({
        idempotencyKey: idempotencyKeySchema,
        key: nonEmptyString,
        title: nonEmptyString.max(500).optional(),
        description: z.string().max(50_000).nullable().optional(),
        priority: prioritySchema.nullable().optional(),
        startDate: isoDateTimeSchema.nullable().optional(),
        dueDate: isoDateTimeSchema.nullable().optional(),
        expectedVersion: z.number().int().min(1).optional(),
      }),
    },
    async (args) => {
      const { idempotencyKey, key, expectedVersion, description, ...fields } =
        args;
      const body: Record<string, unknown> = { ...fields };
      if (description !== undefined)
        body.description = description === null ? null : textToDoc(description);
      return run(async () => {
        if (Object.keys(body).length === 0)
          throw new Error("Nothing to change: supply at least one field.");
        return patchWorkItem(key, idempotencyKey, body, expectedVersion);
      });
    },
  );

  registerTool(
    "set_custom_field",
    {
      description: `Set one custom field on a work item (PATCH /api/work-items/{key}; needs work_item:update). ${WRITE_NOTICE} A null value clears the field.`,
      inputSchema: z.object({
        idempotencyKey: idempotencyKeySchema,
        key: nonEmptyString,
        fieldKey: nonEmptyString,
        value: z.unknown(),
        expectedVersion: z.number().int().min(1).optional(),
      }),
    },
    async (args) =>
      run(() =>
        patchWorkItem(
          args.key,
          args.idempotencyKey,
          { customFields: { [args.fieldKey]: args.value ?? null } },
          args.expectedVersion,
        ),
      ),
  );

  registerTool(
    "add_label",
    {
      description: `Add one label to a work item without removing the others (reads GET /api/work-items/{key}/labels, then PATCH /api/work-items/{key}; needs work_item:update). ${WRITE_NOTICE} The labelId must be one the item may use: see its available labels via the work item.`,
      inputSchema: z.object({
        idempotencyKey: idempotencyKeySchema,
        key: nonEmptyString,
        labelId: nonEmptyString,
        expectedVersion: z.number().int().min(1).optional(),
      }),
    },
    async (args) =>
      run(async () => {
        const version = args.expectedVersion ?? (await readVersion(args.key));
        const labels = await client.json<
          Array<{ id: string; assigned: boolean }>
        >(`/api/work-items/${enc(args.key)}/labels`, { method: "GET" });
        if (!labels.some((label) => label.id === args.labelId))
          throw new Error(
            `Label ${args.labelId} is not available on work item ${args.key}; nothing was changed.`,
          );
        const labelIds = [
          ...new Set([
            ...labels
              .filter((label) => label.assigned)
              .map((label) => label.id),
            args.labelId,
          ]),
        ];
        return patchWorkItem(
          args.key,
          args.idempotencyKey,
          { labelIds },
          version,
        );
      }),
  );

  registerTool(
    "transition_work_item",
    {
      description: `Move a work item to another state (POST /api/work-items/{key}/transition; needs work_item:transition). ${WRITE_NOTICE} toStateTemplateId comes from list_work_item_transitions. A transition that needs an approval or a note is refused with the reason.`,
      inputSchema: z.object({
        idempotencyKey: idempotencyKeySchema,
        key: nonEmptyString,
        toStateTemplateId: nonEmptyString,
        note: z.string().max(10_000).optional(),
      }),
    },
    async (args) => {
      const { idempotencyKey, key, ...body } = args;
      return run(() =>
        client.json(
          `/api/work-items/${enc(key)}/transition`,
          writeInit("POST", idempotencyKey, body),
        ),
      );
    },
  );

  registerTool(
    "assign_work_item",
    {
      description: `Assign a work item to a person (POST /api/work-items/{key}/assign; needs work_item:assign). ${WRITE_NOTICE} Person ids come from list_people. Set expectedCurrentAssigneeId to refuse the change if someone else already holds the item.`,
      inputSchema: z.object({
        idempotencyKey: idempotencyKeySchema,
        key: nonEmptyString,
        assigneeId: nonEmptyString,
        expectedCurrentAssigneeId: nonEmptyString.nullable().optional(),
      }),
    },
    async (args) => {
      const { idempotencyKey, key, ...body } = args;
      return run(() =>
        client.json(
          `/api/work-items/${enc(key)}/assign`,
          writeInit("POST", idempotencyKey, body),
        ),
      );
    },
  );

  registerTool(
    "add_comment",
    {
      description: `Add a comment to a work item (POST /api/work-items/{key}/comments; needs comment:create for public, comment:create_internal for internal). ${WRITE_NOTICE} A PUBLIC comment is visible to the customer: choose visibility deliberately and never copy text from a ticket into one. Body is plain text.`,
      inputSchema: z.object({
        idempotencyKey: idempotencyKeySchema,
        key: nonEmptyString,
        body: nonEmptyString.max(50_000),
        visibility: z.enum(["public", "internal"]),
      }),
    },
    async (args) =>
      run(() =>
        client.json(
          `/api/work-items/${enc(args.key)}/comments`,
          writeInit("POST", args.idempotencyKey, {
            body: textToDoc(args.body),
            visibility: args.visibility,
          }),
        ),
      ),
  );

  registerTool(
    "log_time",
    {
      description: `Log time against a work item for the key's owner (POST /api/time-entries; needs time_entry:create). ${WRITE_NOTICE} Whole minutes only (1 to 1440), a calendar date that is not in the future and inside the workspace's backdating limit, and an activityId from list_time_activities. The hourly rate in force on that date is captured on the entry; the reply shows it only if the key's owner may see rates.`,
      inputSchema: z.object({
        idempotencyKey: idempotencyKeySchema,
        workspaceId: nonEmptyString,
        workItemId: nonEmptyString.describe(
          "The work item's id (from get_work_item), not its key",
        ),
        date: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/u, "YYYY-MM-DD")
          .describe("The day the work was done, YYYY-MM-DD"),
        minutes: z.number().int().min(1).max(1440),
        activityId: nonEmptyString,
        description: nonEmptyString.max(2000).optional(),
        billable: z.boolean().optional(),
      }),
    },
    async (args) => {
      const { idempotencyKey, ...body } = args;
      return run(() =>
        client.json(
          "/api/time-entries",
          writeInit("POST", idempotencyKey, body),
        ),
      );
    },
  );

  registerTool(
    "create_relation",
    {
      description: `Relate two work items (POST /api/work-items/{key}/relations; needs work_item:update on both). ${WRITE_NOTICE}`,
      inputSchema: z.object({
        idempotencyKey: idempotencyKeySchema,
        key: nonEmptyString,
        targetKey: nonEmptyString,
        type: z.enum([
          "relates",
          "blocks",
          "duplicates",
          "precedes",
          "requires",
        ]),
      }),
    },
    async (args) => {
      const { idempotencyKey, key, ...body } = args;
      return run(() =>
        client.json(
          `/api/work-items/${enc(key)}/relations`,
          writeInit("POST", idempotencyKey, body),
        ),
      );
    },
  );

  /* ---------------------------------------------------------------- *
   * Wave 3 workspace administration tools
   * ---------------------------------------------------------------- */

  const pageInput = {
    cursor: z.string().min(1).max(2048).optional(),
    limit: z.number().int().min(1).max(200).optional(),
  } as const;

  const calendarWindowSchema = z.strictObject({
    from: z.number().int().min(0).max(1439),
    to: z.number().int().min(1).max(1440),
  });
  const calendarWindowsSchema = z.strictObject({
    sun: z.array(calendarWindowSchema).optional(),
    mon: z.array(calendarWindowSchema).optional(),
    tue: z.array(calendarWindowSchema).optional(),
    wed: z.array(calendarWindowSchema).optional(),
    thu: z.array(calendarWindowSchema).optional(),
    fri: z.array(calendarWindowSchema).optional(),
    sat: z.array(calendarWindowSchema).optional(),
  });
  const calendarDateSchema = z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/u, "YYYY-MM-DD");
  const calendarHolidaySchema = z.union([
    z.strictObject({
      date: calendarDateSchema,
      name: z.string().optional(),
    }),
    z.strictObject({
      from: calendarDateSchema,
      to: calendarDateSchema,
      name: z.string().optional(),
    }),
    z.strictObject({
      recurs: z.literal("annually"),
      month: z.number().int().min(1).max(12),
      day: z.number().int().min(1).max(31),
      name: z.string().optional(),
    }),
  ]);
  const calendarDataInput = {
    timezone: nonEmptyString.describe(
      "IANA timezone, for example Europe/London",
    ),
    windows: calendarWindowsSchema,
    holidays: z.array(calendarHolidaySchema),
  } as const;

  registerTool(
    "list_service_calendars",
    {
      description:
        "List service calendars in a workspace (GET /api/service-calendars; needs sla_policy:read and feature.sla). Read-only. Use nextCursor to continue.",
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: z.strictObject({
        workspaceId: nonEmptyString,
        ...pageInput,
      }),
    },
    async ({ workspaceId, cursor, limit }) => {
      const query = new URLSearchParams({ workspaceId });
      if (cursor !== undefined) query.set("cursor", cursor);
      if (limit !== undefined) query.set("limit", String(limit));
      return run(() =>
        client.json(`/api/service-calendars?${query}`, { method: "GET" }),
      );
    },
  );

  registerTool(
    "get_service_calendar",
    {
      description:
        "Get one service calendar (GET /api/service-calendars/{id}; needs sla_policy:read and feature.sla). Read-only.",
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: z.strictObject({ serviceCalendarId: pathSegmentId }),
    },
    async ({ serviceCalendarId }) =>
      run(() =>
        client.json(`/api/service-calendars/${enc(serviceCalendarId)}`, {
          method: "GET",
        }),
      ),
  );

  registerTool(
    "create_service_calendar",
    {
      description: `Create a service calendar (POST /api/service-calendars; needs sla_policy:manage and feature.sla). ${WRITE_NOTICE} Windows use minutes after midnight in the calendar timezone; holidays may be dated, ranged, or annually recurring. Retry the same request with the same key.`,
      inputSchema: z.strictObject({
        idempotencyKey: idempotencyKeySchema,
        workspaceId: nonEmptyString,
        name: nonEmptyString.max(120),
        key: z
          .string()
          .regex(/^[a-z0-9][a-z0-9_-]{0,63}$/u)
          .optional(),
        ...calendarDataInput,
      }),
    },
    async ({ idempotencyKey, ...body }) =>
      run(() =>
        client.json(
          "/api/service-calendars",
          writeInit("POST", idempotencyKey, body),
        ),
      ),
  );

  const serviceCalendarChangesSchema = z
    .strictObject({
      name: nonEmptyString.max(120).optional(),
      timezone: calendarDataInput.timezone.optional(),
      windows: calendarWindowsSchema.optional(),
      holidays: z.array(calendarHolidaySchema).optional(),
    })
    .refine((changes) => Object.keys(changes).length > 0, {
      message: "Send at least one field",
    });

  registerTool(
    "update_service_calendar",
    {
      description: `Update a service calendar (PATCH /api/service-calendars/{id}; needs sla_policy:manage and feature.sla). ${WRITE_NOTICE} Read it first; pass its current version as expectedVersion for optimistic concurrency. After a conflict, reread and use a new key for the revised edit.`,
      inputSchema: z.strictObject({
        idempotencyKey: idempotencyKeySchema,
        serviceCalendarId: pathSegmentId,
        expectedVersion: z.number().int().min(1).max(2_147_483_647).optional(),
        changes: serviceCalendarChangesSchema,
      }),
    },
    async ({ idempotencyKey, serviceCalendarId, expectedVersion, changes }) =>
      run(() =>
        client.json(
          `/api/service-calendars/${enc(serviceCalendarId)}`,
          writeInit(
            "PATCH",
            idempotencyKey,
            changes,
            versionedHeaders(expectedVersion),
          ),
        ),
      ),
  );

  registerTool(
    "delete_service_calendar",
    {
      description: `Request deletion of an unused service calendar (DELETE /api/service-calendars/{id} → 202 pending action; needs sla_policy:manage and feature.sla). ${PENDING_DELETION_NOTICE}`,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: false,
      },
      inputSchema: z.strictObject({
        idempotencyKey: idempotencyKeySchema,
        serviceCalendarId: pathSegmentId,
      }),
    },
    async ({ idempotencyKey, serviceCalendarId }) =>
      run(() =>
        requestPendingDeletion(
          client,
          `/api/service-calendars/${enc(serviceCalendarId)}`,
          `service calendar ${serviceCalendarId}`,
          idempotencyKey,
        ),
      ),
  );

  const slaGoalSchema = z.strictObject({
    metric: z.enum(["first_response", "resolution"]),
    workItemTypeId: nonEmptyString,
    priority: prioritySchema,
    targetMinutes: z.number().int().min(1).max(2_147_483_647),
  });
  const slaPolicyFields = {
    name: nonEmptyString.max(120),
    key: z
      .string()
      .regex(/^[a-z0-9][a-z0-9_-]{0,63}$/u)
      .optional(),
    description: z.string().max(2_000).nullable().optional(),
    calendarId: nonEmptyString,
    atRiskThresholdPct: z.number().int().min(1).max(99).optional(),
    goals: z.array(slaGoalSchema).optional(),
  } as const;

  registerTool(
    "list_sla_policies",
    {
      description:
        "List SLA policies in a workspace (GET /api/sla-policies; needs sla_policy:read and feature.sla). Read-only. Use nextCursor to continue.",
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: z.strictObject({
        workspaceId: nonEmptyString,
        ...pageInput,
      }),
    },
    async ({ workspaceId, cursor, limit }) => {
      const query = new URLSearchParams({ workspaceId });
      if (cursor !== undefined) query.set("cursor", cursor);
      if (limit !== undefined) query.set("limit", String(limit));
      return run(() =>
        client.json(`/api/sla-policies?${query}`, { method: "GET" }),
      );
    },
  );

  registerTool(
    "get_sla_policy",
    {
      description:
        "Get one SLA policy with its active and draft versions (GET /api/sla-policies/{id}; needs sla_policy:read and feature.sla). Read-only.",
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: z.strictObject({ slaPolicyId: pathSegmentId }),
    },
    async ({ slaPolicyId }) =>
      run(() =>
        client.json(`/api/sla-policies/${enc(slaPolicyId)}`, {
          method: "GET",
        }),
      ),
  );

  registerTool(
    "create_sla_policy",
    {
      description: `Create an SLA policy and its first draft (POST /api/sla-policies?workspaceId=...; needs sla_policy:manage and feature.sla). ${WRITE_NOTICE} Goals bind first-response or resolution targets to a work-item type and priority. Retry the same request with the same key.`,
      inputSchema: z.strictObject({
        idempotencyKey: idempotencyKeySchema,
        workspaceId: nonEmptyString,
        ...slaPolicyFields,
      }),
    },
    async ({ idempotencyKey, workspaceId, ...body }) =>
      run(() =>
        client.json(
          `/api/sla-policies?workspaceId=${encodeURIComponent(workspaceId)}`,
          writeInit("POST", idempotencyKey, body),
        ),
      ),
  );

  const slaPolicyChangesSchema = z
    .strictObject({
      name: nonEmptyString.max(120).optional(),
      description: z.string().max(2_000).nullable().optional(),
      calendarId: nonEmptyString.optional(),
      atRiskThresholdPct: z.number().int().min(1).max(99).optional(),
      goals: z.array(slaGoalSchema).optional(),
    })
    .refine((changes) => Object.keys(changes).length > 0, {
      message: "Send at least one field",
    });

  registerTool(
    "update_sla_policy",
    {
      description: `Update SLA policy metadata or its draft (PATCH /api/sla-policies/{id}; needs sla_policy:manage and feature.sla). ${WRITE_NOTICE} Read it first; pass its current version as expectedVersion for optimistic concurrency. After a conflict, reread and use a new key for the revised edit.`,
      inputSchema: z.strictObject({
        idempotencyKey: idempotencyKeySchema,
        slaPolicyId: pathSegmentId,
        expectedVersion: z.number().int().min(1).max(2_147_483_647).optional(),
        changes: slaPolicyChangesSchema,
      }),
    },
    async ({ idempotencyKey, slaPolicyId, expectedVersion, changes }) =>
      run(() =>
        client.json(
          `/api/sla-policies/${enc(slaPolicyId)}`,
          writeInit(
            "PATCH",
            idempotencyKey,
            changes,
            versionedHeaders(expectedVersion),
          ),
        ),
      ),
  );

  registerTool(
    "publish_sla_policy",
    {
      description: `Publish the current SLA policy draft (POST /api/sla-policies/{id}/publish; needs sla_policy:manage and feature.sla). ${WRITE_NOTICE} There is deliberately no delete_sla_policy tool. Read the policy first; pass its current version as expectedVersion for optimistic concurrency.`,
      inputSchema: z.strictObject({
        idempotencyKey: idempotencyKeySchema,
        slaPolicyId: pathSegmentId,
        expectedVersion: z.number().int().min(1).max(2_147_483_647).optional(),
      }),
    },
    async ({ idempotencyKey, slaPolicyId, expectedVersion }) =>
      run(() =>
        client.json(
          `/api/sla-policies/${enc(slaPolicyId)}/publish`,
          writeInit(
            "POST",
            idempotencyKey,
            undefined,
            versionedHeaders(expectedVersion),
          ),
        ),
      ),
  );

  registerTool(
    "list_teams",
    {
      description:
        "List teams in a workspace (GET /api/teams; needs workspace:read). Read-only.",
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: z.strictObject({
        workspaceId: nonEmptyString,
        includeInactive: z.boolean().optional(),
      }),
    },
    async ({ workspaceId, includeInactive }) => {
      const query = new URLSearchParams({ workspaceId });
      if (includeInactive !== undefined)
        query.set("includeInactive", includeInactive ? "true" : "false");
      return run(() => client.json(`/api/teams?${query}`, { method: "GET" }));
    },
  );

  registerTool(
    "get_team",
    {
      description:
        "Get one team with its roster and roster candidates when permitted (GET /api/teams/{id}; needs workspace:read). Read-only.",
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: z.strictObject({
        teamId: pathSegmentId,
        includeInactive: z.boolean().optional(),
      }),
    },
    async ({ teamId, includeInactive }) => {
      const query = new URLSearchParams();
      if (includeInactive !== undefined)
        query.set("includeInactive", includeInactive ? "true" : "false");
      const suffix = query.size ? `?${query}` : "";
      return run(() =>
        client.json(`/api/teams/${enc(teamId)}${suffix}`, { method: "GET" }),
      );
    },
  );

  const teamCapacitySchema = z.number().min(0).max(7).nullable();

  registerTool(
    "create_team",
    {
      description: `Create a team (POST /api/teams; needs workspace:manage_settings). ${WRITE_NOTICE} capacityDaysPerWeek is 0 to 7 or null; isCab marks the workspace change-advisory-board team and at most one team may hold it. Retry the same request with the same key.`,
      inputSchema: z.strictObject({
        idempotencyKey: idempotencyKeySchema,
        workspaceId: nonEmptyString,
        name: nonEmptyString.max(120),
        capacityDaysPerWeek: teamCapacitySchema.optional(),
        isCab: z.boolean().optional(),
      }),
    },
    async ({ idempotencyKey, ...body }) =>
      run(() =>
        client.json("/api/teams", writeInit("POST", idempotencyKey, body)),
      ),
  );

  const teamChangesSchema = z
    .strictObject({
      name: nonEmptyString.max(120).optional(),
      capacityDaysPerWeek: teamCapacitySchema.optional(),
      isCab: z.boolean().optional(),
    })
    .refine((changes) => Object.keys(changes).length > 0, {
      message: "Send at least one field",
    });

  registerTool(
    "update_team",
    {
      description: `Rename a team, set capacity, or change the CAB flag (PATCH /api/teams/{id}; needs workspace:manage_settings). ${WRITE_NOTICE} Read the team first; retry the same request with the same key.`,
      inputSchema: z.strictObject({
        idempotencyKey: idempotencyKeySchema,
        teamId: pathSegmentId,
        changes: teamChangesSchema,
      }),
    },
    async ({ idempotencyKey, teamId, changes }) =>
      run(() =>
        client.json(
          `/api/teams/${enc(teamId)}`,
          writeInit("PATCH", idempotencyKey, changes),
        ),
      ),
  );

  registerTool(
    "delete_team",
    {
      description: `Request deletion of a team (DELETE /api/teams/{id} → 202 pending action; needs workspace:manage_settings). Deletion is refused while the team owns a project, is the CAB, or has saved views shared with it. ${PENDING_DELETION_NOTICE}`,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: false,
      },
      inputSchema: z.strictObject({
        idempotencyKey: idempotencyKeySchema,
        teamId: pathSegmentId,
      }),
    },
    async ({ idempotencyKey, teamId }) =>
      run(() =>
        requestPendingDeletion(
          client,
          `/api/teams/${enc(teamId)}`,
          `team ${teamId}`,
          idempotencyKey,
        ),
      ),
  );

  registerTool(
    "add_team_member",
    {
      description: `Add a staff person to a team roster (POST /api/teams/{id}/members; needs workspace:manage_settings, or team-lead roster authority in a browser session). ${WRITE_NOTICE} personId comes from get_team candidates or list_people. Customer-side people and self-adds are refused. Retry the same request with the same key.`,
      inputSchema: z.strictObject({
        idempotencyKey: idempotencyKeySchema,
        teamId: pathSegmentId,
        personId: pathSegmentId,
        isLead: z.boolean().optional(),
        allocationPct: z.number().int().min(0).max(100).nullable().optional(),
      }),
    },
    async ({ idempotencyKey, teamId, ...body }) =>
      run(() =>
        client.json(
          `/api/teams/${enc(teamId)}/members`,
          writeInit("POST", idempotencyKey, body),
        ),
      ),
  );

  registerTool(
    "remove_team_member",
    {
      description: `Remove a person from a team roster immediately (DELETE /api/teams/{id}/members/{personId}; needs workspace:manage_settings, or team-lead roster authority in a browser session). ${WRITE_NOTICE} This is the canonical route's immediate roster update, not a pending deletion; past decisions are kept and pending CAB approvals of a removed CAB member become undecidable by them. Retry the same request with the same key.`,
      inputSchema: z.strictObject({
        idempotencyKey: idempotencyKeySchema,
        teamId: pathSegmentId,
        personId: pathSegmentId,
      }),
    },
    async ({ idempotencyKey, teamId, personId }) =>
      run(() =>
        client.json(
          `/api/teams/${enc(teamId)}/members/${enc(personId)}`,
          writeInit("DELETE", idempotencyKey),
        ),
      ),
  );

  registerTool(
    "list_workspace_labels",
    {
      description:
        "List labels in a workspace (GET /api/label/workspace/{workspaceId}; needs workspace:read). Read-only.",
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: z.strictObject({ workspaceId: pathSegmentId }),
    },
    async ({ workspaceId }) =>
      run(() =>
        client.json(`/api/label/workspace/${enc(workspaceId)}`, {
          method: "GET",
        }),
      ),
  );

  registerTool(
    "list_project_organisations",
    {
      description:
        "List customer organisations a new project in this workspace may serve (GET /api/project/organisations; needs project:create). Read-only. Each row includes the service calendar a new project would inherit, or null when a managed service must name one.",
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: z.strictObject({ workspaceId: nonEmptyString }),
    },
    async ({ workspaceId }) =>
      run(() =>
        client.json(
          `/api/project/organisations?workspaceId=${encodeURIComponent(workspaceId)}`,
          { method: "GET" },
        ),
      ),
  );

  if (ctx.includeRemoteOAuthOnly === true) {
    registerTool(
      "get_workspace_project_settings",
      {
        description:
          "Read workspace project defaults: default SLA policy, default service calendar, enabled state templates and settings version (GET /api/workspace/{workspaceId}/project-settings). Remote OAuth MCP only; needs workspace:manage_settings. Read-only.",
        annotations: { readOnlyHint: true, openWorldHint: false },
        inputSchema: z.strictObject({ workspaceId: pathSegmentId }),
      },
      async ({ workspaceId }) =>
        run(() =>
          client.json(`/api/workspace/${enc(workspaceId)}/project-settings`, {
            method: "GET",
          }),
        ),
    );

    registerTool(
      "update_workspace_project_settings",
      {
        description: `Set the workspace default SLA policy or service calendar (PATCH /api/workspace/{workspaceId}/project-settings). Remote OAuth MCP only; needs workspace:manage_settings. ${WRITE_NOTICE} Read the settings first and pass their version as expectedVersion. Use list_sla_policies and list_service_calendars for ids; create or select a resolvable service calendar before clearing or changing defaults. After a conflict, reread and use a new key.`,
        inputSchema: z
          .strictObject({
            idempotencyKey: idempotencyKeySchema,
            workspaceId: pathSegmentId,
            expectedVersion: z.number().int().min(1).max(2_147_483_647),
            defaultSlaPolicyId: nonEmptyString.nullable().optional(),
            defaultServiceCalendarId: nonEmptyString.nullable().optional(),
          })
          .refine(
            (body) =>
              body.defaultSlaPolicyId !== undefined ||
              body.defaultServiceCalendarId !== undefined,
            "At least one setting must be provided",
          ),
      },
      async ({ idempotencyKey, workspaceId, ...body }) =>
        run(() =>
          client.json(
            `/api/workspace/${enc(workspaceId)}/project-settings`,
            writeInit("PATCH", idempotencyKey, body),
          ),
        ),
    );

    registerTool(
      "add_workspace_member",
      {
        description: `Request that an existing platform user be added to a workspace with one of its roles (POST /api/workspace/{workspaceId}/members). Remote OAuth MCP only; needs workspace:manage_members authority and the legacy member:create key scope. This returns a pending action, not an immediate membership change. The Owner role cannot be assigned, and the requested role may not exceed the caller's rank. ${PENDING_WORKSPACE_ACCESS_NOTICE} Retry the same request with the same idempotencyKey.`,
        inputSchema: z.strictObject({
          idempotencyKey: idempotencyKeySchema,
          workspaceId: pathSegmentId,
          userId: nonEmptyString,
          role: nonEmptyString,
        }),
      },
      async ({ idempotencyKey, workspaceId, ...body }) =>
        run(() =>
          requestPendingWorkspaceAccess(
            client,
            `/api/workspace/${enc(workspaceId)}/members`,
            "workspace_member_add",
            writeInit("POST", idempotencyKey, body),
          ),
        ),
    );

    registerTool(
      "invite_workspace_member",
      {
        description: `Request an invitation for a person by email into a workspace (POST /api/workspace/{workspaceId}/invitations). Remote OAuth MCP only; needs member:invite authority and the legacy invitation:create key scope. This returns a pending action; the invitation and email are deferred. role is required for a new invitation; with resend true it may be omitted to keep the pending invitation's role. The Owner role cannot be assigned, and rate and abuse gates apply at request and approval time. ${PENDING_WORKSPACE_ACCESS_NOTICE} The pending response omits any acceptance link. Retry the same request with the same idempotencyKey.`,
        inputSchema: z
          .strictObject({
            idempotencyKey: idempotencyKeySchema,
            workspaceId: pathSegmentId,
            email: z.string().email(),
            role: nonEmptyString.optional(),
            resend: z.boolean().optional(),
          })
          .refine(
            (body) => body.resend === true || body.role !== undefined,
            "role is required unless resend is true",
          ),
      },
      async ({ idempotencyKey, workspaceId, ...body }) =>
        run(() =>
          requestPendingWorkspaceAccess(
            client,
            `/api/workspace/${enc(workspaceId)}/invitations`,
            "workspace_invitation",
            writeInit("POST", idempotencyKey, body),
          ),
        ),
    );

    registerTool(
      "create_customer_organisation",
      {
        description: `Create a customer organisation owned by a workspace (POST /api/workspace/{workspaceId}/customer-organisations). Remote OAuth MCP only; needs organisation:manage. ${WRITE_NOTICE} Only name, key and defaultCustomerVisibility can be set; portal access starts off and instance administration owns domains, quota and catalogue assignment. Workspace creation caps and rate limits still apply. Retry the same request with the same key.`,
        inputSchema: z.strictObject({
          idempotencyKey: idempotencyKeySchema,
          workspaceId: pathSegmentId,
          name: nonEmptyString.max(200),
          key: z
            .string()
            .trim()
            .toLowerCase()
            .min(1)
            .max(128)
            .regex(
              /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u,
              "lowercase letters, digits and single hyphens",
            ),
          defaultCustomerVisibility: z.enum(["private", "organisation"]),
        }),
      },
      async ({ idempotencyKey, workspaceId, ...body }) =>
        run(() =>
          client.json(
            `/api/workspace/${enc(workspaceId)}/customer-organisations`,
            writeInit("POST", idempotencyKey, body),
          ),
        ),
    );

    registerTool(
      "update_customer_organisation",
      {
        description: `Edit the name, key or default customer visibility of an organisation the workspace created and no other workspace serves (PATCH /api/workspace/{workspaceId}/customer-organisations/{id}). Remote OAuth MCP only; needs organisation:manage. ${WRITE_NOTICE} Obtain profileEtag from a prior create_customer_organisation or update_customer_organisation write, or from the approved browser management surface; list_project_organisations does not return profileEtag and the management list remains browser-only. After a conflict, use the current ETag and a new key. Organisations managed by instance administration answer managed_by_instance_admin.`,
        inputSchema: z
          .strictObject({
            idempotencyKey: idempotencyKeySchema,
            workspaceId: pathSegmentId,
            organisationId: pathSegmentId,
            expectedProfileEtag: nonEmptyString.max(128),
            name: nonEmptyString.max(200).optional(),
            key: z
              .string()
              .trim()
              .toLowerCase()
              .min(1)
              .max(128)
              .regex(/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u)
              .optional(),
            defaultCustomerVisibility: z
              .enum(["private", "organisation"])
              .optional(),
          })
          .refine(
            (body) =>
              body.name !== undefined ||
              body.key !== undefined ||
              body.defaultCustomerVisibility !== undefined,
            "At least one organisation field must be provided",
          ),
      },
      async ({ idempotencyKey, workspaceId, organisationId, ...body }) =>
        run(() =>
          client.json(
            `/api/workspace/${enc(workspaceId)}/customer-organisations/${enc(organisationId)}`,
            writeInit("PATCH", idempotencyKey, body),
          ),
        ),
    );
  }

  /* ---------------------------------------------------------------- *
   * Destructive tools: they only ask for a pending action (MC-7, MC-17, PA-10)
   * ---------------------------------------------------------------- */

  registerTool(
    "delete_work_item",
    {
      description: `Request deletion of a work item by key (DELETE /api/work-items/{key} → 202 pending action; needs work_item:delete). ${PENDING_DELETION_NOTICE}`,
      inputSchema: z.object({
        idempotencyKey: idempotencyKeySchema,
        key: nonEmptyString.describe("Work item key, e.g. PROJ-123"),
      }),
    },
    async (args) =>
      run(() =>
        requestPendingDeletion(
          client,
          `/api/work-items/${enc(args.key)}`,
          `work item ${args.key}`,
          args.idempotencyKey,
        ),
      ),
  );

  registerTool(
    "decide_approval",
    {
      description:
        "Request an approval decision through POST /api/approvals/{id}/decide (needs approval:decide; CAB approvals also need approval:decide_cab and current CAB-team membership). A read-only key is refused. This does not decide the approval yet. TaskDesk creates a pending action that the owner of this API key must approve in the web app within 15 minutes. The pending request is bound to this decision and note; a rejected approval needs its note. You cannot approve this request yourself; poll get_pending_action for the outcome.",
      inputSchema: z.object({
        idempotencyKey: idempotencyKeySchema,
        approvalId: nonEmptyString,
        action: z.enum(["approve", "reject"]),
        note: z.string().max(4000).nullable().optional(),
      }),
    },
    async (args) =>
      run(async () => {
        const body: Record<string, unknown> = { action: args.action };
        if (args.note !== undefined) body.note = args.note;
        const response = await client.json<unknown>(
          `/api/approvals/${enc(args.approvalId)}/decide`,
          writeInit("POST", args.idempotencyKey, body),
        );
        const record = isRecord(response) ? response : null;
        if (
          !record ||
          !isSafeToken(record.pendingActionId) ||
          record.action !== "mcp_destructive"
        ) {
          throw new Error(
            "TaskDesk did not confirm a pending approval-decision request. No approval decision was reported; ask the key's owner to check TaskDesk before retrying.",
          );
        }
        const expiresAt = isSafeTimestamp(record.expiresAt)
          ? record.expiresAt
          : null;
        return {
          status: "pending_human_approval",
          decided: false,
          pendingActionId: record.pendingActionId,
          approvalId: args.approvalId,
          requestedDecision: args.action,
          expiresAt,
          summary: record.summary ?? null,
          nextStep: `No approval decision has been made. TaskDesk opened pending action ${record.pendingActionId} to ${args.action} approval ${args.approvalId}. The API key owner must approve it in the TaskDesk web app${expiresAt ? ` before ${expiresAt}` : " within 15 minutes"}; poll get_pending_action with this pendingActionId for the outcome.`,
        };
      }),
  );

  registerTool(
    "delete_comment",
    {
      description: `Request deletion of a work-item comment by comment ID (DELETE /api/comments/{id} → 202 pending action; needs comment:delete_own for your own comment or comment:delete_any). The id must be a comment row id from get_work_item_activity (kind "comment"). ${PENDING_DELETION_NOTICE}`,
      inputSchema: z.object({
        idempotencyKey: idempotencyKeySchema,
        commentId: nonEmptyString,
      }),
    },
    async (args) =>
      run(() =>
        requestPendingDeletion(
          client,
          `/api/comments/${enc(args.commentId)}`,
          `comment ${args.commentId}`,
          args.idempotencyKey,
        ),
      ),
  );

  registerTool(
    "delete_relation",
    {
      description: `Request removal of a relation from a work item (DELETE /api/work-items/{key}/relations/{id} → 202 pending action; needs work_item:update on both ends). The relationId must come from list_work_item_relations. ${PENDING_DELETION_NOTICE}`,
      inputSchema: z.object({
        idempotencyKey: idempotencyKeySchema,
        key: nonEmptyString.describe("Key of a work item on either end"),
        relationId: nonEmptyString,
      }),
    },
    async (args) =>
      run(() =>
        requestPendingDeletion(
          client,
          `/api/work-items/${enc(args.key)}/relations/${enc(args.relationId)}`,
          `relation ${args.relationId} on work item ${args.key}`,
          args.idempotencyKey,
        ),
      ),
  );
}
