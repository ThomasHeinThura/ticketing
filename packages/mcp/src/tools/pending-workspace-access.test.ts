import { describe, expect, it, vi } from "vitest";
import { TaskDeskApiError } from "../taskdesk/client.js";
import { requestPendingWorkspaceAccess } from "./pending-workspace-access.js";

describe("requestPendingWorkspaceAccess", () => {
  it("reports the member-add request as pending without claiming completion", async () => {
    const client = {
      json: vi.fn().mockResolvedValue({
        pendingActionId: "pa-1",
        action: "mcp_destructive",
        approveUrl: "/dashboard/settings/account/pending-actions/pa-1",
        expiresAt: "2026-11-16T00:00:00.000Z",
        summary: {
          kind: "workspace_member_add",
          workspaceId: "ws-1",
          userId: "user-1",
          role: "member",
        },
      }),
    };

    const result = await requestPendingWorkspaceAccess(
      client,
      "/api/workspace/ws-1/members",
      "workspace_member_add",
      { method: "POST" },
    );

    expect(result).toMatchObject({
      status: "pending_human_approval",
      completed: false,
      pendingActionId: "pa-1",
      targetType: "workspace_member_add",
      humanApprovalUrl: "/dashboard/settings/account/pending-actions/pa-1",
    });
    expect(result.nextStep).toContain("The member is not added yet.");
  });

  it("keeps an invitation email in the requester-facing summary only", async () => {
    const client = {
      json: vi.fn().mockResolvedValue({
        pendingActionId: "pa-2",
        action: "mcp_destructive",
        summary: {
          kind: "workspace_invitation",
          email: "invitee@example.test",
          workspaceId: "ws-1",
          role: "member",
        },
      }),
    };

    const result = await requestPendingWorkspaceAccess(
      client,
      "/api/workspace/ws-1/invitations",
      "workspace_invitation",
      { method: "POST" },
    );

    expect(result.summary.email).toBe("invitee@example.test");
    expect(result.nextStep).not.toContain("invitee@example.test");
    expect(result.nextStep).toContain(
      "No invitation email is sent before approval.",
    );
  });

  it("does not expose server error details that may echo an invitation email", async () => {
    const client = {
      json: vi
        .fn()
        .mockRejectedValue(
          new TaskDeskApiError(
            "/api/workspace/ws-1/invitations: HTTP 409",
            "invitee@example.test is already pending",
            409,
          ),
        ),
    };

    const error = await requestPendingWorkspaceAccess(
      client,
      "/api/workspace/ws-1/invitations",
      "workspace_invitation",
      { method: "POST" },
    ).catch((cause: unknown) => cause);
    expect(error).toMatchObject({ status: 409, detail: null });
    expect(error).toBeInstanceOf(TaskDeskApiError);
    expect((error as Error).message).not.toContain("invitee@example.test");
  });

  it("refuses a success body that does not confirm a pending action", async () => {
    const client = {
      json: vi.fn().mockResolvedValue({
        id: "invitation-1",
        email: "invitee@example.test",
        delivered: true,
      }),
    };

    await expect(
      requestPendingWorkspaceAccess(
        client,
        "/api/workspace/ws-1/invitations",
        "workspace_invitation",
        { method: "POST" },
      ),
    ).rejects.toThrow(
      "TaskDesk did not confirm a pending workspace access request.",
    );
  });
});
