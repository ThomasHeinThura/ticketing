import { client } from "@taskdesk/libs";
import type { InferResponseType } from "hono/client";
import type { StepUpMethod } from "@/fetchers/god-mode/instance-users";
import { ROLE_REFUSAL_CODES } from "@/fetchers/workspace-roles/refusal-codes";
import { HttpError } from "@/lib/http-error";

const pendingActions = client.me["pending-actions"];
const MAX_RETRY_AFTER_SECONDS = 86_400;
const MAX_ERROR_DETAIL_LENGTH = 512;
const PENDING_ACTION_REFUSAL_CODES = [
  ...ROLE_REFUSAL_CODES,
  "rank_guard",
  "beyond_own_authority",
  "owner_role_not_assignable",
  "workspace_role_not_found",
  "workspace_user_already_member",
  "workspace_invitation_already_pending",
  "workspace_invitation_limit_reached",
  "target_user_not_found",
  "guest_invitation_forbidden",
  "disposable_invitation_email",
];

export type OwnPendingActions = InferResponseType<
  typeof pendingActions.$get,
  200
>;
export type OwnPendingAction = InferResponseType<
  (typeof pendingActions)[":id"]["$get"],
  200
>;

/** An approval refused with a role code (`role_in_use`, ...): the body explains why. */
export class PendingActionRefusal extends HttpError {
  constructor(
    status: number,
    message: string,
    readonly code: string,
    readonly body: Record<string, unknown>,
  ) {
    super(status, message);
    this.name = "PendingActionRefusal";
  }
}

/** A step-up or approval error with an optional code and `Retry-After` delay. */
export class PendingActionStepUpError extends HttpError {
  readonly retryAfterSeconds: number | null;
  readonly code: string | null;

  constructor(
    status: number,
    message: string,
    retryAfterSeconds: number | null = null,
    code: string | null = null,
  ) {
    super(status, message);
    this.name = "PendingActionStepUpError";
    this.retryAfterSeconds = retryAfterSeconds;
    this.code = code;
  }
}

async function ensureOk(response: Response, message: string) {
  if (!response.ok) throw new HttpError(response.status, message);
}

function parsePositiveRetrySeconds(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isInteger(value) && value > 0
      ? Math.min(value, MAX_RETRY_AFTER_SECONDS)
      : null;
  }
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!/^\d{1,6}$/u.test(trimmed)) return null;
  const seconds = Number(trimmed);
  return seconds > 0 ? Math.min(seconds, MAX_RETRY_AFTER_SECONDS) : null;
}

function sanitizeErrorDetail(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_ERROR_DETAIL_LENGTH ||
    [...trimmed].some((character) => character.charCodeAt(0) < 32)
  )
    return fallback;
  return trimmed;
}

/**
 * Preserve the invitation rate-limit code and Retry-After delay for approval errors.
 */
async function ensureProofOk(response: Response, message: string) {
  if (response.ok) return;
  const headerRetryAfter =
    response.status === 429
      ? parsePositiveRetrySeconds(response.headers?.get?.("Retry-After"))
      : null;
  let text = "";
  try {
    text = await response.text();
  } catch {
    throw new PendingActionStepUpError(
      response.status,
      message,
      headerRetryAfter,
    );
  }
  let rawDetail: unknown = text;
  let bodyRetryAfter: number | null = null;
  let bodyCode: string | null = null;
  try {
    const body = JSON.parse(text) as {
      code?: unknown;
      message?: unknown;
      detail?: unknown;
      retryAfterSeconds?: unknown;
    };
    rawDetail = body.message ?? body.detail;
    if (body.code === "invitation_rate_limited")
      bodyCode = "invitation_rate_limited";
    if (response.status === 429)
      bodyRetryAfter = parsePositiveRetrySeconds(body.retryAfterSeconds);
  } catch {
    // Not JSON: the text itself is the message.
  }
  const detail = sanitizeErrorDetail(rawDetail, message);
  throw new PendingActionStepUpError(
    response.status,
    response.status === 403 || response.status === 429 ? detail : message,
    response.status === 429 ? (headerRetryAfter ?? bodyRetryAfter) : null,
    bodyCode,
  );
}

export async function getOwnPendingActions(
  cursor?: string,
): Promise<OwnPendingActions> {
  const response = await pendingActions.$get({
    query: { limit: "50", ...(cursor ? { cursor } : {}) },
  });
  await ensureOk(response, "Unable to load pending actions");
  return (await response.json()) as OwnPendingActions;
}

export async function getOwnPendingAction(
  id: string,
): Promise<OwnPendingAction> {
  const response = await pendingActions[":id"].$get({ param: { id } });
  await ensureOk(response, "Unable to load this pending action");
  return (await response.json()) as OwnPendingAction;
}

