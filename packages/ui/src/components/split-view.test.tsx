import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SplitView } from "./split-view";

const originalWidth = window.innerWidth;

function setWidth(width: number) {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    value: width,
  });
}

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
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  setWidth(originalWidth);
});

describe("SplitView", () => {
  it("renders one unreserved column when detail is absent", () => {
    setWidth(1280);
    const { container } = render(
      <SplitView className="custom-main">
        <div>Main</div>
      </SplitView>,
    );

    expect(screen.getByText("Main")).toBeInTheDocument();
    expect(container.querySelector("aside")).toBeNull();
    expect(container.firstElementChild).toHaveClass("min-w-0", "custom-main");
    expect(container.firstElementChild).not.toHaveClass("grid");
  });

  it("renders two desktop columns with the detail aside after the main column by default", () => {
    setWidth(1280);
    render(
      <SplitView detail={<div>Detail body</div>} detailLabel="Details">
        <div>Main body</div>
      </SplitView>,
    );

    const aside = screen.getByRole("complementary", { name: "Details" });
    expect(aside).toHaveAttribute("data-scroll-owner", "aside");
    expect(aside).toHaveClass(
      "lg:sticky",
      "lg:top-0",
      "lg:max-h-full",
      "lg:overflow-y-auto",
    );
    expect(aside.parentElement).toHaveClass(
      "grid",
      "lg:grid-cols-[minmax(0,1fr)_24rem]",
    );
    expect(aside.parentElement?.firstElementChild).toContainElement(
      screen.getByText("Main body"),
    );
    expect(aside.parentElement?.lastElementChild).toBe(aside);
  });

  it("places the detail first for side start in DOM order", () => {
    setWidth(1440);
    render(
      <SplitView
        breakpoint="xl"
        detail={<div>Detail body</div>}
        detailLabel="Details"
        detailWidth="18rem"
        side="start"
      >
        <div>Main body</div>
      </SplitView>,
    );

    const aside = screen.getByRole("complementary", { name: "Details" });
    expect(aside.parentElement).toHaveClass(
      "xl:grid-cols-[18rem_minmax(0,1fr)]",
    );
    expect(aside).toHaveClass("xl:sticky", "xl:overflow-y-auto");
    const list = screen.getByText("Main body").parentElement;
    if (!list) throw new Error("SplitView list wrapper missing");
    expect(aside.compareDocumentPosition(list)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(aside.parentElement?.children[1]).toBe(list);
  });

  it("uses the mobile sheet below the breakpoint and calls back when it closes", () => {
    setWidth(800);
    const onCloseDetail = vi.fn();
    render(
      <SplitView
        closeLabel="Close details"
        detail={<div>Detail body</div>}
        detailLabel="Details"
        onCloseDetail={onCloseDetail}
      >
        <div>Main body</div>
      </SplitView>,
    );

    expect(screen.getByText("Main body")).toBeInTheDocument();
    expect(screen.getAllByText("Detail body")).toHaveLength(1);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(document.querySelector("aside")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Close details" }));
    expect(onCloseDetail).toHaveBeenCalledTimes(1);
  });

  it("keeps the same list DOM nodes across detail null, open, and closed states", () => {
    setWidth(1280);
    const detail = <div>Detail body</div>;
    const { rerender } = render(
      <SplitView detail={null} detailLabel="Details">
        <a href="/god-mode/users/geometry-user-22">Geometry User 22</a>
      </SplitView>,
    );

    const link = screen.getByRole("link", { name: "Geometry User 22" });
    const listWrapper = link.parentElement;
    const root = listWrapper?.parentElement;
    expect(listWrapper).not.toBeNull();
    expect(root).not.toBeNull();

    rerender(
      <SplitView detail={detail} detailLabel="Details">
        <a href="/god-mode/users/geometry-user-22">Geometry User 22</a>
      </SplitView>,
    );
    expect(screen.getByRole("link", { name: "Geometry User 22" })).toBe(link);
    expect(link.parentElement).toBe(listWrapper);
    expect(listWrapper?.parentElement).toBe(root);

    rerender(
      <SplitView detail={null} detailLabel="Details">
        <a href="/god-mode/users/geometry-user-22">Geometry User 22</a>
      </SplitView>,
    );
    expect(screen.getByRole("link", { name: "Geometry User 22" })).toBe(link);
    expect(link.parentElement).toBe(listWrapper);
    expect(listWrapper?.parentElement).toBe(root);
  });

  it("keeps a side-start list mounted and after its aside in DOM order", () => {
    setWidth(1280);
    const { rerender } = render(
      <SplitView side="start" detail={null}>
        <a href="#list">List</a>
      </SplitView>,
    );
    const list = screen.getByRole("link", { name: "List" }).parentElement;
    rerender(
      <SplitView side="start" detail={<div>Detail</div>} detailLabel="Detail">
        <a href="#list">List</a>
      </SplitView>,
    );
    const aside = screen.getByRole("complementary", { name: "Detail" });
    expect(screen.getByRole("link", { name: "List" }).parentElement).toBe(list);
    if (!list) throw new Error("SplitView list wrapper missing");
    expect(aside.compareDocumentPosition(list)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    rerender(
      <SplitView side="start" detail={null}>
        <a href="#list">List</a>
      </SplitView>,
    );
    expect(screen.getByRole("link", { name: "List" }).parentElement).toBe(list);
  });

  it("retains row-link focus when the desktop detail opens", () => {
    setWidth(1280);
    function OpenHarness() {
      const [open, setOpen] = useState(false);
      return (
        <SplitView
          detail={open ? <div>Detail body</div> : null}
          detailLabel="Details"
        >
          <a
            href="/god-mode/users/geometry-user-22"
            onClick={(event) => {
              event.preventDefault();
              setOpen(true);
            }}
          >
            Geometry User 22
          </a>
        </SplitView>
      );
    }
    render(<OpenHarness />);

    const link = screen.getByRole("link", { name: "Geometry User 22" });
    link.focus();
    fireEvent.click(link);

    expect(screen.getByText("Detail body")).toBeInTheDocument();
    expect(document.activeElement).toBe(link);
  });

  it("restores the last focused list control when the desktop detail closes", () => {
    setWidth(1280);
    function CloseHarness() {
      const [open, setOpen] = useState(false);
      return (
        <SplitView
          detail={
            open ? (
              <button type="button" onClick={() => setOpen(false)}>
                Close detail
              </button>
            ) : null
          }
          detailLabel="Details"
        >
          <a
            href="/god-mode/users/geometry-user-22"
            onClick={(event) => {
              event.preventDefault();
              setOpen(true);
            }}
          >
            Geometry User 22
          </a>
        </SplitView>
      );
    }
    render(<CloseHarness />);

    const link = screen.getByRole("link", { name: "Geometry User 22" });
    link.focus();
    fireEvent.click(link);
    const close = screen.getByRole("button", { name: "Close detail" });
    close.focus();
    fireEvent.click(close);

    expect(
      screen.queryByRole("button", { name: "Close detail" }),
    ).not.toBeInTheDocument();
    expect(document.activeElement).toBe(link);
  });

  it.each(["escape", "close-button"] as const)(
    "restores row-link focus when the mobile sheet closes by %s",
    async (closeMode) => {
      setWidth(800);
      function MobileHarness() {
        const [open, setOpen] = useState(false);
        return (
          <SplitView
            closeLabel="Close details"
            detail={open ? <div>Detail body</div> : null}
            detailLabel="Details"
            onCloseDetail={() => setOpen(false)}
          >
            <a
              href="/god-mode/users/geometry-user-22"
              onClick={(event) => {
                event.preventDefault();
                setOpen(true);
              }}
            >
              Geometry User 22
            </a>
          </SplitView>
        );
      }
      render(<MobileHarness />);

      const link = screen.getByRole("link", { name: "Geometry User 22" });
      link.focus();
      fireEvent.click(link);
      const dialog = await screen.findByRole("dialog");
      expect(dialog).toBeInTheDocument();

      if (closeMode === "escape") {
        fireEvent.keyDown(dialog, { key: "Escape" });
      } else {
        fireEvent.click(screen.getByRole("button", { name: "Close details" }));
      }

      await waitFor(() =>
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
      );
      await waitFor(() => expect(document.activeElement).toBe(link));
    },
  );

  it("stacks the detail inline below the breakpoint in stack mode", () => {
    setWidth(800);
    render(
      <SplitView
        detail={<div>Detail body</div>}
        detailLabel="Details"
        mobileMode="stack"
      >
        <div>Main body</div>
      </SplitView>,
    );

    expect(screen.getByText("Main body")).toBeInTheDocument();
    expect(
      screen.getByRole("complementary", { name: "Details" }),
    ).toContainElement(screen.getByText("Detail body"));
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
