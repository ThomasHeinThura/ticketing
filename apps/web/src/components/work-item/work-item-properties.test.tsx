import {
  QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { HttpError } from "@/lib/http-error";
import { WorkItemVersionConflictError } from "@/lib/work-item-errors";
import type { WorkItemDetailRow } from "@/types/work-item";
import { startDetailAssigneeChange } from "./detail-instant-change";
import WorkItemProperties from "./work-item-properties";

const mocks = vi.hoisted(() => ({
  labels: vi.fn(),
  update: vi.fn(),
  transition: vi.fn(),
  assign: vi.fn(),
  unassign: vi.fn(),
  children: vi.fn(),
  toastError: vi.fn(),
  canUpdate: true,
  canAssign: true,
  canTransition: true,
  canSetPriority: true,
  transitions: [] as unknown[],
  transitionsError: null as unknown,
  people: [] as unknown[],
  peopleError: null as unknown,
  requesters: [] as unknown[],
  timeZone: "UTC",
}));

vi.mock("@taskdesk/ui", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@taskdesk/ui")>();
  return {
    ...actual,
    Calendar: ({ disabled }: { disabled?: (day: Date) => boolean }) => (
      <div
        data-testid="properties-calendar"
        data-disabled-dec1={disabled?.(new Date(2026, 11, 1)) ?? false}
        data-disabled-dec2={disabled?.(new Date(2026, 11, 2)) ?? false}
        data-disabled-dec3={disabled?.(new Date(2026, 11, 3)) ?? false}
      />
    ),
  };
});
vi.mock("@/hooks/queries/config/use-instance-timezone", () => ({
  default: () => mocks.timeZone,
}));

vi.mock("./work-item-actions", () => ({ default: () => null }));
vi.mock("./work-item-parent-control", () => ({
  default: () => <div data-testid="parent-control" />,
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    // The requester row label interpolates the person; keep the name visible to queries.
    t: (key: string, options?: { name?: string }) =>
      key === "workItems:properties.requesterValue" && options?.name
        ? `${key}: ${options.name}`
        : key,
  }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));
vi.mock("@/fetchers/work-item/get-work-item-labels", () => ({
  getWorkItemLabels: mocks.labels,
}));
vi.mock("@/fetchers/work-item/update-work-item", () => ({
  default: mocks.update,
}));
vi.mock("@/fetchers/work-item/transition-work-item", () => ({
  default: mocks.transition,
}));
vi.mock("@/fetchers/work-item/assign-work-item", () => ({
  default: mocks.assign,
}));
vi.mock("@/fetchers/work-item/unassign-work-item", () => ({
  default: mocks.unassign,
}));
vi.mock("@/fetchers/work-item/get-hierarchy-children", () => ({
  getHierarchyChildren: mocks.children,
}));
vi.mock("@/lib/toast", () => ({
  toast: { error: mocks.toastError, success: vi.fn() },
}));
vi.mock("@/hooks/use-workspace-permission", () => ({
  useWorkspacePermission: () => ({
    canUpdateTasks: () => mocks.canUpdate,
    canAssignTasks: () => mocks.canAssign,
    canTransitionTasks: () => mocks.canTransition,
    canSetPriorityTasks: () => mocks.canSetPriority,
  }),
}));
vi.mock("@/hooks/queries/work-item/use-get-work-item-transitions", () => ({
  default: () => ({
    data: mocks.transitionsError ? undefined : mocks.transitions,
    error: mocks.transitionsError,
    isError: Boolean(mocks.transitionsError),
    isLoading: false,
  }),
}));
vi.mock("@/hooks/queries/work-item/use-get-assignable-people", () => ({
  default: () => ({
    data: mocks.peopleError ? undefined : mocks.people,
    error: mocks.peopleError,
    isError: Boolean(mocks.peopleError),
    isLoading: false,
  }),
}));

vi.mock("@/hooks/queries/work-item/use-get-requester-candidates", () => ({
  default: () => ({
    data: mocks.requesters,
    error: null,
    isError: false,
    isLoading: false,
  }),
}));

function item(overrides: Partial<WorkItemDetailRow> = {}) {
  return {
    key: "HELP-7",
    projectId: "p1",
    workspaceId: "w1",
    stateName: "To do",
    stateCategory: "unstarted",
    priority: "high",
    assigneeId: null,
    assigneeName: null,
    requesterId: null,
    requesterName: null,
    startDate: null,
    dueDate: null,
    version: 4,
    unavailableFields: [],
    ...overrides,
  } as unknown as WorkItemDetailRow;
}

function renderProps(node: ReactNode, seed?: WorkItemDetailRow) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  if (seed) client.setQueryData(["work-items", "detail", seed.key], seed);
  return {
    client,
    ...render(
      <QueryClientProvider client={client}>{node}</QueryClientProvider>,
    ),
  };
}

beforeEach(() => {
  mocks.labels.mockReset().mockResolvedValue([]);
  for (const fn of [
    mocks.update,
    mocks.transition,
    mocks.assign,
    mocks.unassign,
    mocks.children,
    mocks.toastError,
  ]) {
    fn.mockReset();
  }
  mocks.canUpdate = true;
  mocks.canAssign = true;
  mocks.canTransition = true;
  mocks.canSetPriority = true;
  mocks.transitions = [];
  mocks.transitionsError = null;
  mocks.people = [];
  mocks.peopleError = null;
  mocks.requesters = [];
  mocks.timeZone = "UTC";
});