export async function cancelOwnPendingAction(id: string) {
  const response = await pendingActions[":id"].cancel.$post({
    param: { id },
  });
  await ensureOk(response, "Unable to cancel this pending action");
  return response.json();
}

export async function sendPendingActionEmailOtp(
  pendingActionId: string,
): Promise<{
  challengeId: string;
  nonce: string;
  expiresAt: string;
  serverDate: string | null;
}> {
  const binding = {
    kind: "pending_action" as const,
    pendingActionId,
  };
  const challengeResponse = await client.me["step-up"].challenges.$post({
    json: binding,
  });
  await ensureProofOk(challengeResponse, "Fresh authentication is unavailable");
  const challenge = (await challengeResponse.json()) as {
    challengeId: string;
    nonce: string;
  };
  const sendResponse = await client.me["step-up"]["email-otp"].send.$post({
    json: { challengeId: challenge.challengeId, nonce: challenge.nonce },
  });
  await ensureProofOk(sendResponse, "Email verification code is unavailable");
  const sent = (await sendResponse.json()) as { expiresAt: string };
  return {
    challengeId: challenge.challengeId,
    nonce: challenge.nonce,
    expiresAt: sent.expiresAt,
    serverDate: sendResponse.headers?.get?.("Date") ?? null,
  };
}

export async function createPendingActionProof(input: {
  pendingActionId: string;
  method: StepUpMethod;
  secret: string;
  emailChallenge?: { challengeId: string; nonce: string };
}) {
  const binding = {
    kind: "pending_action" as const,
    pendingActionId: input.pendingActionId,
  };
  if (input.method === "sso_prompt_login") {
    const popup =
      typeof window === "undefined"
        ? null
        : window.open("about:blank", "_blank", "popup,width=520,height=720");
    if (!popup) throw new Error("Fresh authentication is unavailable");
    popup.opener = null;
    try {
      const { proveSsoStepUpBinding } = await import(
        "./god-mode/sso-identity-step-up"
      );
      return await proveSsoStepUpBinding(binding, popup);
    } finally {
      if (!popup.closed) popup.close();
    }
  }
  const challenge = input.emailChallenge
    ? input.emailChallenge
    : await (async () => {
        const challengeResponse = await client.me["step-up"].challenges.$post({
          json: binding,
        });
        await ensureProofOk(
          challengeResponse,
          "Fresh authentication is unavailable",
        );
        return (await challengeResponse.json()) as {
          challengeId: string;
          nonce: string;
        };
      })();
  const challengeFields = {
    challengeId: challenge.challengeId,
    nonce: challenge.nonce,
  };
  const proofResponse =
    input.method === "password"
      ? await client.me["step-up"].$post({
          json: {
            ...binding,
            ...challengeFields,
            method: "password",
            password: input.secret,
          },
        })
      : input.method === "totp" || input.method === "email_otp"
        ? await client.me["step-up"].$post({
            json: {
              ...binding,
              ...challengeFields,
              method: input.method,
              code: input.secret,
            },
          })
        : await client.me["step-up"].$post({
            json: {
              ...binding,
              ...challengeFields,
              method: "backup_code",
              code: input.secret,
            },
          });
  await ensureProofOk(
    proofResponse,
    "Fresh authentication could not be verified",
  );
  const proof = (await proofResponse.json()) as { token: string };
  return proof.token;
}

export async function approveOwnPendingAction(input: {
  id: string;
  typedName?: string;
  typedCount?: string;
  stepUpToken?: string;
}) {
  const response = await pendingActions[":id"].approve.$post({
    param: { id: input.id },
    header: input.stepUpToken
      ? { "x-taskdesk-step-up-token": input.stepUpToken }
      : {},
    json: {
      ...(input.typedName === undefined ? {} : { typedName: input.typedName }),
      ...(input.typedCount === undefined
        ? {}
        : { typedCount: input.typedCount }),
    },
  });
  if (
    response.status === 400 ||
    response.status === 403 ||
    response.status === 404 ||
    response.status === 409
  ) {
    const body: unknown = await response
      .clone()
      .json()
      .catch(() => null);
    const code =
      body && typeof body === "object" && "error" in body ? body.error : null;
    if (typeof code === "string" && PENDING_ACTION_REFUSAL_CODES.includes(code))
      throw new PendingActionRefusal(
        response.status,
        "Unable to approve this pending action",
        code,
        body as Record<string, unknown>,
      );
  }
  if ((response.status as number) === 429)
    await ensureProofOk(response, "Unable to approve this pending action");
  await ensureOk(response, "Unable to approve this pending action");
  return response.json();
}
