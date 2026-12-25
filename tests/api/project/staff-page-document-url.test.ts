import { describe, expect, it } from "vitest";
import { isStaffPageDocumentUrl } from "../../../apps/api/src/project/staff-page-document-url";

describe("staff Page document links", () => {
  const origin = "https://agent.example.test";
  it.each([
    "/agent/projects/help/pages/",
    "/agent/projects/help//pages/item",
    "/AGENT/PROJECTS/help/PAGES/item",
    "/agent/projects/help/%70ages/page?tab=one#section",
    "/agent/projects/help/ignored%2f%2e%2e%2fpages/item",
    "/dashboard/workspace/ws/project/help/pages/page",
    "/DASHBOARD/WORKSPACE/ws/PROJECT/help//PAGES/",
    "https://agent.example.test/agent/projects/help/pages/page",
    "/agent/projects/help/pages/%xx",
  ])("blocks %s", (url) => {
    expect(isStaffPageDocumentUrl(url, origin)).toBe(true);
  });
  it("allows the same path on an external origin", () => {
    expect(
      isStaffPageDocumentUrl(
        "https://other.example.test/agent/projects/help/pages/page",
        origin,
      ),
    ).toBe(false);
  });
  it("fails closed for malformed paths even on an external origin", () => {
    expect(
      isStaffPageDocumentUrl("https://other.example.test/%zz", origin),
    ).toBe(true);
  });
});
