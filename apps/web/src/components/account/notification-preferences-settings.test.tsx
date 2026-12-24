import {
  MutationCache,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NotificationPreferencesSettings } from "./notification-preferences-settings";

const mocks = vi.hoisted(() => ({ audited: vi.fn() }));
const updatePreferences = vi.fn();
const preferenceToast = vi.fn();
const preferences = {
  emailAddress: "mina@example.com",
  emailEnabled: false,
  ntfyEnabled: false,
  ntfyConfigured: false,
  ntfyServerUrl: null,
  ntfyTopic: null,
  ntfyTokenConfigured: false,
  maskedNtfyToken: null,
  gotifyEnabled: false,
  gotifyConfigured: false,
  gotifyServerUrl: null,
  gotifyTokenConfigured: false,
  maskedGotifyToken: null,
  webhookEnabled: false,
  webhookConfigured: false,
  webhookUrl: null,
  webhookSecretConfigured: false,
  maskedWebhookSecret: null,
  taskAssignmentEnabled: true,
  taskCommentEnabled: true,
  taskStatusChangeEnabled: true,
  dueDateReminderEnabled: true,
  dueDateReminderLeadTimeMinutes: 1440,
  workspaces: [],
  createdAt: null,
  updatedAt: null,
  canonicalPreferences: [
    {
      eventKind: "report.export_ready",
      channel: "notify.email",
      scope: "global",
      scopeId: null,
      enabled: true,
      digest: "off",
      source: "default",
    },
  ],
};

const canonical = vi.hoisted(() => ({
  handoff: vi.fn(),
  saveReportExport: vi.fn(),
}));
vi.mock(
  "@/fetchers/notification-preferences/canonical-mention-preference",
  () => ({
    getEmailLinkHandoff: canonical.handoff,
    saveReportExportEmailPreference: canonical.saveReportExport,
  }),
);

function renderSettings() {
  return render(
    <QueryClientProvider
      client={
        new QueryClient({
          defaultOptions: { queries: { retry: false } },
          mutationCache: new MutationCache({
            onSuccess: (data, variables, _context, mutation) =>
              mocks.audited(
                mutation.meta?.audits?.targets(
                  variables as never,
                  data as never,
                ),
              ),
          }),
        })
      }
    >
      <NotificationPreferencesSettings />
    </QueryClientProvider>,
  );
}

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock(
  "@/hooks/queries/notification-preferences/use-get-notification-preferences",
  () => ({
    default: () => ({
      data: preferences,
      isLoading: false,
    }),
  }),
);

vi.mock("@/hooks/queries/workspace/use-get-workspaces", () => ({
  default: () => ({ data: [] }),
}));

vi.mock(
  "@/hooks/mutations/notification-preferences/use-notification-preferences",
  () => ({
    useUpdateNotificationPreferences: () => ({
      mutateAsync: async (...args: unknown[]) => {
        await updatePreferences(...args);
        preferenceToast();
      },
      isPending: false,
    }),
    useUpsertNotificationWorkspaceRule: () => ({ mutateAsync: vi.fn() }),
    useDeleteNotificationWorkspaceRule: () => ({ mutateAsync: vi.fn() }),
  }),
);

