import { describe, expect, it } from "vitest";
import { jobCompletionOutcomeForTest } from "../../../apps/api/src/instance/jobs/runtime";

describe("job run completion outcome scoping", () => {
  it("maps degraded results to failed only for outbox-drain", () => {
    expect(
      jobCompletionOutcomeForTest("outbox-drain", { degraded: true }),
    ).toBe("degraded");
    expect(
      jobCompletionOutcomeForTest("outbox-drain", { degraded: false }),
    ).toBe("ok");
    expect(
      jobCompletionOutcomeForTest("attachment-gc", { degraded: true }),
    ).toBe("ok");
    expect(
      jobCompletionOutcomeForTest("automation-schedule", { degraded: true }),
    ).toBe("ok");
  });
});