describe("WorkItemProperties", () => {
  it("passes Yangon and Los Angeles start bounds to the Calendar matcher", async () => {
    mocks.timeZone = "Asia/Yangon";
    const first = renderProps(
      <WorkItemProperties
        item={item({ dueDate: "2026-12-01T22:00:00.000Z" })}
        onAccessLost={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByTestId("work-item-startDate-control"));
    let calendar = await screen.findByTestId("properties-calendar");
    expect(calendar).toHaveAttribute("data-disabled-dec1", "false");
    expect(calendar).toHaveAttribute("data-disabled-dec2", "true");

    first.unmount();
    mocks.timeZone = "America/Los_Angeles";
    renderProps(
      <WorkItemProperties
        item={item({ dueDate: "2026-12-02T02:00:00.000Z" })}
        onAccessLost={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByTestId("work-item-startDate-control"));
    calendar = await screen.findByTestId("properties-calendar");
    expect(calendar).toHaveAttribute("data-disabled-dec2", "false");
    expect(calendar).toHaveAttribute("data-disabled-dec3", "true");
  });

  it("passes Yangon due bounds to the Calendar matcher", async () => {
    mocks.timeZone = "Asia/Yangon";
    renderProps(
      <WorkItemProperties
        item={item({
          startDate: "2026-12-01T12:00:00.000Z",
          dueDate: "2026-12-05T22:00:00.000Z",
        })}
        onAccessLost={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByTestId("work-item-dueDate-control"));
    const calendar = await screen.findByTestId("properties-calendar");
    expect(calendar).toHaveAttribute("data-disabled-dec1", "true");
    expect(calendar).toHaveAttribute("data-disabled-dec2", "false");
  });

  it("preserves the original property groups and labels while archived controls are disabled", async () => {
    mocks.labels.mockResolvedValue([
      { id: "label-1", name: "Support", color: "teal", assigned: true },
    ]);
    renderProps(
      <WorkItemProperties item={item()} readOnly onAccessLost={vi.fn()} />,
    );
    expect(screen.getByTestId("work-item-state-control")).toBeDisabled();
    expect(screen.getByTestId("work-item-priority-control")).toBeDisabled();
    expect(screen.getByTestId("work-item-assignee-control")).toBeDisabled();
    expect(await screen.findByText("Support")).toBeVisible();
    // WCAG 2.5.3: the visible label names are part of the accessible name.
    expect(
      screen.getByRole("button", {
        name: /^tasksExtra:properties\.labels(:|$)/,
      }),
    ).toHaveAccessibleName("tasksExtra:properties.labels: Support");
    expect(
      screen.getByRole("button", {
        name: /^tasksExtra:properties\.labels(:|$)/,
      }),
    ).toBeDisabled();
    expect(screen.getByTestId("parent-control")).toBeInTheDocument();
    for (const copy of screen.getAllByRole("button", {
      name: "workItems:properties.copyLink",
    }))
      expect(copy).toBeEnabled();
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it("adds and removes a catalogue label with versioned writes", async () => {
    mocks.labels.mockResolvedValue([
      { id: "label-1", name: "Support", color: "teal", assigned: false },
    ]);
    mocks.update.mockImplementation(async (input) => {
      mocks.labels.mockResolvedValue([
        {
          id: "label-1",
          name: "Support",
          color: "teal",
          assigned: input.labelIds.length > 0,
        },
      ]);
      return { key: "HELP-7", version: input.version + 1 };
    });
    renderProps(<WorkItemProperties item={item()} onAccessLost={vi.fn()} />);
    const trigger = screen.getByRole("button", {
      name: /^tasksExtra:properties\.labels(:|$)/,
    });
    await waitFor(() => expect(trigger).toBeEnabled());
    expect(screen.getByTestId("work-item-labels-group")).toContainElement(
      trigger,
    );
    expect(
      screen.getByTestId("work-item-property-controls"),
    ).not.toContainElement(trigger);
    fireEvent.click(trigger);
    fireEvent.click(
      await screen.findByRole("checkbox", {
        name: /^Support\s*settings:projectLabels\.workspaceScope$/,
      }),
    );
    await waitFor(() =>
      expect(mocks.update).toHaveBeenCalledWith({
        key: "HELP-7",
        version: 4,
        labelIds: ["label-1"],
      }),
    );
    await waitFor(() =>
      expect(
        screen.getByRole("checkbox", {
          name: /^Support\s*settings:projectLabels\.workspaceScope$/,
        }),
      ).toBeChecked(),
    );
    await waitFor(() =>
      expect(
        screen.getByRole("checkbox", {
          name: /^Support\s*settings:projectLabels\.workspaceScope$/,
        }),
      ).toBeEnabled(),
    );
    fireEvent.click(
      screen.getByRole("checkbox", {
        name: /^Support\s*settings:projectLabels\.workspaceScope$/,
      }),
    );
    await waitFor(() =>
      expect(mocks.update).toHaveBeenLastCalledWith({
        key: "HELP-7",
        version: 5,
        labelIds: [],
      }),
    );
  });

  it("distinguishes equal names in workspace and project catalogues", async () => {
    mocks.labels.mockResolvedValue([
      {
        id: "workspace-label",
        name: "Support",
        color: "teal",
        assigned: false,
        projectId: null,
      },
      {
        id: "project-label",
        name: "Support",
        color: "teal",
        assigned: false,
        projectId: "project-1",
      },
    ]);
    mocks.update.mockResolvedValue({ key: "HELP-7", version: 5 });
    renderProps(<WorkItemProperties item={item()} onAccessLost={vi.fn()} />);
    const trigger = screen.getByRole("button", {
      name: /^tasksExtra:properties\.labels(:|$)/,
    });
    await waitFor(() => expect(trigger).toBeEnabled());
    fireEvent.click(trigger);
    expect(
      await screen.findByRole("checkbox", {
        name: /^Support\s*settings:projectLabels\.workspaceScope$/,
      }),
    ).toBeVisible();
    fireEvent.click(
      await screen.findByRole("checkbox", {
        name: /^Support\s*settings:projectLabels\.projectScope$/,
      }),
    );
    await waitFor(() =>
      expect(mocks.update).toHaveBeenCalledWith({
        key: "HELP-7",
        version: 4,
        labelIds: ["project-label"],
      }),
    );
  });

  it("keeps several visible label names, space separated, inside the accessible name", async () => {
    mocks.labels.mockResolvedValue([
      { id: "label-1", name: "Support", color: "teal", assigned: true },
      { id: "label-2", name: "Billing", color: "blue", assigned: true },
    ]);
    renderProps(<WorkItemProperties item={item()} onAccessLost={vi.fn()} />);
    const trigger = await screen.findByRole("button", {
      name: /^tasksExtra:properties\.labels: Support/,
    });
    expect(trigger.textContent).toContain("Support Billing");
    expect(trigger).toHaveAccessibleName(
      "tasksExtra:properties.labels: Support Billing",
    );
  });

  it("shows existing labels without offering edits to a read-only actor", async () => {
    mocks.canUpdate = false;
    mocks.labels.mockResolvedValue([
      { id: "label-1", name: "Support", color: "teal", assigned: true },
    ]);
    renderProps(<WorkItemProperties item={item()} onAccessLost={vi.fn()} />);
    expect(await screen.findByText("Support")).toBeVisible();
    expect(
      screen.getByRole("button", {
        name: /^tasksExtra:properties\.labels(:|$)/,
      }),
    ).toBeDisabled();
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it("uses the existing conflict notice for concurrent label edits", async () => {
    mocks.labels.mockResolvedValue([
      { id: "label-1", name: "Support", color: "teal", assigned: false },
    ]);
    mocks.update.mockRejectedValue(new WorkItemVersionConflictError(4, 5));
    renderProps(<WorkItemProperties item={item()} onAccessLost={vi.fn()} />);
    const trigger = screen.getByRole("button", {
      name: /^tasksExtra:properties\.labels(:|$)/,
    });
    await waitFor(() => expect(trigger).toBeEnabled());
    fireEvent.click(trigger);
    fireEvent.click(
      await screen.findByRole("checkbox", {
        name: /^Support\s*settings:projectLabels\.workspaceScope$/,
      }),
    );
    expect(await screen.findByTestId("work-item-conflict")).toBeVisible();
  });

  it("saves a priority with the item's version", async () => {
    mocks.update.mockResolvedValue({});
    renderProps(<WorkItemProperties item={item()} onAccessLost={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: /High/ }));
    fireEvent.click(
      await screen.findByRole("menuitemradio", { name: /Urgent/ }),
    );
    await waitFor(() =>
      expect(mocks.update).toHaveBeenCalledWith({
        key: "HELP-7",
        version: 4,
        priority: "urgent",
      }),
    );
  });

  it("shows a version conflict inline with a way to reload the latest", async () => {
    mocks.update.mockRejectedValue(new WorkItemVersionConflictError(4, 5));
    renderProps(<WorkItemProperties item={item()} onAccessLost={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: /High/ }));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /Low/ }));
    const notice = await screen.findByTestId("work-item-conflict");
    expect(notice).toHaveTextContent("workItems:properties.conflict");
    expect(mocks.toastError).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole("button", { name: "workItems:properties.reloadLatest" }),
    );
    expect(screen.queryByTestId("work-item-conflict")).toBeNull();
  });

  it("sends the version the last save returned, not the one it rendered with", async () => {
    mocks.update
      .mockResolvedValueOnce({ key: "HELP-7", version: 5, priority: "low" })
      .mockResolvedValueOnce({ key: "HELP-7", version: 6, priority: "urgent" });
    const current = item();
    renderProps(
      <WorkItemProperties item={current} onAccessLost={vi.fn()} />,
      current,
    );
    fireEvent.click(screen.getByTestId("work-item-priority-control"));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /Low/ }));
    await waitFor(() =>
      expect(
        screen.queryByRole("menuitemradio", { name: /Urgent/ }),
      ).toBeNull(),
    );
    // The row still renders version 4 (no refetch has landed); the save must not.
    fireEvent.click(screen.getByTestId("work-item-priority-control"));
    fireEvent.click(
      await screen.findByRole("menuitemradio", { name: /Urgent/ }),
    );
    await waitFor(() => expect(mocks.update).toHaveBeenCalledTimes(2));
    expect(mocks.update.mock.calls[0]?.[0]).toMatchObject({ version: 4 });
    expect(mocks.update.mock.calls[1]?.[0]).toMatchObject({ version: 5 });
  });

  it("re-renders with the merged cache value and keeps saving with the newest version", async () => {
    mocks.update
      .mockResolvedValueOnce({ key: "HELP-7", version: 5, priority: "low" })
      .mockResolvedValueOnce({ key: "HELP-7", version: 6, priority: "urgent" });
    const current = item();
    const { client, rerender } = renderProps(
      <WorkItemProperties item={current} onAccessLost={vi.fn()} />,
      current,
    );
    const detailKey = ["work-items", "detail", "HELP-7"];
    fireEvent.click(screen.getByTestId("work-item-priority-control"));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /Low/ }));
    await waitFor(() =>
      expect(client.getQueryData<WorkItemDetailRow>(detailKey)).toMatchObject({
        version: 5,
        priority: "low",
      }),
    );
    const merged = client.getQueryData<WorkItemDetailRow>(
      detailKey,
    ) as WorkItemDetailRow;
    rerender(
      <QueryClientProvider client={client}>
        <WorkItemProperties item={merged} onAccessLost={vi.fn()} />
      </QueryClientProvider>,
    );
    expect(screen.getByTestId("work-item-priority-control")).toHaveTextContent(
      "Low",
    );
    // A refetch that left before the save lands late with the old version.
    client.setQueryData(detailKey, current);
    fireEvent.click(screen.getByTestId("work-item-priority-control"));
    fireEvent.click(
      await screen.findByRole("menuitemradio", { name: /Urgent/ }),
    );
    await waitFor(() => expect(mocks.update).toHaveBeenCalledTimes(2));
    expect(mocks.update.mock.calls[1]?.[0]).toMatchObject({
      version: 5,
      priority: "urgent",
    });
  });

  it("keeps priority read-only without work_item:set_priority", () => {
    mocks.canSetPriority = false;
    renderProps(<WorkItemProperties item={item()} onAccessLost={vi.fn()} />);
    fireEvent.click(screen.getByTestId("work-item-priority-control"));
    expect(screen.queryByRole("menuitemradio", { name: /Urgent/ })).toBeNull();
  });

  it("shows an unavailable field read-only with its badge", () => {
    renderProps(
      <WorkItemProperties
        item={item({ unavailableFields: ["priority", "dueDate", "stateName"] })}
        onAccessLost={vi.fn()}
      />,
    );
    for (const field of ["priority", "dueDate", "stateName"]) {
      expect(
        screen.getByTestId(`work-item-${field}-unavailable`),
      ).toHaveTextContent("workItemExtras:detail.unavailable");
    }
    expect(screen.queryByTestId("work-item-priority-control")).toBeNull();
    expect(screen.queryByTestId("work-item-state-control")).toBeNull();
    expect(screen.queryByTestId("work-item-dueDate-control")).toBeNull();
    expect(screen.getByTestId("work-item-startDate-control")).toBeEnabled();
  });

  it("treats a 404 from the transitions query as access lost", async () => {
    mocks.transitionsError = new HttpError(404, "gone");
    const onAccessLost = vi.fn();
    renderProps(
      <WorkItemProperties item={item()} onAccessLost={onAccessLost} />,
    );
    await waitFor(() => expect(onAccessLost).toHaveBeenCalled());
  });

  it("opens the status moves from the keyboard and moves between them with the arrow keys", async () => {
    mocks.transitions = ["In progress", "Review"].map((name, index) => ({
      transitionId: `t${index}`,
      toStateId: "target-state",
      toStateTemplateId: `tpl-${index}`,
      toStateName: name,
      notePolicy: "none",
      available: true,
      blockedBy: [],
    }));
    renderProps(<WorkItemProperties item={item()} onAccessLost={vi.fn()} />);
    const trigger = screen.getByTestId("work-item-state-control");
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const first = await screen.findByRole("menuitem", { name: /In progress/ });
    await waitFor(() => expect(first).toHaveFocus());
    fireEvent.keyDown(first, { key: "ArrowDown" });
    await waitFor(() =>
      expect(screen.getByRole("menuitem", { name: /Review/ })).toHaveFocus(),
    );
    fireEvent.keyDown(document.activeElement as Element, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it("returns focus to the status trigger when the note popover closes", async () => {
    mocks.transitions = [
      {
        transitionId: "t-note",
        toStateId: "target-state",
        toStateTemplateId: "tpl-review",
        toStateName: "Review",
        notePolicy: "required",
        available: false,
        blockedBy: [{ reasonCode: "note.required" }],
      },
    ];
    renderProps(<WorkItemProperties item={item()} onAccessLost={vi.fn()} />);
    const trigger = screen.getByTestId("work-item-state-control");
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole("menuitem", { name: /Review/ }));
    const note = await screen.findByLabelText(
      "workItems:properties.transitionNote",
    );
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    fireEvent.keyDown(note, { key: "Escape" });
    await waitFor(() =>
      expect(
        screen.queryByLabelText("workItems:properties.transitionNote"),
      ).toBeNull(),
    );
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it("gives a refused transition its specific message", async () => {
    mocks.transition.mockRejectedValue(new HttpError(422, "blocked"));
    mocks.transitions = [
      {
        transitionId: "t1",
        toStateId: "target-state",
        toStateTemplateId: "tpl-progress",
        toStateName: "In progress",
        notePolicy: "none",
        available: true,
        blockedBy: [],
      },
    ];
    renderProps(<WorkItemProperties item={item()} onAccessLost={vi.fn()} />);
    fireEvent.click(screen.getByTestId("work-item-state-control"));
    fireEvent.click(
      await screen.findByRole("menuitem", { name: /In progress/ }),
    );
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        "workItems:journey.transitionUnavailable",
      ),
    );
  });

  it("disables an unavailable transition even when it gives no reason", async () => {
    mocks.transitions = [
      {
        transitionId: "t9",
        toStateId: "target-state",
        toStateTemplateId: "tpl-held",
        toStateName: "Held",
        notePolicy: "none",
        available: false,
        blockedBy: [],
      },
    ];
    renderProps(<WorkItemProperties item={item()} onAccessLost={vi.fn()} />);
    fireEvent.click(screen.getByTestId("work-item-state-control"));
    const held = await screen.findByRole("menuitem", { name: /Held/ });
    expect(held).toHaveAttribute("aria-disabled", "true");
    expect(held).toHaveTextContent("workItems:journey.reasonUnknown");
  });

  it("moves with an optional note left empty, sending no note", async () => {
    mocks.transition.mockResolvedValue({ key: "HELP-7", version: 5 });
    mocks.transitions = [
      {
        transitionId: "t4",
        toStateId: "target-state",
        toStateTemplateId: "tpl-review",
        toStateName: "Review",
        notePolicy: "optional",
        available: true,
        blockedBy: [],
      },
    ];
    renderProps(<WorkItemProperties item={item()} onAccessLost={vi.fn()} />);
    fireEvent.click(screen.getByTestId("work-item-state-control"));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Review/ }));
    const move = screen.getByRole("button", {
      name: "workItems:properties.move",
    });
    expect(move).toBeEnabled();
    fireEvent.click(move);
    await waitFor(() =>
      expect(mocks.transition.mock.calls[0]?.[0]).toEqual({
        key: "HELP-7",
        toStateTemplateId: "tpl-review",
      }),
    );
    expect(await screen.findByTestId("work-item-status")).toHaveTextContent(
      "workItems:journey.transitionDone",
    );
  });

  it("treats a 404 from any change as access lost", async () => {
    mocks.update.mockRejectedValue(new HttpError(404, "gone"));
    const onAccessLost = vi.fn();
    renderProps(
      <WorkItemProperties item={item()} onAccessLost={onAccessLost} />,
    );
    fireEvent.click(screen.getByRole("button", { name: /High/ }));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /Low/ }));
    await waitFor(() => expect(onAccessLost).toHaveBeenCalledTimes(1));
  });

  it("moves through an available transition and disables a blocked one with its reason", async () => {
    mocks.transition.mockResolvedValue({});
    mocks.transitions = [
      {
        transitionId: "t1",
        toStateId: "target-state",
        toStateTemplateId: "tpl-progress",
        toStateName: "In progress",
        notePolicy: "none",
        available: true,
        blockedBy: [],
      },
      {
        transitionId: "t2",
        toStateId: "target-state",
        toStateTemplateId: "tpl-done",
        toStateName: "Done",
        notePolicy: "none",
        available: false,
        blockedBy: [{ kind: "approval", reasonCode: "approval.pending" }],
      },
    ];
    renderProps(<WorkItemProperties item={item()} onAccessLost={vi.fn()} />);
    fireEvent.click(screen.getByTestId("work-item-state-control"));
    const blocked = await screen.findByRole("menuitem", { name: /Done/ });
    expect(blocked).toHaveAttribute("aria-disabled", "true");
    expect(blocked).toHaveTextContent(
      "workItems:journey.reasonApprovalPending",
    );
    fireEvent.click(screen.getByRole("menuitem", { name: /In progress/ }));
    await waitFor(() =>
      expect(mocks.transition.mock.calls[0]?.[0]).toEqual({
        key: "HELP-7",
        toStateTemplateId: "tpl-progress",
      }),
    );
  });

  it("asks for the note a transition requires before moving", async () => {
    mocks.transition.mockResolvedValue({});
    mocks.transitions = [
      {
        transitionId: "t3",
        toStateId: "target-state",
        toStateTemplateId: "tpl-closed",
        toStateName: "Closed",
        notePolicy: "required",
        available: false,
        blockedBy: [{ kind: "note", reasonCode: "note.required" }],
      },
    ];
    renderProps(<WorkItemProperties item={item()} onAccessLost={vi.fn()} />);
    fireEvent.click(screen.getByTestId("work-item-state-control"));
    fireEvent.click(await screen.findByRole("menuitem", { name: /Closed/ }));
    const move = screen.getByRole("button", {
      name: "workItems:properties.move",
    });
    expect(move).toBeDisabled();
    fireEvent.change(
      screen.getByLabelText("workItems:properties.transitionNote"),
      { target: { value: "Resolved by reset" } },
    );
    fireEvent.click(move);
    await waitFor(() =>
      expect(mocks.transition.mock.calls[0]?.[0]).toEqual({
        key: "HELP-7",
        toStateTemplateId: "tpl-closed",
        note: "Resolved by reset",
      }),
    );
  });

  describe("RH-10 / WI-18: closing a parent with open children", () => {
    const openChildren = () =>
      mocks.children.mockResolvedValue({
        data: [
          {
            key: "HELP-8",
            title: "Open child",
            stateName: "In progress",
            stateCategory: "started",
          },
        ],
        progress: { total: 1, completed: 0 },
      });
    const closeOffer = (notePolicy: "none" | "required") => [
      {
        transitionId: "close",
        toStateId: "target-state",
        toStateTemplateId: "tpl-done",
        toStateName: "Done",
        toStateCategory: "completed",
        notePolicy,
        available: notePolicy === "none",
        blockedBy:
          notePolicy === "none"
            ? []
            : [{ kind: "note", reasonCode: "note.required" }],
      },
    ];

    it("lists the open children and moves only after confirming, without touching them", async () => {
      openChildren();
      mocks.transition.mockResolvedValue({});
      mocks.transitions = closeOffer("none");
      renderProps(<WorkItemProperties item={item()} onAccessLost={vi.fn()} />);
      fireEvent.click(screen.getByTestId("work-item-state-control"));
      fireEvent.click(await screen.findByRole("menuitem", { name: /Done/ }));
      expect(
        await screen.findByTestId("open-children-warning"),
      ).toHaveTextContent("workItems:openChildren.item");
      expect(mocks.transition).not.toHaveBeenCalled();
      fireEvent.click(
        screen.getByRole("button", { name: "workItems:openChildren.confirm" }),
      );
      await waitFor(() =>
        expect(mocks.transition.mock.calls[0]?.[0]).toEqual({
          key: "HELP-7",
          toStateTemplateId: "tpl-done",
        }),
      );
    });

    it("cancelling leaves the item where it is", async () => {
      openChildren();
      mocks.transitions = closeOffer("none");
      renderProps(<WorkItemProperties item={item()} onAccessLost={vi.fn()} />);
      fireEvent.click(screen.getByTestId("work-item-state-control"));
      fireEvent.click(await screen.findByRole("menuitem", { name: /Done/ }));
      await screen.findByTestId("open-children-warning");
      fireEvent.click(
        screen.getByRole("button", { name: "common:actions.cancel" }),
      );
      await waitFor(() =>
        expect(screen.queryByTestId("open-children-warning")).toBeNull(),
      );
      expect(mocks.transition).not.toHaveBeenCalled();
    });

    it("a close that needs a note still reaches the note form after confirming", async () => {
      openChildren();
      mocks.transition.mockResolvedValue({});
      mocks.transitions = closeOffer("required");
      renderProps(<WorkItemProperties item={item()} onAccessLost={vi.fn()} />);
      fireEvent.click(screen.getByTestId("work-item-state-control"));
      fireEvent.click(await screen.findByRole("menuitem", { name: /Done/ }));
      await screen.findByTestId("open-children-warning");
      fireEvent.click(
        screen.getByRole("button", { name: "workItems:openChildren.confirm" }),
      );
      expect(
        await screen.findByLabelText("workItems:properties.transitionNote"),
      ).toBeInTheDocument();
    });

    it("does not ask when nothing below is open", async () => {
      mocks.children.mockResolvedValue({
        data: [],
        progress: { total: 0, completed: 0 },
      });
      mocks.transition.mockResolvedValue({});
      mocks.transitions = closeOffer("none");
      renderProps(<WorkItemProperties item={item()} onAccessLost={vi.fn()} />);
      fireEvent.click(screen.getByTestId("work-item-state-control"));
      fireEvent.click(await screen.findByRole("menuitem", { name: /Done/ }));
      await waitFor(() => expect(mocks.transition).toHaveBeenCalledTimes(1));
      expect(screen.queryByTestId("open-children-warning")).toBeNull();
    });
  });

  it("blocks both controls while another item write is pending, without queuing a choice", async () => {
    const original = item({
      assigneeId: "person-1",
      assigneeName: "Riley Fox",
    });
    const { client } = renderProps(
      <WorkItemProperties item={original} onAccessLost={vi.fn()} />,
      original,
    );
    let release = () => {};
    const blocker = client.getMutationCache().build(client, {
      scope: { id: "work-item:HELP-7" },
      mutationFn: () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    });
    const pending = blocker.execute(undefined);
    await waitFor(() =>
      expect(screen.getByTestId("work-item-assignee-control")).toHaveAttribute(
        "aria-disabled",
        "true",
      ),
    );
    expect(screen.getByTestId("work-item-state-control")).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    fireEvent.click(screen.getByTestId("work-item-assignee-control"));
    expect(screen.queryByRole("button", { name: /Casey Ray/ })).toBeNull();
    expect(mocks.assign).not.toHaveBeenCalled();
    expect(mocks.unassign).not.toHaveBeenCalled();
    release();
    await pending;
    await waitFor(() =>
      expect(
        screen.getByTestId("work-item-assignee-control"),
      ).not.toHaveAttribute("aria-disabled"),
    );
    expect(screen.getByTestId("work-item-state-control")).not.toHaveAttribute(
      "aria-disabled",
    );
  });

  it.each([true, false])(
    "update-only caller can unassign only their own item (self: %s)",
    async (self) => {
      mocks.canAssign = false;
      mocks.people = [{ personId: "person-self", name: "Me" }];
      const current = item({
        assigneeId: self ? "person-self" : "person-other",
        assigneeName: "Holder",
      });
      renderProps(<WorkItemProperties item={current} onAccessLost={vi.fn()} />);
      fireEvent.click(screen.getByTestId("work-item-assignee-control"));
      await screen.findByRole("button", { name: /Me/u });
      const button = screen.queryByRole("button", {
        name: "workItems:detail.unassigned",
      });
      if (self) expect(button).toBeEnabled();
      else expect(button).toBeNull();
    },
  );

  it("asks before taking work from its current holder, then assigns with that holder", async () => {
    mocks.assign.mockResolvedValue({ key: "HELP-7", version: 5 });
    mocks.people = [{ personId: "person-2", name: "Casey Ray" }];
    renderProps(
      <WorkItemProperties
        item={item({ assigneeId: "person-1", assigneeName: "Riley Fox" })}
        onAccessLost={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Riley Fox/ }));
    fireEvent.click(await screen.findByRole("button", { name: /Casey Ray/ }));
    expect(mocks.assign).not.toHaveBeenCalled();
    expect(
      screen.getByText("workItems:journey.confirmReassignDescription"),
    ).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", {
        name: "workItems:journey.confirmAssignment",
      }),
    );
    await waitFor(() =>
      expect(mocks.assign.mock.calls[0]?.[0]).toEqual({
        key: "HELP-7",
        assigneeId: "person-2",
        expectedCurrentAssigneeId: "person-1",
      }),
    );
  });

  it("assigns an unassigned item without asking", async () => {
    mocks.assign.mockResolvedValue({ key: "HELP-7", version: 5 });
    mocks.people = [{ personId: "person-2", name: "Casey Ray" }];
    renderProps(<WorkItemProperties item={item()} onAccessLost={vi.fn()} />);
    fireEvent.click(screen.getByTestId("work-item-assignee-control"));
    fireEvent.click(await screen.findByRole("button", { name: /Casey Ray/ }));
    await waitFor(() =>
      expect(mocks.assign.mock.calls[0]?.[0]).toEqual({
        key: "HELP-7",
        assigneeId: "person-2",
        expectedCurrentAssigneeId: null,
      }),
    );
  });

  it("cancels a take-over without assigning", async () => {
    mocks.people = [{ personId: "person-2", name: "Casey Ray" }];
    renderProps(
      <WorkItemProperties
        item={item({ assigneeId: "person-1", assigneeName: "Riley Fox" })}
        onAccessLost={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Riley Fox/ }));
    fireEvent.click(await screen.findByRole("button", { name: /Casey Ray/ }));
    fireEvent.click(
      screen.getByRole("button", { name: "workItems:journey.cancel" }),
    );
    expect(
      await screen.findByRole("button", { name: /Casey Ray/ }),
    ).toBeInTheDocument();
    expect(mocks.assign).not.toHaveBeenCalled();
  });

  it("names a customer as requester with the item's version, then shows the name (A-03)", async () => {
    mocks.update.mockResolvedValue({ key: "HELP-7", version: 5 });
    mocks.requesters = [
      {
        personId: "cust-1",
        name: "Alice Customer",
        email: "alice@example.test",
      },
      { personId: "cust-2", name: null, email: "bob@example.test" },
    ];
    const seed = item();
    renderProps(
      <WorkItemProperties item={seed} onAccessLost={vi.fn()} />,
      seed,
    );
    const trigger = screen.getByTestId("work-item-requester-control");
    expect(trigger).toHaveTextContent("workItems:properties.noRequester");
    fireEvent.click(trigger);
    // The search narrows the organisation's customers by name or email.
    fireEvent.change(
      screen.getByRole("textbox", {
        name: "workItems:properties.requesterSearch",
      }),
      { target: { value: "bob" } },
    );
    expect(screen.queryByRole("button", { name: /Alice Customer/ })).toBeNull();
    fireEvent.change(
      screen.getByRole("textbox", {
        name: "workItems:properties.requesterSearch",
      }),
      { target: { value: "" } },
    );
    fireEvent.click(screen.getByRole("button", { name: /Alice Customer/ }));
    await waitFor(() =>
      expect(mocks.update).toHaveBeenCalledWith({
        key: "HELP-7",
        version: 4,
        requesterId: "cust-1",
      }),
    );
  });

  it("clears the requester", async () => {
    mocks.update.mockResolvedValue({ key: "HELP-7", version: 5 });
    renderProps(
      <WorkItemProperties
        item={item({ requesterId: "cust-1", requesterName: "Alice Customer" })}
        onAccessLost={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Alice Customer/ }));
    expect(
      await screen.findByText("workItems:properties.noCustomers"),
    ).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "workItems:properties.noRequester" }),
    );
    await waitFor(() =>
      expect(mocks.update).toHaveBeenCalledWith({
        key: "HELP-7",
        version: 4,
        requesterId: null,
      }),
    );
  });

  it("shows the requester read-only without work_item:update", () => {
    mocks.canUpdate = false;
    renderProps(
      <WorkItemProperties
        item={item({ requesterId: "cust-1", requesterName: "Alice Customer" })}
        onAccessLost={vi.fn()}
      />,
    );
    const requester = screen.getByTestId("work-item-requester-control");
    // Plain text, labelled as the requester (it sits directly under Assignee).
    expect(requester).toHaveTextContent(
      "workItems:properties.requesterValue: Alice Customer",
    );
    expect(requester.tagName).toBe("DIV");
    expect(screen.queryByRole("button", { name: /Alice Customer/ })).toBeNull();
    fireEvent.click(requester);
    expect(
      screen.queryByRole("textbox", {
        name: "workItems:properties.requesterSearch",
      }),
    ).toBeNull();
  });

  it("names the editable requester row as the requester", () => {
    renderProps(
      <WorkItemProperties
        item={item({ requesterId: "cust-1", requesterName: "Alice Customer" })}
        onAccessLost={vi.fn()}
      />,
    );
    expect(
      screen.getByRole("button", {
        name: "workItems:properties.requesterValue: Alice Customer",
      }),
    ).toBeEnabled();
  });

  it("shows every property read-only to a role that cannot change them", () => {
    mocks.canUpdate = false;
    mocks.canAssign = false;
    mocks.canTransition = false;
    renderProps(
      <WorkItemProperties
        item={item({ dueDate: "2026-11-20T00:00:00.000Z" })}
        onAccessLost={vi.fn()}
      />,
    );
    // Read-only rows are text, not enabled buttons that do nothing: no button role, no
    // tab stop, no pointer.
    for (const control of [
      "state",
      "priority",
      "assignee",
      "requester",
      "startDate",
      "dueDate",
    ]) {
      const row = screen.getByTestId(`work-item-${control}-control`);
      expect(row.tagName).toBe("DIV");
      expect(row).not.toHaveAttribute("tabindex");
      expect(row).toHaveAttribute("data-read-only", "true");
      expect(row).toHaveClass("cursor-default");
    }
    expect(screen.queryByRole("button", { name: /High/ })).toBeNull();
    fireEvent.click(screen.getByTestId("work-item-priority-control"));
    expect(screen.queryByRole("menuitemradio", { name: /Urgent/ })).toBeNull();
    fireEvent.click(screen.getByTestId("work-item-state-control"));
    expect(screen.queryByText("workItems:properties.noTransitions")).toBeNull();
  });

  it("keeps every property row within the strip at phone width", () => {
    renderProps(<WorkItemProperties item={item()} onAccessLost={vi.fn()} />);
    // A fieldset's UA min-inline-size is min-content; without min-w-0 the strip overflowed
    // left of the viewport beside the copy-link button at 375px.
    expect(screen.getByTestId("work-item-property-controls")).toHaveClass(
      "min-w-0",
    );
    for (const control of ["state", "priority", "assignee", "requester"]) {
      expect(screen.getByTestId(`work-item-${control}-control`)).toHaveClass(
        "min-w-0",
        "max-w-full",
      );
    }
  });
});

