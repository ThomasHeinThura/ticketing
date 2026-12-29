import { z } from "../openapi";

export const capabilitiesResponseSchema = z
  .object({
    manageProjects: z.boolean(),
    createProjects: z.boolean(),
    updateProjects: z.boolean(),
    deleteProjects: z.boolean(),
    updateTasks: z.boolean(),
    createTasks: z.boolean(),
    createAttachments: z.boolean().optional().openapi({
      description:
        "Strict attachment:create in the requested scope; absent means denied.",
    }),
    deleteTasks: z.boolean(),
    assignTasks: z.boolean(),
    manageLabels: z.boolean().optional().openapi({
      description:
        "Strict label:manage for project catalogue mutations; absent means denied.",
    }),
    createLabels: z.boolean(),
    updateLabels: z.boolean(),
    deleteLabels: z.boolean(),
    manageWorkspace: z.boolean(),
    deleteWorkspace: z.boolean(),
    inviteUsers: z.boolean(),
    manageTeam: z.boolean(),
    removeMembers: z.boolean(),
    manageServiceCalendars: z.boolean(),
    manageSlaPolicies: z.boolean().optional(),
    createSavedViews: z.boolean().optional().openapi({
      description:
        "Strict saved_view:create (also held through saved_view:share): may save a view or a custom report. Absent means denied.",
    }),
    shareSavedViews: z.boolean(),
    triageIntake: z
      .boolean()
      .optional()
      .openapi({ description: "Strict intake:triage; absent means denied." }),
    manageWorkspaceSettings: z.boolean(),
    manageRequestTypes: z.boolean().optional().openapi({
      description: "Strict request_type:manage; absent means denied.",
    }),
    transitionTasks: z.boolean(),
    rankTasks: z.boolean(),
    exportTasks: z.boolean().optional(),
    setPriorityTasks: z.boolean().optional(),
    manageProjectSettings: z.boolean(),
    archiveProjects: z.boolean().optional().openapi({
      description:
        "Archive, unarchive and restore require project reach, project:archive and workspace-level project:update; API keys also require the project:update scope. Absent means denied.",
    }),
    manageRoles: z.boolean().optional().openapi({
      description:
        "Strict workspace:manage_roles; gates the Roles settings entry. Absent means denied.",
    }),
    manageWebhooks: z.boolean().optional().openapi({
      description:
        "Strict webhook:manage; gates the Webhooks settings entry. Absent means denied.",
    }),
    manageOrganisations: z.boolean().optional().openapi({
      description:
        "Strict organisation:manage; gates the Customer organisations settings entry. Absent means denied.",
    }),
    manageApiKeys: z.boolean().optional().openapi({
      description:
        "Strict api_key:manage; gates the Workspace Service API Keys card. Absent means denied.",
    }),
    manageCustomFields: z.boolean().optional().openapi({
      description:
        "Strict custom_field:manage; gates the Custom fields settings entry. Absent means denied.",
    }),
    manageRates: z.boolean().optional().openapi({
      description:
        "Strict time_entry:manage_rates; gates the Rates settings entry. Absent means denied.",
    }),
    manageWorkflows: z.boolean().optional().openapi({
      description:
        "Strict workflow:manage; gates the Workflows settings entry. Absent means denied.",
    }),
    readBudgets: z.boolean().optional().openapi({
      description:
        "Strict budget:read; gates the project Budget settings entry. With ?projectId it is resolved for that project (grants and ancestors). Absent means denied.",
    }),
    logTime: z.boolean().optional().openapi({
      description:
        "Strict time_entry:create; gates the Timesheet entry and the work item Time section. Absent means denied.",
    }),
    bindProjectOrganisation: z.boolean().openapi({
      description:
        "Strict project:create (owner/admin/manager): may list customer organisations and bind a new project to one.",
    }),
    createPublicComments: z.boolean().optional(),
    createInternalComments: z.boolean().optional(),
  })
  .openapi("Capabilities");
