import { domainToASCII } from "node:url";

/**
 * The webhook envelope (`feature-contracts-p4.md` "Envelope"): a projection of the internal
 * `events.md` envelope. `causationId`, `depth` and `originAutomationId` are internal and never
 * sent. `data` always carries a `url`, because the first thing a consumer does is build a link.
 */

export type InternalEnvelope = {
  id: string;
  kind: string;
  occurredAt: string;
  actor: { type: string; id: string | null; name: string };
  scope: { workspaceId?: string; projectId?: string; organisationId?: string };
  payload: Record<string, unknown>;
};

export type EnvelopeWorkItemContext = {
  key: string;
  title: string;
  priority?: string | null;
  stateName?: string | null;
  assigneeName?: string | null;
};

export type EnvelopeTransitionStatesContext = {
  fromStateName: string | null;
  toStateName: string | null;
};

export type EnvelopeContext = {
  /** Public base URL of the instance (`TASKDESK_AGENT_URL`); relative links are made absolute. */
  instance: string;
  workItem?: EnvelopeWorkItemContext | null;
  project?: { key: string; name: string } | null;
  actorName?: string | null;
  transitionStates?: EnvelopeTransitionStatesContext | null;
};

export type WebhookEnvelopeContextInput = {
  kind: string;
  workspaceId: string;
  projectId: string | null;
  instance: string;
  workItemKey: string | null;
  actor: { type: string; id: string | null; name: string };
  fromStateId: string | null;
  toStateId: string | null;
};

export type WebhookBody = {
  id: string;
  event: string;
  occurredAt: string;
  instance: string;
  actor: { id: string | null; name: string } | null;
  data: Record<string, unknown>;
};

export type ProjectionResult =
  | { kind: "deliver"; body: WebhookBody }
  | { kind: "nothing_visible" };

type Change = { field?: unknown; visibility?: unknown } & Record<
  string,
  unknown
>;

/** EV-5 / NO-19: only explicitly classified public changes leave the instance. */
export function visibleChanges(value: unknown): Change[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (entry): entry is Change =>
      typeof entry === "object" &&
      entry !== null &&
      !Array.isArray(entry) &&
      typeof (entry as Change).field === "string" &&
      (entry as Change).visibility === "public",
  );
}

export function isStoredWebhookBodyDeliverable(
  eventKind: string,
  requestBody: unknown,
): boolean {
  if (eventKind !== "work_item.commented") return true;
  if (typeof requestBody !== "object" || requestBody === null) return false;
  const data = (requestBody as { data?: unknown }).data;
  if (typeof data !== "object" || data === null) return false;
  const details = (data as { details?: unknown }).details;
  if (typeof details !== "object" || details === null) return false;
  return (details as { visibility?: unknown }).visibility === "public";
}