describe("original numbered property shortcuts", () => {
  it("uses original priority order, exposes numbered hints, ignores modified keys and submits once while pending", async () => {
    let finish: ((result: unknown) => void) | undefined;
    mocks.update.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    renderProps(<WorkItemProperties item={item()} onAccessLost={vi.fn()} />);
    fireEvent.keyDown(document.body, { key: "5" });
    expect(mocks.update).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("work-item-priority-control"));
    const urgent = await screen.findByRole("menuitemradio", { name: /Urgent/ });
    expect(
      urgent.querySelector('[aria-hidden="true"]:last-child'),
    ).toHaveTextContent("5");
    fireEvent.keyDown(document.body, { key: "5", ctrlKey: true });
    fireEvent.keyDown(document.body, { key: "5", isComposing: true });
    expect(mocks.update).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: "5" });
    fireEvent.keyDown(document.body, { key: "2" });
    await waitFor(() =>
      expect(mocks.update).toHaveBeenCalledExactlyOnceWith({
        key: "HELP-7",
        version: 4,
        priority: "urgent",
      }),
    );
    finish?.({ key: "HELP-7", version: 5 });
  });
  it("maps one to no priority with the current version", async () => {
    mocks.update.mockResolvedValue({ key: "HELP-7", version: 5 });
    renderProps(<WorkItemProperties item={item()} onAccessLost={vi.fn()} />);
    fireEvent.click(screen.getByTestId("work-item-priority-control"));
    fireEvent.keyDown(document.body, { key: "1" });
    await waitFor(() =>
      expect(mocks.update).toHaveBeenCalledWith({
        key: "HELP-7",
        version: 4,
        priority: null,
      }),
    );
  });
  it("keeps blocked state indices fixed and opens the existing required note flow", async () => {
    mocks.transitions = [
      {
        transitionId: "blocked",
        toStateId: "target-state",
        toStateTemplateId: "blocked-template",
        toStateName: "CAB done",
        notePolicy: "none",
        available: false,
        blockedBy: [{ reasonCode: "approval.pending" }],
      },
      {
        transitionId: "note",
        toStateId: "target-state",
        toStateTemplateId: "note-template",
        toStateName: "Close with note",
        notePolicy: "required",
        available: false,
        blockedBy: [{ reasonCode: "note.required" }],
      },
    ];
    mocks.transition.mockResolvedValue({});
    renderProps(<WorkItemProperties item={item()} onAccessLost={vi.fn()} />);
    fireEvent.click(screen.getByTestId("work-item-state-control"));
    await screen.findByRole("menuitem", { name: /CAB done/ });
    fireEvent.keyDown(document.body, { key: "1" });
    expect(mocks.transition).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: "2" });
    const note = screen.getByLabelText("workItems:properties.transitionNote");
    fireEvent.keyDown(document.body, { key: "2" });
    expect(mocks.transition).not.toHaveBeenCalled();
    fireEvent.change(note, { target: { value: "Actual resolution" } });
    fireEvent.click(
      screen.getByRole("button", { name: "workItems:properties.move" }),
    );
    await waitFor(() =>
      expect(mocks.transition).toHaveBeenCalledWith({
        key: "HELP-7",
        toStateTemplateId: "note-template",
        note: "Actual resolution",
      }),
    );
  });
  it("uses a permitted state offer rather than a state alias", async () => {
    mocks.transitions = [
      {
        transitionId: "edge",
        toStateId: "target-state",
        toStateTemplateId: "actual-template",
        toStateName: "Actual next",
        notePolicy: "none",
        available: true,
        blockedBy: [],
      },
    ];
    mocks.transition.mockResolvedValue({});
    renderProps(<WorkItemProperties item={item()} onAccessLost={vi.fn()} />);
    fireEvent.click(screen.getByTestId("work-item-state-control"));
    fireEvent.keyDown(document.body, { key: "1" });
    await waitFor(() =>
      expect(mocks.transition).toHaveBeenCalledExactlyOnceWith({
        key: "HELP-7",
        toStateTemplateId: "actual-template",
      }),
    );
  });
  it("requires holder confirmation for numbered assignment and disables numbers inside that step", async () => {
    mocks.people = [{ personId: "person-2", name: "Casey Ray" }];
    mocks.assign.mockResolvedValue({ key: "HELP-7", version: 5 });
    renderProps(
      <WorkItemProperties
        item={item({ assigneeId: "person-1", assigneeName: "Riley" })}
        onAccessLost={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByTestId("work-item-assignee-control"));
    fireEvent.keyDown(document.body, { key: "2" });
    const confirm = screen.getByRole("button", {
      name: "workItems:journey.confirmAssignment",
    });
    fireEvent.keyDown(document.body, { key: "1" });
    fireEvent.keyDown(document.body, { key: "2" });
    expect(mocks.assign).not.toHaveBeenCalled();
    expect(mocks.unassign).not.toHaveBeenCalled();
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(mocks.assign).toHaveBeenCalledExactlyOnceWith({
        key: "HELP-7",
        assigneeId: "person-2",
        expectedCurrentAssigneeId: "person-1",
      }),
    );
  });
  it("does not use unassigned shortcut to clear somebody else's assignment for update-only actors", async () => {
    mocks.canAssign = false;
    mocks.people = [{ personId: "self", name: "Me" }];
    renderProps(
      <WorkItemProperties
        item={item({ assigneeId: "another", assigneeName: "Another" })}
        onAccessLost={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByTestId("work-item-assignee-control"));
    fireEvent.keyDown(document.body, { key: "1" });
    expect(mocks.unassign).not.toHaveBeenCalled();
  });
  it("cleans open shortcuts when item and project context change", async () => {
    const { client, rerender } = renderProps(
      <WorkItemProperties item={item()} onAccessLost={vi.fn()} />,
    );
    fireEvent.click(screen.getByTestId("work-item-priority-control"));
    await screen.findByRole("menuitemradio", { name: /Urgent/ });
    rerender(
      <QueryClientProvider client={client}>
        <WorkItemProperties
          item={item({ key: "OTHER-1", projectId: "p2", workspaceId: "w2" })}
          onAccessLost={vi.fn()}
        />
      </QueryClientProvider>,
    );
    fireEvent.keyDown(document.body, { key: "5" });
    expect(mocks.update).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("menuitemradio", { name: /Urgent/ }),
    ).not.toBeInTheDocument();
  });
});
it("never activates a priority shortcut without both scoped update and set-priority capabilities", () => {
  mocks.canSetPriority = false;
  renderProps(<WorkItemProperties item={item()} onAccessLost={vi.fn()} />);
  fireEvent.click(screen.getByTestId("work-item-priority-control"));
  fireEvent.keyDown(document.body, { key: "5" });
  expect(mocks.update).not.toHaveBeenCalled();
});
it("maps assignment nine to the eighth actual scoped candidate", async () => {
  mocks.people = Array.from({ length: 9 }, (_, index) => ({
    personId: `person-${index + 1}`,
    name: `Person ${index + 1}`,
  }));
  mocks.assign.mockResolvedValue({ key: "HELP-7", version: 5 });
  renderProps(<WorkItemProperties item={item()} onAccessLost={vi.fn()} />);
  fireEvent.click(screen.getByTestId("work-item-assignee-control"));
  fireEvent.keyDown(document.body, { key: "9" });
  await waitFor(() =>
    expect(mocks.assign).toHaveBeenCalledExactlyOnceWith({
      key: "HELP-7",
      assigneeId: "person-8",
      expectedCurrentAssigneeId: null,
    }),
  );
});

