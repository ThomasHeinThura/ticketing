import { beforeEach, describe, expect, it, vi } from "vitest";
import { runGeneralRequestTypeSeedBootTask } from "../../apps/api/src/index";

const mocks = vi.hoisted(() => ({ seed: vi.fn(), log: vi.fn() }));
vi.mock(
  "../../apps/api/src/intake/general-request-type.repository",
  async (original) => ({
    ...(await original<
      typeof import("../../apps/api/src/intake/general-request-type.repository")
    >()),
    seedGeneralRequestTypes: mocks.seed,
  }),
);
vi.mock(
  "../../apps/api/src/instance/observability/runtime",
  async (original) => ({
    ...(await original<
      typeof import("../../apps/api/src/instance/observability/runtime")
    >()),
    logTaskDesk: mocks.log,
  }),
);

describe("General request type boot seed", () => {
  beforeEach(() => {
    mocks.seed.mockReset();
    mocks.log.mockReset();
  });
  it("resolves and logs a schema-valid database failure when the seed rejects", async () => {
    mocks.seed.mockRejectedValue(new Error("private database detail"));
    await expect(runGeneralRequestTypeSeedBootTask()).resolves.toBeUndefined();
    expect(mocks.log).toHaveBeenCalledWith({
      module: "database",
      message: "database.failure",
      level: "error",
      result: "failed",
    });
  });
  it("logs nothing when the seed succeeds", async () => {
    mocks.seed.mockResolvedValue({ created: [], skipped: [] });
    await runGeneralRequestTypeSeedBootTask();
    expect(mocks.log).not.toHaveBeenCalled();
  });
});
