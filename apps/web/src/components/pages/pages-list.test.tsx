import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PageList } from "@/fetchers/pages";
import { headingLevels } from "@/test/headings";

const mocks = vi.hoisted(() => ({
  canManageFeatures: false,
  archivedAt: null as string | null,
  getPages: vi.fn(),
  undeletePage: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({
  Link: ({ children }: { children?: React.ReactNode }) => (
    <a href="/">{children}</a>
  ),
  useNavigate: () => vi.fn(),
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: "en-US" },
  }),
}));
vi.mock("@/components/page-title", () => ({ default: () => null }));
vi.mock("@/components/agile/use-can-manage-project-features", () => ({
  useCanManageProjectFeatures: () => mocks.canManageFeatures,
}));
vi.mock("@/hooks/queries/agile/use-project-by-key", () => ({
  default: () => ({
    project: { id: "p1", slug: "HELP", archivedAt: mocks.archivedAt },
    isLoading: false,
  }),
}));
vi.mock("@/lib/toast", () => ({
  toast: { success: mocks.success, error: mocks.error },
}));
vi.mock("@/fetchers/pages", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/fetchers/pages")>()),
  getPages: (...args: unknown[]) => mocks.getPages(...args),
  undeletePage: (...args: unknown[]) => mocks.undeletePage(...args),
}));

import { HttpError } from "@/lib/http-error";
import { CreatePageDialog, PagesList } from "./pages-list";

function page(id: string, parentId: string | null, title: string) {
  return {
    id,
    projectId: "p1",
    parentId,
    title,
    snippet: `${title} snippet`,
    version: 1,
    updatedBy: { id: "u1", name: "Ada" },
    createdAt: "2026-10-24T00:00:00.000Z",
    updatedAt: "2026-10-24T00:00:00.000Z",
  };
}

function renderList() {
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <PagesList projectKey="HELP" />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  mocks.canManageFeatures = false;
  mocks.archivedAt = null;
  mocks.getPages.mockReset();
  mocks.undeletePage.mockReset();
  mocks.success.mockReset();
  mocks.error.mockReset();
});