export function absoluteUrl(instance: string, url: unknown): string | null {
  if (typeof url !== "string" || url.length === 0) return null;
  if (/^https?:\/\//i.test(url)) return url;
  if (!url.startsWith("/")) return null;
  return `${instance.replace(/\/+$/, "")}${url}`;
}

const PLACEHOLDER_ACTOR_NAMES = new Set([
  "",
  "TaskDesk actor",
  "API key actor",
]);

function nonEmptyText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isLowerAsciiAlphanumericCode(code: number): boolean {
  return (code >= 0x30 && code <= 0x39) || (code >= 0x61 && code <= 0x7a);
}

function isValidEmailDomainLabel(label: string): boolean {
  if (label.length === 0 || label.length > 63) return false;
  if (!isLowerAsciiAlphanumericCode(label.charCodeAt(0))) return false;
  if (!isLowerAsciiAlphanumericCode(label.charCodeAt(label.length - 1))) {
    return false;
  }
  for (let index = 1; index < label.length - 1; index += 1) {
    const code = label.charCodeAt(index);
    if (!isLowerAsciiAlphanumericCode(code) && code !== 0x2d) return false;
  }
  return true;
}

function isDomainDotSeparatorCode(code: number): boolean {
  // ASCII dot plus the IDN label separators U+3002, U+FF0E and U+FF61, all in
  // the basic multilingual plane, so UTF-16 code units suffice here.
  return code === 0x2e || code === 0x3002 || code === 0xff0e || code === 0xff61;
}

function isValidEmailDomainCandidate(value: string): boolean {
  let end = value.length;
  while (end > 0 && isDomainDotSeparatorCode(value.charCodeAt(end - 1)))
    end -= 1;
  if (end === 0) return false;
  let ascii = domainToASCII(value.slice(0, end)).toLowerCase();
  // `domainToASCII` maps the IDN dot separators onto ASCII dots, so a terminal
  // separator can survive conversion as a trailing empty label; trim once more.
  let asciiEnd = ascii.length;
  while (asciiEnd > 0 && ascii.charCodeAt(asciiEnd - 1) === 0x2e) asciiEnd -= 1;
  ascii = ascii.slice(0, asciiEnd);
  if (ascii.length === 0 || ascii.length > 253) return false;
  const labels = ascii.split(".");
  if (labels.length < 2) return false;
  for (const label of labels) {
    if (!isValidEmailDomainLabel(label)) return false;
  }
  return true;
}

const whitespaceOrControl = /[\s\p{Cc}\p{Cf}]/u;
const domainTokenCharacter = /^[\p{L}\p{N}\p{M}。．｡.-]$/u;

function containsEmailAddress(text: string): boolean {
  const normalized = text.normalize("NFC");
  for (let index = 0; index < normalized.length; index += 1) {
    if (
      normalized[index] !== "@" ||
      index === 0 ||
      index === normalized.length - 1
    ) {
      continue;
    }
    const previous = normalized[index - 1];
    if (
      previous === undefined ||
      previous === "@" ||
      whitespaceOrControl.test(previous)
    )
      continue;

    let end = index + 1;
    while (end < normalized.length) {
      const codePoint = normalized.codePointAt(end);
      if (codePoint === undefined) break;
      // Scan by full Unicode code point: a supplementary-plane letter in an
      // internationalised domain is a surrogate pair in UTF-16, and indexing
      // by code unit would otherwise stop the domain scan halfway through it.
      if (!domainTokenCharacter.test(String.fromCodePoint(codePoint))) break;
      end += codePoint > 0xffff ? 2 : 1;
    }
    const candidateDomain = normalized.slice(index + 1, end);
    index = end - 1;
    if (isValidEmailDomainCandidate(candidateDomain)) return true;
  }
  return false;
}

/**
 * Picks the first non-empty display-name candidate that cannot be a sign-in address.
 * OIDC provisioning may use the address as `user.name`, or copy it into `person.displayName`.
 */
export function pickSafeWebhookDisplayName(
  ...candidates: unknown[]
): string | null {
  for (const candidate of candidates) {
    const text = nonEmptyText(candidate);
    if (text !== null && !containsEmailAddress(text)) return text;
  }
  return null;
}

/** True when the envelope carries a generic or unsafe producer name rather than a resolved display name. */
export function isPlaceholderActorName(name: string): boolean {
  return (
    PLACEHOLDER_ACTOR_NAMES.has(name.trim()) ||
    pickSafeWebhookDisplayName(name) === null
  );
}

/** Extracts the narrow lookup parameters needed to hydrate `EnvelopeContext` for a delivery. */
export function extractWebhookContextInput(
  envelope: InternalEnvelope,
  scope: { workspaceId: string; projectId: string | null; instance: string },
): WebhookEnvelopeContextInput {
  const isTransition = envelope.kind === "work_item.transitioned";
  return {
    kind: envelope.kind,
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    instance: scope.instance,
    workItemKey: nonEmptyText(envelope.payload.key),
    actor: envelope.actor,
    fromStateId: isTransition
      ? nonEmptyText(envelope.payload.fromStateId)
      : null,
    toStateId: isTransition ? nonEmptyText(envelope.payload.toStateId) : null,
  };
}

/** Payload fields that become `workItem` / the top-level `url`, not repeated in the detail bag. */
const LIFTED = new Set(["key", "url", "workItemId", "title"]);

const DETAIL_KEYS: Record<string, string> = {
  sla: "sla",
  approval: "approval",
  submission: "submission",
  prerequisite: "prerequisite",
  budget: "budget",
  project: "project",
};

export function projectWebhookEnvelope(
  envelope: InternalEnvelope,
  context: EnvelopeContext,
): ProjectionResult {
  const family = envelope.kind.split(".")[0] ?? "event";
  const payload = { ...envelope.payload };
  const url = absoluteUrl(context.instance, payload.url);

  if (envelope.kind === "work_item.updated") {
    const changes = visibleChanges(payload.changes);
    if (changes.length === 0) return { kind: "nothing_visible" };
    payload.changes = changes;
  }
  if (envelope.kind === "work_item.transitioned") {
    // NO-19 (P2R1-17): a transition note leaves the instance only when it is public. A payload
    // that names no visibility (an older outbox row) fails closed: the note is dropped.
    if (payload.noteVisibility !== "public") delete payload.note;
  }
  if (
    envelope.kind === "work_item.commented" &&
    payload.visibility !== "public"
  ) {
    return { kind: "nothing_visible" };
  }

  const data: Record<string, unknown> = {};
  const workItemFamily = family === "work_item" || family === "sla";
  if (workItemFamily && typeof payload.key === "string") {
    data.workItem = {
      key: payload.key,
      title: context.workItem?.title ?? null,
      url,
      priority: context.workItem?.priority ?? null,
      stateName: context.workItem?.stateName ?? null,
      assigneeName: pickSafeWebhookDisplayName(context.workItem?.assigneeName),
    };
  }
  if (context.project) {
    data.project = { key: context.project.key, name: context.project.name };
  }

  const detail: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(payload)) {
    if (LIFTED.has(name)) continue;
    detail[name] = value;
  }
  if (envelope.kind === "work_item.transitioned") {
    if (typeof detail.fromStateId === "string") {
      detail.fromStateName =
        nonEmptyText(detail.fromStateName) ??
        nonEmptyText(context.transitionStates?.fromStateName) ??
        null;
    }
    if (typeof detail.toStateId === "string") {
      detail.toStateName =
        nonEmptyText(detail.toStateName) ??
        nonEmptyText(context.transitionStates?.toStateName) ??
        null;
    }
  }
  const detailKey =
    workItemFamily && family === "work_item"
      ? "details"
      : (DETAIL_KEYS[family] ?? "details");
  if (family === "project") {
    // A project event's own key and name describe the project itself.
    data.project = {
      ...(data.project as object | undefined),
      key: payload.key ?? null,
      ...detail,
    };
  } else {
    data[detailKey] = detail;
  }
  data.url = url ?? context.instance;

  const explicitActorName = pickSafeWebhookDisplayName(envelope.actor.name);
  const actorName =
    explicitActorName !== null && !isPlaceholderActorName(explicitActorName)
      ? explicitActorName
      : (pickSafeWebhookDisplayName(context.actorName) ??
        (envelope.actor.type === "api_key"
          ? "API key actor"
          : "TaskDesk actor"));
  const actor =
    envelope.actor.type === "system"
      ? null
      : { id: envelope.actor.id, name: actorName };

  return {
    kind: "deliver",
    body: {
      id: envelope.id,
      event: envelope.kind,
      occurredAt: envelope.occurredAt,
      instance: context.instance,
      actor,
      data,
    },
  };
}

/** The synthetic event a "Send test event" delivers; clearly marked, never a real entity. */
export function buildTestWebhookBody(input: {
  deliveryEventId: string;
  occurredAt: Date;
  instance: string;
  actor: { id: string | null; name: string };
  webhookName: string;
}): WebhookBody {
  return {
    id: input.deliveryEventId,
    event: "webhook.test",
    occurredAt: input.occurredAt.toISOString(),
    instance: input.instance,
    actor: input.actor,
    data: {
      test: true,
      webhook: { name: input.webhookName },
      url: input.instance,
    },
  };
}
