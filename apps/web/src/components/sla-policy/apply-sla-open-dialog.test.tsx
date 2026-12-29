import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ApplySlaOpenResult } from "@/fetchers/sla-policy";

const apply = vi.hoisted(() => vi.fn());

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => {
      if (options && "applied" in options)
        return `${key} ${options.applied}/${options.total}`;
      if (options && "count" in options) return `${key} ${options.count}`;
      return key;
    },
  }),
}));
vi.mock("@/fetchers/sla-policy", () => ({
  applySlaPoliciesToOpenItems: apply,
}));

import { HttpError } from "@/lib/http-error";
import { ApplySlaOpenDialog } from "./apply-sla-open-dialog";

function result(
  overrides: Partial<ApplySlaOpenResult> = {},
): ApplySlaOpenResult {
  return {
    dryRun: false,
    eligibleCount: 0,
    appliedCount: 0,
    projectCount: 0,
    skippedNoPolicyCount: 0,
    remainingCount: 0,
    hasMore: false,
    ...overrides,
  };
}

const preview = (overrides: Partial<ApplySlaOpenResult> = {}) =>
  result({
    dryRun: true,
    eligibleCount: 500,
    remainingCount: 700,
    projectCount: 4,
    skippedNoPolicyCount: 9,
    hasMore: true,
    ...overrides,
  });