describe("PagesList", () => {
  it("shows the tree in order and the create action for an editor", async () => {
    mocks.getPages.mockResolvedValue({
      canEdit: true,
      pages: [
        page("b", null, "Beta"),
        page("a1", "a", "Child"),
        page("a", null, "Alpha"),
      ],
    } satisfies PageList);
    renderList();
    const items = await screen.findAllByRole("listitem");
    expect(items.map((item) => item.textContent)).toEqual([
      expect.stringContaining("Alpha"),
      expect.stringContaining("Child"),
      expect.stringContaining("Beta"),
    ]);
    expect(screen.getByText("list.create")).toBeTruthy();
  });

  it("hides the create action from a reader", async () => {
    mocks.getPages.mockResolvedValue({
      canEdit: false,
      pages: [page("a", null, "Alpha")],
    } satisfies PageList);
    renderList();
    await screen.findByText("Alpha");
    expect(screen.queryByText("list.create")).toBeNull();
    expect(screen.queryByText("list.showDeleted")).toBeNull();
  });

  it("hides create and recovery controls when the project is archived", async () => {
    mocks.archivedAt = "2026-10-01T00:00:00.000Z";
    mocks.getPages.mockResolvedValue({
      canEdit: true,
      pages: [page("a", null, "Alpha")],
    } satisfies PageList);
    renderList();
    await screen.findByText("Alpha");
    expect(screen.queryByText("list.create")).toBeNull();
    expect(screen.queryByText("list.showDeleted")).toBeNull();
  });

  it("shows the empty state", async () => {
    mocks.getPages.mockResolvedValue({ canEdit: true, pages: [] });
    renderList();
    expect(await screen.findByTestId("pages-empty")).toBeTruthy();
  });

  it("shows the Pages feature-off state, not 'project not found', when Pages is off (A-11)", async () => {
    const { PagesDisabledError } = await import("@/fetchers/pages");
    mocks.getPages.mockRejectedValue(new PagesDisabledError());
    renderList();
    expect(await screen.findByTestId("feature-off-pages")).toBeTruthy();
    expect(screen.queryByText("list.notFound")).toBeNull();
    expect(mocks.getPages).toHaveBeenCalledTimes(1);
    // The off state is the whole page, so its title is the page's one h1.
    expect(headingLevels()).toEqual([1]);
  });

  it("offers Open feature settings with Pages off only to someone who can manage the project", async () => {
    const { PagesDisabledError } = await import("@/fetchers/pages");
    mocks.getPages.mockRejectedValue(new PagesDisabledError());
    renderList();
    expect(await screen.findByTestId("feature-off-pages")).toBeTruthy();
    expect(screen.queryByText("featureOff.openSettings")).toBeNull();
    cleanup();

    mocks.canManageFeatures = true;
    renderList();
    expect(await screen.findByText("featureOff.openSettings")).toBeTruthy();
    expect(screen.getByText("featureOff.pages.manageDescription")).toBeTruthy();
  });

  it("shows one not-found message for a project the caller cannot reach", async () => {
    mocks.getPages.mockRejectedValue(new HttpError(404, "Not found"));
    renderList();
    expect(await screen.findByText("list.notFound")).toBeTruthy();
  });

  it("lists deleted pages separately and restores only pages inside the window with live parents", async () => {
    const live = page("live", null, "Live page");
    const deletedParent = {
      ...page("parent", null, "Deleted parent"),
      deletedAt: "2026-10-20T00:00:00.000Z",
      purgeAfter: "2099-01-01T00:00:00.000Z",
    };
    const deletedChild = {
      ...page("child", "parent", "Deleted child"),
      deletedAt: "2026-10-20T00:00:00.000Z",
      purgeAfter: "2099-01-01T00:00:00.000Z",
    };
    const expired = {
      ...page("expired", null, "Expired page"),
      deletedAt: "2026-09-01T00:00:00.000Z",
      purgeAfter: "2026-10-01T00:00:00.000Z",
    };
    mocks.getPages.mockImplementation(
      (_projectKey: string, options?: { deletedOnly?: boolean }) =>
        Promise.resolve(
          options?.deletedOnly
            ? { canEdit: true, pages: [deletedParent, deletedChild, expired] }
            : { canEdit: true, pages: [live] },
        ),
    );
    mocks.undeletePage.mockResolvedValue({ id: "parent" });
    renderList();
    await screen.findByText("Live page");
    fireEvent.click(screen.getByRole("button", { name: "list.showDeleted" }));

    await screen.findByText("Deleted parent");
    expect(screen.queryByRole("link", { name: "Deleted parent" })).toBeNull();
    expect(screen.queryByText("Live page")).toBeNull();
    expect(mocks.getPages).toHaveBeenLastCalledWith("HELP", {
      deletedOnly: true,
    });

    const restoreButtons = screen.getAllByRole("button", {
      name: "list.restore",
    });
    expect(restoreButtons[0]).toBeEnabled();
    expect(restoreButtons[1]).toBeDisabled();
    expect(restoreButtons[2]).toBeDisabled();
    expect(screen.getAllByText("list.restoreParentFirst")).toHaveLength(1);
    expect(screen.getAllByText("list.restoreExpired")).toHaveLength(1);

    fireEvent.click(restoreButtons[0] as HTMLButtonElement);
    await waitFor(() =>
      expect(mocks.undeletePage).toHaveBeenCalledWith("HELP", "parent"),
    );
    expect(mocks.success).toHaveBeenCalledWith("list.restored");
  });
});

describe("CreatePageDialog parent picker (A-17)", () => {
  function renderDialog(initialParentId: string | null) {
    return render(
      <QueryClientProvider client={new QueryClient()}>
        <CreatePageDialog
          projectKey="HELP"
          pages={[page("pg-alpha-id", null, "Alpha")]}
          initialParentId={initialParentId}
          onClose={vi.fn()}
          finalFocus={() => false}
        />
      </QueryClientProvider>,
    );
  }

  it("shows the top-level label, not the sentinel value", () => {
    renderDialog(null);
    const trigger = screen.getByRole("combobox");
    expect(trigger.textContent).toContain("fields.topLevel");
    expect(trigger.textContent).not.toContain("none");
  });

  it("shows the chosen parent's title, not its id", () => {
    renderDialog("pg-alpha-id");
    const trigger = screen.getByRole("combobox");
    expect(trigger.textContent).toContain("Alpha");
    expect(trigger.textContent).not.toContain("pg-alpha-id");
  });
});
