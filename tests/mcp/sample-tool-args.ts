type SampleRecord = Record<string, unknown>;

export type SampleToolArgumentInput = {
  idempotencyKey: string;
  workspaceId: string;
  projectId: string;
  generic: SampleRecord;
  importRunId: string;
  importSourceRef: string;
  importRecords: readonly SampleRecord[];
  importLinks: readonly SampleRecord[];
};

const PROJECT_READ_SAMPLE_TOOLS = new Set([
  "get_project_overview",
  "get_project_health",
  "get_project_contract",
  "list_milestones",
  "list_project_prerequisites",
  "list_project_members",
  "list_project_member_candidates",
  "list_project_stakeholders",
  "list_project_document_links",
  "list_project_state_templates",
]);

export function isFileBackedImportSampleTool(name: string) {
  return name === "validate_import_bundle" || name.startsWith("import_bundle_");
}

export function sampleToolArguments(
  name: string,
  input: SampleToolArgumentInput,
): SampleRecord {
  const projectWrite = {
    projectId: input.projectId,
    idempotencyKey: input.idempotencyKey,
  };
  const milestone = {
    name: "Handover",
    date: "2026-12-20T00:00:00.000Z",
    customerVisible: false,
  };

  switch (name) {
    case "update_project_contract":
      return {
        ...projectWrite,
        changes: { contractedMinutes: 60 },
        expected: null,
      };
    case "create_project":
      return {
        workspaceId: input.workspaceId,
        idempotencyKey: input.idempotencyKey,
        name: "Delivery",
        icon: "Layout",
        slug: "DELV",
        kind: "project",
      };
    case "get_project_settings_inheritance":
      return { projectId: input.projectId };
    case "update_project_settings_inheritance":
      return {
        ...projectWrite,
        expectedProjectVersion: 1,
        expectedWorkspaceVersion: 1,
        slaPolicy: { mode: "inherit" },
      };
    case "update_project":
      return {
        ...projectWrite,
        changes: { name: "New project" },
        expected: { name: "Project" },
      };
    case "update_project_settings":
      return {
        ...projectWrite,
        changes: { supportLevel: "L2" },
        expected: { supportLevel: null },
      };
    case "get_my_permissions":
      return { workspaceId: input.workspaceId };
    case "update_project_health":
      return {
        ...projectWrite,
        changes: { health: "green" },
        expected: { health: null },
      };
    case "create_milestone":
      return { ...projectWrite, ...milestone };
    case "update_milestone":
      return {
        ...projectWrite,
        milestoneId: "milestone",
        changes: { reached: true },
        expected: { ...milestone, reachedAt: null },
      };
    case "create_project_prerequisite":
      return {
        ...projectWrite,
        title: "Approval",
        ownerSide: "customer",
        dueDate: null,
        isBlocking: true,
      };
    case "create_project_document_link":
      return {
        ...projectWrite,
        url: "https://docs.example.test/contract.pdf",
        title: "Signed contract",
        kind: "contract",
        description: null,
        customerVisible: false,
      };
    case "update_project_prerequisite":
      return {
        ...projectWrite,
        prerequisiteId: "prerequisite",
        changes: { completed: true },
        expected: {
          title: "Approval",
          ownerSide: "customer",
          dueDate: null,
          isBlocking: true,
          completedAt: null,
          updatedAt: "2026-12-18T00:00:00.000Z",
        },
      };
    case "update_project_document_link":
      return {
        ...projectWrite,
        documentLinkId: "document-link",
        changes: { title: "Amended contract", customerVisible: true },
      };
    case "delete_project_document_link":
      return { ...projectWrite, documentLinkId: "document-link" };
    case "delete_project_prerequisite":
      return { ...projectWrite, prerequisiteId: "prerequisite" };
    case "delete_milestone":
      return { ...projectWrite, milestoneId: "milestone" };
    case "add_project_stakeholder":
      return {
        ...projectWrite,
        personId: "person",
        role: "Sponsor",
        escalationOrder: 0,
        escalationWaitMinutes: 30,
      };
    case "update_project_stakeholder":
      return {
        ...projectWrite,
        stakeholderId: "stakeholder",
        changes: { escalationOrder: 1 },
      };
    case "stand_down_project_stakeholder":
      return { ...projectWrite, stakeholderId: "stakeholder" };
    case "archive_project":
    case "unarchive_project":
    case "restore_project":
      return projectWrite;
    case "reorder_projects":
      return {
        workspaceId: input.workspaceId,
        idempotencyKey: input.idempotencyKey,
        projects: [{ id: input.projectId, position: 0 }],
      };
    case "create_project_state":
      return { ...projectWrite, stateTemplateId: "state-template" };
    case "update_project_state":
      return {
        ...projectWrite,
        stateId: "state",
        changes: { position: 0, isDefault: true },
      };
    case "archive_project_state":
      return { ...projectWrite, stateId: "state" };
    case "preview_project_ownership":
      return { projectId: input.projectId, parentId: "parent-project" };
    case "update_project_ownership":
      return {
        ...projectWrite,
        changes: { parentId: "parent-project", ownerTeamId: null },
      };
    case "add_project_member":
      return { ...projectWrite, personId: "person", roleKey: "project-member" };
    case "update_project_member":
      return { ...projectWrite, personId: "person", roleKey: "project-lead" };
    case "remove_project_member":
      return { ...projectWrite, personId: "person" };
    case "update_project_summary":
      return {
        ...projectWrite,
        changes: { objective: "revised" },
        expected: { objective: null },
      };
    case "list_service_calendars":
    case "list_sla_policies":
    case "list_teams":
    case "list_workspace_labels":
    case "list_project_organisations":
      return { workspaceId: input.workspaceId };
    case "get_service_calendar":
      return { serviceCalendarId: "calendar" };
    case "create_service_calendar":
      return {
        idempotencyKey: input.idempotencyKey,
        workspaceId: input.workspaceId,
        name: "Business hours",
        timezone: "UTC",
        windows: { mon: [{ from: 540, to: 1020 }] },
        holidays: [],
      };
    case "update_service_calendar":
      return {
        idempotencyKey: input.idempotencyKey,
        serviceCalendarId: "calendar",
        changes: { name: "Extended hours" },
      };
    case "delete_service_calendar":
      return {
        idempotencyKey: input.idempotencyKey,
        serviceCalendarId: "calendar",
      };
    case "get_sla_policy":
      return { slaPolicyId: "sla-policy" };
    case "create_sla_policy":
      return {
        idempotencyKey: input.idempotencyKey,
        workspaceId: input.workspaceId,
        name: "Standard support",
        calendarId: "calendar",
        goals: [],
      };
    case "update_sla_policy":
      return {
        idempotencyKey: input.idempotencyKey,
        slaPolicyId: "sla-policy",
        changes: { atRiskThresholdPct: 80 },
      };
    case "publish_sla_policy":
      return {
        idempotencyKey: input.idempotencyKey,
        slaPolicyId: "sla-policy",
      };
    case "get_team":
      return { teamId: "team" };
    case "create_team":
      return {
        idempotencyKey: input.idempotencyKey,
        workspaceId: input.workspaceId,
        name: "Operations",
      };
    case "update_team":
      return {
        idempotencyKey: input.idempotencyKey,
        teamId: "team",
        changes: { name: "Operations duty" },
      };
    case "delete_team":
      return { idempotencyKey: input.idempotencyKey, teamId: "team" };
    case "add_team_member":
      return {
        idempotencyKey: input.idempotencyKey,
        teamId: "team",
        personId: "person",
      };
    case "remove_team_member":
      return {
        idempotencyKey: input.idempotencyKey,
        teamId: "team",
        personId: "person",
      };
    case "get_workspace_project_settings":
      return { workspaceId: input.workspaceId };
    case "update_workspace_project_settings":
      return {
        idempotencyKey: input.idempotencyKey,
        workspaceId: input.workspaceId,
        expectedVersion: 1,
        defaultSlaPolicyId: null,
      };
    case "add_workspace_member":
      return {
        idempotencyKey: input.idempotencyKey,
        workspaceId: input.workspaceId,
        userId: "user",
        role: "member",
      };
    case "invite_workspace_member":
      return {
        idempotencyKey: input.idempotencyKey,
        workspaceId: input.workspaceId,
        email: "person@example.test",
        role: "member",
      };
    case "create_customer_organisation":
      return {
        idempotencyKey: input.idempotencyKey,
        workspaceId: input.workspaceId,
        name: "Customer",
        key: "customer",
        defaultCustomerVisibility: "private",
      };
    case "update_customer_organisation":
      return {
        idempotencyKey: input.idempotencyKey,
        workspaceId: input.workspaceId,
        organisationId: "organisation",
        expectedProfileEtag: "etag",
        name: "Customer renamed",
      };
    case "bulk_create_work_items":
      return {
        action: "preview",
        idempotencyKey: input.idempotencyKey,
        workspaceId: input.workspaceId,
        projectId: input.projectId,
        sourceRef: input.importSourceRef,
        records: input.importRecords,
      };
    case "create_import_link":
      return {
        idempotencyKey: input.idempotencyKey,
        runId: input.importRunId,
        links: input.importLinks,
      };
    case "get_import_link":
      return { runId: input.importRunId };
    default:
      return PROJECT_READ_SAMPLE_TOOLS.has(name)
        ? { projectId: input.projectId }
        : input.generic;
  }
}
