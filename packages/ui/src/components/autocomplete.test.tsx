import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectNoA11yViolations } from "../test/a11y";
import {
  Autocomplete,
  AutocompleteInput,
  AutocompleteItem,
  AutocompleteList,
} from "./autocomplete";

afterEach(() => {
  cleanup();
});

describe("Autocomplete", () => {
  it("filters the visible items as the input value changes", () => {
    render(
      <Autocomplete inline items={["Apple", "Banana", "Cherry"]} open>
        <AutocompleteInput aria-label="Search fruit" />
        <AutocompleteList>
          {(item: string) => (
            <AutocompleteItem key={item}>{item}</AutocompleteItem>
          )}
        </AutocompleteList>
      </Autocomplete>,
    );

    expect(screen.getByText("Apple")).toBeInTheDocument();
    expect(screen.getByText("Banana")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Search fruit"), {
      target: { value: "Ban" },
    });

    expect(screen.queryByText("Apple")).not.toBeInTheDocument();
    expect(screen.getByText("Banana")).toBeInTheDocument();
  });

  it("calls onClick on the item when it is selected by pointer", () => {
    const onSelectBanana = vi.fn();
    render(
      <Autocomplete inline open>
        <AutocompleteInput aria-label="Search fruit" />
        <AutocompleteList>
          <AutocompleteItem value="apple">Apple</AutocompleteItem>
          <AutocompleteItem onClick={onSelectBanana} value="banana">
            Banana
          </AutocompleteItem>
        </AutocompleteList>
      </Autocomplete>,
    );

    fireEvent.click(screen.getByText("Banana"));
    expect(onSelectBanana).toHaveBeenCalledTimes(1);
  });

  it("renders the trigger button with a default accessible name", () => {
    render(
      <Autocomplete items={["Apple", "Banana"]}>
        <AutocompleteInput aria-label="Search fruit" showTrigger />
      </Autocomplete>,
    );

    expect(
      screen.getByRole("button", { name: "Toggle options" }),
    ).toBeInTheDocument();
  });

  it("contains vertical overscroll in the list scroll viewport", () => {
    render(
      <Autocomplete inline items={["Apple", "Banana"]} open>
        <AutocompleteInput aria-label="Search fruit" />
        <AutocompleteList>
          {(item: string) => (
            <AutocompleteItem key={item}>{item}</AutocompleteItem>
          )}
        </AutocompleteList>
      </Autocomplete>,
    );

    expect(
      document.querySelector('[data-slot="scroll-area-viewport"]'),
    ).toHaveClass("overscroll-y-contain");
  });

  it("has no accessibility violations", async () => {
    const { baseElement } = render(
      <Autocomplete inline items={["Apple", "Banana"]} open>
        <AutocompleteInput aria-label="Search fruit" showTrigger />
        <AutocompleteList>
          {(item: string) => (
            <AutocompleteItem key={item}>{item}</AutocompleteItem>
          )}
        </AutocompleteList>
      </Autocomplete>,
    );

    await expectNoA11yViolations(baseElement);
  });
});
