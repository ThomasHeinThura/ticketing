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
  it.each([
    "http://agent.example.test/agent/projects/help/pages/page",
    "https://agent.example.test./agent/projects/help/pages/page",
    "http://AGENT.example.test.:80/agent/projects/help/pages/page",
    "https://agent.example.test/agent/projects/help/r%E9sum%E9",
    "https://[not-a-host/agent",
  ])("blocks the agent host spelled %s", (url) => {
    expect(isStaffPageDocumentUrl(url, origin)).toBe(true);
  });
  it.each([
    "https://other.example.test/agent/projects/help/pages/page",
    "https://files.example.org/r%E9sum%E9.pdf",
    "https://files.example.org/100%/x.pdf",
    "https://other.example.test/%zz",
    "https://agent.example.test:8443/agent/projects/help/pages/page",
    "https://agent.example.test/agent/projects/help/documents",
  ])("allows %s", (url) => {
    expect(isStaffPageDocumentUrl(url, origin)).toBe(false);
  });
});
