import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  canEdit: true,
  stateTemplates: {
    workspaceId: "ws-1",
    version: 4,
    templates: [
      {
        id: "template-1",
        key: "in_progress",
        name: "In progress",
        group: "started",
        enabled: true,
      },
      {
        id: "template-2",
        key: "done",
        name: "Done",
        group: "completed",
        enabled: false,
      },
    ],
  },
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@/hooks/queries/workspace/use-active-workspace", () => ({
  default: () => ({ data: { id: "ws-1" } }),
}));
vi.mock("@/hooks/use-workspace-permission", () => ({
  useWorkspacePermission: () => ({
    canManageWorkspaceSettings: () => mocks.canEdit,
    isCheckingPermissions: false,
  }),
}));
vi.mock("@/fetchers/project-settings-inheritance", () => ({
  getWorkspaceStateTemplates: vi.fn(async () => mocks.stateTemplates),
  createWorkspaceStateTemplate: vi.fn(),
  patchWorkspaceStateTemplate: vi.fn(),
  deleteWorkspaceStateTemplate: vi.fn(),
  WorkspaceSettingsError: class extends Error {
    status: number;
    code?: string;
    affectedItems: unknown[] = [];
    hasHiddenAffectedItems = false;
    constructor(
      status: number,
      message = "",
      options?: { code?: string; affectedItems?: unknown[] },
    ) {
      super(message);
      this.status = status;
      this.code = options?.code;
      this.affectedItems = options?.affectedItems ?? [];
    }
  },
}));

import { WorkspaceStateTemplatesPanel } from "./workspace-state-templates-panel";

function renderPanel() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <WorkspaceStateTemplatesPanel workspaceId="ws-1" />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  mocks.canEdit = true;
});

