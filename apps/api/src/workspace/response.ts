import { responseTimestamp, z } from "../openapi";

export const workspaceMemberSchema = z
  .object({
    id: z.string(),
    workspaceMemberId: z.string(),
    personId: z.string().nullable().optional().openapi({
      description:
        "Active staff person identifier, distinct from the login user id.",
    }),
    name: z.string(),
    email: z.string(),
    image: z.string().nullable(),
    role: z.string().openapi({
      description:
        "The member's workspace role: a built-in role (owner, admin, member, guest) or a custom role name.",
    }),
    joinedAt: responseTimestamp.openapi({
      description: "When the member joined this workspace.",
    }),
  })
  .openapi("WorkspaceMember");

export const workspaceMemberListSchema = z.array(workspaceMemberSchema);
export type WorkspaceMember = z.infer<typeof workspaceMemberSchema>;

export const workspaceSummarySchema = z
  .object({
    id: z.string(),
    name: z.string(),
    slug: z.string(),
    logo: z.string().nullable(),
    description: z.string().nullable(),
    createdAt: responseTimestamp,
    role: z.string().openapi({
      description: "The calling user's own role in this workspace.",
    }),
  })
  .openapi("WorkspaceSummary");

export const workspaceSummaryListSchema = z.array(workspaceSummarySchema);

const workspaceInvitationFields = {
  id: z.string(),
  email: z.string(),
  role: z.string().nullable(),
  status: z.string(),
  expiresAt: responseTimestamp,
  createdAt: responseTimestamp,
  inviterId: z.string(),
};

export const workspaceInvitationSchema = z
  .object(workspaceInvitationFields)
  .openapi("WorkspaceInvitation");

export const workspaceInvitationListSchema = z.array(workspaceInvitationSchema);

export const invitedWorkspaceMemberSchema = z
  .object({
    ...workspaceInvitationFields,
    delivered: z.boolean().openapi({
      description:
        "Whether the invitation email was handed to the configured mail provider.",
    }),
  })
  .openapi("InvitedWorkspaceMember");

export const remoteInvitedWorkspaceMemberSchema = z
  .object({
    email: z.string(),
    role: z.string().nullable(),
    status: z.string(),
    expiresAt: responseTimestamp,
    createdAt: responseTimestamp,
    inviterId: z.string(),
    delivered: z.boolean().openapi({
      description:
        "Whether the invitation email was handed to the configured mail provider.",
    }),
  })
  .openapi("RemoteInvitedWorkspaceMember");

export const workspaceInvitationCopiedLinkSchema = z
  .object({
    link: z.string(),
    expiresAt: responseTimestamp,
  })
  .openapi("WorkspaceInvitationCopiedLink");

export const workspaceDetailSchema = z
  .object({
    workspace: z.object({
      id: z.string(),
      name: z.string(),
      slug: z.string(),
      logo: z.string().nullable(),
      description: z.string().nullable(),
      createdAt: responseTimestamp,
    }),
    members: workspaceMemberListSchema,
    pendingInvitations: workspaceInvitationListSchema.openapi({
      description:
        "This workspace's invitations that are still pending -- expired or not (issue #160).",
    }),
  })
  .openapi("WorkspaceDetail");

// S4 — the shape returned by the native write routes. Deliberately the
// workspace's own columns and nothing derived: `workspaceSummarySchema`
// carries the CALLER's role, which is a read concern belonging to #65's
// list route, and repeating it here would make two places responsible for
// the same field.
export const workspaceSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    slug: z.string(),
    logo: z.string().nullable(),
    description: z.string().nullable(),
    createdAt: responseTimestamp,
  })
  .openapi("Workspace");

export const deletedWorkspaceSchema = z
  .object({ id: z.string() })
  .openapi("DeletedWorkspace");

// S8a -- native set-active route (issue #6, retrofit plan §3, S8a row).

export const activatedWorkspaceSchema = z
  .object({ workspaceId: z.string() })
  .openapi("ActivatedWorkspace");

// S5 -- native membership write routes (issue #6, retrofit plan §3, S5 row).

export const removedWorkspaceMemberSchema = z
  .object({ userId: z.string() })
  .openapi("RemovedWorkspaceMember");

export const leftWorkspaceSchema = z
  .object({ workspaceId: z.string() })
  .openapi("LeftWorkspace");

export const workspaceMemberRoleSchema = z
  .object({ userId: z.string(), role: z.string() })
  .openapi("WorkspaceMemberRole");

export const transferredWorkspaceOwnershipSchema = z
  .object({
    workspaceId: z.string(),
    previousOwnerUserId: z.string(),
    previousOwnerNewRole: z.string(),
    newOwnerUserId: z.string(),
  })
  .openapi("TransferredWorkspaceOwnership");

