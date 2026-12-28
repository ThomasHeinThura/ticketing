import { isDeepStrictEqual } from "node:util";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import { type BaseVariables, z } from "../openapi";
import { resolveIdentity } from "../permissions/resolve-identity";
import {
  assertCallerHasCapability,
  capabilityCredential,
} from "../utils/require-workspace-capability";
import {
  findWorkflowVersion,
  findWorkflowWorkspaceId,
  hasCompleteWorkflowProjectReach,
  listVersionTransitions,
} from "./repository";
import { workflowRequestIdentityInput } from "./request-identity-input";
import { workflowVersionParam } from "./schema";

const replayTimestamp = z.string().datetime({ offset: true });

const replayedWorkflowTransition = z.strictObject({
  id: z.string(),
  versionId: z.string(),
  fromStateTemplateId: z.string().nullable(),
  toStateTemplateId: z.string(),
  roleId: z.string().nullable(),
  notePolicy: z.enum(["none", "optional", "required"]),
  noteVisibility: z.enum(["public", "internal"]),
  requiresApproval: z.boolean(),
  approvalPolicy: z.enum(["any", "all"]).nullable(),
  requiresCab: z.boolean(),
  isReopen: z.boolean(),
  guards: z.array(z.unknown()),
  effects: z.array(z.unknown()),
  createdAt: replayTimestamp,
  updatedAt: replayTimestamp,
});

export const replayedPublishedWorkflowVersion = z.strictObject({
  id: z.string(),
  workflowId: z.string(),
  number: z.number().int().positive(),
  publishedAt: replayTimestamp,
  publishedBy: z.string(),
  createdAt: replayTimestamp,
  updatedAt: replayTimestamp,
  transitions: z.array(replayedWorkflowTransition),
});

export type PublishedWorkflowReplayReceipt = z.infer<
  typeof replayedPublishedWorkflowVersion
>;
type StoredVersion = NonNullable<
  Awaited<ReturnType<typeof findWorkflowVersion>>
>;
type StoredTransition = Awaited<
  ReturnType<typeof listVersionTransitions>
>[number];

export function unavailableWorkflowPublishReplay(): never {
  throw new HTTPException(409, {
    message: "workflow_publish_replay_result_unavailable",
  });
}

/** Strict shape and exact-path attribution; the dry-run validation report fails here by shape. */
export function publishedWorkflowReceiptMatches(input: {
  receipt: unknown;
  workflowId: string;
  number: number;
}): PublishedWorkflowReplayReceipt | undefined {
  const parsed = replayedPublishedWorkflowVersion.safeParse(input.receipt);
  if (!parsed.success) return undefined;
  const receipt = parsed.data;
  return receipt.workflowId === input.workflowId &&
    receipt.number === input.number
    ? receipt
    : undefined;
}

function sameInstant(encoded: string, value: Date): boolean {
  return Date.parse(encoded) === value.getTime();
}

function transitionMatches(
  receipt: PublishedWorkflowReplayReceipt["transitions"][number],
  row: StoredTransition,
): boolean {
  return (
    receipt.id === row.id &&
    receipt.versionId === row.versionId &&
    receipt.fromStateTemplateId === row.fromStateTemplateId &&
    receipt.toStateTemplateId === row.toStateTemplateId &&
    receipt.roleId === row.roleId &&
    receipt.notePolicy === row.notePolicy &&
    receipt.noteVisibility === row.noteVisibility &&
    receipt.requiresApproval === row.requiresApproval &&
    receipt.approvalPolicy === row.approvalPolicy &&
    receipt.requiresCab === row.requiresCab &&
    receipt.isReopen === row.isReopen &&
    isDeepStrictEqual(receipt.guards, row.guards) &&
    isDeepStrictEqual(receipt.effects, row.effects) &&
    sameInstant(receipt.createdAt, row.createdAt) &&
    sameInstant(receipt.updatedAt, row.updatedAt)
  );
}

/** Compares the immutable published version and transition rows as a set keyed by transition id. */
export function publishedWorkflowRowsMatch(input: {
  receipt: PublishedWorkflowReplayReceipt;
  version: StoredVersion;
  transitions: readonly StoredTransition[];
}): boolean {
  const { receipt, version, transitions } = input;
  if (
    receipt.id !== version.id ||
    receipt.workflowId !== version.workflowId ||
    receipt.number !== version.number ||
    version.publishedAt === null ||
    version.publishedBy === null ||
    receipt.publishedBy !== version.publishedBy ||
    !sameInstant(receipt.publishedAt, version.publishedAt) ||
    !sameInstant(receipt.createdAt, version.createdAt) ||
    !sameInstant(receipt.updatedAt, version.updatedAt) ||
    receipt.transitions.length !== transitions.length
  )
    return false;
  const byId = new Map(transitions.map((row) => [row.id, row]));
  if (byId.size !== transitions.length) return false;
  return receipt.transitions.every((transition) => {
    const row = byId.get(transition.id);
    return row !== undefined && transitionMatches(transition, row);
  });
}

/**
 * Revalidates the two live authority facts publishing holds inside its transaction: workspace
 * `workflow:manage` and complete reach over every project in the workflow workspace. The
 * immutable publication row and transitions are evidence; WF-9/template actionability is not
 * re-run because a valid first publication does not become invalid when projects later change.
 */
export async function revalidatePublishWorkflowReplay(
  c: Context<
    // The route supplies these variables; the precise Hono generic is irrelevant to the
    // read-only revalidator, which uses only context accessors.
    // biome-ignore lint/suspicious/noExplicitAny: Hono's route context generic is invariant in practice
    any
  >,
  replay: unknown,
): Promise<void> {
  const params = workflowVersionParam.safeParse({
    id: c.req.param("id"),
    number: c.req.param("number"),
  });
  if (!params.success) unavailableWorkflowPublishReplay();
  const receipt = publishedWorkflowReceiptMatches({
    receipt: replay,
    workflowId: params.data.id,
    number: params.data.number,
  });
  if (!receipt) unavailableWorkflowPublishReplay();

  const identity = await resolveIdentity(
    workflowRequestIdentityInput(
      c as Context<{
        Variables: BaseVariables & { workspaceId: string };
      }>,
    ),
  );
  if (!identity) throw new HTTPException(403, { message: "Forbidden" });
  const workflow = await findWorkflowWorkspaceId(identity, params.data.id);
  if (!workflow)
    throw new HTTPException(404, { message: "Workflow not found" });
  await assertCallerHasCapability(
    workflow.workspaceId,
    c.get("userId"),
    "workflow:manage",
    capabilityCredential(c.get("apiKey")),
  );
  if (!(await hasCompleteWorkflowProjectReach(identity, params.data.id))) {
    throw new HTTPException(403, {
      message: "Workflow project access required",
    });
  }

  const version = await findWorkflowVersion(
    identity,
    params.data.id,
    params.data.number,
  );
  if (!version)
    throw new HTTPException(404, { message: "Workflow version not found" });
  const transitions = await listVersionTransitions(identity, version.id);
  if (!publishedWorkflowRowsMatch({ receipt, version, transitions }))
    unavailableWorkflowPublishReplay();
}
