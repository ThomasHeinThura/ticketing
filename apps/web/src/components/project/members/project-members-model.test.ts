import { describe, expect, it } from "vitest";
import {
  assignableRoles,
  groupRosterRoles,
  isAuthorityReplacingWorkspaceRole,
  projectMemberErrorKey,
  roleDescriptionText,
  rosterRoleItems,
} from "./project-members-model";

describe("project members model", () => {
  it("turns roles into select items in the order the API sent them", () => {
    expect(
      rosterRoleItems([
        {
          roleKey: "project-viewer",
          roleName: "Project viewer",
          roleRank: 20,
          roleId: null,
        },
        {
          roleKey: "project-lead",
          roleName: "Project lead",
          roleRank: 50,
          roleId: "r1",
        },
      ]),
    ).toEqual([
      { value: "project-viewer", label: "Project viewer" },
      { value: "project-lead", label: "Project lead" },
    ]);
  });

  it("warns for the workspace roles a project grant replaces", () => {
    // See-all workspace roles stay additive in a project; every other workspace role,
    // including custom roles, is replaced by the project grant on that project.
    for (const role of ["lead", "member", "viewer", "customer", "custom"]) {
      expect(isAuthorityReplacingWorkspaceRole(role)).toBe(true);
    }
    for (const role of ["owner", "admin", "manager"]) {
      expect(isAuthorityReplacingWorkspaceRole(role)).toBe(false);
    }
  });

  const roles = [
    {
      roleKey: "project-viewer",
      roleName: "Viewer",
      roleRank: 20,
      roleId: null,
    },
    {
      roleKey: "project-member",
      roleName: "Member",
      roleRank: 40,
      roleId: null,
    },
    { roleKey: "project-lead", roleName: "Lead", roleRank: 60, roleId: null },
  ];

  it("offers only roles at or below the caller's rank, keeping a held role", () => {
    expect(assignableRoles(roles, 40).map((r) => r.roleKey)).toEqual([
      "project-viewer",
      "project-member",
    ]);
    expect(
      assignableRoles(roles, 20, "project-lead").map((r) => r.roleKey),
    ).toEqual(["project-viewer", "project-lead"]);
    expect(assignableRoles(roles, undefined)).toHaveLength(3);
  });

  it("puts built-in roles first as lead, member, viewer, then custom roles", () => {
    const role = (roleKey: string, roleRank: number, isSystem: boolean) => ({
      roleKey,
      roleName: roleKey,
      roleRank,
      roleId: null,
      isSystem,
    });
    const { builtIn, custom } = groupRosterRoles([
      role("uat-agent", 1, false),
      role("project-viewer", 20, true),
      role("project-member", 40, true),
      role("project-lead", 50, true),
    ]);
    expect(builtIn.map((r) => r.roleKey)).toEqual([
      "project-lead",
      "project-member",
      "project-viewer",
    ]);
    expect(custom.map((r) => r.roleKey)).toEqual(["uat-agent"]);
  });

  it("describes built-in roles by key and custom roles from the API", () => {
    const t = (key: string) => `t:${key}`;
    const base = { roleName: "x", roleRank: 1, roleId: null };
    expect(
      roleDescriptionText(
        {
          ...base,
          roleKey: "project-lead",
          isSystem: true,
          roleDescription: "English",
        },
        t,
      ),
    ).toBe("t:settings:projectMembers.roleDescriptionLead");
    expect(
      roleDescriptionText(
        {
          ...base,
          roleKey: "uat-agent",
          isSystem: false,
          roleDescription: "Custom text",
        },
        t,
      ),
    ).toBe("Custom text");
    expect(
      roleDescriptionText({ ...base, roleKey: "uat-agent" }, t),
    ).toBeNull();
  });

  it("maps server refusals to i18n keys without exposing server text", () => {
    const fb = "settings:projectMembers.removeError";
    expect(
      projectMemberErrorKey(
        new Error(
          "inherited_membership: inherited from project 0b1f-uuid; remove",
        ),
        fb,
      ),
    ).toBe("settings:projectMembers.errors.inheritedMembership");
    expect(projectMemberErrorKey(new Error("managed_membership: x"), fb)).toBe(
      "settings:projectMembers.errors.managedMembership",
    );
    expect(
      projectMemberErrorKey(new Error("pending_action_target_changed"), fb),
    ).toBe("settings:projectMembers.errors.targetChanged");
    expect(
      projectMemberErrorKey(
        Object.assign(new Error("cannot_grant_to_self: you cannot ..."), {
          status: 403,
        }),
        fb,
      ),
    ).toBe("settings:projectMembers.errors.cannotGrantToSelf");
    expect(
      projectMemberErrorKey(
        Object.assign(new Error("Forbidden text"), { status: 403 }),
        fb,
      ),
    ).toBe("settings:projectMembers.errors.forbidden");
    expect(
      projectMemberErrorKey(
        Object.assign(new Error("something"), { status: 409 }),
        fb,
      ),
    ).toBe("settings:projectMembers.errors.conflict");
    expect(projectMemberErrorKey(new Error("boom"), fb)).toBe(fb);
  });
});