it("P6-R1-04: shows where an imported item came from with a link to the original, and nothing for a native item", () => {
  const view = renderProps(
    <WorkItemProperties
      item={item({
        importProvenance: [
          {
            system: "jira-prod",
            pluginId: "import.jira",
            sourceUrl: "https://jira.example.test/browse/HELP-7",
            importedAt: "2026-10-20T10:00:00.000Z",
            lastSeenAt: "2026-10-20T10:00:00.000Z",
            stale: false,
            sourceCreatedAt: null,
            sourceUpdatedAt: null,
            sourceResolvedAt: null,
          },
        ],
      })}
      onAccessLost={vi.fn()}
    />,
  );
  const origin = screen.getByTestId("work-item-imported-from");
  expect(origin).toHaveTextContent("workItems:properties.importedFrom");
  const link = screen.getByRole("link", {
    name: "workItems:properties.openSource",
  });
  expect(link).toHaveAttribute(
    "href",
    "https://jira.example.test/browse/HELP-7",
  );
  expect(link).toHaveAttribute("rel", expect.stringContaining("noopener"));
  view.unmount();

  renderProps(<WorkItemProperties item={item()} onAccessLost={vi.fn()} />);
  expect(screen.queryByTestId("work-item-import-origin")).toBeNull();
});

