import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => vi.fn(),
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

import SettingsSidebar, { SettingsSidebarProvider } from "./SettingsSidebar";

afterEach(cleanup);
const visibleRects = { length: 1, item: () => null } as unknown as DOMRectList;
const hiddenRects = { length: 0, item: () => null } as unknown as DOMRectList;

function renderMenu(
  menuOpen: boolean,
  workspaceId: string | null = "workspace-1",
  options?: { backToProject?: string; workspaceLoading?: boolean },
) {
  return render(
    <SettingsSidebarProvider
      workspaceId={workspaceId ?? undefined}
      workspaceLoading={options?.workspaceLoading}
      backToProject={options?.backToProject}
      menuOpen={menuOpen}
      setMenuOpen={() => {}}
    >
      <SettingsSidebar>
        <a href="/dashboard/settings/workspace/members">Members</a>
      </SettingsSidebar>
    </SettingsSidebarProvider>,
  );
}

// UX-10: below lg the settings menu is the sheet, so a 768 px tablet gives the page the width.
describe("SettingsSidebar", () => {
  it("docks the menu column only from lg up", () => {
    const { container } = renderMenu(false);
    const column = container.querySelector("aside");
    expect(column).toHaveClass("hidden", "lg:block");
    expect(column).not.toHaveClass("md:block");
  });

  it("opens the same menu as a sheet below lg", async () => {
    renderMenu(true);
    const sheet = await screen.findByRole("dialog");
    expect(sheet).toHaveClass("lg:hidden");
    expect(sheet).not.toHaveClass("md:hidden");
  });

  it("pins the mobile sheet header and gives the menu body its own vertical scroll area", async () => {
    renderMenu(true);
    const sheet = await screen.findByRole("dialog");
    const back = within(sheet).getByRole("button", {
      name: "navigation:page.backToWorkspace",
    });
    expect(back.parentElement).toHaveClass("shrink-0");

    const menuLink = within(sheet).getByRole("link", { name: "Members" });
    const scrollBody = menuLink.closest("div.min-h-0.flex-1.overflow-y-auto");
    expect(scrollBody).not.toBeNull();
    expect(scrollBody).toHaveClass("overscroll-y-contain");
  });

  it("disables the mobile back button inside a tooltip wrapper when workspaceId is absent", async () => {
    renderMenu(true, null);
    const back = await screen.findByRole("button", {
      name: "navigation:page.backToWorkspace",
    });
    expect(back).toBeDisabled();
    expect(back).toHaveAttribute(
      "aria-description",
      "auth:onboarding.noWorkspace.title",
    );
    expect(
      back.closest('span.block.w-full[data-slot="tooltip-trigger"]'),
    ).not.toBeNull();
  });

  it("shows Back to Project in the mobile sheet and omits no-workspace tooltip while loading", async () => {
    renderMenu(true, null, { workspaceLoading: true });
    const loadingBack = await screen.findByRole("button", {
      name: "navigation:page.backToWorkspace",
    });
    expect(loadingBack).toBeDisabled();
    expect(loadingBack).not.toHaveAttribute("aria-description");
    expect(loadingBack.closest('[data-slot="tooltip-trigger"]')).toBeNull();

    cleanup();
    renderMenu(true, "workspace-1", {
      backToProject: "/agent/projects/sup/board",
    });
    expect(
      await screen.findByRole("button", {
        name: "navigation:page.backToProject",
      }),
    ).toBeEnabled();
  });

  it("focuses the visible desktop filter and leaves slash alone when it is hidden", () => {
    renderMenu(false);
    const inputs = screen.getAllByRole("textbox", {
      name: "settings:filterSettings",
    });
    vi.spyOn(inputs[0], "getClientRects").mockReturnValue(visibleRects);
    const visibleEvent = new KeyboardEvent("keydown", {
      key: "/",
      bubbles: true,
      cancelable: true,
    });
    document.dispatchEvent(visibleEvent);
    expect(visibleEvent.defaultPrevented).toBe(true);
    expect(inputs[0]).toHaveFocus();

    vi.spyOn(inputs[0], "getClientRects").mockReturnValue(hiddenRects);
    inputs[0].blur();
    const hiddenEvent = new KeyboardEvent("keydown", {
      key: "/",
      bubbles: true,
      cancelable: true,
    });
    document.dispatchEvent(hiddenEvent);
    expect(hiddenEvent.defaultPrevented).toBe(false);
  });

  it("focuses the open mobile filter, skips editable targets, and clears on Escape", () => {
    renderMenu(true);
    const dialog = screen.getByRole("dialog");
    const input = within(dialog).getByRole("textbox", {
      name: "settings:filterSettings",
    });
    vi.spyOn(dialog, "getClientRects").mockReturnValue(visibleRects);
    vi.spyOn(input, "getClientRects").mockReturnValue(visibleRects);
    const sheetButton = within(dialog).getByRole("button", {
      name: "navigation:page.backToWorkspace",
    });
    sheetButton.focus();
    const event = new KeyboardEvent("keydown", {
      key: "/",
      bubbles: true,
      cancelable: true,
    });
    sheetButton.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(input).toHaveFocus();

    const editable = document.createElement("textarea");
    document.body.append(editable);
    const editableEvent = new KeyboardEvent("keydown", {
      key: "/",
      bubbles: true,
      cancelable: true,
    });
    editable.dispatchEvent(editableEvent);
    expect(editableEvent.defaultPrevented).toBe(false);
    editable.remove();

    fireEvent.change(input, { target: { value: "members" } });
    input.focus();
    const escapeEvent = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    act(() => {
      input.dispatchEvent(escapeEvent);
    });
    expect(escapeEvent.defaultPrevented).toBe(true);
    expect(input).toHaveValue("");
  });

  it("leaves slash on a control inside an unrelated dialog", () => {
    renderMenu(false);
    const input = screen.getByRole("textbox", {
      name: "settings:filterSettings",
    });
    vi.spyOn(input, "getClientRects").mockReturnValue(visibleRects);
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    vi.spyOn(dialog, "getClientRects").mockReturnValue(visibleRects);
    const cancel = document.createElement("button");
    cancel.textContent = "Cancel";
    dialog.append(cancel);
    document.body.append(dialog);
    cancel.focus();
    const event = new KeyboardEvent("keydown", {
      key: "/",
      bubbles: true,
      cancelable: true,
    });
    cancel.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(false);
    expect(cancel).toHaveFocus();
    dialog.remove();
  });
});
