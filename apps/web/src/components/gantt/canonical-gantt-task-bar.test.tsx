import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import type { ComponentProps } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CanonicalGanttTaskBar } from "./canonical-gantt-task-bar";

const mocks = vi.hoisted(() => ({
  update: vi.fn(),
  change: undefined as
    | ((start: Date, end: Date) => Promise<unknown>)
    | undefined,
}));
vi.mock("@/fetchers/work-item/update-work-item", () => ({
  default: mocks.update,
}));
vi.mock("@/hooks/queries/config/use-instance-timezone", () => ({
  default: () => "America/Los_Angeles",
}));
vi.mock("@/hooks/use-workspace-permission", () => ({
  useWorkspacePermission: () => ({
    isCheckingPermissions: false,
    canUpdateTasks: () => true,
  }),
}));
vi.mock("@/components/gantt/gantt-task-bar", () => ({
  GanttTaskBar: (props: { onDatesChange: typeof mocks.change }) => {
    mocks.change = props.onDatesChange;
    return null;
  },
}));

// In Los Angeles the start (a UTC day) reads 2 December and the due instant 1 December, so the
// bar is drawn over both days.
const task = {
  id: "ENG-1",
  projectId: "project-1",
  version: 3,
  startDate: "2026-12-02T01:00:00.000Z",
  dueDate: "2026-12-02T02:00:00.000Z",
  scheduleStart: new Date(2026, 11, 1),
  scheduleEnd: new Date(2026, 11, 2),
};

async function drag(start: Date, end: Date) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <CanonicalGanttTaskBar
        {...({ task, workspaceId: "workspace-1" } as unknown as ComponentProps<
          typeof CanonicalGanttTaskBar
        >)}
      />
    </QueryClientProvider>,
  );
  await mocks.change?.(start, end);
}

describe("CanonicalGanttTaskBar saves", () => {
  beforeEach(() => {
    mocks.update.mockReset().mockResolvedValue({ version: 4 });
  });

  it("sends only the dragged edge", async () => {
    await drag(task.scheduleStart, new Date(2026, 11, 3));
    expect(mocks.update).toHaveBeenCalledWith({
      key: "ENG-1",
      version: 3,
      dueDate: "2026-12-04T02:00:00.000Z",
    });
  });

  it("moves both dates by the same number of days", async () => {
    await drag(new Date(2026, 11, 3), new Date(2026, 11, 4));
    expect(mocks.update).toHaveBeenCalledWith({
      key: "ENG-1",
      version: 3,
      startDate: "2026-12-04T01:00:00.000Z",
      dueDate: "2026-12-04T02:00:00.000Z",
    });
  });

  it("sends nothing when the bar is put back", async () => {
    await drag(task.scheduleStart, task.scheduleEnd);
    expect(mocks.update).not.toHaveBeenCalled();
  });
});
