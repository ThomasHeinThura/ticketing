import en from "@i18n/en-US.json";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createInstance } from "i18next";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { WorkItemVersionConflictError } from "@/lib/work-item-errors";
import type {
  WorkItemCustomFieldColumn,
  WorkItemDetailRow,
  WorkItemRow,
} from "@/types/work-item";
import { splitI18nNamespaces } from "../../../vite/i18n-namespace-groups";
import TaskRow from "../list-view/task-row";
import { startDetailAssigneeChange } from "./detail-instant-change";
import WorkItemInlineFields from "./work-item-inline-fields";

const mocks = vi.hoisted(() => ({
  transition: vi.fn(),
  update: vi.fn(),
  assign: vi.fn(),
  unassign: vi.fn(),
  canUpdate: true,
  canAssign: true,
  canTransition: true,
  canSetPriority: true,
  isCheckingPermissions: false,
  transitions: [] as unknown[],
  people: [] as unknown[],
  guard: vi.fn(),
  timeZone: "UTC",
}));

const human = vi.hoisted(() => ({
  translate: undefined as undefined | ((key: string) => string),
  language: "en-US",
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => human.translate?.(key) ?? key,
    i18n: human,
  }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));
vi.mock("@taskdesk/ui", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@taskdesk/ui")>();
  return {
    ...actual,
    Calendar: ({
      onSelect,
      selected,
      disabled,
    }: {
      onSelect: (day: Date) => void;
      selected?: Date;
      disabled?: (day: Date) => boolean;
    }) => (
      <actual.Button
        type="button"
        data-testid="inline-calendar-select"
        data-selected-day={selected?.getDate()}
        data-disabled-dec1={disabled?.(new Date(2026, 11, 1)) ?? false}
        data-disabled-dec2={disabled?.(new Date(2026, 11, 2)) ?? false}
        onClick={() => onSelect(new Date(2026, 9, 15))}
      >
        Select October 15
      </actual.Button>
    ),
  };
});
vi.mock("@/lib/i18n/domain", () => ({
  getPriorityLabel: (value: string) =>
    value
      .replace(/[-_]/g, " ")
      .replace(/\b\w/g, (letter) => letter.toUpperCase()),
}));
vi.mock("@/fetchers/work-item/transition-work-item", () => ({
  default: mocks.transition,
}));
vi.mock("@/fetchers/work-item/update-work-item", () => ({
  default: mocks.update,
}));
vi.mock("@/fetchers/work-item/assign-work-item", () => ({
  default: mocks.assign,
}));
vi.mock("@/fetchers/work-item/unassign-work-item", () => ({
  default: mocks.unassign,
}));
vi.mock("@/hooks/use-workspace-permission", () => ({
  useWorkspacePermission: () => ({
    isCheckingPermissions: mocks.isCheckingPermissions,
    canUpdateTasks: () => mocks.canUpdate,
    canAssignTasks: () => mocks.canAssign,
    canTransitionTasks: () => mocks.canTransition,
    canSetPriorityTasks: () => mocks.canSetPriority,
  }),
}));
vi.mock("@/hooks/queries/work-item/use-get-work-item-transitions", () => ({
  default: () => ({
    data: mocks.transitions,
    isLoading: false,
    isError: false,
  }),
}));
vi.mock("@/hooks/queries/work-item/use-get-assignable-people", () => ({
  default: () => ({ data: mocks.people, isLoading: false, isError: false }),
}));
vi.mock("./open-children-warning", () => ({
  isClosingCategory: (category: string) =>
    category === "completed" || category === "cancelled",
  useOpenChildrenGuard: () => ({ guard: mocks.guard, dialog: null }),
}));
vi.mock("@/lib/toast", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@/hooks/queries/config/use-instance-timezone", () => ({
  default: () => mocks.timeZone,
}));

