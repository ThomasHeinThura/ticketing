import { routes } from "@/lib/routes";

export type SettingsScope = "account" | "workspace" | "project" | "instance";
export type SettingsRegistryEntry = {
  id: string;
  scope: SettingsScope;
  group: string;
  titleKey: string;
  keywordsKey?: string;
  path: string;
  requires: string;
};

export function isSettingsDestinationVisible(
  entry: SettingsRegistryEntry,
  requirements: Record<string, boolean | undefined>,
): boolean {
  return requirements[entry.requires] === true;
}

const workspaceGroups: Record<string, string> = {
  general: "general",
  features: "general",
  terminology: "general",
  labels: "general",
  states: "general",
  "custom-fields": "general",
  members: "people",
  teams: "people",
  roles: "people",
  "customer-invitations": "people",
  "customer-organisations": "people",
  "request-types": "serviceDesk",
  "sla-policies": "serviceDesk",
  calendars: "serviceDesk",
  "canned-responses": "serviceDesk",
  "work-item-templates": "serviceDesk",
  workflows: "workflowAutomation",
  automations: "workflowAutomation",
  webhooks: "workflowAutomation",
  "time-activities": "timeCost",
  rates: "timeCost",
};

const instanceGroups: Record<string, string> = {
  health: "health",
  observability: "health",
  jobs: "health",
  deliveries: "health",
  general: "instance",
  storage: "instance",
  plugins: "instance",
  "notification-provider": "instance",
  users: "identity",
  "identity-connections": "identity",
  organisations: "identity",
  webhooks: "integrations",
  "mcp-usage": "integrations",
  imports: "integrations",
  features: "integrations",
  "api-keys": "integrations",
  audit: "integrations",
};

const workspaceTitleKeys: Record<string, string> = {
  general: "settings:workspaceGeneral.title",
  features: "settings:workspaceFeatures.title",
  terminology: "settings:terminology.title",
  labels: "settings:workspaceLabels.title",
  states: "settings:workspaceStateTemplates.navTitle",
  "custom-fields": "customFields:list.title",
  members: "navigation:sidebar.members",
  teams: "teams:list.title",
  roles: "settings:workspaceRoles.title",
  "customer-invitations": "customerInvitations:title",
  "customer-organisations": "customerOrganisations:title",
  "request-types": "requestTypes:title",
  "sla-policies": "slaPolicies:list.title",
  calendars: "serviceCalendars:list.title",
  "canned-responses": "settings:cannedResponses.title",
  "work-item-templates": "settings:workItemTemplates.title",
  workflows: "settings:workflows.title",
  automations: "automations:workspace.title",
  webhooks: "webhooks:list.title",
  "time-activities": "timeTracking:activities.title",
  rates: "timeTracking:rates.title",
};
const instanceTitleKeys: Record<string, string> = {
  health: "godModeHealth:title",
  observability: "navigation:sidebar.observability",
  jobs: "godModeJobs:title",
  deliveries: "godModeDeliveries:title",
  general: "godModeSettings:title",
  storage: "godModeStorage:title",
  plugins: "godModePlugins:title",
  "notification-provider": "notificationProvider:title",
  users: "navigation:workspaceSwitcher.instanceUsers",
  "identity-connections": "identityConnections:list.title",
  organisations: "godModeOrganisations:title",
  webhooks: "godModeWebhooks:title",
  "mcp-usage": "godModeMcpUsage:title",
  imports: "godModeImports:title",
  features: "featureFlags:page.godModeTitle",
  "api-keys": "settings:instanceApiKeys.title",
  audit: "common:navigation.auditLog",
};
const accountTitleKeys: Record<string, string> = {
  information: "settings:information",
  notifications: "settings:notifications",
  preferences: "settings:preferences",
  security: "settings:security",
  "pending-actions": "navigation:sidebar.pendingActions",
  developer: "settings:apiKeys",
};
const projectTitleKeys: Record<string, string> = {
  general: "settings:projectGeneral.title",
  members: "settings:projectMembers.title",
  labels: "settings:workspaceLabels.title",
  workflow: "settings:projectWorkflow.title",
  features: "settings:projectFeatures.title",
  automations: "automations:project.navTitle",
  estimates: "agile:estimates.navTitle",
  budget: "timeTracking:budget.navTitle",
};
const projectPaths: Record<string, string> = {
  general: routes.projectSettingsGeneral.path,
  members: routes.projectSettingsMembers.path,
  labels: routes.projectSettingsLabels.path,
  workflow: routes.projectSettingsWorkflow.path,
  features: routes.projectSettingsFeatures.path,
  automations: routes.projectSettingsAutomations.path,
  estimates: routes.projectSettingsEstimates.path,
  budget: routes.projectSettingsBudget.path,
};
const accountPaths: Record<string, string> = {
  information: routes.accountInformation.path,
  notifications: routes.accountNotifications.path,
  preferences: routes.accountPreferences.path,
  security: routes.accountSecurity.path,
  "pending-actions": routes.pendingActions.path,
  developer: routes.accountDeveloper.path,
};

