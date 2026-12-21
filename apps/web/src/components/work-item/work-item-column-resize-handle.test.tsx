import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WorkItemColumnResizeHandle from "./work-item-column-resize-handle";

const originalSetPointerCapture = Element.prototype.setPointerCapture;
const originalReleasePointerCapture = Element.prototype.releasePointerCapture;
let setPointerCaptureSpy: ReturnType<typeof vi.fn>;
let releasePointerCaptureSpy: ReturnType<typeof vi.fn>;

beforeEach(() => {
  setPointerCaptureSpy = vi.fn();
  releasePointerCaptureSpy = vi.fn();
  Element.prototype.setPointerCapture =
    setPointerCaptureSpy as typeof Element.prototype.setPointerCapture;
  Element.prototype.releasePointerCapture =
    releasePointerCaptureSpy as typeof Element.prototype.releasePointerCapture;
});

afterEach(() => {
  Element.prototype.setPointerCapture = originalSetPointerCapture;
  Element.prototype.releasePointerCapture = originalReleasePointerCapture;
});

function mount(
  overrides: Partial<Parameters<typeof WorkItemColumnResizeHandle>[0]> = {},
) {
  const onPreview = vi.fn();
  const onCommit = vi.fn();
  const onCancel = vi.fn();
  const props = {
    label: "Resize Title column",
    currentWidth: 120,
    onPreview,
    onCommit,
    onCancel,
    ...overrides,
  };
  const view = render(
    <table>
      <thead>
        <tr>
          <th>
            <WorkItemColumnResizeHandle {...props} />
          </th>
        </tr>
      </thead>
    </table>,
  );
  return {
    handle: screen.getByRole("separator", { name: props.label }),
    onPreview,
    onCommit,
    onCancel,
    unmount: view.unmount,
    rerender: (
      next: Partial<Parameters<typeof WorkItemColumnResizeHandle>[0]>,
    ) =>
      view.rerender(
        <table>
          <thead>
            <tr>
              <th>
                <WorkItemColumnResizeHandle {...props} {...next} />
              </th>
            </tr>
          </thead>
        </table>,
      ),
  };
}

