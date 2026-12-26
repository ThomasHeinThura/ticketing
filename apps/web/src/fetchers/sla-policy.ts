import { apiFetch, client } from "@taskdesk/libs";
import type { InferResponseType } from "hono/client";
import { getApiUrl } from "@/fetchers/get-api-url";
import { HttpError } from "@/lib/http-error";

export type SlaPolicyPage = InferResponseType<
  (typeof client)["sla-policies"]["$get"],
  200
>;
export type SlaPolicy = InferResponseType<
  (typeof client)["sla-policies"][":id"]["$get"],
  200
>;
export type SlaPolicyGoal = SlaPolicy["draftVersion"] extends infer T
  ? T extends { goals: Array<infer G> }
    ? G
    : never
  : never;
export type SlaPolicyInput = {
  key?: string;
  name: string;
  description?: string | null;
  calendarId: string;
  atRiskThresholdPct: number;
  goals: SlaPolicyGoal[];
};
export type SlaPolicyPatch = Partial<Omit<SlaPolicyInput, "key">>;

async function throwPolicyError(
  response: Response,
  fallback: string,
): Promise<never> {
  const text = await response.text();
  if (response.status === 409) {
    // Version conflicts answer JSON; the other refusals answer their code as plain text.
    let message = text;
    try {
      const body = JSON.parse(text) as {
        message?: string;
        error?: string;
        code?: string;
      } | null;
      message = body?.message ?? body?.error ?? body?.code ?? "";
    } catch {
      // Not JSON: the text is the message.
    }
    throw new HttpError(409, message || fallback);
  }
  throw new HttpError(response.status, text || fallback);
}

export async function getSlaPolicies(
  workspaceId: string,
  cursor?: string,
): Promise<SlaPolicyPage> {
  const response = await client["sla-policies"].$get({
    query: { workspaceId, cursor, limit: "50" },
  });
  if (!response.ok)
    return throwPolicyError(response, "Failed to load SLA policies");
  return response.json();
}

export async function getSlaPolicy(id: string): Promise<SlaPolicy> {
  const response = await client["sla-policies"][":id"].$get({ param: { id } });
  if (!response.ok)
    return throwPolicyError(response, "Failed to load SLA policy");
  return response.json();
}

export async function createSlaPolicy(
  workspaceId: string,
  data: SlaPolicyInput,
): Promise<SlaPolicy> {
  const response = await client["sla-policies"].$post({
    query: { workspaceId },
    json: data,
  });
  if (!response.ok)
    return throwPolicyError(response, "Failed to create SLA policy");
  return response.json();
}

export async function updateSlaPolicy(input: {
  id: string;
  version: number;
  data: SlaPolicyPatch;
}): Promise<SlaPolicy> {
  const response = await client["sla-policies"][":id"].$patch({
    param: { id: input.id },
    header: { "if-match": `"${input.version}"` },
    json: input.data,
  });
  if (!response.ok)
    return throwPolicyError(response, "Failed to save SLA policy");
  return response.json();
}

export async function publishSlaPolicy(input: {
  id: string;
  version: number;
}): Promise<SlaPolicy> {
  const response = await client["sla-policies"][":id"].publish.$post({
    param: { id: input.id },
    header: { "if-match": `"${input.version}"` },
  });
  if (!response.ok)
    return throwPolicyError(response, "Failed to publish SLA policy");
  return response.json();
}

export type ApplySlaOpenInput = {
  workspaceId: string;
  projectId?: string;
  dryRun?: boolean;
  limit?: number;
};
export type ApplySlaOpenResult = {
  dryRun: boolean;
  eligibleCount: number;
  appliedCount: number;
  projectCount: number;
  skippedNoPolicyCount: number;
  remainingCount: number;
  hasMore: boolean;
};

/** Starts SLA clocks on open items that have none yet, one batch of at most 500. */
export async function applySlaPoliciesToOpenItems(
  input: ApplySlaOpenInput,
  options: { idempotencyKey?: string; signal?: AbortSignal } = {},
): Promise<ApplySlaOpenResult> {
  const response = await apiFetch(getApiUrl("/sla-policies/apply-open"), {
    method: "POST",
    credentials: "include",
    headers: {
      "Content-Type": "application/json",
      ...(options.idempotencyKey
        ? { "Idempotency-Key": options.idempotencyKey }
        : {}),
    },
    body: JSON.stringify(input),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (!response.ok)
    return throwPolicyError(response, "Failed to apply SLA policies");
  return response.json();
}
