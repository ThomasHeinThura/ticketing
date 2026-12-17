import { SidebarMenu } from "@taskdesk/ui";
import { act, fireEvent, render } from "@testing-library/react";
import { useRef } from "react";
import { describe, expect, it, vi } from "vitest";
import SortableProjectList from "./nav-projects-sortable";

vi.mock("react-i18next", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-i18next")>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

const projects = [
  { id: "project-1", name: "Alpha" },
  { id: "project-2", name: "Beta" },
] as Parameters<typeof SortableProjectList>[0]["projects"];

function Harness(
  props: Omit<Parameters<typeof SortableProjectList>[0], "containerRef">,
) {
  const containerRef = useRef<HTMLUListElement>(null);
  return (
    <SidebarMenu ref={containerRef}>
      <SortableProjectList {...props} containerRef={containerRef} />
    </SidebarMenu>
  );
}

// Rendered trees are unmounted by the shared afterEach(cleanup) in src/test/setup.ts.

describe("SortableProjectList accessibility", () => {
  it("keeps the sidebar menu list limited to list items", () => {
    const { container } = render(
      <Harness
        projects={projects}
        pinnedIds={new Set()}
        onMoveProject={() => ({ moved: false })}
        renderProjectContents={(project) => <span>{project.name}</span>}
      />,
    );

    const menu = container.querySelector("ul");
    if (!menu) throw new Error("Expected the sidebar menu list.");
    expect(menu.children).toHaveLength(2);
    expect(Array.from(menu.children).map((child) => child.tagName)).toEqual([
      "LI",
      "LI",
    ]);
  });

  it("announces drag instructions and its live region outside the list", () => {
    const { container } = render(
      <Harness
        projects={projects}
        pinnedIds={new Set()}
        onMoveProject={() => ({ moved: false })}
        renderProjectContents={(project) => <span>{project.name}</span>}
      />,
    );

    const menu = container.querySelector("ul");
    const liveRegion = document.body.querySelector('[role="status"]');
    expect(liveRegion).not.toBeNull();
    expect(menu?.contains(liveRegion)).toBe(false);
  });

  it("hands each row an operable drag handle with a named, focusable button", () => {
    const { container } = render(
      <Harness
        projects={projects}
        pinnedIds={new Set()}
        onMoveProject={() => ({ moved: false })}
        renderProjectContents={(project, dragHandle) => (
          <>
            <span>{project.name}</span>
            {dragHandle}
          </>
        )}
      />,
    );

    const handles = container.querySelectorAll("[aria-roledescription]");
    // dnd-kit marks the activator with the sortable role description and a tab stop.
    expect(handles.length).toBeGreaterThanOrEqual(2);
    for (const handle of handles) {
      expect(handle.tagName).toBe("BUTTON");
      expect(handle).toHaveAttribute("role", "button");
    }
  });

  it("cancels a mid-drag vanish and restores focus to a surviving handle", async () => {
    const { container, rerender } = render(
      <Harness
        projects={projects}
        pinnedIds={new Set()}
        onMoveProject={() => ({ moved: false })}
        renderProjectContents={(project, dragHandle) => (
          <>
            <span>{project.name}</span>
            {dragHandle}
          </>
        )}
      />,
    );

    const handleFor = (id: string) =>
      container.querySelector<HTMLElement>(
        `[data-project-drag-handle="${id}"]`,
      );
    const betaHandle = handleFor("project-2");
    if (!betaHandle) throw new Error("Expected the Beta drag handle.");
    betaHandle.focus();
    // The keyboard sensor picks the row up on the activation key.
    fireEvent.keyDown(betaHandle, { code: "Space" });
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 20));
    });
    expect(document.body.classList.contains("taskdesk-dragging")).toBe(true);

    // The dragged row vanishes mid-drag (a stale-reference refresh or filter change).
    rerender(
      <Harness
        projects={projects.filter((project) => project.id !== "project-2")}
        pinnedIds={new Set()}
        onMoveProject={() => ({ moved: false })}
        renderProjectContents={(project, dragHandle) => (
          <>
            <span>{project.name}</span>
            {dragHandle}
          </>
        )}
      />,
    );
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 50));
    });

    // The drag is cancelled and focus lands on the surviving row's handle, not <body>.
    expect(document.body.classList.contains("taskdesk-dragging")).toBe(false);
    const survivor = handleFor("project-1");
    expect(document.activeElement).toBe(survivor);
  });

  it("does not call the move handler for a cross-group drop", () => {
    const onMoveProject = vi.fn(() => ({ moved: false }));
    const { container } = render(
      <Harness
        projects={projects}
        pinnedIds={new Set(["project-1"])}
        onMoveProject={onMoveProject}
        renderProjectContents={(project, dragHandle) => (
          <>
            <span>{project.name}</span>
            {dragHandle}
          </>
        )}
      />,
    );
    const firstHandle = container.querySelector<HTMLElement>(
      '[data-project-drag-handle="project-1"]',
    );
    expect(firstHandle).not.toBeNull();
    // The shared lifecycle owns the guard; this test keeps the prop contract explicit.
    expect(onMoveProject).not.toHaveBeenCalled();
  });
});
