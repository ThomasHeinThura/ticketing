import { loadLocale, supportedLocales } from "@i18n/resources";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  audits: undefined as unknown,
  save: vi.fn(),
  saveComment: vi.fn(),
  saveTeamNotification: vi.fn(),
  selector: null as {
    eventKind: string;
    channel: string;
    scope: string;
    scopeId: string | null;
    enabled?: boolean;
    digest?: "off" | "hourly" | "daily";
  } | null,
  invalidate: vi.fn(),
  mentionEnabled: true,
  apiFetch: vi.fn(),
}));
vi.mock("react-i18next", async () => {
  const { default: english } = await import("@i18n/en-US.json");
  const { createInstance } = await import("i18next");
  const i18n = createInstance();
  await i18n.init({
    lng: "en-US",
    fallbackLng: false,
    resources: {
      "en-US": { notificationProvider: english.notificationProvider },
    },
    defaultNS: "notificationProvider",
  });
  return {
    useTranslation: () => ({
      t: (key: string) => (key === "teamNotification.save" ? i18n.t(key) : key),
    }),
  };
});
vi.mock(
  "@/hooks/queries/notification-preferences/use-get-notification-preferences",
  () => ({
    default: () => ({
      isLoading: false,
      isError: false,
      data: {
        canonicalPreferences: [
          {
            eventKind: "work_item.mentioned",
            channel: "notify.email",
            scope: "global",
            scopeId: null,
            enabled: mocks.mentionEnabled,
            digest: "off",
            source: "global",
          },
          {
            eventKind: "work_item.commented",
            channel: "notify.email",
            scope: "global",
            scopeId: null,
            enabled: false,
            digest: "off",
            source: "default",
          },
          {
            eventKind: "automation.notification_sent",
            channel: "notify.email",
            scope: "global",
            scopeId: null,
            enabled: false,
            digest: "off",
            source: "default",
          },
        ],
      },
    }),
  }),
);
vi.mock("@taskdesk/libs", () => ({
  apiFetch: mocks.apiFetch,
}));
vi.mock(
  "@/fetchers/notification-preferences/canonical-mention-preference",
  () => ({
    getEmailLinkHandoff: vi.fn(),
    saveMentionEmailPreference: (value: boolean) => mocks.save(value),
    saveCommentEmailPreference: (value: boolean) => mocks.saveComment(value),
    saveTeamNotificationEmailPreference: (value: boolean) =>
      mocks.saveTeamNotification(value),
  }),
);
vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({ data: mocks.selector, isError: false }),
  useQueryClient: () => ({ invalidateQueries: mocks.invalidate }),
  useMutation: ({
    mutationFn,
    meta,
  }: {
    mutationFn: (value: unknown) => Promise<unknown>;
    meta: { audits: { targets: () => unknown } };
  }) => {
    mocks.audits = meta.audits.targets();
    const [isSuccess, setSuccess] = useState(false);
    return {
      isPending: false,
      isError: false,
      isSuccess,
      mutate: (
        value: boolean,
        callbacks: { onSuccess: () => Promise<void> },
      ) => {
        setSuccess(false);
        void mutationFn(value).then(async () => {
          await callbacks.onSuccess();
          setSuccess(true);
        });
      },
    };
  },
}));

import { CanonicalMentionPreference } from "./canonical-mention-preference";