it("P6-R1-04: flags a stale source link and never links a non-http(s) URL", () => {
  renderProps(
    <WorkItemProperties
      item={item({
        importProvenance: [
          {
            system: "csv-export",
            pluginId: "import.csv",
            sourceUrl: "javascript:alert(1)",
            importedAt: "2026-10-20T10:00:00.000Z",
            lastSeenAt: null,
            stale: true,
            sourceCreatedAt: null,
            sourceUpdatedAt: null,
            sourceResolvedAt: null,
          },
        ],
      })}
      onAccessLost={vi.fn()}
    />,
  );
  const origin = screen.getByTestId("work-item-imported-from");
  expect(origin).toHaveAttribute("data-stale", "true");
  expect(origin).toHaveTextContent("workItems:properties.importedFromStale");
  expect(screen.queryByRole("link", { name: /openSource/ })).toBeNull();
});

function CachedProperties({
  selected,
  accessLost,
}: {
  selected: WorkItemDetailRow;
  accessLost: () => void;
}) {
  const { data = selected } = useQuery({
    queryKey: ["work-items", "detail", selected.key],
    queryFn: async () => selected,
    staleTime: Number.POSITIVE_INFINITY,
  });
  return <WorkItemProperties item={data} onAccessLost={accessLost} />;
}

