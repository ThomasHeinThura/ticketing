import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The sidebar module mounts only after primary content; keep it pending so this test reads
// the workspace frame itself.
vi.mock("@/lib/after-primary-content", () => ({
  afterPrimaryContent: () => new Promise(() => {}),
}));
vi.mock("@tanstack/react-router", () => ({
  useLocation: ({ select }: { select: (l: { pathname: string }) => string }) =>
    select({ pathname: "/agent" }),
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@/hooks/queries/workspace/use-active-workspace", () => ({
  default: () => ({ data: { name: "Workspace" } }),
}));

import WorkspaceLayout from "./workspace-layout";

beforeEach(() => {
  vi.stubGlobal(
    "matchMedia",
    (query: string) =>
      ({
        matches: false,
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
      }) as unknown as MediaQueryList,
  );
  vi.stubGlobal("cookieStore", { set: vi.fn().mockResolvedValue(undefined) });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("WorkspaceLayout", () => {
  it("scrolls the content column while the header stays outside it", () => {
    render(
      <WorkspaceLayout title="Projects">
        <div data-testid="workspace-content">Content</div>
      </WorkspaceLayout>,
    );

    const content = screen.getByTestId("workspace-content");
    const contentColumn = content.parentElement?.parentElement;
    expect(contentColumn).toHaveClass("flex-1", "min-h-0", "overflow-y-auto");

    const header = document.querySelector("header");
    expect(header).toHaveClass("shrink-0");
    expect(contentColumn).not.toContainElement(header);
  });
});
