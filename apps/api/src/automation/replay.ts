import type { ResolvedIdentity } from "@taskdesk/permissions";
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
import { liveRegisteredJobCatalog } from "../scheduler";
import { authoriseRuleScope, type RuleScope, ruleAncestryFor } from "./access";
import {
  loadRole,
  roleIsUsableForWorkspace,
  roleWithinCallerAuthority,
} from "./effective-role";
import { automationsEnabled } from "./feature";
import { getAutomation } from "./repository";
import { automationSchema } from "./response";
import { toggleBody, updateAutomationBody } from "./schema";
import { validateRuleDefinition } from "./validation";

const replayTimestamp = z.string().datetime({ offset: true });

export const replayedAutomationSchema = z.strictObject({
  ...automationSchema.shape,
  lastRunAt: replayTimestamp.nullable(),
  createdAt: replayTimestamp,
  updatedAt: replayTimestamp,
});
export type ReplayedAutomation = z.infer<typeof replayedAutomationSchema>;

export function unavailableAutomationReplay(): never {
  replayResultUnavailable("automation_replay_result_unavailable");
}

type UpdateInput = z.infer<typeof updateAutomationBody>;
type ToggleInput = z.infer<typeof toggleBody>;

function automationIdentityMatches(
  receipt: ReplayedAutomation,
  scope: RuleScope,
  id: string,
) {
  return (
    receipt.id === id &&
    receipt.workspaceId === scope.workspaceId &&
    receipt.projectId === scope.projectId
  );
}

function storedStrings(value: unknown): unknown {
  return utf8StoredJsonForm(value);
}

/**
 * Validate the final definition shape, then require every explicitly supplied field to be the
 * one the receipt carries. Omitted fields are inherited state, so the receipt is the only
 * available representation of them; strict parsing plus immutability and version binding above
 * keep them inside the receipt the first write actually produced.
 */
export function updatedAutomationReceiptMatches(
  input: UpdateInput,
  receipt: ReplayedAutomation,
  scope: RuleScope,
  id: string,
): boolean {
  if (!automationIdentityMatches(receipt, scope, id)) return false;
  if (input.version !== undefined && receipt.version !== input.version + 1)
    return false;
  if (input.name !== undefined && receipt.name !== utf8StoredForm(input.name))
    return false;
  if (
    input.effectiveRoleId !== undefined &&
    receipt.effectiveRoleId !== input.effectiveRoleId
  )
    return false;
  if (
    input.stopProcessing !== undefined &&
    receipt.stopProcessing !== input.stopProcessing
  )
    return false;
  if (input.position !== undefined && receipt.position !== input.position)
    return false;

  const definitionTouched =
    input.trigger !== undefined ||
    input.scheduleCron !== undefined ||
    input.conditions !== undefined ||
    input.actions !== undefined ||
    input.projectFilter !== undefined;
  if (!definitionTouched) return true;

  const validated = validateRuleDefinition(
    {
      trigger: input.trigger ?? receipt.trigger,
      scheduleCron:
        input.scheduleCron !== undefined
          ? input.scheduleCron
          : receipt.scheduleCron,
      conditions: input.conditions ?? receipt.conditions,
      actions: input.actions ?? receipt.actions,
      projectFilter:
        input.projectFilter !== undefined
          ? input.projectFilter
          : receipt.projectFilter,
    },
    {
      scheduleAvailable: liveRegisteredJobCatalog().some(
        (job) => job.name === "automation-schedule" && job.enabled,
      ),
    },
  );
  if (!validated.ok) return false;
  return (
    receipt.trigger === utf8StoredForm(validated.value.trigger) &&
    receipt.scheduleCron ===
      (validated.value.scheduleCron === null
        ? null
        : utf8StoredForm(validated.value.scheduleCron)) &&
    sameJson(receipt.conditions, storedStrings(validated.value.conditions)) &&
    sameJson(receipt.actions, storedStrings(validated.value.actions)) &&
    sameJson(
      receipt.projectFilter,
      storedStrings(validated.value.projectFilter),
    )
  );
}

export function toggledAutomationReceiptMatches(
  input: ToggleInput,
  enabled: boolean,
  receipt: ReplayedAutomation,
  scope: RuleScope,
  id: string,
): boolean {
  if (!automationIdentityMatches(receipt, scope, id)) return false;
  if (receipt.enabled !== enabled) return false;
  if (
    input.version !== undefined &&
    receipt.version !== input.version &&
    receipt.version !== input.version + 1
  )
    return false;
  return true;
}