it.each(["success", "refusal"] as const)(
  "state closes immediately, displays cached optimism, locks both controls and settles on %s",
  async (outcome) => {
    let resolve = (_value: unknown) => {};
    let reject = (_error: unknown) => {};
    mocks.transition.mockReturnValue(
      new Promise((yes, no) => {
        resolve = yes;
        reject = no;
      }),
    );
    mocks.transitions = [
      {
        transitionId: "t1",
        toStateId: "target-state",
        toStateTemplateId: "tpl-progress",
        toStateName: "In progress",
        toStateCategory: "started",
        notePolicy: "none",
        available: true,
        blockedBy: [],
      },
    ];
    const original = item({ stateId: "todo" });
    const { client } = renderProps(
      <CachedProperties selected={original} accessLost={vi.fn()} />,
      original,
    );
    fireEvent.click(screen.getByTestId("work-item-state-control"));
    fireEvent.click(
      await screen.findByRole("menuitem", { name: /In progress/ }),
    );
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    await waitFor(() =>
      expect(screen.getByTestId("work-item-state-control")).toHaveTextContent(
        "In progress",
      ),
    );
    expect(screen.getByTestId("work-item-state-control")).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    expect(screen.getByTestId("work-item-assignee-control")).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    expect(screen.getByTestId("work-item-state-control")).toHaveAttribute(
      "aria-busy",
      "true",
    );
    if (outcome === "success") resolve({ version: 5 });
    else reject(new HttpError(403, "forbidden"));
    await waitFor(() =>
      expect(screen.getByTestId("work-item-state-control")).not.toHaveAttribute(
        "aria-disabled",
      ),
    );
    expect(
      screen.getByTestId("work-item-assignee-control"),
    ).not.toHaveAttribute("aria-disabled");
    // This harness's actual settle GET returns the original server row.
    await waitFor(() =>
      expect(
        client.getQueryData<WorkItemDetailRow>([
          "work-items",
          "detail",
          original.key,
        ])?.stateName,
      ).toBe("To do"),
    );
    if (outcome === "refusal")
      expect(mocks.toastError).toHaveBeenCalledWith(
        "workItems:journey.transitionForbidden",
      );
  },
);

