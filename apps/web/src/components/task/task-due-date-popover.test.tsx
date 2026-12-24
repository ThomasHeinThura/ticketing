import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import TaskDueDatePopover from "./task-due-date-popover";

const mocks = vi.hoisted(() => ({
  update: vi.fn(),
  timeZone: "America/Los_Angeles",
  selectedDay: 5,
}));

vi.mock("@/hooks/mutations/task/use-update-task-due-date", () => ({
  useUpdateTaskDueDate: () => ({ mutateAsync: mocks.update }),
}));
vi.mock("@/hooks/queries/config/use-instance-timezone", () => ({
  default: () => mocks.timeZone,
}));
vi.mock("@/hooks/use-workspace-permission", () => ({
  useWorkspacePermission: () => ({ canUpdateTasks: () => true }),
}));
vi.mock("@/lib/toast", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@taskdesk/ui", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@taskdesk/ui")>();
  return {
    ...actual,
    Calendar: ({
      selected,
      onSelect,
      disabled,
    }: {
      selected?: Date;
      onSelect: (date: Date) => void;
      disabled?: (day: Date) => boolean;
    }) => (
      <div
        data-testid="due-calendar"
        data-selected-day={selected?.getDate()}
        data-disabled-dec1={disabled?.(new Date(2026, 11, 1)) ?? false}
        data-disabled-dec2={disabled?.(new Date(2026, 11, 2)) ?? false}
      >
        <actual.Button
          type="button"
          data-testid="due-calendar-select"
          onClick={() => onSelect(new Date(2026, 11, mocks.selectedDay))}
        >
          Select December 5
        </actual.Button>
      </div>
    ),
  };
});

const task = {
  id: "task-1",
  title: "Timezone task",
  number: 1,
  description: null,
  status: "backlog",
  priority: "low",
  startDate: null,
  dueDate: "2026-12-01T00:00:00.000Z",
  position: 0,
  createdAt: "2026-11-01T00:00:00.000Z",
  version: 1,
  userId: null,
  assigneeId: null,
  assigneeName: null,
  projectId: "project-1",
} as const;

afterEach(() => {
  mocks.update.mockReset().mockResolvedValue(undefined);
  mocks.timeZone = "America/Los_Angeles";
  mocks.selectedDay = 5;
});

describe("TaskDueDatePopover timezone dates", () => {
  it("shows the encoded date and saves UTC midnight for a changed day", async () => {
    render(
      <TaskDueDatePopover task={{ ...task }}>
        <span>Due date</span>
      </TaskDueDatePopover>,
    );
    fireEvent.click(screen.getByText("Due date"));
    const calendar = await screen.findByTestId("due-calendar");
    expect(calendar).toHaveAttribute("data-selected-day", "1");
    fireEvent.click(screen.getByTestId("due-calendar-select"));
    await waitFor(() =>
      expect(mocks.update).toHaveBeenCalledWith({
        ...task,
        dueDate: "2026-12-05T00:00:00.000Z",
      }),
    );
  });

  it("keeps the time of day when a UTC due date moves to another day", async () => {
    mocks.timeZone = "UTC";
    mocks.selectedDay = 6;
    const utcTask = {
      ...task,
      startDate: null,
      dueDate: "2026-12-05T22:00:00.000Z",
    };
    render(
      <TaskDueDatePopover task={utcTask}>
        <span>Due date</span>
      </TaskDueDatePopover>,
    );
    fireEvent.click(screen.getByText("Due date"));
    const calendar = await screen.findByTestId("due-calendar");
    expect(calendar).toHaveAttribute("data-selected-day", "5");
    fireEvent.click(screen.getByTestId("due-calendar-select"));
    await waitFor(() =>
      expect(mocks.update).toHaveBeenCalledWith({
        ...utcTask,
        dueDate: "2026-12-06T22:00:00.000Z",
      }),
    );
  });

  it("passes Yangon due bounds to the Calendar day matcher", async () => {
    mocks.timeZone = "Asia/Yangon";
    const datedTask = {
      ...task,
      startDate: "2026-12-01T12:00:00.000Z",
      dueDate: "2026-12-05T22:00:00.000Z",
    };
    render(
      <TaskDueDatePopover task={datedTask}>
        <span>Due date</span>
      </TaskDueDatePopover>,
    );
    fireEvent.click(screen.getByText("Due date"));
    const calendar = await screen.findByTestId("due-calendar");
    expect(calendar).toHaveAttribute("data-disabled-dec1", "true");
    expect(calendar).toHaveAttribute("data-disabled-dec2", "false");
  });
});
