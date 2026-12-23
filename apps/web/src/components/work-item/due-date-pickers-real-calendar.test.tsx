import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import TaskDueDatePopover from "../task/task-due-date-popover";
import WorkItemInlineFields from "./work-item-inline-fields";
import WorkItemProperties from "./work-item-properties";

const mocks = vi.hoisted(() => ({
  taskUpdate: vi.fn(),
  update: vi.fn(),
  timeZone: "UTC",
}));

vi.mock("@/hooks/mutations/task/use-update-task-due-date", () => ({
  useUpdateTaskDueDate: () => ({ mutateAsync: mocks.taskUpdate }),
}));
vi.mock("@/fetchers/work-item/update-work-item", () => ({
  default: mocks.update,
}));
vi.mock("@/fetchers/work-item/transition-work-item", () => ({
  default: vi.fn(),
}));
vi.mock("@/fetchers/work-item/assign-work-item", () => ({
  default: vi.fn(),
}));
vi.mock("@/fetchers/work-item/unassign-work-item", () => ({
  default: vi.fn(),
}));
vi.mock("@/fetchers/work-item/get-work-item-labels", () => ({
  getWorkItemLabels: vi.fn().mockResolvedValue([]),
}));
vi.mock("@/fetchers/work-item/get-hierarchy-children", () => ({
  getHierarchyChildren: vi.fn().mockResolvedValue([]),
}));
vi.mock("@/hooks/queries/config/use-instance-timezone", () => ({
  default: () => mocks.timeZone,
}));
vi.mock("@/hooks/use-workspace-permission", () => ({
  useWorkspacePermission: () => ({
    isCheckingPermissions: false,
    canUpdateTasks: () => true,
    canAssignTasks: () => true,
    canTransitionTasks: () => true,
    canSetPriorityTasks: () => true,
  }),
}));
vi.mock("@/hooks/queries/work-item/use-get-assignable-people", () => ({
  default: () => ({ data: [], isLoading: false, isError: false }),
}));
vi.mock("@/hooks/queries/work-item/use-get-work-item-transitions", () => ({
  default: () => ({ data: [], isLoading: false, isError: false }),
}));
vi.mock("@/hooks/queries/work-item/use-get-requester-candidates", () => ({
  default: () => ({ data: [], isLoading: false, isError: false }),
}));
vi.mock("@/hooks/queries/feature-flag/use-project-pages-feature", () => ({
  useProjectFeature: () => false,
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));
vi.mock("@/lib/i18n/domain", () => ({
  getPriorityLabel: (value: string) => value,
}));
vi.mock("@/lib/toast", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("./open-children-warning", () => ({
  isClosingCategory: () => false,
  useOpenChildrenGuard: () => ({ guard: vi.fn(), dialog: null }),
}));
vi.mock("./work-item-actions", () => ({ default: () => null }));
vi.mock("./work-item-parent-control", () => ({
  default: () => <div />,
}));

const dueDate = "2026-12-05T22:00:00.000Z";
const task = {
  id: "task-1",
  title: "Timezone task",
  number: 1,
  description: null,
  status: "backlog",
  priority: "low",
  startDate: null,
  dueDate,
  position: 0,
  createdAt: "2026-11-01T00:00:00.000Z",
  version: 1,
  userId: null,
  assigneeId: null,
  assigneeName: null,
  projectId: "project-1",
} as const;
const workItem = {
  key: "HELP-7",
  projectId: "p1",
  workspaceId: "w1",
  stateName: "To do",
  stateCategory: "unstarted",
  title: "A work item",
  priority: "medium",
  assigneeId: null,
  assigneeName: null,
  requesterId: null,
  requesterName: null,
  version: 4,
  startDate: null,
  dueDate,
  archivedAt: null,
  deletedAt: null,
  unavailableFields: [],
} as const;

function renderWithClient(node: React.ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  client.setQueryData(["work-items", "detail", workItem.key], workItem);
  return render(
    <QueryClientProvider client={client}>{node}</QueryClientProvider>,
  );
}

async function clickSelectedDay(day: 5 | 6) {
  const button = await screen.findByRole("button", {
    name: new RegExp(`December ${day}.*2026`),
  });
  fireEvent.click(button);
}

afterEach(() => {
  mocks.taskUpdate.mockReset().mockResolvedValue(undefined);
  mocks.update.mockReset().mockResolvedValue({ key: workItem.key, version: 5 });
  mocks.timeZone = "UTC";
});

describe("due date pickers with the real Calendar", () => {
  for (const [timeZone, selectedDay] of [
    ["UTC", 5],
    ["Asia/Yangon", 6],
  ] as const) {
    it(`${timeZone}: clicking the selected task day keeps the due date; Clear clears it`, async () => {
      mocks.timeZone = timeZone;
      render(
        <TaskDueDatePopover task={{ ...task }}>
          <span>Due date</span>
        </TaskDueDatePopover>,
      );
      fireEvent.click(screen.getByText("Due date"));
      await clickSelectedDay(selectedDay);
      await waitFor(() =>
        expect(mocks.taskUpdate).toHaveBeenLastCalledWith({
          ...task,
          dueDate,
        }),
      );
      fireEvent.click(screen.getByText("Due date"));
      fireEvent.click(
        await screen.findByRole("button", {
          name: "tasksExtra:popover.dueDate.clear",
        }),
      );
      await waitFor(() =>
        expect(mocks.taskUpdate).toHaveBeenLastCalledWith({
          ...task,
          dueDate: null,
        }),
      );
    });

    it(`${timeZone}: clicking the selected properties day keeps the due date; Clear clears it`, async () => {
      mocks.timeZone = timeZone;
      renderWithClient(
        <WorkItemProperties item={workItem as never} onAccessLost={vi.fn()} />,
      );
      fireEvent.click(screen.getByTestId("work-item-dueDate-control"));
      await clickSelectedDay(selectedDay);
      await waitFor(() =>
        expect(mocks.update).toHaveBeenLastCalledWith(
          expect.objectContaining({ key: workItem.key, version: 4, dueDate }),
        ),
      );
      fireEvent.click(screen.getByTestId("work-item-dueDate-control"));
      fireEvent.click(
        await screen.findByRole("button", {
          name: "workItems:properties.clearDate",
        }),
      );
      await waitFor(() =>
        expect(mocks.update).toHaveBeenLastCalledWith(
          expect.objectContaining({
            key: workItem.key,
            version: 5,
            dueDate: null,
          }),
        ),
      );
    });

    it(`${timeZone}: clicking the selected inline day keeps the due date; Clear clears it`, async () => {
      mocks.timeZone = timeZone;
      renderWithClient(
        <WorkItemInlineFields
          item={workItem as never}
          disabled={false}
          presentation="table"
        >
          {(controls) => <>{controls.dueDateControl}</>}
        </WorkItemInlineFields>,
      );
      fireEvent.click(screen.getByTestId("work-item-inline-due-date"));
      await clickSelectedDay(selectedDay);
      await waitFor(() =>
        expect(mocks.update).toHaveBeenLastCalledWith(
          expect.objectContaining({ key: workItem.key, version: 4, dueDate }),
        ),
      );
      fireEvent.click(screen.getByTestId("work-item-inline-due-date"));
      fireEvent.click(
        await screen.findByTestId("work-item-inline-due-date-clear"),
      );
      await waitFor(() =>
        expect(mocks.update).toHaveBeenLastCalledWith(
          expect.objectContaining({
            key: workItem.key,
            version: 5,
            dueDate: null,
          }),
        ),
      );
    });
  }
});
