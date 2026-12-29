import { afterEach, describe, expect, it, vi } from "vitest";
import { JobExecutionReservationLostError } from "../../../apps/api/src/scheduler/leader-lock";
import { scanOverduePrerequisites } from "../../../apps/api/src/scheduler/reminder-scan";

const repository = vi.hoisted(() => ({
  listOverduePrerequisiteCandidates: vi.fn(),
  processOverduePrerequisite: vi.fn(),
}));

vi.mock("../../../apps/api/src/scheduler/repository", () => repository);
vi.mock("../../../apps/api/src/scheduler/sla-escalation", () => ({}));
vi.mock("../../../apps/api/src/scheduler/work-item-reminders", () => ({}));
vi.mock("../../../apps/api/src/approval/reminder-scan", () => ({}));
vi.mock("../../../apps/api/src/intake/auto-decline", () => ({}));

const items = [
  { id: "p1", projectId: "a" },
  { id: "p2", projectId: "a" },
];

describe("prerequisite overdue scan", () => {
  afterEach(() => vi.resetAllMocks());

  it("carries on past a failing prerequisite and reports the run as degraded", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    repository.listOverduePrerequisiteCandidates.mockResolvedValue(items);
    repository.processOverduePrerequisite.mockRejectedValueOnce(
      new Error("boom"),
    );

    expect(await scanOverduePrerequisites()).toEqual({ degraded: true });
    expect(repository.processOverduePrerequisite).toHaveBeenCalledTimes(2);
  });

  it("stops when the job reservation is lost", async () => {
    repository.listOverduePrerequisiteCandidates.mockResolvedValue(items);
    repository.processOverduePrerequisite.mockRejectedValueOnce(
      new JobExecutionReservationLostError(),
    );

    await expect(scanOverduePrerequisites()).rejects.toBeInstanceOf(
      JobExecutionReservationLostError,
    );
    expect(repository.processOverduePrerequisite).toHaveBeenCalledOnce();
  });
});