it.each(["unmount", "switch"] as const)(
  "finishes a write after %s without touching the next item's caches",
  async (action) => {
    let reject = (_error: unknown) => {};
    mocks.assign.mockReturnValue(
      new Promise((_yes, no) => {
        reject = no;
      }),
    );
    mocks.people = [{ personId: "person-2", name: "Casey Ray" }];
    const original = item();
    const accessLost = vi.fn();
    const rendered = renderProps(
      <CachedProperties selected={original} accessLost={accessLost} />,
      original,
    );
    fireEvent.click(screen.getByTestId("work-item-assignee-control"));
    fireEvent.click(await screen.findByRole("button", { name: /Casey Ray/ }));
    await waitFor(() =>
      expect(
        screen.getByTestId("work-item-assignee-control"),
      ).toHaveTextContent("Casey Ray"),
    );
    const other = item({
      key: "OTHER-2",
      projectId: "p2",
      assigneeName: "Other holder",
      assigneeId: "other",
    });
    const otherKey = ["work-items", "detail", other.key];
    rendered.client.setQueryData(otherKey, other);
    if (action === "unmount") rendered.unmount();
    else
      rendered.rerender(
        <QueryClientProvider client={rendered.client}>
          <CachedProperties selected={other} accessLost={accessLost} />
        </QueryClientProvider>,
      );
    reject(new HttpError(409, "holder changed"));
    await waitFor(() => expect(rendered.client.isMutating()).toBe(0));
    expect(mocks.assign).toHaveBeenCalledExactlyOnceWith({
      key: "HELP-7",
      assigneeId: "person-2",
      expectedCurrentAssigneeId: null,
    });
    expect(rendered.client.getQueryData(otherKey)).toEqual(other);
    expect(rendered.client.getQueryState(otherKey)?.isInvalidated).toBe(false);
    expect(
      rendered.client.getQueryData<WorkItemDetailRow>([
        "work-items",
        "detail",
        original.key,
      ])?.assigneeId,
    ).toBeNull();
    expect(mocks.toastError).toHaveBeenCalledWith(
      "workItems:journey.assignmentConflict",
    );
  },
);

