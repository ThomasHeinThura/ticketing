import { beforeEach, describe, expect, it, vi } from "vitest";

const fetch = vi.hoisted(() => vi.fn());
vi.mock("@taskdesk/libs", () => ({ apiFetch: fetch }));

import {
  getEmailLinkHandoff,
  saveCommentEmailPreference,
  saveMentionEmailPreference,
  saveReportExportEmailPreference,
  saveTeamNotificationEmailPreference,
} from "./canonical-mention-preference";

beforeEach(() => fetch.mockReset());
describe("exact email preference", () => {
  it("treats absent/mismatched handoffs as no selector without changing preferences", async () => {
    fetch.mockResolvedValue(
      Response.json({ message: "Not found" }, { status: 404 }),
    );
    await expect(getEmailLinkHandoff()).resolves.toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][1]).toMatchObject({
      cache: "no-store",
      referrerPolicy: "no-referrer",
    });
  });
  it("rejects malformed selectors", async () => {
    fetch.mockResolvedValue(
      Response.json({ eventKind: "work_item.mentioned" }),
    );
    await expect(getEmailLinkHandoff()).rejects.toThrow(
      "Invalid preference selector",
    );
  });
  it("writes only the explicit global mention preference", async () => {
    fetch.mockResolvedValue(Response.json({}));
    await saveMentionEmailPreference({ enabled: false, digest: "hourly" });
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({
      canonicalPreference: {
        eventKind: "work_item.mentioned",
        channel: "notify.email",
        scope: "global",
        scopeId: null,
        enabled: false,
        digest: "off",
      },
    });
  });
  it("persists the selected cadence for low-priority comments", async () => {
    fetch.mockResolvedValue(Response.json({}));
    await saveCommentEmailPreference({ enabled: true, digest: "daily" });
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({
      canonicalPreference: {
        eventKind: "work_item.commented",
        channel: "notify.email",
        scope: "global",
        scopeId: null,
        enabled: true,
        digest: "daily",
      },
    });
  });
  it("preserves denial instead of reporting a save", async () => {
    fetch.mockResolvedValue(Response.json({}, { status: 403 }));
    await expect(
      saveMentionEmailPreference({ enabled: false, digest: "off" }),
    ).rejects.toMatchObject({
      status: 403,
    });
  });
  it("writes the explicit global team notification preference", async () => {
    fetch.mockResolvedValue(Response.json({}));
    await saveTeamNotificationEmailPreference({
      enabled: true,
      digest: "daily",
    });
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({
      canonicalPreference: {
        eventKind: "automation.notification_sent",
        channel: "notify.email",
        scope: "global",
        scopeId: null,
        enabled: true,
        digest: "daily",
      },
    });
  });
  it("omits useHandoff for ordinary report export saves and forwards it for handoff saves", async () => {
    fetch
      .mockResolvedValueOnce(Response.json({}))
      .mockResolvedValueOnce(Response.json({}));
    await saveReportExportEmailPreference({ enabled: false });
    await saveReportExportEmailPreference({ enabled: false, useHandoff: true });
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({
      canonicalPreference: {
        eventKind: "report.export_ready",
        channel: "notify.email",
        scope: "global",
        scopeId: null,
        enabled: false,
        digest: "off",
      },
    });
    expect(
      Object.hasOwn(
        JSON.parse(fetch.mock.calls[0][1].body).canonicalPreference,
        "useHandoff",
      ),
    ).toBe(false);
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({
      canonicalPreference: {
        eventKind: "report.export_ready",
        channel: "notify.email",
        scope: "global",
        scopeId: null,
        enabled: false,
        digest: "off",
        useHandoff: true,
      },
    });
  });
});
