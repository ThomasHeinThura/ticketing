import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expectNoA11yViolations } from "@taskdesk/ui/test/a11y";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  PortalWorkBoard,
  PortalWorkCard,
  PortalWorkList,
  PortalWorkStatus,
} from "@/fetchers/portal/work";
import PortalWorkTab, { workCardAsCase } from "./portal-work-tab";

const getPortalWorkList = vi.hoisted(() => vi.fn());
const getPortalWorkBoard = vi.hoisted(() => vi.fn());

vi.mock("@tanstack/react-router", async () => {
  const React = await vi.importActual<typeof import("react")>("react");
  return {
    Link: React.forwardRef<
      HTMLAnchorElement,
      React.AnchorHTMLAttributes<HTMLAnchorElement> & {
        to: string;
        params?: Record<string, string>;
      }
    >(({ children, to, params, ...props }, ref) => (
      <a
        href={Object.entries(params ?? {}).reduce(
          (path, [name, value]) => path.replace(`$${name}`, value),
          to,
        )}
        ref={ref}
        {...props}
      >
        {children}
      </a>
    )),
  };
});

vi.mock("@/lib/i18n/portal-translation", () => ({
  usePortalTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options
        ? `${key}(${Object.entries(options)
            .map(([name, value]) => `${name}=${String(value)}`)
            .join(",")})`
        : key,
    i18n: { resolvedLanguage: "en-US", language: "en-US" },
  }),
}));

vi.mock("@/fetchers/portal/work", () => ({
  getPortalWorkList,
  getPortalWorkBoard,
  portalWorkKeys: {
    work: (id: string, key: string, view: string) => [
      "portal",
      id,
      "projects",
      "detail",
      key,
      "work",
      view,
    ],
  },
}));

const STATUSES: PortalWorkStatus[] = [
  "received",
  "need_more_info",
  "in_progress",
  "resolved",
  "declined",
  "closed",
  "withdrawn",
];

const card = (overrides: Partial<PortalWorkCard> = {}): PortalWorkCard => ({
  ref: "SUB-12",
  source: "submission",
  title: "Reset my password",
  status: "in_progress",
  priority: "high",
  typeName: "Support",
  startDate: null,
  dueDate: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-11-30T09:00:00.000Z",
  createdBy: { name: null, isYou: true },
  raisedBySupport: false,
  ...overrides,
});

const direct = card({
  ref: "CON-7",
  source: "direct",
  title: "Rotate the VPN certificate",
  createdBy: { name: null, isYou: false },
  raisedBySupport: true,
  dueDate: null,
});

function list(
  items: PortalWorkCard[],
  nextCursor: string | null = null,
): PortalWorkList {
  return { view: "list", items, nextCursor };
}

function board(
  columns: Partial<Record<PortalWorkStatus, PortalWorkCard[]>> = {},
  cursors: Partial<Record<PortalWorkStatus, string>> = {},
): PortalWorkBoard {
  return {
    view: "board",
    columns: STATUSES.map((status) => ({
      status,
      count: (columns[status] ?? []).length + (cursors[status] ? 1 : 0),
      items: columns[status] ?? [],
      nextCursor: cursors[status] ?? null,
    })),
  };
}

function renderTab() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <PortalWorkTab portalUserId="customer-a" projectKey="CON" />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  getPortalWorkList.mockReset();
  getPortalWorkBoard.mockReset();
});

