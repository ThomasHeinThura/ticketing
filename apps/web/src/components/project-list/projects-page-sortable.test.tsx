import { TableCell } from "@taskdesk/ui";
import { act, fireEvent, render } from "@testing-library/react";
import { useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import ProjectsPageSortableTable from "./projects-page-sortable";

vi.mock("react-i18next", async (importOriginal) => {
  const { translate: translateEnglish } = await import("@/test/en-translation");
  return {
    ...(await importOriginal<typeof import("react-i18next")>()),
    useTranslation: () => ({ t: translateEnglish }),
  };
});

const projects = [{ id: "project-1", name: "Alpha" }] as Parameters<
  typeof ProjectsPageSortableTable
>[0]["projects"];

function Harness(
  props: Omit<Parameters<typeof ProjectsPageSortableTable>[0], "containerRef">,
) {
  const containerRef = useRef<HTMLDivElement>(null);
  return (
    <div ref={containerRef}>
      <table>
        <ProjectsPageSortableTable {...props} containerRef={containerRef} />
      </table>
    </div>
  );
}

async function settle(ms: number) {
  await act(async () => {
    await new Promise((resolve) => window.setTimeout(resolve, ms));
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ProjectsPageSortableTable drag recovery", () => {
  it("detaches the keyboard sensor and leaves terminal recovery with the parent on unmount", async () => {
    const addSpy = vi.spyOn(document, "addEventListener");
    const removeSpy = vi.spyOn(document, "removeEventListener");
    const onActiveDragChange = vi.fn();
    const { container, unmount } = render(
      <Harness
        projects={projects}
        pinnedIds={new Set()}
        renderRowCells={(project, dragHandle) => (
          <TableCell>
            <span>{project.name}</span>
            {dragHandle}
          </TableCell>
        )}
        onMoveProject={() => ({ moved: false })}
        onRowClick={() => {}}
        onActiveDragChange={onActiveDragChange}
      />,
    );
    const handle = container.querySelector<HTMLElement>(
      '[data-project-drag-handle="project-1"]',
    );
    if (!handle) throw new Error("Expected the Alpha drag handle.");
    handle.focus();
    fireEvent.keyDown(handle, { code: "Space" });
    await settle(50);
    expect(document.body.classList.contains("taskdesk-dragging")).toBe(true);
    expect(onActiveDragChange).toHaveBeenLastCalledWith("project-1", "Alpha");
    const keydownCall = addSpy.mock.calls
      .filter(([type]) => type === "keydown")
      .at(-1);
    if (!keydownCall)
      throw new Error("Expected the keyboard sensor's document listener.");
    const [, listener, options] = keydownCall;
    removeSpy.mockClear();

    unmount();

    expect(document.body.classList.contains("taskdesk-dragging")).toBe(false);
    expect(
      removeSpy.mock.calls.some(
        ([type, removedListener, removedOptions]) =>
          type === "keydown" &&
          removedListener === listener &&
          removedOptions === options,
      ),
    ).toBe(true);
    // The unmount transfers terminal recovery to the page instead of erasing the active row.
    expect(onActiveDragChange).toHaveBeenCalledTimes(1);
  });
});