function assertRoleWithinAuthority(
  role: NonNullable<Awaited<ReturnType<typeof loadRole>>>,
  identity: Parameters<typeof roleWithinCallerAuthority>[1],
  scope: RuleScope,
  ancestorProjectIds: readonly string[],
) {
  const verdict = roleWithinCallerAuthority(
    role,
    identity,
    scope.workspaceId,
    scope.projectId,
    ancestorProjectIds,
  );
  if (verdict.ok) return;
  throw new HTTPException(403, {
    message:
      verdict.reason === "rank"
        ? "effective_role_above_your_rank"
        : "effective_role_exceeds_your_capabilities",
  });
}

async function assertEffectiveRoleReplayAuthority(
  roleId: string,
  scope: RuleScope,
  identity: ResolvedIdentity,
) {
  const role = await loadRole(roleId);
  if (!role || !roleIsUsableForWorkspace(role, scope.workspaceId))
    throw new HTTPException(422, { message: "effective_role_unavailable" });
  assertRoleWithinAuthority(
    role,
    identity,
    scope,
    await ruleAncestryFor(identity, scope),
  );
}

async function requireAutomationReplayContext(c: Context) {
  const id = c.req.param("id") ?? "";
  const row = await getAutomation(id);
  if (!row) throw new HTTPException(404, { message: "Automation not found" });
  const scope = { workspaceId: row.workspaceId, projectId: row.projectId };
  const identity = await authoriseRuleScope(c, scope, "manage");
  return { id, row, scope, identity };
}

async function requireAutomationFeature(scope: RuleScope) {
  if (!(await automationsEnabled(scope.workspaceId, scope.projectId)))
    throw new HTTPException(409, { message: "feature_disabled" });
}

function receipt(value: unknown): ReplayedAutomation {
  const parsed = replayedAutomationSchema.safeParse(value);
  if (!parsed.success) unavailableAutomationReplay();
  return parsed.data;
}

async function validateUpdate(c: Context, value: unknown) {
  const { id, row, scope, identity } = await requireAutomationReplayContext(c);
  await requireAutomationFeature(scope);
  const input = await parseReplayBody(
    c,
    updateAutomationBody,
    unavailableAutomationReplay,
  );
  const definitionTouched =
    input.trigger !== undefined ||
    input.scheduleCron !== undefined ||
    input.conditions !== undefined ||
    input.actions !== undefined ||
    input.projectFilter !== undefined;
  if (input.effectiveRoleId !== undefined)
    await assertEffectiveRoleReplayAuthority(
      input.effectiveRoleId,
      scope,
      identity,
    );
  else if (definitionTouched || input.stopProcessing !== undefined)
    await assertEffectiveRoleReplayAuthority(
      row.effectiveRoleId,
      scope,
      identity,
    );
  if (!updatedAutomationReceiptMatches(input, receipt(value), scope, id))
    unavailableAutomationReplay();
}

async function validateToggle(c: Context, value: unknown, enabled: boolean) {
  const { id, row, scope, identity } = await requireAutomationReplayContext(c);
  if (enabled) {
    await requireAutomationFeature(scope);
    const valid = validateRuleDefinition(
      {
        trigger: row.trigger,
        scheduleCron: row.scheduleCron,
        conditions: row.conditions,
        actions: row.actions,
        projectFilter: row.projectFilter,
      },
      {
        scheduleAvailable: liveRegisteredJobCatalog().some(
          (job) => job.name === "automation-schedule" && job.enabled,
        ),
      },
    );
    if (!valid.ok) unavailableAutomationReplay();
    await assertEffectiveRoleReplayAuthority(
      row.effectiveRoleId,
      scope,
      identity,
    );
  }
  const input = await parseReplayBody(
    c,
    toggleBody,
    unavailableAutomationReplay,
  );
  if (
    !toggledAutomationReceiptMatches(input, enabled, receipt(value), scope, id)
  )
    unavailableAutomationReplay();
}

export const revalidateUpdateAutomationReplay = revalidateIdempotent200(
  unavailableAutomationReplay,
  validateUpdate,
);
export const revalidateEnableAutomationReplay = revalidateIdempotent200(
  unavailableAutomationReplay,
  (c, receipt) => validateToggle(c, receipt, true),
);
export const revalidateDisableAutomationReplay = revalidateIdempotent200(
  unavailableAutomationReplay,
  (c, receipt) => validateToggle(c, receipt, false),
);