describe("PortalWorkTab list", () => {
  it("lists the work with each card opening the page of its source", async () => {
    getPortalWorkList.mockResolvedValue(list([card(), direct]));
    renderTab();
    expect(await screen.findByRole("link", { name: "SUB-12" })).toHaveAttribute(
      "href",
      "/submissions/SUB-12",
    );
    expect(screen.getByRole("link", { name: "CON-7" })).toHaveAttribute(
      "href",
      "/requests/CON-7",
    );
    // A team item reads as the support team's, never as a name.
    expect(
      screen.getByText("Rotate the VPN certificate").closest("tr"),
    ).toHaveTextContent("cases.supportTeam");
    expect(getPortalWorkList).toHaveBeenCalledWith("CON", undefined);
  });

  it("asks for the next page with the cursor", async () => {
    getPortalWorkList.mockResolvedValueOnce(list([card()], "cursor-2"));
    getPortalWorkList.mockResolvedValueOnce(list([direct]));
    renderTab();
    await screen.findByRole("link", { name: "SUB-12" });
    fireEvent.click(
      screen.getByRole("button", { name: "projects.detail.work.showMore" }),
    );
    expect(await screen.findByRole("link", { name: "CON-7" })).toBeVisible();
    expect(getPortalWorkList).toHaveBeenLastCalledWith("CON", "cursor-2");
    expect(
      screen.queryByRole("button", { name: "projects.detail.work.showMore" }),
    ).toBeNull();
  });

  it("says so when the next page fails to load, keeping the rows", async () => {
    getPortalWorkList.mockResolvedValueOnce(list([card()], "cursor-2"));
    getPortalWorkList.mockRejectedValueOnce(new Error("boom"));
    renderTab();
    await screen.findByRole("link", { name: "SUB-12" });
    fireEvent.click(
      screen.getByRole("button", { name: "projects.detail.work.showMore" }),
    );
    expect(
      await screen.findByText("projects.detail.work.loadFailed"),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "SUB-12" })).toBeVisible();
  });

  it("says so when there is nothing to show, and offers a retry on failure", async () => {
    getPortalWorkList.mockResolvedValueOnce(list([]));
    const { unmount } = renderTab();
    expect(
      await screen.findByText("projects.detail.work.emptyTitle"),
    ).toBeInTheDocument();
    unmount();
    getPortalWorkList.mockRejectedValueOnce(new Error("boom"));
    renderTab();
    expect(
      await screen.findByText("projects.detail.work.loadFailed"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "common:actions.retry" }),
    ).toBeInTheDocument();
  });

  it("maps a card to a case row without inventing an SLA, project or assignee", () => {
    expect(workCardAsCase(card())).toMatchObject({
      ref: "SUB-12",
      source: "submission",
      requestTypeName: "Support",
      customerStatus: "in_progress",
      sla: null,
      project: null,
      isRequester: true,
    });
  });

  it("has no accessibility violations", async () => {
    getPortalWorkList.mockResolvedValue(list([card(), direct]));
    const { container } = renderTab();
    await screen.findByRole("link", { name: "SUB-12" });
    await expectNoA11yViolations(container);
  });
});

describe("PortalWorkTab board", () => {
  async function openBoard() {
    getPortalWorkList.mockResolvedValue(list([card()]));
    renderTab();
    await screen.findByRole("link", { name: "SUB-12" });
    fireEvent.click(
      screen.getByRole("button", { name: "projects.detail.work.view.board" }),
    );
  }

  it("shows a due date as the calendar day west of UTC", async () => {
    vi.stubEnv("TZ", "America/Los_Angeles");
    try {
      getPortalWorkBoard.mockResolvedValue(board({ in_progress: [card()] }));
      await openBoard();
      expect(
        await screen.findByText(
          /projects\.detail\.work\.board\.due\(date=Dec 1, 2026\)/u,
        ),
      ).toBeVisible();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("has one column per customer status and no drag handlers", async () => {
    getPortalWorkBoard.mockResolvedValue(
      board({ in_progress: [card()], received: [direct] }),
    );
    await openBoard();
    const inProgress = await screen.findByRole("group", {
      name: "request.status.in_progress",
    });
    const columns = within(
      screen.getByRole("list", { name: "projects.detail.work.title" }),
    ).getAllByRole("group");
    expect(columns.map((column) => column.getAttribute("aria-label"))).toEqual(
      STATUSES.map((status) => `request.status.${status}`),
    );
    expect(within(inProgress).getByText("Reset my password")).toBeVisible();
    // Read-only: nothing is draggable or sortable.
    expect(document.querySelector("[draggable='true']")).toBeNull();
    expect(document.querySelector("[aria-roledescription]")).toBeNull();
  });

  it("opens a submission card on its submission page and a direct card on /requests", async () => {
    getPortalWorkBoard.mockResolvedValue(
      board({ in_progress: [card()], received: [direct] }),
    );
    await openBoard();
    expect(
      await screen.findByRole("link", { name: "Reset my password" }),
    ).toHaveAttribute("href", "/submissions/SUB-12");
    expect(
      screen.getByRole("link", { name: "Rotate the VPN certificate" }),
    ).toHaveAttribute("href", "/requests/CON-7");
  });

  it("loads the rest of one column with its own cursor", async () => {
    getPortalWorkBoard.mockResolvedValueOnce(
      board({ in_progress: [card()] }, { in_progress: "col-cursor" }),
    );
    getPortalWorkBoard.mockResolvedValueOnce({
      view: "board",
      columns: [
        { status: "in_progress", count: 2, items: [direct], nextCursor: null },
      ],
    } satisfies PortalWorkBoard);
    await openBoard();
    const column = await screen.findByRole("group", {
      name: "request.status.in_progress",
    });
    fireEvent.click(
      within(column).getByRole("button", {
        name: "projects.detail.work.showMore",
      }),
    );
    expect(
      await within(column).findByText("Rotate the VPN certificate"),
    ).toBeVisible();
    expect(getPortalWorkBoard).toHaveBeenLastCalledWith("CON", {
      status: "in_progress",
      cursor: "col-cursor",
    });
    expect(
      within(column).queryByRole("button", {
        name: "projects.detail.work.showMore",
      }),
    ).toBeNull();
  });
});
