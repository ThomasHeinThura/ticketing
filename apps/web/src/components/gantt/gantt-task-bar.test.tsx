import enUS from "@i18n/en-US.json";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { addDays } from "date-fns";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Task from "@/types/task";
import { CanonicalGanttTaskBar } from "./canonical-gantt-task-bar";
import { GanttTaskBar, getGanttTaskBarStateClass } from "./gantt-task-bar";

const updateWorkItem = vi.hoisted(() => vi.fn());
const permission = vi.hoisted(() => ({
  isCheckingPermissions: false,
  canUpdate: true,
}));

const instance = vi.hoisted(() => ({ timeZone: "UTC" }));

vi.mock("@/hooks/queries/config/use-instance-timezone", () => ({
  default: () => instance.timeZone,
}));
vi.mock("@/fetchers/work-item/update-work-item", () => ({
  default: updateWorkItem,
}));
vi.mock("@/hooks/use-workspace-permission", () => ({
  useWorkspacePermission: () => ({
    isCheckingPermissions: permission.isCheckingPermissions,
    canUpdateTasks: () => permission.canUpdate,
  }),
}));
vi.mock("@/hooks/mutations/task/use-update-task", () => ({
  useUpdateTask: () => ({ mutateAsync: vi.fn() }),
}));
vi.mock("@/lib/toast", () => ({ toast: { error: vi.fn() } }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => {
      const [namespace, path] = key.split(":");
      const source = path
        .split(".")
        .reduce<unknown>(
          (accumulator, part) =>
            (accumulator as Record<string, unknown> | undefined)?.[part],
          (enUS as Record<string, unknown>)[namespace],
        );
      if (typeof source !== "string") return key;
      return source.replace(/\{\{(\w+)\}\}/g, (_match, name: string) =>
        String(options?.[name] ?? `{{${name}}}`),
      );
    },
  }),
}));

const PIXELS_PER_DAY = 10;

it.each([
  ["open", "border-info/35 bg-info/15 dark:bg-info/20"],
  ["completed", "border-success/35 bg-success/15 dark:bg-success/20"],
  ["cancelled", "border-muted-foreground/30 bg-muted/60 dark:bg-muted/40"],
] as const)(
  "uses workflow state tokens for %s timeline bars",
  (state, expected) => {
    expect(getGanttTaskBarStateClass(state)).toBe(expected);
  },
);
// Built per render so a test can switch TZ first: local-midnight dates follow the zone.
function fixture(rangeStart = new Date(2026, 9, 1)) {
  const days = Array.from({ length: 60 }, (_, index) =>
    addDays(rangeStart, index),
  );
  return {
    timeline: {
      days,
      rangeStart,
      gridTemplateColumns: `repeat(${days.length}, 2.75rem)`,
    },
    task: {
      id: "TD-1",
      projectId: "project-1",
      title: "Plan the rollout",
      version: 3,
      startDate: "2026-10-10T09:30:00.000Z",
      dueDate: "2026-10-14T17:45:00.000Z",
      scheduleStart: new Date(2026, 9, 10),
      scheduleEnd: new Date(2026, 9, 14),
    } as unknown as Task & { scheduleStart: Date; scheduleEnd: Date },
  };
}

function drag(target: HTMLElement, deltaPx: number) {
  fireEvent.pointerDown(target, { clientX: 100, button: 0 });
  window.dispatchEvent(
    new MouseEvent("pointermove", { clientX: 100 + deltaPx }),
  );
  window.dispatchEvent(new MouseEvent("pointerup", { clientX: 100 + deltaPx }));
}

function renderCanonical(
  onOpenTask = vi.fn(),
  overrides: Record<string, unknown> = {},
  rangeStart?: Date,
  pixelsPerDay = PIXELS_PER_DAY,
) {
  const queryClient = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  const { task, timeline } = fixture(rangeStart);
  render(
    <CanonicalGanttTaskBar
      workspaceId="workspace-1"
      task={{ ...task, ...overrides }}
      timeline={timeline}
      pixelsPerDay={pixelsPerDay}
      onOpenTask={onOpenTask}
    />,
    { wrapper },
  );
  return { onOpenTask };
}

beforeEach(() => {
  updateWorkItem.mockReset();
  updateWorkItem.mockImplementation(async (input: Record<string, unknown>) => ({
    id: "TD-1",
    version: 4,
    startDate: input.startDate,
    dueDate: input.dueDate,
  }));
  permission.isCheckingPermissions = false;
  permission.canUpdate = true;
  instance.timeZone = "UTC";
});

afterEach(() => {
  cleanup();
});

