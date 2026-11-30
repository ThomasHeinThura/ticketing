import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RequestConversation } from "./request-conversation";

let mockHash = "";
vi.mock("@tanstack/react-router", () => ({
  useLocation: () => ({ hash: mockHash }),
}));

vi.mock("@/lib/i18n/portal-translation", () => ({
  usePortalTranslation: () => ({ t: (key: string) => key }),
}));

afterEach(() => {
  cleanup();
  mockHash = "";
});

function shell(overrides: Partial<Parameters<typeof RequestConversation>[0]>) {
  return (
    <RequestConversation
      header={{ title: "VPN profile", ref: "SUP-1", subtitle: "Service" }}
      thread={[
        {
          id: "c1",
          author: "Our team",
          createdAt: "2026-11-02T09:00:00.000Z",
          body: "Can you test it today?",
        },
      ]}
      canReply
      composer={<p>composer</p>}
      rail={[
        { key: "status", label: "Status", value: "In progress" },
        { key: "priority", label: "Severity", value: "High" },
      ]}
      locale="en-US"
      {...overrides}
    />
  );
}

describe("RequestConversation", () => {
  it("renders the composer only when canReply", () => {
    const { rerender } = render(shell({}));
    expect(screen.getByText("composer")).toBeVisible();
    rerender(shell({ canReply: false }));
    expect(screen.queryByText("composer")).toBeNull();
  });

  it("shows exactly the facts it is given in the rail, never an assignee", () => {
    render(shell({}));
    const rail = screen.getByRole("complementary", { name: "request.details" });
    expect(
      within(rail)
        .getAllByRole("term")
        .map((t) => t.textContent),
    ).toEqual(["Status", "Severity"]);
    expect(rail.textContent?.toLowerCase()).not.toContain("assignee");
  });

  it("renders the thread it is given, in order, with an empty state", () => {
    const { rerender } = render(shell({}));
    expect(screen.getByText("Can you test it today?")).toBeVisible();
    expect(screen.getByText(/Our team/)).toBeVisible();
    rerender(shell({ thread: [] }));
    expect(screen.getByText("request.conversationEmpty")).toBeVisible();
  });

  it("puts the rail after the thread in the DOM so it collapses under it on mobile", () => {
    render(shell({}));
    const thread = screen.getByRole("heading", { name: "intake.conversation" });
    const rail = screen.getByRole("complementary");
    expect(
      thread.compareDocumentPosition(rail) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("renders submission actions in the header actions bar", () => {
    render(shell({ actions: <p>withdraw</p> }));
    const header = screen.getByRole("banner");
    expect(within(header).getByText("withdraw")).toBeVisible();
  });

  it("scrolls to a #comment hash once, not on every re-render with an equal thread", () => {
    mockHash = "#comment-c1";
    const scroll = vi.fn();
    const original = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scroll;
    try {
      const entry = () => [
        {
          id: "c1",
          author: "Our team",
          createdAt: "2026-11-02T09:00:00.000Z",
          body: "Hi",
        },
      ];
      const { rerender } = render(shell({ thread: entry() }));
      expect(scroll).toHaveBeenCalledTimes(1);
      rerender(shell({ thread: entry() }));
      rerender(shell({ thread: entry() }));
      expect(scroll).toHaveBeenCalledTimes(1);
    } finally {
      HTMLElement.prototype.scrollIntoView = original;
    }
  });
});