describe("WorkspaceStateTemplatesPanel", () => {
  it("shows stable keys and keeps disabled templates visible", async () => {
    renderPanel();
    expect(
      await screen.findByTestId("workspace-state-templates"),
    ).toBeInTheDocument();
    expect(screen.getByText("in_progress")).toBeInTheDocument();
    expect(screen.getByText("done")).toBeInTheDocument();
    expect(
      screen.getAllByText("settings:workspaceStateTemplates.disabled"),
    ).toHaveLength(1);
  });

  it("shows one access notice and never asks for the catalog without workspace settings capability (UAT re-audit)", async () => {
    // `GET /api/workspace/{id}/state-templates` requires `workspace:manage_settings`, so a role
    // without it could never load a read-only catalog; it used to meet a 403 and a Retry.
    const { getWorkspaceStateTemplates } = await import(
      "@/fetchers/project-settings-inheritance"
    );
    vi.mocked(getWorkspaceStateTemplates).mockClear();
    mocks.canEdit = false;
    renderPanel();
    expect(
      await screen.findByTestId("settings-access-denied"),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("workspace-state-templates")).toBeNull();
    expect(
      screen.queryByRole("button", {
        name: "settings:workspaceStateTemplates.retry",
      }),
    ).toBeNull();
    expect(getWorkspaceStateTemplates).not.toHaveBeenCalled();
  });

  it("auto-populates and normalizes key from name and submits lowercase keys", async () => {
    const { createWorkspaceStateTemplate } = await import(
      "@/fetchers/project-settings-inheritance"
    );
    vi.mocked(createWorkspaceStateTemplate).mockReset();
    vi.mocked(createWorkspaceStateTemplate).mockResolvedValue({
      id: "template-3",
      key: "qa-review",
      name: "QA Review",
      group: "backlog",
      enabled: true,
    });
    renderPanel();
    await screen.findByTestId("workspace-state-templates");

    const nameInput = screen.getByLabelText(
      "settings:workspaceStateTemplates.name",
    );
    const keyInput = screen.getByLabelText(
      "settings:workspaceStateTemplates.key",
    );

    fireEvent.change(nameInput, { target: { value: "QA Review" } });
    expect(keyInput).toHaveValue("qa-review");

    fireEvent.change(keyInput, { target: { value: "QA" } });
    fireEvent.click(
      screen.getByRole("button", {
        name: "settings:workspaceStateTemplates.create",
      }),
    );

    await waitFor(() =>
      expect(createWorkspaceStateTemplate).toHaveBeenCalledWith("ws-1", {
        expectedVersion: 4,
        key: "qa",
        name: "QA Review",
        group: "backlog",
      }),
    );
  });

  it("shows invalidKey error locally when key has no valid characters and maps 409 keyTaken", async () => {
    const { createWorkspaceStateTemplate, WorkspaceSettingsError } =
      await import("@/fetchers/project-settings-inheritance");
    vi.mocked(createWorkspaceStateTemplate).mockReset();
    renderPanel();
    await screen.findByTestId("workspace-state-templates");

    const nameInput = screen.getByLabelText(
      "settings:workspaceStateTemplates.name",
    );
    const keyInput = screen.getByLabelText(
      "settings:workspaceStateTemplates.key",
    );

    fireEvent.change(nameInput, { target: { value: "Valid" } });
    fireEvent.change(keyInput, { target: { value: "!!!" } });
    fireEvent.click(
      screen.getByRole("button", {
        name: "settings:workspaceStateTemplates.create",
      }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "settings:workspaceStateTemplates.invalidKey",
    );
    expect(createWorkspaceStateTemplate).not.toHaveBeenCalled();

    vi.mocked(createWorkspaceStateTemplate).mockRejectedValueOnce(
      new WorkspaceSettingsError(409, "state_template_key_taken"),
    );
    fireEvent.change(keyInput, { target: { value: "qa" } });
    fireEvent.click(
      screen.getByRole("button", {
        name: "settings:workspaceStateTemplates.create",
      }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "settings:workspaceStateTemplates.keyTaken",
    );

    vi.mocked(createWorkspaceStateTemplate).mockRejectedValueOnce(
      new WorkspaceSettingsError(400, "Validation failed"),
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: "settings:workspaceStateTemplates.create",
      }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "settings:workspaceStateTemplates.invalidKey",
    );
  });

  it("shows only disableImpact on 409 state_in_use and maps 409 workspace_requires_enabled_state", async () => {
    const { patchWorkspaceStateTemplate, WorkspaceSettingsError } =
      await import("@/fetchers/project-settings-inheritance");
    vi.mocked(patchWorkspaceStateTemplate).mockReset();

    const inUseErr = new WorkspaceSettingsError(409, "state_in_use", {
      code: "state_in_use",
      affectedItems: [
        {
          id: "item-1",
          key: "APP-1",
          title: "Open ticket",
          projectId: "p-1",
          projectName: "App",
        },
      ],
    });
    vi.mocked(patchWorkspaceStateTemplate).mockRejectedValueOnce(inUseErr);

    renderPanel();
    await screen.findByTestId("workspace-state-templates");

    fireEvent.click(
      screen.getByRole("button", {
        name: "settings:workspaceStateTemplates.disable",
      }),
    );
    expect(
      await screen.findByTestId("state-template-disable-impact"),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("settings:workspaceStateTemplates.stale"),
    ).toBeNull();

    vi.mocked(patchWorkspaceStateTemplate).mockRejectedValueOnce(
      new WorkspaceSettingsError(409, "workspace_requires_enabled_state"),
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: "settings:workspaceStateTemplates.disable",
      }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "settings:workspaceStateTemplates.lastEnabled",
    );
  });

  it("maps 409 workspace_state_workflow_required and workspace_state_scheduled_transition on disable (#1462)", async () => {
    const { patchWorkspaceStateTemplate, WorkspaceSettingsError } =
      await import("@/fetchers/project-settings-inheritance");
    vi.mocked(patchWorkspaceStateTemplate).mockReset();

    renderPanel();
    await screen.findByTestId("workspace-state-templates");

    vi.mocked(patchWorkspaceStateTemplate).mockRejectedValueOnce(
      new WorkspaceSettingsError(409, "workspace_state_workflow_required"),
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: "settings:workspaceStateTemplates.disable",
      }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "settings:workspaceStateTemplates.workflowRequired",
    );

    vi.mocked(patchWorkspaceStateTemplate).mockRejectedValueOnce(
      new WorkspaceSettingsError(409, "workspace_state_scheduled_transition"),
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: "settings:workspaceStateTemplates.disable",
      }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "settings:workspaceStateTemplates.scheduledTransition",
    );
  });

  it("shows Delete button only for custom templates, confirms in AlertDialog, and handles delete conflicts", async () => {
    const {
      deleteWorkspaceStateTemplate,
      getWorkspaceStateTemplates,
      WorkspaceSettingsError,
    } = await import("@/fetchers/project-settings-inheritance");
    vi.mocked(deleteWorkspaceStateTemplate).mockReset();

    renderPanel();
    await screen.findByTestId("workspace-state-templates");

    // Built-in template "Done" must NOT have a Delete button; custom "In progress" MUST have one.
    expect(
      screen.queryByRole("button", {
        name: "settings:workspaceStateTemplates.delete: Done",
      }),
    ).toBeNull();
    const deleteBtn = screen.getByRole("button", {
      name: "settings:workspaceStateTemplates.delete: In progress",
    });

    // 409 state_template_in_use_by_workflow surfaces clear alert
    vi.mocked(deleteWorkspaceStateTemplate).mockRejectedValueOnce(
      new WorkspaceSettingsError(409, "state_template_in_use_by_workflow", {
        code: "state_template_in_use_by_workflow",
      }),
    );
    fireEvent.click(deleteBtn);
    fireEvent.click(
      await screen.findByRole("button", {
        name: "settings:workspaceStateTemplates.deleteConfirm",
      }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "settings:workspaceStateTemplates.inUseByWorkflow",
    );

    // 409 state_in_use surfaces deleteImpact
    vi.mocked(deleteWorkspaceStateTemplate).mockRejectedValueOnce(
      new WorkspaceSettingsError(409, "state_in_use", {
        code: "state_in_use",
        affectedItems: [
          {
            id: "item-1",
            key: "APP-2",
            title: "Active item",
            projectId: "p-1",
            projectName: "App",
          },
        ],
      }),
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: "settings:workspaceStateTemplates.delete: In progress",
      }),
    );
    fireEvent.click(
      await screen.findByRole("button", {
        name: "settings:workspaceStateTemplates.deleteConfirm",
      }),
    );
    expect(
      await screen.findByTestId("state-template-disable-impact"),
    ).toHaveTextContent("settings:workspaceStateTemplates.deleteImpact");

    // Successful delete calls API and refetches
    vi.mocked(deleteWorkspaceStateTemplate).mockResolvedValueOnce({
      deleted: true,
      id: "template-1",
      version: 5,
    });
    vi.mocked(getWorkspaceStateTemplates).mockResolvedValueOnce({
      workspaceId: "ws-1",
      version: 5,
      templates: [
        {
          id: "template-2",
          key: "done",
          name: "Done",
          group: "completed" as const,
          enabled: false,
        },
      ],
    });
    fireEvent.click(
      screen.getByRole("button", {
        name: "settings:workspaceStateTemplates.delete: In progress",
      }),
    );
    fireEvent.click(
      await screen.findByRole("button", {
        name: "settings:workspaceStateTemplates.deleteConfirm",
      }),
    );
    await waitFor(() => {
      expect(deleteWorkspaceStateTemplate).toHaveBeenCalledWith(
        "ws-1",
        "template-1",
        4,
      );
    });
    expect(await screen.findByText("done")).toBeInTheDocument();
  });

  it("keeps the stale version error alert visible when background refetch increments version", async () => {
    const {
      getWorkspaceStateTemplates,
      deleteWorkspaceStateTemplate,
      WorkspaceSettingsError,
    } = await import("../../fetchers/project-settings-inheritance");
    vi.mocked(getWorkspaceStateTemplates).mockResolvedValueOnce({
      workspaceId: "ws-1",
      version: 4,
      templates: [
        {
          id: "template-1",
          key: "in-progress",
          name: "In progress",
          group: "started",
          enabled: true,
        },
        {
          id: "template-custom",
          key: "qa-review",
          name: "QA Review",
          group: "started",
          enabled: true,
        },
      ],
    });
    renderPanel();
    const deleteBtn = await screen.findByRole("button", {
      name: "settings:workspaceStateTemplates.delete: QA Review",
    });

    vi.mocked(deleteWorkspaceStateTemplate).mockRejectedValueOnce(
      new WorkspaceSettingsError(409, "workspace_project_settings_conflict", {
        code: "workspace_project_settings_conflict",
      }),
    );
    const callsBefore = vi.mocked(getWorkspaceStateTemplates).mock.calls.length;
    vi.mocked(getWorkspaceStateTemplates).mockResolvedValueOnce({
      workspaceId: "ws-1",
      version: 5,
      templates: [
        {
          id: "template-1",
          key: "in-progress",
          name: "In progress",
          group: "started",
          enabled: true,
        },
        {
          id: "template-custom",
          key: "qa-review",
          name: "QA Review",
          group: "started",
          enabled: true,
        },
      ],
    });

    fireEvent.click(deleteBtn);
    fireEvent.click(
      await screen.findByRole("button", {
        name: "settings:workspaceStateTemplates.deleteConfirm",
      }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "settings:workspaceStateTemplates.stale",
    );
    await waitFor(() => {
      expect(
        vi.mocked(getWorkspaceStateTemplates).mock.calls.length,
      ).toBeGreaterThan(callsBefore);
    });
    expect(screen.getByRole("alert")).toHaveTextContent(
      "settings:workspaceStateTemplates.stale",
    );
  });
});
