import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import MyWork from "./my-work";

vi.mock("react-i18next", async () => ({
  ...(await vi.importActual<typeof import("react-i18next")>("react-i18next")),
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: "en-US", resolvedLanguage: "en-US" },
  }),
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({
    children,
    to,
    params,
  }: {
    children: React.ReactNode;
    to: string;
    params: { key: string };
  }) => <a href={to.replace("$key", params.key)}>{children}</a>,
}));

vi.mock("@tanstack/react-query", async () => ({
  ...(await vi.importActual<typeof import("@tanstack/react-query")>(
    "@tanstack/react-query",
  )),
  useInfiniteQuery: () => ({ data: undefined, isLoading: true }),
}));

vi.mock("@/hooks/queries/workspace/use-active-workspace", () => ({
  default: () => ({ data: undefined }),
}));
vi.mock("@/hooks/queries/approval/use-get-my-approvals", () => ({
  default: () => ({
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
    data: {
      approvals: [
        {
          id: "approval-1",
          kind: "cab",
          workItemKey: "HELP-1",
          workItemTitle: "Change the firewall",
          requester: { displayName: "Mia Manager" },
          expiresAt: "2026-12-31T00:00:00.000Z",
        },
      ],
    },
  }),
}));
vi.mock("@/components/work-item/work-item-list", () => ({
  default: () => null,
}));

afterEach(cleanup);

describe("My work approvals lens", () => {
  it("AP-19: offers the approvals lens on My work and lists the approvals waiting on the viewer", () => {
    const onLensChange = vi.fn();
    render(
      <MyWork
        lens="approvals"
        item={undefined}
        onLensChange={onLensChange}
        onItemChange={() => undefined}
      />,
    );
    expect(
      screen.getByRole("tab", { name: "navigation:myWork.approvals" }),
    ).toHaveAttribute("aria-selected", "true");
    const link = screen.getByRole("link", {
      name: "HELP-1 · Change the firewall",
    });
    expect(link).toHaveAttribute("href", "/agent/work-items/HELP-1");
    expect(screen.getByText("navigation:myWork.kindCab")).toBeVisible();
    expect(screen.getByText("Mia Manager")).toBeVisible();

    fireEvent.mouseDown(
      screen.getByRole("tab", { name: "navigation:myWork.assigned" }),
    );
    fireEvent.click(
      screen.getByRole("tab", { name: "navigation:myWork.assigned" }),
    );
    expect(onLensChange).toHaveBeenCalledWith("assigned");
  });
});