describe("Gantt bar drag and edge resize (VW-29)", () => {
  it("moves both dates by the dragged day count and keeps the stored time", async () => {
    renderCanonical();
    drag(screen.getByRole("button", { name: /Plan the rollout/ }), 30);

    await vi.waitFor(() => expect(updateWorkItem).toHaveBeenCalledTimes(1));
    expect(updateWorkItem).toHaveBeenCalledWith({
      key: "TD-1",
      version: 3,
      startDate: "2026-10-13T09:30:00.000Z",
      dueDate: "2026-10-17T17:45:00.000Z",
    });
  });

  it.each([
    [
      "Asia/Bangkok",
      "2026-01-01T17:00:00.000Z",
      -3,
      "2025-12-29T17:00:00.000Z",
    ],
    ["Asia/Bangkok", "2026-01-01T17:00:00.000Z", 1, "2026-01-02T17:00:00.000Z"],
    ["Asia/Yangon", "2026-01-01T22:30:00.000Z", 7, "2026-01-08T22:30:00.000Z"],
  ])(
    "moves a due-only bar by writing only the due date (%s %s %i days)",
    async (zone, dueDate, days, expected) => {
      instance.timeZone = zone;
      // The due instant falls on 2 January in the instance zone.
      const day = new Date(2026, 0, 2);
      renderCanonical(
        vi.fn(),
        { startDate: null, dueDate, scheduleStart: day, scheduleEnd: day },
        new Date(2025, 11, 1),
      );
      drag(
        screen.getByRole("button", { name: /Plan the rollout/ }),
        days * PIXELS_PER_DAY,
      );

      await vi.waitFor(() => expect(updateWorkItem).toHaveBeenCalledTimes(1));
      expect(updateWorkItem).toHaveBeenCalledWith({
        key: "TD-1",
        version: 3,
        dueDate: expected,
      });
    },
  );

  it("moves a start-only bar by writing only the start date", async () => {
    const day = new Date(2026, 9, 10);
    renderCanonical(vi.fn(), {
      dueDate: null,
      scheduleStart: day,
      scheduleEnd: day,
    });
    drag(screen.getByRole("button", { name: /Plan the rollout/ }), 30);

    await vi.waitFor(() => expect(updateWorkItem).toHaveBeenCalledTimes(1));
    expect(updateWorkItem).toHaveBeenCalledWith({
      key: "TD-1",
      version: 3,
      startDate: "2026-10-13T09:30:00.000Z",
    });
  });

  it.each(["America/New_York", "Pacific/Kiritimati", "UTC"])(
    "sends only the due date when the right edge is dragged (%s)",
    async (tz) => {
      vi.stubEnv("TZ", tz);
      try {
        renderCanonical();
        drag(screen.getByLabelText(enUS.tasksExtra.gantt.resizeDue), 20);

        await vi.waitFor(() => expect(updateWorkItem).toHaveBeenCalledTimes(1));
        expect(updateWorkItem).toHaveBeenCalledWith({
          key: "TD-1",
          version: 3,
          dueDate: "2026-10-16T17:45:00.000Z",
        });
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it("sends only the start date when the left edge is dragged", async () => {
    renderCanonical();
    drag(screen.getByLabelText(enUS.tasksExtra.gantt.resizeStart), -20);

    await vi.waitFor(() => expect(updateWorkItem).toHaveBeenCalledTimes(1));
    expect(updateWorkItem).toHaveBeenCalledWith({
      key: "TD-1",
      version: 3,
      startDate: "2026-10-08T09:30:00.000Z",
    });
  });

  // Start 2 January, due 1 January in Los Angeles: a valid UTC range drawn 1-2 January.
  it.each([
    [
      "the whole bar",
      /Plan the rollout/,
      1,
      {
        startDate: "2026-01-03T00:00:00.000Z",
        dueDate: "2026-01-03T01:00:00.000Z",
      },
    ],
    [
      "the left edge (due)",
      enUS.tasksExtra.gantt.resizeDue,
      1,
      { dueDate: "2026-01-03T01:00:00.000Z" },
    ],
    [
      "the right edge (start)",
      enUS.tasksExtra.gantt.resizeStart,
      -1,
      { startDate: "2026-01-01T00:00:00.000Z" },
    ],
  ])(
    "keeps each endpoint's identity when the projected days invert: %s",
    async (_name, label, days, fields) => {
      instance.timeZone = "America/Los_Angeles";
      renderCanonical(
        vi.fn(),
        {
          startDate: "2026-01-02T00:00:00.000Z",
          dueDate: "2026-01-02T01:00:00.000Z",
          scheduleStart: new Date(2026, 0, 1),
          scheduleEnd: new Date(2026, 0, 2),
        },
        new Date(2025, 11, 1),
        // Wide enough for a two-day bar to carry its resize handles.
        44,
      );
      drag(screen.getByRole("button", { name: label }), days * 44);

      await vi.waitFor(() => expect(updateWorkItem).toHaveBeenCalledTimes(1));
      expect(updateWorkItem).toHaveBeenCalledWith({
        key: "TD-1",
        version: 3,
        ...fields,
      });
    },
  );

  it("never lets the start edge pass the due date", async () => {
    renderCanonical();
    drag(screen.getByLabelText(enUS.tasksExtra.gantt.resizeStart), 500);

    await vi.waitFor(() => expect(updateWorkItem).toHaveBeenCalledTimes(1));
    expect(updateWorkItem).toHaveBeenCalledWith({
      key: "TD-1",
      version: 3,
      startDate: "2026-10-14T09:30:00.000Z",
    });
  });

  it("includes visible assignee initials at the start of the accessible name (WCAG 2.5.3)", () => {
    renderCanonical(vi.fn(), { assigneeName: "Marcus Reid" });
    let bar = screen.getByRole("button", { name: /Plan the rollout/ });
    expect(bar).toHaveAccessibleName(/^MR Plan the rollout/);
    expect(bar.textContent?.trim()).toBe("MR Plan the rollout");

    cleanup();
    renderCanonical(vi.fn(), { assigneeName: "𠮷田 太郎" });
    bar = screen.getByRole("button", { name: /Plan the rollout/ });
    expect(bar).toHaveAccessibleName(/^𠮷太 Plan the rollout/);
    expect(bar.textContent?.trim()).toBe("𠮷太 Plan the rollout");

    cleanup();
    renderCanonical(vi.fn(), { assigneeName: "😀" });
    bar = screen.getByRole("button", { name: /Plan the rollout/ });
    expect(bar).toHaveAccessibleName(/^😀 Plan the rollout/);
    expect(bar.textContent?.trim()).toBe("😀 Plan the rollout");

    cleanup();
    renderCanonical(vi.fn(), { assigneeName: "   " });
    bar = screen.getByRole("button", { name: /Plan the rollout/ });
    expect(bar).toHaveAccessibleName(/^Plan the rollout/);
    expect(bar.textContent?.trim()).toBe("Plan the rollout");

    cleanup();
    renderCanonical(vi.fn(), { assigneeName: null });
    bar = screen.getByRole("button", { name: /Plan the rollout/ });
    expect(bar).toHaveAccessibleName(/^Plan the rollout/);
    expect(bar.textContent?.trim()).toBe("Plan the rollout");
  });

  it("opens the item instead of saving when the bar is only clicked", () => {
    const { onOpenTask } = renderCanonical();
    drag(screen.getByRole("button", { name: /Plan the rollout/ }), 1);

    expect(onOpenTask).toHaveBeenCalledTimes(1);
    expect(updateWorkItem).not.toHaveBeenCalled();
  });

  it("does not save a drag that ends on the original day", () => {
    renderCanonical();
    drag(screen.getByLabelText(enUS.tasksExtra.gantt.resizeDue), 3);

    expect(updateWorkItem).not.toHaveBeenCalled();
  });

  it("does not offer drag or resize without the update capability", () => {
    permission.canUpdate = false;
    const { onOpenTask } = renderCanonical();

    expect(
      screen.getByLabelText(enUS.tasksExtra.gantt.resizeDue),
    ).toBeDisabled();
    expect(
      screen.getByLabelText(enUS.tasksExtra.gantt.resizeStart),
    ).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: /Plan the rollout/ }));
    expect(onOpenTask).toHaveBeenCalledTimes(1);
    expect(updateWorkItem).not.toHaveBeenCalled();
  });

  it("is read-only while permissions are still being checked", () => {
    permission.isCheckingPermissions = true;
    renderCanonical();

    expect(
      screen.getByLabelText(enUS.tasksExtra.gantt.resizeDue),
    ).toBeDisabled();
  });

  it("restores the original dates when the save is refused", async () => {
    updateWorkItem.mockRejectedValueOnce(new Error("conflict"));
    renderCanonical();
    const bar = screen.getByRole("button", { name: /Plan the rollout/ });
    drag(bar, 30);

    await vi.waitFor(() => expect(updateWorkItem).toHaveBeenCalledTimes(1));
    // The bar is drawn from the unchanged task again, so a retry starts from the old span.
    await vi.waitFor(() =>
      expect(
        screen.getByRole("button", { name: /Plan the rollout/ }).parentElement
          ?.style.gridColumn,
      ).toBe("10 / 15"),
    );
  });
});

describe("GanttTaskBar delegates to the supplied saver", () => {
  it("reports the moved range through onDatesChange", async () => {
    const onDatesChange = vi.fn().mockResolvedValue(undefined);
    const { task, timeline } = fixture();
    render(
      <GanttTaskBar
        task={task}
        timeline={timeline}
        pixelsPerDay={PIXELS_PER_DAY}
        onOpenTask={vi.fn()}
        onDatesChange={onDatesChange}
      />,
    );
    drag(screen.getByRole("button", { name: /Plan the rollout/ }), -20);

    await vi.waitFor(() => expect(onDatesChange).toHaveBeenCalledTimes(1));
    const [start, end] = onDatesChange.mock.calls[0] as [Date, Date];
    expect(start.getDate()).toBe(8);
    expect(end.getDate()).toBe(12);
  });
});
