import { beforeEach, describe, expect, it, vi } from "vitest";
import { sendNativeWorkspaceInvitationEmail } from "../../../apps/api/src/utils/send-workspace-invitation-email";

const mocks = vi.hoisted(() => ({
  send: vi.fn(),
  findUserLocaleByEmail: vi.fn(),
}));

vi.mock("../../../apps/api/node_modules/@taskdesk/email", () => ({
  sendWorkspaceInvitationEmail: mocks.send,
}));
vi.mock("../../../apps/api/src/utils/access-lookups.repository", () => ({
  findUserLocaleByEmail: mocks.findUserLocaleByEmail,
}));

const email = "invitee@example.test";

describe("sendNativeWorkspaceInvitationEmail", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mocks.send.mockReset();
    mocks.findUserLocaleByEmail.mockReset().mockResolvedValue(null);
  });

  it("does not log the recipient when SMTP is not configured", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    mocks.send.mockResolvedValue({
      success: false,
      reason: "SMTP_NOT_CONFIGURED",
    });

    await expect(
      sendNativeWorkspaceInvitationEmail({
        invitationId: "inv-1",
        email,
        workspaceName: "Support",
        inviterName: "Ari",
        inviterEmail: "ari@example.test",
      }),
    ).resolves.toBe(false);

    expect(warn).toHaveBeenCalledWith(
      "Invitation created but email not sent due to SMTP not being configured",
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain(email);
  });

  it("propagates a locale lookup failure to the caller", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    mocks.findUserLocaleByEmail.mockRejectedValue(new Error(email));

    await expect(
      sendNativeWorkspaceInvitationEmail({
        invitationId: "inv-lookup",
        email,
        workspaceName: "Support",
        inviterName: "Ari",
        inviterEmail: "ari@example.test",
      }),
    ).rejects.toThrow(email);

    expect(mocks.send).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls)).not.toContain(email);
  });

  it("does not log the recipient when the email provider throws", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    mocks.send.mockRejectedValue(new Error(email));

    await expect(
      sendNativeWorkspaceInvitationEmail({
        invitationId: "inv-2",
        email,
        workspaceName: "Support",
        inviterName: "Ari",
        inviterEmail: "ari@example.test",
      }),
    ).resolves.toBe(false);

    expect(warn).toHaveBeenCalledWith(
      "Invitation created but email provider rejected delivery",
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain(email);
  });
});