function item(overrides: Partial<WorkItemRow> = {}) {
  return {
    id: "item-7",
    key: "HELP-7",
    projectId: "p1",
    workspaceId: "w1",
    stateName: "To do",
    stateCategory: "unstarted",
    title: "A work item",
    priority: "medium",
    assigneeId: null,
    assigneeName: null,
    version: 4,
    startDate: null,
    dueDate: "2026-10-01T00:00:00.000Z",
    archivedAt: null,
    deletedAt: null,
    unavailableFields: [],
    ...overrides,
  } as WorkItemRow;
}

function renderInline(
  row = item(),
  disabled = false,
  presentation: "compact" | "table" = "compact",
  customFieldColumns: WorkItemCustomFieldColumn[] = [],
  compactTitle = false,
) {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  client.setQueryData(["work-items", "detail", row.key], row);
  const content = (nextCompactTitle: boolean) => (
    <QueryClientProvider client={client}>
      <WorkItemInlineFields
        item={row}
        disabled={disabled}
        presentation={presentation}
        customFieldColumns={customFieldColumns}
        compactTitle={nextCompactTitle}
      >
        {(controls) => (
          <div>
            {controls.stateControl}
            {controls.priorityControl}
            {controls.assigneeControl}
            {controls.titleControl}
            {controls.titleEditor}
            {controls.dueDateControl}
            {Object.entries(controls.customFieldControls ?? {}).map(
              ([key, control]) => (
                <div key={key}>{control}</div>
              ),
            )}
          </div>
        )}
      </WorkItemInlineFields>
    </QueryClientProvider>
  );
  const view = render(content(compactTitle));
  return {
    client,
    ...view,
    setCompactTitle: (value: boolean) => view.rerender(content(value)),
  };
}

beforeEach(() => {
  for (const fn of [
    mocks.transition,
    mocks.update,
    mocks.assign,
    mocks.unassign,
  ])
    fn.mockReset().mockResolvedValue({ key: "HELP-7", version: 5 });
  mocks.canUpdate = true;
  mocks.canAssign = true;
  mocks.canTransition = true;
  mocks.canSetPriority = true;
  mocks.isCheckingPermissions = false;
  mocks.transitions = [];
  mocks.people = [];
  mocks.timeZone = "UTC";
  mocks.guard.mockReset().mockImplementation((input) => input.proceed());
});