it("requires reassignment confirmation, closes its real popover at dispatch, and rolls back a held 409 with the original holder", async () => {
  let reject = (_error: unknown) => {};
  mocks.assign.mockReturnValue(
    new Promise((_yes, no) => {
      reject = no;
    }),
  );
  mocks.people = [{ personId: "person-2", name: "Casey Ray" }];
  const original = item({ assigneeId: "person-1", assigneeName: "Riley Fox" });
  renderProps(
    <CachedProperties selected={original} accessLost={vi.fn()} />,
    original,
  );
  fireEvent.click(screen.getByTestId("work-item-assignee-control"));
  fireEvent.click(await screen.findByRole("button", { name: /Casey Ray/ }));
  expect(mocks.assign).not.toHaveBeenCalled();
  expect(document.querySelector('[data-slot="popover-popup"]')).not.toBeNull();
  fireEvent.click(
    screen.getByRole("button", { name: "workItems:journey.confirmAssignment" }),
  );
  await waitFor(() =>
    expect(document.querySelector('[data-slot="popover-popup"]')).toBeNull(),
  );
  await waitFor(() =>
    expect(screen.getByTestId("work-item-assignee-control")).toHaveTextContent(
      "Casey Ray",
    ),
  );
  expect(screen.getByTestId("work-item-state-control")).toHaveAttribute(
    "aria-disabled",
    "true",
  );
  expect(screen.getByTestId("work-item-assignee-control")).toHaveAttribute(
    "aria-disabled",
    "true",
  );
  expect(mocks.assign).toHaveBeenCalledExactlyOnceWith({
    key: "HELP-7",
    assigneeId: "person-2",
    expectedCurrentAssigneeId: "person-1",
  });
  reject(new HttpError(409, "holder changed"));
  await waitFor(() =>
    expect(screen.getByTestId("work-item-assignee-control")).toHaveTextContent(
      "Riley Fox",
    ),
  );
  await waitFor(() =>
    expect(screen.getByTestId("work-item-state-control")).not.toHaveAttribute(
      "aria-disabled",
    ),
  );
  expect(screen.getByTestId("work-item-assignee-control")).not.toHaveAttribute(
    "aria-disabled",
  );
  expect(mocks.toastError).toHaveBeenCalledWith(
    "workItems:journey.assignmentConflict",
  );
});

it("never offers Unassign or sends its request for an unassigned item", async () => {
  renderProps(<WorkItemProperties item={item()} onAccessLost={vi.fn()} />);
  fireEvent.click(screen.getByTestId("work-item-assignee-control"));
  expect(document.querySelector('[data-slot="popover-popup"]')).not.toBeNull();
  expect(
    document.querySelector('[data-slot="popover-popup"]')?.textContent,
  ).not.toContain("workItems:detail.unassigned");
  fireEvent.keyDown(document, { key: "1" });
  expect(mocks.unassign).not.toHaveBeenCalled();
});

it("a detail priority save waits for pending assignment and sends the new version while a second detail choice is refused", async () => {
  let resolve = (_value: unknown) => {};
  mocks.assign.mockReturnValue(
    new Promise((yes) => {
      resolve = yes;
    }),
  );
  mocks.update.mockResolvedValue({
    key: "HELP-7",
    version: 6,
    priority: "urgent",
  });
  const original = item();
  const { client } = renderProps(
    <WorkItemProperties item={original} onAccessLost={vi.fn()} />,
    original,
  );
  const pending = startDetailAssigneeChange(
    client,
    original,
    { personId: "casey", name: "Casey" },
    null,
    { onSuccess: vi.fn(), onError: vi.fn() },
  );
  await waitFor(() => expect(mocks.assign).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByTestId("work-item-state-control"));
  expect(screen.queryByRole("menu")).toBeNull();
  fireEvent.click(screen.getByTestId("work-item-priority-control"));
  fireEvent.click(await screen.findByRole("menuitemradio", { name: /Urgent/ }));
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