describe("NotificationPreferencesSettings", () => {
  afterEach(cleanup);

  beforeEach(() => {
    preferenceToast.mockReset();
    updatePreferences.mockReset();
    updatePreferences.mockResolvedValue(undefined);
    canonical.handoff.mockReset();
    canonical.handoff.mockResolvedValue(null);
    canonical.saveReportExport.mockReset();
    canonical.saveReportExport.mockResolvedValue({});
  });

  it("names channel switches, reminder units and the readonly account email without saving", () => {
    renderSettings();
    for (const channel of ["email", "gotify", "ntfy", "webhook"]) {
      expect(
        screen.getByRole("switch", {
          name: `settings:notificationsPage.${channel}Title`,
        }),
      ).toHaveAttribute("aria-checked", "false");
    }
    expect(
      screen.getByRole("combobox", {
        name: "settings:notificationsPage.reminderLeadTimeUnitLabel",
      }),
    ).toHaveTextContent("settings:notificationsPage.reminderLeadTimeUnitDays");
    const email = screen.getByLabelText(
      "settings:notificationsPage.accountEmailLabel",
    );
    expect(email).toHaveValue(preferences.emailAddress);
    expect(email).toBeDisabled();
    expect(email).toHaveAttribute("readonly");
    expect(updatePreferences).not.toHaveBeenCalled();
  });

  it("owns only the delivery and workspace rule anchors", () => {
    const { container } = renderSettings();
    expect(container.querySelector("#where-delivered")).toBeInTheDocument();
    expect(container.querySelector("#workspace-rules")).toBeInTheDocument();
    expect(container.querySelectorAll("#what-notifies-you")).toHaveLength(0);
    expect(
      screen.queryByRole("heading", {
        name: "settings:notificationsPage.sectionWhatNotifies",
      }),
    ).toBeNull();
    const ids = Array.from(
      container.querySelectorAll("[id]"),
      (node) => node.id,
    );
    expect(ids.length).toBe(new Set(ids).size);
  });

  it("saves event preferences and a configurable reminder lead time", async () => {
    renderSettings();

    fireEvent.click(
      screen.getByRole("switch", {
        name: "settings:notificationsPage.eventTaskAssignments",
      }),
    );
    fireEvent.change(
      screen.getByLabelText("settings:notificationsPage.reminderLeadTimeLabel"),
      { target: { value: "2" } },
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: "settings:notificationsPage.saveEventPreferences",
      }),
    );

    await waitFor(() =>
      expect(updatePreferences).toHaveBeenCalledWith({
        taskAssignmentEnabled: false,
        taskCommentEnabled: true,
        taskStatusChangeEnabled: true,
        dueDateReminderEnabled: true,
        dueDateReminderLeadTimeMinutes: 2880,
      }),
    );
    await waitFor(() => expect(preferenceToast).toHaveBeenCalledOnce());
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "common:actions.saved" }),
      ).toBeVisible(),
    );
    expect(
      screen.getAllByRole("status").filter((node) => node.textContent?.trim()),
    ).toHaveLength(0);
  });

  it("blocks saving a cleared reminder lead time", () => {
    renderSettings();

    fireEvent.change(
      screen.getByLabelText("settings:notificationsPage.reminderLeadTimeLabel"),
      { target: { value: "" } },
    );

    expect(
      screen.getByText("settings:notificationsPage.reminderLeadTimeInvalid"),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", {
        name: "settings:notificationsPage.saveEventPreferences",
      }),
    ).toHaveProperty("disabled", true);
  });

  it("saves disabled reminders without validating their retained lead time", async () => {
    renderSettings();

    fireEvent.change(
      screen.getByLabelText("settings:notificationsPage.reminderLeadTimeLabel"),
      { target: { value: "0" } },
    );
    fireEvent.click(
      screen.getByRole("switch", {
        name: "settings:notificationsPage.eventDueDateReminders",
      }),
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: "settings:notificationsPage.saveEventPreferences",
      }),
    );

    await waitFor(() =>
      expect(updatePreferences).toHaveBeenCalledWith({
        taskAssignmentEnabled: true,
        taskCommentEnabled: true,
        taskStatusChangeEnabled: true,
        dueDateReminderEnabled: false,
      }),
    );
  });

  it("offers the report.export_ready email preference and saves it on its own (P5-R3-02)", async () => {
    mocks.audited.mockClear();
    renderSettings();
    const block = screen.getByTestId("report-export-email-preference");
    const save = screen.getByRole("button", {
      name: "settings:notificationsPage.reportExportSave",
    });
    // Default on, nothing to save until it changes.
    expect(save.hasAttribute("disabled")).toBe(true);
    fireEvent.click(
      screen.getByRole("switch", {
        name: "settings:notificationsPage.reportExportEmail",
      }),
    );
    fireEvent.click(save);
    await waitFor(() =>
      expect(canonical.saveReportExport).toHaveBeenCalledTimes(1),
    );
    await waitFor(() =>
      expect(mocks.audited).toHaveBeenCalledWith([
        { kind: "self", audience: "staff", section: "notifications" },
      ]),
    );
    expect(canonical.saveReportExport.mock.calls[0]?.[0]).toEqual({
      enabled: false,
    });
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
    ).toHaveTextContent("settings:notificationsPage.reportExportSaved");
    expect(updatePreferences).not.toHaveBeenCalled();
    expect(block).toBeTruthy();
  });

  it("highlights the export preference and forwards useHandoff when the email's preference link opened the page", async () => {
    canonical.handoff.mockResolvedValue({
      eventKind: "report.export_ready",
      channel: "notify.email",
      scope: "global",
      scopeId: null,
    });
    renderSettings();
    await waitFor(() =>
      expect(
        screen
          .getByTestId("report-export-email-preference")
          .className.includes("ring-2"),
      ).toBe(true),
    );
    fireEvent.click(
      screen.getByRole("switch", {
        name: "settings:notificationsPage.reportExportEmail",
      }),
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: "settings:notificationsPage.reportExportSave",
      }),
    );
    await waitFor(() =>
      expect(canonical.saveReportExport).toHaveBeenCalledTimes(1),
    );
    expect(canonical.saveReportExport.mock.calls[0]?.[0]).toEqual({
      enabled: false,
      useHandoff: true,
    });
  });
});
