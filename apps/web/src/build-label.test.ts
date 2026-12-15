import { expect, it } from "vitest";
import { buildLabel } from "../build-label";

it("distinguishes releases, edge images and local builds", () => {
  const sha = "ceec6b5827252ff822b31ade9becdf6f964aca1d";
  expect(buildLabel("2.0.0-rc.5", sha)).toBe("v2.0.0-rc.5");
  expect(buildLabel("2.0.0", sha)).toBe("v2.0.0");
  expect(buildLabel("0.0.0-edge", sha)).toBe("Edge · ceec6b582");
  expect(buildLabel("0.0.0-edge", "unknown")).toBe("Edge");
  expect(buildLabel("0.0.0-dev", "unknown")).toBe("Dev");
  expect(buildLabel()).toBe("Dev");
});