describe("WorkItemInlineFields", () => {
  it("passes exact Yangon due-date bounds to the Calendar matcher", async () => {
    mocks.timeZone = "Asia/Yangon";
    const row = item({
      startDate: "2026-12-01T12:00:00.000Z",
      dueDate: "2026-12-05T22:00:00.000Z",
    });
    renderInline(row, false, "table");
    fireEvent.click(screen.getByTestId("work-item-inline-due-date"));
    const calendar = await screen.findByTestId("inline-calendar-select");
    expect(calendar).toHaveAttribute("data-disabled-dec1", "true");
    expect(calendar).toHaveAttribute("data-disabled-dec2", "false");
  });

  it("announces a translated unassigned list row before the deferred catalog loads", async () => {
    const instance = createInstance();
    await instance.init({
      lng: "en-US",
      resources: { "en-US": splitI18nNamespaces(en).slim as typeof en },
      defaultNS: "common",
      interpolation: { defaultVariables: { term_project_one: "Project" } },
    });
    human.translate = (key) => instance.t(key);
    try {
      renderInline();
      expect(
        screen.getByTestId("work-item-inline-assignee"),
      ).toHaveAccessibleName("Assignee: Unassigned");
      expect(document.body.textContent).not.toMatch(/\w+:[\w.]+/);
    } finally {
      human.translate = undefined;
    }
  });

  it("keeps title editing separate from detail navigation and Escape writes nothing", () => {
    const row = item();
    const { client } = renderInline(row, false, "table");

    fireEvent.click(screen.getByTestId("work-item-inline-title-edit"));
    const title = screen.getByLabelText("workItems:properties.titleLabel");
    expect(title).toHaveValue("A work item");
    fireEvent.change(title, { target: { value: "Unsaved title" } });
    fireEvent.keyDown(title, { key: "Escape" });

    expect(mocks.update).not.toHaveBeenCalled();
    expect(screen.queryByTestId("work-item-inline-title-editor")).toBeNull();
    expect(screen.getByTestId("work-item-inline-title-edit")).toHaveFocus();
    expect(
      client.getQueryData(["work-items", "detail", row.key]),
    ).toMatchObject({
      title: "A work item",
    });
  });

  it("edits an own custom-field value with CAS and Escape/cancel never writes", async () => {
    const row = item({
      customFieldValues: { constructor: "asset-42" },
    });
    const fields: WorkItemCustomFieldColumn[] = [
      {
        key: "constructor",
        name: "Asset tag",
        format: "text",
        options: [],
      },
    ];
    renderInline(row, false, "table", fields);

    fireEvent.click(
      screen.getByTestId("work-item-inline-custom-field-edit-constructor"),
    );
    const editor = screen.getByTestId(
      "work-item-inline-custom-field-editor-constructor",
    );
    const input = editor.querySelector("input");
    expect(input).toHaveValue("asset-42");
    fireEvent.change(input as HTMLInputElement, {
      target: { value: "unsaved" },
    });
    fireEvent.keyDown(input as HTMLInputElement, { key: "Escape" });
    expect(mocks.update).not.toHaveBeenCalled();

    fireEvent.click(
      screen.getByTestId("work-item-inline-custom-field-edit-constructor"),
    );
    const reopened = screen.getByTestId(
      "work-item-inline-custom-field-editor-constructor",
    );
    const reopenedInput = reopened.querySelector("input") as HTMLInputElement;
    fireEvent.change(reopenedInput, { target: { value: "asset-43" } });
    fireEvent.click(
      screen.getByTestId("work-item-inline-custom-field-save-constructor"),
    );
    await waitFor(() => expect(mocks.update).toHaveBeenCalledOnce());
    expect(mocks.update).toHaveBeenCalledWith({
      key: "HELP-7",
      version: 4,
      customFields: { constructor: "asset-43" },
    });
  });

  it("does not expose an editor for a custom value that is absent or inherited", () => {
    const values = Object.create({
      constructor: "must-not-render",
    }) as NonNullable<WorkItemRow["customFieldValues"]>;
    renderInline(item({ customFieldValues: values }), false, "table", [
      {
        key: "constructor",
        name: "Asset tag",
        format: "text",
        options: [],
      },
    ]);
    expect(
      screen.queryByTestId("work-item-inline-custom-field-edit-constructor"),
    ).toBeNull();
    expect(screen.queryByText("must-not-render")).toBeNull();
  });

  it("saves an inline title with the latest cached version", async () => {
    const row = item({ version: 4 });
    const { client } = renderInline(row, false, "table");
    client.setQueryData(["work-items", "detail", row.key], {
      ...row,
      version: 9,
    });

    fireEvent.click(screen.getByTestId("work-item-inline-title-edit"));
    fireEvent.change(screen.getByLabelText("workItems:properties.titleLabel"), {
      target: { value: "Updated title" },
    });
    fireEvent.click(screen.getByTestId("work-item-inline-title-save"));

    await waitFor(() =>
      expect(mocks.update).toHaveBeenCalledWith({
        key: "HELP-7",
        version: 9,
        title: "Updated title",
      }),
    );
  });

  it("saves the inline title on Enter without adding a line break", async () => {
    const row = item({ version: 4 });
    renderInline(row, false, "table");

    fireEvent.click(screen.getByTestId("work-item-inline-title-edit"));
    const field = screen.getByLabelText("workItems:properties.titleLabel");
    fireEvent.change(field, { target: { value: "Pasted\nline" } });
    expect(field).toHaveValue("Pasted line");
    const enter = fireEvent.keyDown(field, { key: "Enter" });

    expect(enter).toBe(false);
    await waitFor(() =>
      expect(mocks.update).toHaveBeenCalledExactlyOnceWith({
        key: "HELP-7",
        version: 4,
        title: "Pasted line",
      }),
    );
  });

  it("does not save the inline title on an IME composition Enter", () => {
    renderInline(item(), false, "table");
    fireEvent.click(screen.getByTestId("work-item-inline-title-edit"));
    const field = screen.getByLabelText("workItems:properties.titleLabel");
    fireEvent.change(field, { target: { value: "Composed" } });
    fireEvent.keyDown(field, { key: "Enter", isComposing: true });
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it.each(["Escape", "Cancel"])(
    "keeps the compact title trigger mounted and returns focus after %s",
    async (action) => {
      const view = renderInline(item(), false, "table", [], true);
      const trigger = screen.getByTestId("work-item-inline-title-edit");
      fireEvent.click(trigger);
      const popup = await screen.findByRole("dialog", {
        name: "workItems:list.editTitle",
      });
      expect(view.container).not.toContainElement(popup);
      expect(trigger).toBeInTheDocument();
      const input = screen.getByLabelText("workItems:properties.titleLabel");
      fireEvent.change(input, { target: { value: "Unsaved compact title" } });
      if (action === "Escape") {
        fireEvent.keyDown(input, { key: "Escape", code: "Escape" });
      } else {
        fireEvent.click(screen.getByTestId("work-item-inline-title-cancel"));
      }
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await waitFor(() => expect(trigger).toHaveFocus());
      expect(mocks.update).not.toHaveBeenCalled();
    },
  );

  it("saves a compact title with the latest cached version", async () => {
    const row = item();
    const { client } = renderInline(row, false, "table", [], true);
    client.setQueryData(["work-items", "detail", row.key], {
      ...row,
      version: 9,
    });
    const trigger = screen.getByTestId("work-item-inline-title-edit");
    fireEvent.click(trigger);
    fireEvent.change(screen.getByLabelText("workItems:properties.titleLabel"), {
      target: { value: "Updated compact title" },
    });
    fireEvent.click(screen.getByTestId("work-item-inline-title-save"));
    await waitFor(() =>
      expect(mocks.update).toHaveBeenCalledWith({
        key: "HELP-7",
        version: 9,
        title: "Updated compact title",
      }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it("closes a conflicted compact title editor and keeps conflict invalidation", async () => {
    mocks.update.mockRejectedValueOnce(new WorkItemVersionConflictError(4, 5));
    const { client } = renderInline(item(), false, "table", [], true);
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const trigger = screen.getByTestId("work-item-inline-title-edit");
    fireEvent.click(trigger);
    fireEvent.change(screen.getByLabelText("workItems:properties.titleLabel"), {
      target: { value: "Conflicting compact title" },
    });
    fireEvent.click(screen.getByTestId("work-item-inline-title-save"));
    await waitFor(() =>
      expect(invalidate).toHaveBeenCalledWith({
        queryKey: ["work-items", "p1"],
      }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it("keeps a compact title draft and error visible after a failed save", async () => {
    mocks.update.mockRejectedValueOnce(new Error("unavailable"));
    renderInline(item(), false, "table", [], true);
    fireEvent.click(screen.getByTestId("work-item-inline-title-edit"));
    fireEvent.change(screen.getByLabelText("workItems:properties.titleLabel"), {
      target: { value: "Retryable compact title" },
    });
    fireEvent.click(screen.getByTestId("work-item-inline-title-save"));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "workItems:properties.saveFailed",
    );
    expect(
      screen.getByLabelText("workItems:properties.titleLabel"),
    ).toHaveValue("Retryable compact title");
    expect(screen.getByTestId("work-item-inline-title-cancel")).toBeEnabled();
  });

  it("does not dismiss a pending compact title save with Escape", async () => {
    let complete: ((value: unknown) => void) | undefined;
    mocks.update.mockReturnValueOnce(
      new Promise((resolve) => {
        complete = resolve;
      }),
    );
    renderInline(item(), false, "table", [], true);
    fireEvent.click(screen.getByTestId("work-item-inline-title-edit"));
    const input = screen.getByLabelText("workItems:properties.titleLabel");
    fireEvent.change(input, { target: { value: "Pending compact title" } });
    fireEvent.click(screen.getByTestId("work-item-inline-title-save"));
    await waitFor(() => expect(input).toHaveAttribute("readonly"));
    fireEvent.keyDown(input, { key: "Escape", code: "Escape" });
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByTestId("work-item-inline-title-cancel")).toBeDisabled();
    complete?.({ ...item(), title: "Pending compact title", version: 5 });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(mocks.update).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    "preserves an editing draft and focus when compact mode changes from %s",
    async (compact) => {
      const view = renderInline(item(), false, "table", [], compact);
      fireEvent.click(screen.getByTestId("work-item-inline-title-edit"));
      const input = screen.getByLabelText("workItems:properties.titleLabel");
      fireEvent.change(input, { target: { value: "Draft across resize" } });
      input.focus();
      view.setCompactTitle(!compact);
      const moved = screen.getByLabelText("workItems:properties.titleLabel");
      expect(moved).toHaveValue("Draft across resize");
      await waitFor(() => expect(moved).toHaveFocus());
      expect(mocks.update).not.toHaveBeenCalled();
    },
  );

  it("closes a conflicted title editor and invalidates the active project list", async () => {
    mocks.update.mockRejectedValueOnce(new WorkItemVersionConflictError(4, 5));
    const row = item();
    const { client } = renderInline(row, false, "table");
    const invalidate = vi.spyOn(client, "invalidateQueries");

    fireEvent.click(screen.getByTestId("work-item-inline-title-edit"));
    fireEvent.change(screen.getByLabelText("workItems:properties.titleLabel"), {
      target: { value: "Conflicting title" },
    });
    fireEvent.click(screen.getByTestId("work-item-inline-title-save"));

    await waitFor(() =>
      expect(invalidate).toHaveBeenCalledWith({
        queryKey: ["work-items", "p1"],
      }),
    );
    expect(screen.queryByTestId("work-item-inline-title-editor")).toBeNull();
  });

  it("VW-30: uses the existing Calendar date flow and clears due date with a nullable CAS patch", async () => {
    const first = renderInline(item(), false, "table");
    fireEvent.click(screen.getByTestId("work-item-inline-due-date"));
    fireEvent.click(await screen.findByTestId("inline-calendar-select"));

    await waitFor(() =>
      expect(mocks.update).toHaveBeenCalledWith({
        key: "HELP-7",
        version: 4,
        dueDate: "2026-10-15T00:00:00.000Z",
      }),
    );

    mocks.update.mockClear();
    first.unmount();
    renderInline(item(), false, "table");
    fireEvent.click(screen.getByTestId("work-item-inline-due-date"));
    fireEvent.click(
      await screen.findByTestId("work-item-inline-due-date-clear"),
    );
    await waitFor(() =>
      expect(mocks.update).toHaveBeenCalledWith({
        key: "HELP-7",
        version: 4,
        dueDate: null,
      }),
    );
  });

  it("uses the instance calendar day and keeps the stored time of day", async () => {
    mocks.timeZone = "Asia/Yangon";
    renderInline(item({ dueDate: "2026-12-01T22:00:00.000Z" }), false, "table");
    expect(screen.getByTestId("work-item-inline-due-date")).toHaveTextContent(
      "Dec 2",
    );
    fireEvent.click(screen.getByTestId("work-item-inline-due-date"));
    const calendar = await screen.findByTestId("inline-calendar-select");
    expect(calendar).toHaveAttribute("data-selected-day", "2");
    fireEvent.click(calendar);
    await waitFor(() =>
      expect(mocks.update).toHaveBeenCalledWith({
        key: "HELP-7",
        version: 4,
        dueDate: "2026-10-14T22:00:00.000Z",
      }),
    );
  });

  it("does not expose title or due-date editing for archived, unavailable, or denied rows", () => {
    const archived = renderInline(
      item({ archivedAt: "2026-10-01T00:00:00Z" }),
      false,
      "table",
    );
    expect(screen.queryByTestId("work-item-inline-title-edit")).toBeNull();
    expect(screen.queryByTestId("work-item-inline-due-date")).toBeNull();
    archived.unmount();

    const unavailable = renderInline(
      item({ unavailableFields: ["title", "dueDate"] }),
      false,
      "table",
    );
    expect(screen.queryByTestId("work-item-inline-title-edit")).toBeNull();
    expect(screen.queryByTestId("work-item-inline-due-date")).toBeNull();
    unavailable.unmount();

    mocks.canUpdate = false;
    renderInline(item(), false, "table");
    expect(screen.queryByTestId("work-item-inline-title-edit")).toBeNull();
    expect(screen.queryByTestId("work-item-inline-due-date")).toBeNull();
  });

  it("leaves due-date editing enabled when only the title field is unavailable", () => {
    renderInline(item({ unavailableFields: ["title"] }), false, "table");

    expect(screen.queryByTestId("work-item-inline-title-edit")).toBeNull();
    expect(screen.getByTestId("work-item-inline-due-date")).toBeEnabled();
  });

  it("constrains a no-due-date trigger to its table cell and truncates its label", () => {
    renderInline(item({ dueDate: null }), false, "table");

    const trigger = screen.getByTestId("work-item-inline-due-date");
    expect(trigger).toHaveClass("w-full", "min-w-0", "max-w-full");
    expect(trigger).toHaveTextContent("workItems:list.noDueDate");
    expect(trigger.querySelector("span")).toHaveClass("min-w-0", "truncate");
  });

  it("requires the server-declared transition note before submitting", async () => {
    mocks.transitions = [
      {
        transitionId: "t-close",
        toStateTemplateId: "state-done",
        toStateName: "Done",
        toStateCategory: "completed",
        notePolicy: "required",
        available: false,
        blockedBy: [{ kind: "note", reasonCode: "note.required" }],
      },
    ];
    renderInline();

    fireEvent.click(screen.getByTestId("work-item-inline-state"));
    fireEvent.click(
      await screen.findByTestId("work-item-inline-transition-t-close"),
    );
    const submit = screen.getByRole("button", {
      name: "workItems:properties.move",
    });
    expect(submit).toBeDisabled();
    expect(mocks.transition).not.toHaveBeenCalled();

    fireEvent.change(
      screen.getByLabelText("workItems:properties.transitionNote"),
      { target: { value: "Resolved by the service desk" } },
    );
    fireEvent.click(submit);
    await waitFor(() =>
      expect(mocks.transition).toHaveBeenCalledWith({
        key: "HELP-7",
        toStateTemplateId: "state-done",
        note: "Resolved by the service desk",
      }),
    );
  });

  it("keeps blocked transitions disabled and defers a close until the child guard proceeds", async () => {
    mocks.transitions = [
      {
        transitionId: "t-blocked",
        toStateTemplateId: "state-locked",
        toStateName: "Locked",
        toStateCategory: "started",
        notePolicy: "none",
        available: false,
        blockedBy: [{ kind: "freeze", reasonCode: "change.freeze" }],
      },
      {
        transitionId: "t-close",
        toStateTemplateId: "state-done",
        toStateName: "Done",
        toStateCategory: "completed",
        notePolicy: "none",
        available: true,
        blockedBy: [],
      },
    ];
    mocks.guard.mockImplementation(() => undefined);
    renderInline();
    fireEvent.click(screen.getByTestId("work-item-inline-state"));

    expect(
      await screen.findByTestId("work-item-inline-transition-t-blocked"),
    ).toBeDisabled();
    fireEvent.click(screen.getByTestId("work-item-inline-transition-t-close"));
    expect(mocks.guard).toHaveBeenCalledWith(
      expect.objectContaining({ key: "HELP-7", closing: true }),
    );
    expect(mocks.transition).not.toHaveBeenCalled();
    mocks.guard.mock.calls[0]?.[0].proceed();
    await waitFor(() =>
      expect(mocks.transition).toHaveBeenCalledWith({
        key: "HELP-7",
        toStateTemplateId: "state-done",
      }),
    );
  });

  it("a list inline priority write waits for the detail assignment and sends its new version", async () => {
    let resolve = (_value: unknown) => {};
    mocks.assign.mockReturnValue(
      new Promise((yes) => {
        resolve = yes;
      }),
    );
    mocks.update.mockResolvedValue({ version: 6, priority: "urgent" });
    const row = item({ version: 4 });
    const { client } = renderInline(row);
    const pending = startDetailAssigneeChange(
      client,
      row as WorkItemDetailRow,
      { personId: "casey", name: "Casey" },
      null,
      { onSuccess: vi.fn(), onError: vi.fn() },
    );
    await waitFor(() => expect(mocks.assign).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByTestId("work-item-inline-priority"));
    fireEvent.click(
      await screen.findByTestId("work-item-inline-priority-option-urgent"),
    );
    await waitFor(() => expect(client.isMutating()).toBe(2));
    expect(mocks.update).not.toHaveBeenCalled();
    resolve({ assigneeId: "casey", version: 5 });
    await pending;
    await waitFor(() =>
      expect(mocks.update).toHaveBeenCalledExactlyOnceWith({
        key: "HELP-7",
        version: 5,
        priority: "urgent",
      }),
    );
    client.clear();
  });

  it("uses the current cached version for a priority change", async () => {
    const row = item({ version: 4 });
    const { client } = renderInline(row);
    client.setQueryData(["work-items", "detail", row.key], {
      ...row,
      version: 9,
    });
    fireEvent.click(screen.getByTestId("work-item-inline-priority"));
    fireEvent.click(
      await screen.findByTestId("work-item-inline-priority-option-urgent"),
    );

    await waitFor(() =>
      expect(mocks.update).toHaveBeenCalledWith({
        key: "HELP-7",
        version: 9,
        priority: "urgent",
      }),
    );
  });

  it("shows full table values while keeping inline controls", () => {
    renderInline(
      item({
        priority: "high",
        assigneeId: "person-1",
        assigneeName: "Casey Ray",
        assigneeActive: false,
        assigneeOnProject: true,
      }),
      false,
      "table",
    );

    expect(screen.getByTestId("work-item-inline-state")).toHaveTextContent(
      "To do",
    );
    expect(screen.getByTestId("work-item-inline-priority")).toHaveTextContent(
      "High",
    );
    expect(screen.getByTestId("work-item-inline-assignee")).toHaveTextContent(
      "Casey Ray workItems:list.assigneeInactive",
    );
  });

  it("uses the table unassigned label and returns denied fields to the caller renderer", () => {
    const first = renderInline(item(), false, "table");
    expect(screen.getByTestId("work-item-inline-assignee")).toHaveTextContent(
      "workItems:list.unassigned",
    );

    first.unmount();
    mocks.canUpdate = false;
    mocks.canAssign = false;
    mocks.canTransition = false;
    renderInline(item(), false, "table");

    expect(screen.queryByTestId("work-item-inline-state")).toBeNull();
    expect(screen.queryByTestId("work-item-inline-priority")).toBeNull();
    expect(screen.queryByTestId("work-item-inline-assignee")).toBeNull();
  });

  it("starts the avatar-only assignee name with the visible initials (WCAG 2.5.3)", () => {
    renderInline(item({ assigneeId: "person-1", assigneeName: "Riley Fox" }));
    const trigger = screen.getByTestId("work-item-inline-assignee");
    expect(trigger).toHaveTextContent("RF");
    expect(trigger).toHaveAccessibleName(/^RF .*Riley Fox$/);
  });

  it("confirms reassignment and sends the expected current holder", async () => {
    mocks.people = [{ personId: "person-2", name: "Casey Ray" }];
    renderInline(item({ assigneeId: "person-1", assigneeName: "Riley Fox" }));

    fireEvent.click(screen.getByTestId("work-item-inline-assignee"));
    fireEvent.click(
      await screen.findByTestId("work-item-inline-assignee-option-person-2"),
    );
    expect(mocks.assign).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole("button", {
        name: "workItems:journey.confirmAssignment",
      }),
    );
    await waitFor(() =>
      expect(mocks.assign).toHaveBeenCalledWith({
        key: "HELP-7",
        assigneeId: "person-2",
        expectedCurrentAssigneeId: "person-1",
      }),
    );
  });

  it("keeps all inline fields read-only for placeholder rows or denied capabilities", () => {
    const row = item({ unavailableFields: [] });
    const first = renderInline(row, true);
    expect(screen.queryByTestId("work-item-inline-state")).toBeNull();
    expect(screen.queryByTestId("work-item-inline-priority")).toBeNull();
    expect(screen.queryByTestId("work-item-inline-assignee")).toBeNull();
    expect(mocks.transition).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();

    first.unmount();
    mocks.canUpdate = false;
    mocks.canAssign = false;
    mocks.canTransition = false;
    renderInline(row);
    expect(screen.queryByTestId("work-item-inline-state")).toBeNull();
    expect(screen.queryByTestId("work-item-inline-priority")).toBeNull();
    expect(screen.queryByTestId("work-item-inline-assignee")).toBeNull();
  });

  it("VW-17: P1R2-1: choosing a state, priority or assignee in a Kaneo list row never opens the item", async () => {
    mocks.transitions = [
      {
        transitionId: "t-start",
        toStateTemplateId: "state-doing",
        toStateName: "Doing",
        toStateCategory: "started",
        notePolicy: "none",
        available: true,
        blockedBy: [],
      },
    ];
    mocks.people = [{ personId: "person-2", name: "Casey Ray" }];
    const row = item();
    const onOpenTask = vi.fn();
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
    client.setQueryData(["work-items", "detail", row.key], row);
    render(
      <QueryClientProvider client={client}>
        <WorkItemInlineFields item={row} disabled={false}>
          {(controls) => (
            <TaskRow
              task={{
                id: row.id,
                title: row.title,
                number: 7,
                description: null,
                status: "to-do",
                priority: row.priority,
                startDate: null,
                dueDate: null,
                position: 1,
                createdAt: "2026-10-01T00:00:00.000Z",
                version: row.version,
                userId: null,
                assigneeId: null,
                assigneeName: null,
                projectId: row.projectId,
                labels: [],
                externalLinks: [],
              }}
              projectSlug="HELP"
              taskIsCompleted={false}
              displayPreferences={{
                showAssignees: true,
                showPriority: true,
                showDueDates: false,
                showLabels: false,
                showTaskNumbers: true,
              }}
              onOpenTask={onOpenTask}
              t={((key: string) => key) as never}
              {...controls}
            />
          )}
        </WorkItemInlineFields>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByTestId("work-item-inline-priority"));
    const urgent = await screen.findByTestId(
      "work-item-inline-priority-option-urgent",
    );
    fireEvent.pointerDown(urgent);
    fireEvent.mouseDown(urgent);
    fireEvent.click(urgent);
    await waitFor(() =>
      expect(mocks.update).toHaveBeenCalledWith(
        expect.objectContaining({ key: "HELP-7", priority: "urgent" }),
      ),
    );
    expect(onOpenTask).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("work-item-inline-state"));
    fireEvent.click(
      await screen.findByTestId("work-item-inline-transition-t-start"),
    );
    await waitFor(() =>
      expect(mocks.transition).toHaveBeenCalledWith({
        key: "HELP-7",
        toStateTemplateId: "state-doing",
      }),
    );
    expect(onOpenTask).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("work-item-inline-assignee"));
    fireEvent.click(
      await screen.findByTestId("work-item-inline-assignee-option-person-2"),
    );
    await waitFor(() =>
      expect(mocks.assign).toHaveBeenCalledWith(
        expect.objectContaining({ key: "HELP-7", assigneeId: "person-2" }),
      ),
    );
    expect(onOpenTask).not.toHaveBeenCalled();

    // Control: a click on the row itself still opens the item.
    fireEvent.click(screen.getByText("A work item"));
    expect(onOpenTask).toHaveBeenCalledExactlyOnceWith(row.id);
  });
});