afterEach(cleanup);
beforeEach(() => {
  mocks.save.mockReset().mockResolvedValue({});
  mocks.saveComment.mockReset().mockResolvedValue({});
  mocks.saveTeamNotification.mockReset().mockResolvedValue({});
  mocks.invalidate.mockReset().mockResolvedValue(undefined);
  mocks.apiFetch.mockReset().mockResolvedValue(
    new Response("{}", {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  );
  mocks.mentionEnabled = true;
  mocks.selector = null;
});

function givenHandoff(
  eventKind = "work_item.mentioned",
  overrides: Partial<NonNullable<typeof mocks.selector>> = {},
) {
  mocks.selector = {
    eventKind,
    channel: "notify.email",
    scope: "global",
    scopeId: null,
    ...overrides,
  };
}
function expectForcedColorsFocus(element: Element | null) {
  expect(element).toHaveClass(
    "outline-hidden",
    "-outline-offset-2",
    "ring-2",
    "ring-inset",
    "ring-ring",
  );
  expect(element).not.toHaveClass("outline-none");
}

describe("email preference landing", () => {
  it("focuses the exact selector but never saves merely by opening it", () => {
    givenHandoff();
    render(<CanonicalMentionPreference />);
    expect(
      screen.getByRole("switch", { name: "mention.enabled" }),
    ).toBeChecked();
    expect(screen.getByRole("button", { name: "mention.save" })).toBeDisabled();
    expect(mocks.save).not.toHaveBeenCalled();
    expectForcedColorsFocus(document.activeElement);
  });
  it("requires an explicit change and save", async () => {
    render(<CanonicalMentionPreference />);
    fireEvent.click(screen.getByRole("switch", { name: "mention.enabled" }));
    expect(mocks.save).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "mention.save" }));
    await waitFor(() =>
      expect(mocks.save).toHaveBeenCalledWith({
        enabled: false,
        digest: "off",
      }),
    );
    expect(mocks.audits).toEqual([
      { kind: "self", audience: "staff", section: "notifications" },
    ]);
  });
  it("announces a successful preference save once when the form stays mounted", async () => {
    render(<CanonicalMentionPreference />);
    fireEvent.click(screen.getByRole("switch", { name: "mention.enabled" }));
    fireEvent.click(screen.getByRole("button", { name: "mention.save" }));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "common:actions.saved" }),
      ).toBeVisible(),
    );
    const announcements = screen
      .getAllByRole("status")
      .filter((node) => node.textContent?.trim());
    expect(announcements).toHaveLength(1);
    expect(announcements[0]).toHaveTextContent("mention.saved");
  });
  it("announces a successful preference save once even when the refreshed form remounts", async () => {
    mocks.invalidate.mockImplementation(async () => {
      mocks.mentionEnabled = false;
    });
    render(<CanonicalMentionPreference />);
    fireEvent.click(screen.getByRole("switch", { name: "mention.enabled" }));
    fireEvent.click(screen.getByRole("button", { name: "mention.save" }));
    await waitFor(() =>
      expect(
        screen
          .getAllByRole("status")
          .filter((node) => node.textContent?.trim()),
      ).toHaveLength(1),
    );
    expect(
      screen
        .getAllByRole("status")
        .filter((node) => node.textContent?.trim())[0],
    ).toHaveTextContent("mention.saved");
  });
  it("saves hourly or daily cadence only for low-priority comments", async () => {
    render(<CanonicalMentionPreference />);
    fireEvent.click(screen.getByRole("switch", { name: "comment.enabled" }));
    fireEvent.click(screen.getByRole("combobox", { name: "comment.digest" }));
    const daily = await screen.findByRole("option", {
      name: "comment.digestCadence.daily",
    });
    fireEvent.pointerDown(daily);
    fireEvent.mouseDown(daily);
    fireEvent.pointerUp(daily);
    fireEvent.mouseUp(daily);
    fireEvent.click(daily);
    fireEvent.click(screen.getByRole("button", { name: "comment.save" }));
    await waitFor(() =>
      expect(mocks.saveComment).toHaveBeenCalledWith({
        enabled: true,
        digest: "daily",
      }),
    );
  });
  it("saves a team notification email preference with its own cadence", async () => {
    render(<CanonicalMentionPreference />);
    fireEvent.click(
      screen.getByRole("switch", { name: "teamNotification.enabled" }),
    );
    fireEvent.click(
      screen.getByRole("combobox", { name: "teamNotification.digest" }),
    );
    const hourly = await screen.findByRole("option", {
      name: "teamNotification.digestCadence.hourly",
    });
    fireEvent.pointerDown(hourly);
    fireEvent.mouseDown(hourly);
    fireEvent.pointerUp(hourly);
    fireEvent.mouseUp(hourly);
    fireEvent.click(hourly);
    fireEvent.click(
      screen.getByRole("button", {
        name: "Save team notification preferences",
      }),
    );
    await waitFor(() =>
      expect(mocks.saveTeamNotification).toHaveBeenCalledWith({
        enabled: true,
        digest: "hourly",
      }),
    );
  });
  it("renders and saves a verified global assignment handoff", async () => {
    givenHandoff("work_item.assigned", { enabled: true });
    render(<CanonicalMentionPreference />);
    expectForcedColorsFocus(document.activeElement);
    const switchControl = screen.getByRole("switch", {
      name: "settings:notificationsPage.eventTaskAssignments",
    });
    expect(switchControl).toBeChecked();
    fireEvent.click(switchControl);
    fireEvent.click(
      screen.getByRole("button", {
        name: "settings:notificationsPage.saveChanges",
      }),
    );
    await waitFor(() => expect(mocks.apiFetch).toHaveBeenCalledTimes(1));
    const [, init] = mocks.apiFetch.mock.calls[0] as unknown as [
      string,
      { body: string },
    ];
    expect(JSON.parse(init.body)).toEqual({
      canonicalPreference: {
        eventKind: "work_item.assigned",
        channel: "notify.email",
        scope: "global",
        scopeId: null,
        enabled: false,
        digest: "off",
        useHandoff: true,
      },
    });
  });

  it.each(["work_item.unassigned", "sla.breached"])(
    "renders and saves a verified %s handoff with the explicit flag",
    async (eventKind) => {
      givenHandoff(eventKind, { enabled: true, digest: "off" });
      render(<CanonicalMentionPreference />);
      expectForcedColorsFocus(document.activeElement);
      const switchControl = screen.getByRole("switch", {
        name: `emailEvent.${eventKind}.enabled`,
      });
      expect(switchControl).toBeChecked();
      fireEvent.click(switchControl);
      fireEvent.click(
        screen.getByRole("button", {
          name: "settings:notificationsPage.saveChanges",
        }),
      );
      await waitFor(() => expect(mocks.apiFetch).toHaveBeenCalledTimes(1));
      const [, init] = mocks.apiFetch.mock.calls[0] as unknown as [
        string,
        { body: string },
      ];
      expect(JSON.parse(init.body)).toEqual({
        canonicalPreference: {
          eventKind,
          channel: "notify.email",
          scope: "global",
          scopeId: null,
          enabled: false,
          digest: "off",
          useHandoff: true,
        },
      });
    },
  );

  it("keeps an ordinary global comments save free of useHandoff with an ambient assignment handoff", async () => {
    givenHandoff("work_item.assigned", { enabled: true });
    render(<CanonicalMentionPreference />);
    fireEvent.click(screen.getByRole("switch", { name: "comment.enabled" }));
    fireEvent.click(screen.getByRole("button", { name: "comment.save" }));
    await waitFor(() =>
      expect(mocks.saveComment).toHaveBeenCalledWith({
        enabled: true,
        digest: "off",
      }),
    );
    expect(mocks.apiFetch).not.toHaveBeenCalled();
  });

  it("saves a verified project-scoped mention against that exact selector", async () => {
    givenHandoff("work_item.mentioned", {
      scope: "project",
      scopeId: "private-project",
      enabled: false,
    });
    render(<CanonicalMentionPreference />);
    expect(screen.queryByText("mention.unsupported")).toBeNull();
    expectForcedColorsFocus(document.activeElement);
    const switchControl = screen.getByRole("switch", {
      name: "mention.enabled",
    });
    expect(switchControl).not.toBeChecked();
    fireEvent.click(switchControl);
    expect(mocks.apiFetch).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "mention.save" }));
    await waitFor(() => expect(mocks.apiFetch).toHaveBeenCalledTimes(1));
    const [url, init] = mocks.apiFetch.mock.calls[0] as unknown as [
      string,
      { method: string; body: string },
    ];
    expect(url).toContain("/notification-preferences");
    expect(init.method).toBe("PUT");
    expect(JSON.parse(init.body)).toEqual({
      canonicalPreference: {
        eventKind: "work_item.mentioned",
        channel: "notify.email",
        scope: "project",
        scopeId: "private-project",
        enabled: true,
        digest: "off",
        useHandoff: true,
      },
    });
    expect(mocks.save).not.toHaveBeenCalled();
  });
});

describe("team notification save label", () => {
  it.each(supportedLocales)("exists in the %s resource", async (locale) => {
    const resource = (await loadLocale(locale)) as {
      notificationProvider?: { teamNotification?: { save?: unknown } };
    };
    const label = resource.notificationProvider?.teamNotification?.save;
    expect(typeof label).toBe("string");
    expect(label).not.toBe("");
    expect(label).not.toBe("teamNotification.save");
  });
});
