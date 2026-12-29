/**
 * Closed feature-flag registry. Keep the key set in sync with
 * `docs/technical/features.md` § Feature toggles; the contract test
 * compares the two so a flag cannot quietly exist in only one authority.
 */
export const FEATURE_FLAGS = [
  "feature.cycles",
  "feature.modules",
  "feature.estimates",
  "feature.intake",
  "feature.sla",
  "feature.approvals",
  "feature.time_tracking",
  "feature.cost_tracking",
  "feature.knowledge_base",
  "feature.service_catalogue",
  "feature.customer_portal",
  "feature.reports",
  "feature.automations",
  "feature.timeline",
  "feature.calendar",
  "feature.pages",
  "feature.mcp",
  "feature.scim",
  "feature.import",
  "feature.public_boards",
  "feature.dev_links",
  "feature.security_confirmation",
] as const;

export type FeatureFlag = (typeof FEATURE_FLAGS)[number];

export const RESERVED_FEATURE_FLAGS = new Set<FeatureFlag>([
  "feature.public_boards",
  "feature.dev_links",
]);

export const FEATURE_FLAG_DEFAULTS: Readonly<Record<FeatureFlag, boolean>> = {
  "feature.cycles": false,
  "feature.modules": false,
  "feature.estimates": false,
  "feature.intake": false,
  "feature.sla": false,
  "feature.approvals": false,
  "feature.time_tracking": false,
  "feature.cost_tracking": false,
  "feature.knowledge_base": false,
  "feature.service_catalogue": false,
  "feature.customer_portal": false,
  "feature.reports": false,
  "feature.automations": false,
  "feature.timeline": false,
  "feature.calendar": false,
  "feature.pages": false,
  "feature.mcp": false,
  "feature.scim": true,
  "feature.import": true,
  "feature.public_boards": false,
  "feature.dev_links": false,
  "feature.security_confirmation": true,
};

export const LOCKED_FEATURE_DEFAULTS: ReadonlySet<FeatureFlag> = new Set([
  "feature.import",
  "feature.security_confirmation",
]);

/**
 * Flags that exist only at instance level (features.md): their surface belongs to no workspace
 * or project (`/scim/v2/*`, MCP-flagged API keys, imports run by an instance administrator), so a workspace or project override could never
 * be honoured. Lower-level writes are refused and any stored lower row is ignored.
 */
export const INSTANCE_ONLY_FEATURES: ReadonlySet<FeatureFlag> = new Set([
  "feature.scim",
  "feature.mcp",
  "feature.import",
]);

/**
 * #897: a project override of these flags can only turn them off. SLA policy and calendar
 * management are workspace-gated, so a project-on override while the workspace resolves off
 * is ignored rather than running an SLA nobody can manage.
 */
export const WORKSPACE_GATED_FEATURES: ReadonlySet<FeatureFlag> = new Set([
  "feature.sla",
]);

/**
 * Flags that apply at instance and workspace levels only (never overridden per project).
 */
export const NO_PROJECT_OVERRIDE_FEATURES: ReadonlySet<FeatureFlag> = new Set([
  "feature.security_confirmation",
]);

export function isFeatureFlag(value: string): value is FeatureFlag {
  return (FEATURE_FLAGS as readonly string[]).includes(value);
}

export function resolveFeatureFlag(input: {
  feature: FeatureFlag;
  instance?: { enabled: boolean; locked: boolean } | null;
  workspace?: boolean | null;
  project?: boolean | null;
}): {
  enabled: boolean;
  source: "project" | "workspace" | "instance" | "default";
} {
  // Reserved flags have no code behind them, so a stored row never turns one on.
  if (RESERVED_FEATURE_FLAGS.has(input.feature))
    return { enabled: false, source: "default" };
  if (input.instance?.locked) {
    return { enabled: input.instance.enabled, source: "instance" };
  }
  if (!input.instance && LOCKED_FEATURE_DEFAULTS.has(input.feature)) {
    return { enabled: FEATURE_FLAG_DEFAULTS[input.feature], source: "default" };
  }
  if (INSTANCE_ONLY_FEATURES.has(input.feature)) {
    return input.instance
      ? { enabled: input.instance.enabled, source: "instance" }
      : { enabled: FEATURE_FLAG_DEFAULTS[input.feature], source: "default" };
  }
  if (
    input.project !== null &&
    input.project !== undefined &&
    !NO_PROJECT_OVERRIDE_FEATURES.has(input.feature)
  ) {
    if (
      input.project &&
      WORKSPACE_GATED_FEATURES.has(input.feature) &&
      !resolveFeatureFlag({ ...input, project: null }).enabled
    )
      return resolveFeatureFlag({ ...input, project: null });
    return { enabled: input.project, source: "project" };
  }
  if (
    input.feature === "feature.security_confirmation" &&
    input.workspace === false &&
    (input.instance?.enabled ?? FEATURE_FLAG_DEFAULTS[input.feature])
  ) {
    return input.instance
      ? { enabled: true, source: "instance" }
      : { enabled: true, source: "default" };
  }
  if (input.workspace !== null && input.workspace !== undefined) {
    return { enabled: input.workspace, source: "workspace" };
  }
  if (input.instance) {
    return { enabled: input.instance.enabled, source: "instance" };
  }
  return { enabled: FEATURE_FLAG_DEFAULTS[input.feature], source: "default" };
}