describe("WorkItemColumnResizeHandle", () => {
  it("previews pointer movement but commits once on pointerup", () => {
    const { handle, onPreview, onCommit, onCancel } = mount();
    fireEvent.pointerDown(handle, {
      pointerId: 7,
      button: 0,
      clientX: 100,
    });
    expect(setPointerCaptureSpy).toHaveBeenCalledWith(7);
    fireEvent.pointerMove(handle, {
      pointerId: 7,
      clientX: 145,
    });

    expect(handle).toHaveAttribute("aria-valuenow", "165");
    expect(onPreview).toHaveBeenLastCalledWith(165);
    expect(onCommit).not.toHaveBeenCalled();

    fireEvent.pointerUp(handle, {
      pointerId: 7,
      clientX: 145,
    });
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith(165, 120);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it.each(["Escape", "pointercancel"] as const)(
    "restores the starting width and writes nothing on %s",
    (cancelType) => {
      const { handle, onCommit, onCancel } = mount();
      fireEvent.pointerDown(handle, {
        pointerId: 3,
        button: 0,
        clientX: 100,
      });
      fireEvent.pointerMove(handle, { pointerId: 3, clientX: 180 });

      if (cancelType === "Escape") {
        // Pointer-down prevents default focus, so Escape must still cancel from
        // the document while the pointer is captured by the separator.
        fireEvent.keyDown(document, { key: "Escape" });
        fireEvent.pointerUp(handle, { pointerId: 3, clientX: 180 });
      } else fireEvent.pointerCancel(handle, { pointerId: 3 });

      expect(handle).toHaveAttribute("aria-valuenow", "120");
      expect(onCancel).toHaveBeenCalledWith(120);
      expect(onCommit).not.toHaveBeenCalled();
    },
  );

  it("commits keyboard changes with bounded Home and End values", () => {
    const { handle, onCommit } = mount();
    fireEvent.keyDown(handle, { key: "ArrowRight" });
    fireEvent.keyDown(handle, { key: "End" });
    fireEvent.keyDown(handle, { key: "Home" });

    expect(onCommit.mock.calls).toEqual([
      [128, 120],
      [800, 128],
      [64, 800],
    ]);
    expect(handle).toHaveAttribute("aria-valuemin", "64");
    expect(handle).toHaveAttribute("aria-valuemax", "800");
    expect(handle).toHaveAttribute("aria-valuenow", "64");
  });

  it("supports reversed sidebar dragging and keyboard resizing within its own bounds", () => {
    const { handle, onPreview, onCommit } = mount({
      label: "Resize Properties panel",
      currentWidth: 360,
      minWidth: 240,
      maxWidth: 520,
      direction: "reverse",
      stretch: true,
    });
    expect(handle).toHaveAttribute("aria-valuemin", "240");
    expect(handle).toHaveAttribute("aria-valuemax", "520");
    expect(handle).toHaveClass("h-full");

    fireEvent.pointerDown(handle, {
      pointerId: 8,
      button: 0,
      clientX: 200,
    });
    fireEvent.pointerMove(handle, { pointerId: 8, clientX: 160 });
    expect(handle).toHaveAttribute("aria-valuenow", "400");
    expect(onPreview).toHaveBeenLastCalledWith(400);
    fireEvent.pointerUp(handle, { pointerId: 8, clientX: 160 });
    expect(onCommit).toHaveBeenLastCalledWith(400, 360);

    fireEvent.keyDown(handle, { key: "ArrowLeft" });
    expect(onCommit).toHaveBeenLastCalledWith(408, 400);
    fireEvent.keyDown(handle, { key: "End" });
    expect(onCommit).toHaveBeenLastCalledWith(520, 408);
    expect(handle).toHaveAttribute("aria-valuenow", "520");
  });

  it("cancels an active drag when its project scope changes", () => {
    const { handle, onCommit, onCancel, rerender } = mount({
      scopeKey: "project-one",
    });
    fireEvent.pointerDown(handle, {
      pointerId: 4,
      button: 0,
      clientX: 100,
    });
    fireEvent.pointerMove(handle, { pointerId: 4, clientX: 155 });

    rerender({ scopeKey: "project-two" });
    fireEvent.pointerUp(handle, { pointerId: 4, clientX: 155 });

    expect(onCancel).toHaveBeenCalledWith(120);
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("restores an active preview and clears its key handler on unmount", () => {
    const { handle, onCommit, onCancel, unmount } = mount();
    fireEvent.pointerDown(handle, {
      pointerId: 5,
      button: 0,
      clientX: 100,
    });
    fireEvent.pointerMove(handle, { pointerId: 5, clientX: 160 });

    unmount();
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.pointerUp(handle, { pointerId: 5, clientX: 160 });

    expect(onCancel).toHaveBeenCalledWith(120);
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("allows only one resize gesture per table across keyboard, multi-touch, and double-click", () => {
    const titleCallbacks = {
      onPreview: vi.fn(),
      onCommit: vi.fn(),
      onCancel: vi.fn(),
      onReset: vi.fn(),
    };
    const progressCallbacks = {
      onPreview: vi.fn(),
      onCommit: vi.fn(),
      onCancel: vi.fn(),
      onReset: vi.fn(),
    };
    const otherTableCallbacks = {
      onPreview: vi.fn(),
      onCommit: vi.fn(),
      onCancel: vi.fn(),
    };

    render(
      <>
        <table>
          <thead>
            <tr>
              <th>
                <WorkItemColumnResizeHandle
                  label="Resize Title column"
                  currentWidth={160}
                  {...titleCallbacks}
                />
              </th>
              <th>
                <WorkItemColumnResizeHandle
                  label="Resize Progress column"
                  currentWidth={140}
                  {...progressCallbacks}
                />
              </th>
            </tr>
          </thead>
        </table>
        <table>
          <thead>
            <tr>
              <th>
                <WorkItemColumnResizeHandle
                  label="Resize Other column"
                  currentWidth={150}
                  {...otherTableCallbacks}
                />
              </th>
            </tr>
          </thead>
        </table>
      </>,
    );

    const title = screen.getByRole("separator", {
      name: "Resize Title column",
    });
    const progress = screen.getByRole("separator", {
      name: "Resize Progress column",
    });
    const other = screen.getByRole("separator", {
      name: "Resize Other column",
    });

    progress.focus();
    fireEvent.pointerDown(title, { pointerId: 1, button: 0, clientX: 100 });
    fireEvent.pointerMove(title, { pointerId: 1, clientX: 150 });
    expect(titleCallbacks.onPreview).toHaveBeenLastCalledWith(210);

    // Multi-touch on the active handle or another handle in the same table is ignored.
    fireEvent.pointerDown(title, { pointerId: 2, button: 0, clientX: 100 });
    fireEvent.pointerDown(progress, { pointerId: 3, button: 0, clientX: 200 });
    fireEvent.pointerMove(progress, { pointerId: 3, clientX: 240 });
    fireEvent.pointerUp(progress, { pointerId: 3, clientX: 240 });

    // Keyboard resize, reset, and double-click on another column in the same table are blocked.
    fireEvent.keyDown(progress, { key: "ArrowRight" });
    fireEvent.keyDown(progress, { key: "Enter" });
    fireEvent.doubleClick(progress);
    expect(progressCallbacks.onPreview).not.toHaveBeenCalled();
    expect(progressCallbacks.onCommit).not.toHaveBeenCalled();
    expect(progressCallbacks.onReset).not.toHaveBeenCalled();

    // A separate table is unaffected.
    fireEvent.keyDown(other, { key: "ArrowRight" });
    expect(otherTableCallbacks.onCommit).toHaveBeenCalledWith(158, 150);

    // Escape pressed while another handle holds focus cancels the active table drag.
    fireEvent.keyDown(progress, { key: "Escape" });
    fireEvent.pointerUp(title, { pointerId: 1, clientX: 150 });
    expect(titleCallbacks.onCancel).toHaveBeenCalledWith(160);
    expect(titleCallbacks.onCommit).not.toHaveBeenCalled();

    // Once cancelled, keyboard resize on Progress works again.
    fireEvent.keyDown(progress, { key: "ArrowRight" });
    expect(progressCallbacks.onCommit).toHaveBeenCalledWith(148, 140);
  });

  it("aborts and cleans up when pointer capture cannot be established", () => {
    const removeEventListenerSpy = vi.spyOn(document, "removeEventListener");
    setPointerCaptureSpy.mockImplementationOnce(() => {
      throw new DOMException("Pointer is not active", "NotFoundError");
    });
    const { handle, onCommit, onCancel, onPreview } = mount();

    fireEvent.pointerDown(handle, {
      pointerId: 21,
      button: 0,
      clientX: 100,
    });

    expect(handle).toHaveAttribute("aria-valuenow", "120");
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onCancel).toHaveBeenCalledWith(120);
    expect(onCommit).not.toHaveBeenCalled();
    expect(releasePointerCaptureSpy).toHaveBeenCalledWith(21);
    expect(removeEventListenerSpy).toHaveBeenCalledWith(
      "keydown",
      expect.any(Function),
      true,
    );

    fireEvent.keyDown(document, { key: "Escape" });
    expect(onCancel).toHaveBeenCalledTimes(1);

    fireEvent.pointerDown(handle, {
      pointerId: 22,
      button: 0,
      clientX: 100,
    });
    fireEvent.pointerMove(handle, { pointerId: 22, clientX: 140 });
    expect(setPointerCaptureSpy).toHaveBeenLastCalledWith(22);
    expect(onPreview).toHaveBeenLastCalledWith(160);
  });

  it("ignores synchronous lostpointercapture fired during releasePointerCapture on commit and cancel", () => {
    const { handle, onCommit, onCancel, rerender } = mount();
    handle.setPointerCapture = vi.fn();
    handle.releasePointerCapture = vi.fn((pointerId: number) => {
      fireEvent.lostPointerCapture(handle, { pointerId });
    });

    fireEvent.pointerDown(handle, { pointerId: 11, button: 0, clientX: 100 });
    fireEvent.pointerMove(handle, { pointerId: 11, clientX: 140 });
    fireEvent.pointerUp(handle, { pointerId: 11, clientX: 140 });

    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenCalledWith(160, 120);
    expect(onCancel).not.toHaveBeenCalled();

    rerender({ currentWidth: 160 });
    fireEvent.pointerDown(handle, { pointerId: 12, button: 0, clientX: 100 });
    fireEvent.pointerMove(handle, { pointerId: 12, clientX: 150 });
    fireEvent.keyDown(document, { key: "Escape" });

    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onCancel).toHaveBeenCalledWith(160);
  });
});
