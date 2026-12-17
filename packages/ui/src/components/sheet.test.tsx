import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import {
  Sheet,
  SheetPanel,
  SheetPopup,
  SheetTitle,
  SheetTrigger,
} from "./sheet";

afterEach(() => {
  cleanup();
});

describe("Sheet", () => {
  it("renders the close button with the caller-supplied accessible name", () => {
    render(
      <Sheet defaultOpen>
        <SheetPopup closeLabel="Close">
          <SheetTitle>Filters</SheetTitle>
        </SheetPopup>
      </Sheet>,
    );

    expect(screen.getByRole("button", { name: "Close" })).toBeInTheDocument();
  });

  it("closes and returns focus to the trigger when the close button is activated", async () => {
    render(
      <Sheet>
        <SheetTrigger>Open filters</SheetTrigger>
        <SheetPopup closeLabel="Close">
          <SheetTitle>Filters</SheetTitle>
        </SheetPopup>
      </Sheet>,
    );

    const trigger = screen.getByRole("button", { name: "Open filters" });
    fireEvent.click(trigger);
    expect(screen.getByText("Filters")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByText("Filters")).not.toBeInTheDocument();
    // Base UI restores focus asynchronously (accessibility.md:51: "closing
    // returns focus to the trigger"), so poll rather than assert synchronously.
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("closes and returns focus to the trigger when closed with Escape", async () => {
    render(
      <Sheet>
        <SheetTrigger>Open filters</SheetTrigger>
        <SheetPopup closeLabel="Close">
          <SheetTitle>Filters</SheetTitle>
        </SheetPopup>
      </Sheet>,
    );

    const trigger = screen.getByRole("button", { name: "Open filters" });
    fireEvent.click(trigger);
    expect(screen.getByText("Filters")).toBeInTheDocument();

    fireEvent.keyDown(screen.getByText("Filters"), { key: "Escape" });
    expect(screen.queryByText("Filters")).not.toBeInTheDocument();
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });

  it("does not render a close button when showCloseButton is false", () => {
    render(
      <Sheet defaultOpen>
        <SheetPopup showCloseButton={false}>
          <SheetTitle>Filters</SheetTitle>
        </SheetPopup>
      </Sheet>,
    );

    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("contains vertical overscroll inside its scrolling panel", () => {
    render(
      <Sheet defaultOpen>
        <SheetPopup closeLabel="Close">
          <SheetTitle>Filters</SheetTitle>
          <SheetPanel>
            <div>Panel content</div>
          </SheetPanel>
        </SheetPopup>
      </Sheet>,
    );

    const panel = screen
      .getByText("Panel content")
      .closest('[data-slot="sheet-panel"]');
    expect(panel?.parentElement).toHaveClass("overscroll-y-contain");
  });
});

describe("Sheet motion", () => {
  it("slides on the house spring, not a generic ease-out", () => {
    render(
      <Sheet defaultOpen>
        <SheetPopup closeLabel="Close">
          <SheetTitle>Filters</SheetTitle>
        </SheetPopup>
      </Sheet>,
    );

    const popup = document.querySelector('[data-slot="sheet-popup"]');
    expect(popup).toHaveClass("ease-spring", "duration-base");
    expect(popup).not.toHaveClass("ease-out");
  });
});