// S7 -- native role list/write routes (issue #6, retrofit plan §3, S7 row).

export const workspaceRoleSchema = z
  .object({
    id: z.string(),
    workspaceId: z.string(),
    role: z.string().openapi({
      description:
        "The role's stable key (what `workspace_member.role` holds). Never 'owner' for an editable role.",
    }),
    name: z.string().openapi({ description: "The display name." }),
    description: z.string().nullable(),
    rank: z.number().int().openapi({
      description:
        "Higher wins. You cannot edit or mint a role at or above your own rank (RL-4, RL-14).",
    }),
    capabilities: z.array(z.string()).openapi({
      description:
        "The stored canonical capability set, full implication closure (RL-5). The source of truth.",
    }),
    permission: z.record(z.string(), z.array(z.string())).openapi({
      description:
        "Deprecated statement view derived from `capabilities`, kept for pre-canonical clients.",
    }),
    isSystem: z.boolean(),
    isEditable: z.boolean(),
    holderCount: z.number().int().openapi({
      description:
        "Holders of a workspace role, or distinct people holding a project role in this workspace's projects.",
    }),
    projectCount: z.number().int().optional().openapi({
      description: "Project roles only: distinct projects that use the role.",
    }),
    scope: z.enum(["workspace", "project"]),
    version: z.string().openapi({
      description:
        "Optimistic-concurrency token; echo it as `expectedVersion` on PATCH.",
    }),
    createdAt: responseTimestamp,
    updatedAt: responseTimestamp,
  })
  .openapi("WorkspaceRole");

/** The coded JSON body of a structured role refusal (the plain-text refusals stay text/plain). */
export const roleRefusalSchema = z
  .object({
    error: z.string().openapi({
      description:
        "Stable code, e.g. role_in_use, role_has_revoked_grants, role_not_deletable, role_not_editable, role_changed, project_role_details_only, rank_guard.",
    }),
    message: z.string(),
    holderCount: z.number().int().optional(),
    projectCount: z.number().int().optional(),
    projects: z
      .array(z.object({ id: z.string(), name: z.string() }))
      .optional()
      .openapi({ description: "Up to 20 projects that still use the role." }),
    revokedGrantCount: z.number().int().optional(),
    references: z.record(z.string(), z.number().int()).optional(),
    current: workspaceRoleSchema.optional().openapi({
      description: "role_changed: the role as it is now.",
    }),
  })
  .openapi("RoleRefusal");

export const workspaceRoleHolderSchema = z
  .object({
    userId: z.string(),
    personId: z.string().nullable(),
    name: z.string(),
    email: z.string(),
    image: z.string().nullable(),
    active: z.boolean(),
    suspended: z.boolean(),
    joinedAt: responseTimestamp,
  })
  .openapi("WorkspaceRoleHolder");

export const workspaceRoleHoldersSchema = z
  .object({
    role: workspaceRoleSchema,
    holders: z.array(workspaceRoleHolderSchema),
  })
  .openapi("WorkspaceRoleHolders");

export const workspaceRoleReassignResultSchema = z
  .object({
    fromRoleId: z.string(),
    toRoleId: z.string(),
    moved: z.number().int(),
  })
  .openapi("WorkspaceRoleReassignResult");

export const workspaceRoleHistorySchema = z
  .array(
    z.object({
      id: z.string(),
      action: z.string(),
      actorName: z.string().nullable(),
      actorType: z.string(),
      added: z.array(z.string()),
      removed: z.array(z.string()),
      rank: z
        .object({
          before: z.number().nullable(),
          after: z.number().nullable(),
        })
        .nullable(),
      name: z
        .object({ before: z.string().nullable(), after: z.string().nullable() })
        .nullable(),
      description: z
        .object({ before: z.string().nullable(), after: z.string().nullable() })
        .nullable(),
      createdAt: responseTimestamp,
    }),
  )
  .openapi("WorkspaceRoleHistory");

const previewEntrySchema = z.object({
  key: z.string(),
  label: z.string(),
  requires: z.string(),
  allowed: z.boolean(),
});

export const workspaceRolePreviewSchema = z
  .object({
    navigation: z.array(previewEntrySchema),
    workItemActions: z.array(previewEntrySchema),
    capabilityCount: z.number().int(),
  })
  .openapi("WorkspaceRolePreview");

export const workspaceRoleListSchema = z.array(workspaceRoleSchema);

export const deletedWorkspaceRoleSchema = z
  .object({ id: z.string(), role: z.string() })
  .openapi("DeletedWorkspaceRole");