/** Searchable destinations shared by the lazy command palette and settings navigation. */
export const settingsRegistry: readonly SettingsRegistryEntry[] = [
  ...[
    ["general", "General", routes.workspaceGeneral.path, "workspace.read"],
    [
      "features",
      "Features",
      routes.workspaceFeatures.path,
      "workspace.settings",
    ],
    [
      "terminology",
      "Terminology",
      routes.workspaceTerminology.path,
      "workspace.settings",
    ],
    ["labels", "Labels", routes.workspaceLabels.path, "workspace.read"],
    ["states", "States", routes.workspaceStates.path, "workspace.settings"],
    [
      "custom-fields",
      "Custom fields",
      routes.workspaceCustomFields.path,
      "workspace.read",
    ],
    ["members", "Members", routes.workspaceMembers.path, "workspace.read"],
    ["teams", "Teams", routes.workspaceTeams.path, "workspace.read"],
    ["roles", "Roles", routes.workspaceRoles.path, "workspace.read"],
    [
      "customer-invitations",
      "Customer invitations",
      routes.customerInvitations.path,
      "workspace.invite",
    ],
    [
      "customer-organisations",
      "Customer organisations",
      routes.customerOrganisations.path,
      "workspace.organisations",
    ],
    [
      "request-types",
      "Request types",
      routes.requestTypes.path,
      "request-types.manage",
    ],
    ["sla-policies", "SLA policies", routes.slaPolicies.path, "feature.sla"],
    [
      "calendars",
      "Calendars",
      routes.serviceCalendars.path,
      "workspace.calendars",
    ],
    [
      "canned-responses",
      "Canned responses",
      routes.workspaceCannedResponses.path,
      "workspace.settings",
    ],
    [
      "work-item-templates",
      "Work-item templates",
      routes.workspaceWorkItemTemplates.path,
      "workspace.settings",
    ],
    [
      "workflows",
      "Workflows",
      routes.workflowSettings.path,
      "workspace.workflows",
    ],
    [
      "automations",
      "Automations",
      routes.automations.path,
      "workspace.settings",
    ],
    ["webhooks", "Webhooks", routes.webhooks.path, "workspace.webhooks"],
    [
      "time-activities",
      "Time activities",
      routes.workspaceTimeActivities.path,
      "time.log",
    ],
    ["rates", "Rates", routes.workspaceRates.path, "time.rates"],
  ].map(([id, , path, requires]) => ({
    id: `workspace-${id}`,
    scope: "workspace" as const,
    group: workspaceGroups[id],
    titleKey: workspaceTitleKeys[id],
    path,
    requires,
  })),
  ...[
    ["health", "Health", routes.godModeHealth.path],
    ["observability", "Observability", routes.godModeObservability.path],
    ["jobs", "Jobs", routes.godModeJobs.path],
    ["deliveries", "Deliveries", routes.godModeDeliveries.path],
    ["general", "General", routes.godModeGeneral.path],
    ["storage", "Storage", routes.godModeStorage.path],
    ["plugins", "Plugins", routes.godModePlugins.path],
    [
      "notification-provider",
      "Notification provider",
      routes.notificationProvider.path,
    ],
    ["users", "Users", routes.godModeUsers.path],
    [
      "identity-connections",
      "Identity connections",
      routes.identityConnections.path,
    ],
    ["organisations", "Organisations", routes.godModeOrganisations.path],
    ["webhooks", "Webhooks", routes.godModeWebhooks.path],
    ["mcp-usage", "MCP usage", routes.godModeMcpUsage.path],
    ["imports", "Imports", routes.godModeImports.path],
    ["features", "Features", routes.godModeFeatures.path],
    ["api-keys", "API keys", routes.godModeApiKeys.path],
    ["audit", "Audit log", routes.godModeAudit.path],
  ].map(([id, _title, path]) => ({
    id: `instance-${id}`,
    scope: "instance" as const,
    group: instanceGroups[id],
    titleKey: instanceTitleKeys[id],
    path,
    requires: "instance.admin",
  })),
  ...[
    ["information", "Information"],
    ["notifications", "Notifications"],
    ["preferences", "Preferences"],
    ["security", "Security"],
    ["pending-actions", "Pending actions"],
    ["developer", "API keys"],
  ].map(([id, _title]) => ({
    id: `account-${id}`,
    scope: "account" as const,
    group: "account",
    titleKey: accountTitleKeys[id],
    path: accountPaths[id],
    requires: "account.self",
  })),
  ...[
    "general",
    "members",
    "labels",
    "workflow",
    "features",
    "automations",
    "estimates",
    "budget",
  ].map((id) => ({
    id: `project-${id}`,
    scope: "project" as const,
    group: "project",
    titleKey: projectTitleKeys[id],
    path: projectPaths[id],
    requires:
      id === "budget"
        ? "project.budget"
        : id === "estimates"
          ? "project.estimates"
          : ["general", "members", "labels", "workflow"].includes(id)
            ? "project.read"
            : "project.settings",
  })),
];