function deferred() {
  let resolve!: (value: ApplySlaOpenResult) => void;
  const promise = new Promise<ApplySlaOpenResult>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** The options of the nth call: `[input, { idempotencyKey, signal }]`. */
const options = (call: number) =>
  apply.mock.calls[call]?.[1] as {
    idempotencyKey?: string;
    signal: AbortSignal;
  };

function renderDialog(workspaceId = "workspace-1") {
  const client = new QueryClient();
  const invalidate = vi.spyOn(client, "invalidateQueries");
  const onClose = vi.fn();
  const element = (id: string) => (
    <QueryClientProvider client={client}>
      <ApplySlaOpenDialog workspaceId={id} onClose={onClose} />
    </QueryClientProvider>
  );
  const view = render(element(workspaceId));
  return {
    ...view,
    invalidate,
    onClose,
    switchWorkspace: (id: string) => view.rerender(element(id)),
  };
}

const confirm = () =>
  screen.findByRole("button", {
    name: "apply.confirm",
  }) as Promise<HTMLElement>;

beforeEach(() => apply.mockReset());
afterEach(cleanup);

describe("apply SLA policies to open items", () => {
  it("previews with a dry run and counts what lies beyond the first batch", async () => {
    apply.mockResolvedValue(preview());
    const { invalidate } = renderDialog();
    expect(await screen.findByText("1200")).toBeInTheDocument();
    expect(screen.getByText("4+")).toBeInTheDocument();
    expect(screen.getByText("9")).toHaveClass("tabular-nums");
    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply.mock.calls[0]?.[0]).toEqual({
      workspaceId: "workspace-1",
      dryRun: true,
      limit: 500,
    });
    expect(options(0).signal.aborted).toBe(false);
    expect(invalidate).not.toHaveBeenCalled();
  });

  it("offers only Close when nothing is eligible", async () => {
    apply.mockResolvedValue(
      preview({ eligibleCount: 0, remainingCount: 0, hasMore: false }),
    );
    renderDialog();
    expect(await screen.findByText("apply.none")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "apply.confirm" })).toBeNull();
    expect(
      screen.queryByRole("button", { name: "common:actions.cancel" }),
    ).toBeNull();
    expect(
      screen.getAllByRole("button", { name: "common:actions.close" }).length,
    ).toBeGreaterThan(0);
  });

  it("offers a retry when the preview fails", async () => {
    apply.mockRejectedValueOnce(new Error("down"));
    apply.mockResolvedValue(preview());
    renderDialog();
    expect(await screen.findByText("apply.previewError")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "list.retry" }));
    expect(await screen.findByText("1200")).toBeInTheDocument();
  });

  it("loops batches while there is more, one idempotency key each, then invalidates", async () => {
    apply
      .mockResolvedValueOnce(preview())
      .mockResolvedValueOnce(result({ appliedCount: 500, hasMore: true }))
      .mockResolvedValueOnce(result({ appliedCount: 500, hasMore: true }))
      .mockResolvedValueOnce(result({ appliedCount: 200 }));
    const { invalidate } = renderDialog();
    fireEvent.click(await confirm());
    expect(await screen.findByText("apply.done 1200")).toHaveAttribute(
      "role",
      "status",
    );
    expect(apply).toHaveBeenCalledTimes(4);
    expect(apply.mock.calls[1]?.[0]).toEqual({
      workspaceId: "workspace-1",
      dryRun: false,
      limit: 500,
    });
    expect(new Set([1, 2, 3].map((n) => options(n).idempotencyKey)).size).toBe(
      3,
    );
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ["reports", "workspace-1"],
    });
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ["sla-policies", "workspace-1"],
    });
    expect(screen.queryByRole("button", { name: "apply.confirm" })).toBeNull();
  });

  it("shows progress and starts only one run on a double click", async () => {
    const second = deferred();
    apply
      .mockResolvedValueOnce(preview())
      .mockResolvedValueOnce(result({ appliedCount: 500, hasMore: true }))
      .mockReturnValueOnce(second.promise);
    renderDialog();
    const button = await confirm();
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(
        "apply.progress 500/1200",
      ),
    );
    expect(button).toBeDisabled();
    expect(apply).toHaveBeenCalledTimes(3);
    await act(async () => second.resolve(result({ appliedCount: 700 })));
    expect(await screen.findByText("apply.done 1200")).toBeInTheDocument();
  });

  it("keeps the committed count on a mid-run failure and retries the failed batch with its key", async () => {
    apply
      .mockResolvedValueOnce(preview())
      .mockResolvedValueOnce(result({ appliedCount: 500, hasMore: true }))
      .mockRejectedValueOnce(new Error("down"))
      .mockResolvedValueOnce(result({ appliedCount: 500, hasMore: true }))
      .mockResolvedValueOnce(result({ appliedCount: 200 }));
    const { invalidate } = renderDialog();
    fireEvent.click(await confirm());
    expect(await screen.findByText("apply.failed 500")).toBeInTheDocument();
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ["reports", "workspace-1"],
    });
    fireEvent.click(screen.getByRole("button", { name: "list.retry" }));
    expect(await screen.findByText("apply.done 1200")).toBeInTheDocument();
    expect(options(3).idempotencyKey).toBe(options(2).idempotencyKey);
    expect(options(4).idempotencyKey).not.toBe(options(3).idempotencyKey);
  });

  it("stops instead of looping when a batch moves nothing", async () => {
    apply
      .mockResolvedValueOnce(preview())
      .mockResolvedValue(result({ appliedCount: 0, hasMore: true }));
    renderDialog();
    fireEvent.click(await confirm());
    expect(await screen.findByText("apply.partial 0")).toBeInTheDocument();
    expect(apply).toHaveBeenCalledTimes(2);
  });

  it("never sends more than 100 batches in one run", async () => {
    apply
      .mockResolvedValueOnce(preview())
      .mockResolvedValue(result({ appliedCount: 1, hasMore: true }));
    renderDialog();
    fireEvent.click(await confirm());
    expect(
      await screen.findByText("apply.partial 100", undefined, {
        timeout: 5000,
      }),
    ).toBeInTheDocument();
    expect(apply).toHaveBeenCalledTimes(101);
  });

  it("cancels the preview when closed and ignores its late answer", async () => {
    const pending = deferred();
    apply.mockReturnValue(pending.promise);
    const { unmount } = renderDialog();
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
    unmount();
    expect(options(0).signal.aborted).toBe(true);
    await act(async () => pending.resolve(preview()));
    expect(screen.queryByText("1200")).toBeNull();
  });

  it("never shows a stale preview over a newer one", async () => {
    const stale = deferred();
    apply
      .mockReturnValueOnce(stale.promise)
      .mockResolvedValue(
        preview({ eligibleCount: 3, remainingCount: 0, hasMore: false }),
      );
    const { switchWorkspace } = renderDialog();
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
    switchWorkspace("workspace-2");
    expect(await screen.findByText("3")).toBeInTheDocument();
    await act(async () => stale.resolve(preview()));
    expect(screen.queryByText("1200")).toBeNull();
    expect(screen.getByText("3")).toBeInTheDocument();
  });

  it("asks to close, cancels the run, sends no further batch and still refreshes", async () => {
    const batch = deferred();
    apply.mockResolvedValueOnce(preview()).mockReturnValueOnce(batch.promise);
    const { onClose, unmount, invalidate } = renderDialog();
    fireEvent.click(await confirm());
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(2));
    fireEvent.click(
      screen.getByRole("button", { name: "common:actions.cancel" }),
    );
    expect(onClose).toHaveBeenCalledTimes(1);
    unmount();
    expect(options(1).signal.aborted).toBe(true);
    await act(async () =>
      batch.resolve(result({ appliedCount: 500, hasMore: true })),
    );
    expect(apply).toHaveBeenCalledTimes(2);
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ["reports", "workspace-1"],
    });
  });

  it("drops the key of a refused replay and asks for a fresh preview and confirmation", async () => {
    const fresh = deferred();
    apply
      .mockResolvedValueOnce(preview())
      .mockResolvedValueOnce(result({ appliedCount: 500, hasMore: true }))
      .mockRejectedValueOnce(
        new HttpError(409, "sla_policy_replay_result_unavailable"),
      )
      .mockReturnValueOnce(fresh.promise)
      .mockResolvedValueOnce(result({ appliedCount: 3 }));
    renderDialog();
    fireEvent.click(await confirm());
    expect(
      await screen.findByText("apply.scopeChanged 500"),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "list.retry" })).toBeNull();
    expect(screen.queryByRole("button", { name: "apply.confirm" })).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: "apply.refreshPreview" }),
    );
    await waitFor(() => expect(apply).toHaveBeenCalledTimes(4));
    expect(apply.mock.calls[3]?.[0]).toMatchObject({ dryRun: true });
    expect(screen.queryByRole("button", { name: "apply.confirm" })).toBeNull();
    await act(async () =>
      fresh.resolve(
        preview({ eligibleCount: 3, remainingCount: 0, hasMore: false }),
      ),
    );
    expect(screen.queryByText("apply.scopeChanged 500")).toBeNull();
    fireEvent.click(await confirm());
    expect(await screen.findByText("apply.done 3")).toBeInTheDocument();
    expect(options(4).idempotencyKey).not.toBe(options(2).idempotencyKey);
  });

  it("keeps the key while the first request with it is still in flight", async () => {
    apply
      .mockResolvedValueOnce(preview())
      .mockRejectedValueOnce(new HttpError(409, "idempotency_key_in_flight"))
      .mockResolvedValueOnce(result({ appliedCount: 500 }));
    renderDialog();
    fireEvent.click(await confirm());
    expect(await screen.findByText("apply.failed 0")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "apply.refreshPreview" }),
    ).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "list.retry" }));
    expect(await screen.findByText("apply.done 500")).toBeInTheDocument();
    expect(options(2).idempotencyKey).toBe(options(1).idempotencyKey);
  });
});
