import { Button } from "@taskdesk/ui";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PendingActionRefusal,
  PendingActionStepUpError,
} from "@/fetchers/pending-actions";
import { useOpenPendingAction } from "@/hooks/use-open-pending-action";
import usePendingActionDialogStore from "@/store/pending-action-dialog";
import {
  approvalErrorKey,
  PendingActionApproval,
} from "./pending-action-approval";
import PendingActionApprovalDialog from "./pending-action-approval-dialog";

const mocks = vi.hoisted(() => ({
  cache: null as null | import("@tanstack/react-query").MutationCache,
  client: null as null | import("@tanstack/react-query").QueryClient,
  onlineManager: null as
    | null
    | typeof import("@tanstack/react-query").onlineManager,
  targetType: "label",
  useRealActionQuery: false,
  action: { current: null as Record<string, unknown> | null },
  getAction: vi.fn(),
  factor: {
    enabled: false,
    required: false,
    availableMethods: ["password"],
  },
  approve: vi.fn(),
  proof: vi.fn(),
  sendEmailOtp: vi.fn(),
  cancel: vi.fn(),
  navigate: vi.fn(),
  toast: vi.fn(),
  invalidate: vi.fn(),
  pathname: "/agent/dashboard",
}));

function PendingActionFocusHarness({
  request,
  detachTriggerAfterOpen = false,
  onFinalFocus,
}: {
  request: Promise<void>;
  detachTriggerAfterOpen?: boolean;
  onFinalFocus?: (target: HTMLElement | false) => void;
}) {
  const openPendingAction = useOpenPendingAction();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [deleting, setDeleting] = useState(false);
  const [showTrigger, setShowTrigger] = useState(true);

  async function requestDelete() {
    const trigger = triggerRef.current;
    const finalFocus = () => {
      const target = trigger?.isConnected ? trigger : false;
      onFinalFocus?.(target);
      return target;
    };
    setDeleting(true);
    await request;
    await openPendingAction({ pendingActionId: "pa-focus", finalFocus });
    setDeleting(false);
    if (detachTriggerAfterOpen) setShowTrigger(false);
  }

  return (
    <>
      {showTrigger && (
        <Button
          ref={triggerRef}
          disabled={deleting}
          onClick={() => void requestDelete()}
        >
          Delete project
        </Button>
      )}
      <PendingActionApprovalDialog />
    </>
  );
}

function deferredRequest() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => mocks.navigate,
  useLocation: () => ({ pathname: mocks.pathname }),
  Link: ({ children }: { children: React.ReactNode }) => (
    <a href="/">{children}</a>
  ),
}));
vi.mock("@tanstack/react-query", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-query")>();
  const client = new actual.QueryClient({
    defaultOptions: { mutations: { retry: false } },
  });
  mocks.client = client;
  mocks.onlineManager = actual.onlineManager;
  mocks.cache = client.getMutationCache();
  return {
    useQuery: (options: Parameters<typeof actual.useQuery>[0]) => {
      const queryKey = options.queryKey as unknown[];
      const useReal = mocks.useRealActionQuery && queryKey[0] === "me";
      const realResult = actual.useQuery(
        useReal
          ? options
          : {
              ...options,
              queryKey: ["mock-noop", ...queryKey],
              enabled: false,
            },
        client,
      );
      if (useReal) {
        return realResult;
      }
      return queryKey[0] === "me"
        ? {
            data: mocks.action.current ?? {
              id: String(queryKey[2]),
              action: "delete",
              targetType: mocks.targetType,
              summary: { name: "Bug" },
              targetIds: ["l1"],
              approvalSupported: true,
              confirmation: "click",
              state: "pending",
              origin: "web",
              expiresAt: "2026-10-12T00:00:00.000Z",
            },
            isLoading: false,
            isError: false,
          }
        : queryKey[0] === "god-mode"
          ? {
              data: mocks.factor,
              isLoading: false,
              isError: false,
            }
          : { data: undefined, isLoading: false, isError: false };
    },
    useQueryClient: () => ({
      cancelQueries: (filters?: Parameters<typeof client.cancelQueries>[0]) =>
        client.cancelQueries(filters),
      getQueryData: (queryKey: Parameters<typeof client.getQueryData>[0]) =>
        client.getQueryData(queryKey),
      invalidateQueries: (
        filters?: Parameters<typeof client.invalidateQueries>[0],
      ) => {
        mocks.invalidate(filters);
        return mocks.useRealActionQuery
          ? client.invalidateQueries(filters)
          : undefined;
      },
      setQueryData: (
        queryKey: Parameters<typeof client.setQueryData>[0],
        updater: Parameters<typeof client.setQueryData>[1],
      ) => client.setQueryData(queryKey, updater),
    }),
    useIsMutating: (filters?: Parameters<typeof actual.useIsMutating>[0]) =>
      actual.useIsMutating(filters, client),
    useMutation: (options: Parameters<typeof actual.useMutation>[0]) =>
      actual.useMutation(options, client),
  };
});
vi.mock("@/lib/i18n", () => ({
  areAllNamespacesLoaded: () => true,
  whenAllNamespacesLoaded: () => Promise.resolve(),
}));
vi.mock("react-i18next", async () => ({
  I18nContext: (await import("react")).createContext(undefined),
  useTranslation: () => ({
    i18n: { language: "en", resolvedLanguage: "en" },
    t: (key: string) => key,
  }),
}));
vi.mock("@/lib/i18n/terminology-provider", () => ({
  TerminologyProvider: ({
    workspaceId,
    children,
  }: {
    workspaceId?: string | null;
    children: React.ReactNode;
  }) => (
    <div
      data-testid="target-terms"
      data-workspace-id={workspaceId ?? "instance"}
    >
      {children}
    </div>
  ),
}));
vi.mock("@/components/page-title", () => ({ default: () => null }));
vi.mock("@/lib/toast", () => ({
  toast: { success: (message: string) => mocks.toast(message), error: vi.fn() },
}));
vi.mock("@/fetchers/god-mode/instance-users", () => ({
  getCurrentFactorStatus: vi.fn(),
  getInstanceUser: vi.fn(),
}));
vi.mock("@/fetchers/pending-actions", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/fetchers/pending-actions")>();
  return {
    ...actual,
    approveOwnPendingAction: (value: unknown) => mocks.approve(value),
    cancelOwnPendingAction: (value: unknown) => mocks.cancel(value),
    createPendingActionProof: (value: unknown) => mocks.proof(value),
    getOwnPendingAction: (value: unknown) => mocks.getAction(value),
    sendPendingActionEmailOtp: (value: unknown) => mocks.sendEmailOtp(value),
  };
});
vi.mock("@/hooks/queries/god-mode/use-instance-users", () => ({
  instanceUsersKey: ["instance-users"],
}));
vi.mock("@/hooks/queries/workspace/use-active-workspace", () => ({
  default: () => ({ data: { id: "workspace-1" } }),
}));

describe("in-place deletion approval", () => {
  beforeEach(() => {
    mocks.client?.clear();
    mocks.cache?.clear();
    mocks.useRealActionQuery = false;
    mocks.targetType = "label";
    mocks.action.current = null;
    mocks.getAction.mockReset();
    usePendingActionDialogStore.setState({
      pendingActionId: null,
      finalFocus: null,
    });
    mocks.factor = {
      enabled: false,
      required: false,
      availableMethods: ["password"],
    };
    mocks.approve.mockReset().mockResolvedValue({ state: "executed" });
    mocks.proof.mockReset().mockResolvedValue("proof-1");
    mocks.sendEmailOtp.mockReset();
    mocks.cancel.mockReset().mockResolvedValue({});
    mocks.navigate.mockReset();
    mocks.toast.mockReset();
    mocks.invalidate.mockReset();
    mocks.pathname = "/agent/dashboard";
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("opens from the hook without leaving the current screen", async () => {
    const { result } = renderHook(() => useOpenPendingAction());
    await act(() => result.current({ pendingActionId: "pa-1" }));
    expect(usePendingActionDialogStore.getState().pendingActionId).toBe("pa-1");
    expect(mocks.navigate).not.toHaveBeenCalled();
  });

  it("returns focus to the async-disabled project trigger after Escape", async () => {
    const request = deferredRequest();
    render(<PendingActionFocusHarness request={request.promise} />);
    const trigger = screen.getByRole("button", { name: "Delete project" });
    trigger.focus();
    fireEvent.click(trigger);
    expect(trigger).toBeDisabled();

    await act(async () => request.resolve());
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(trigger).toBeEnabled());
    fireEvent.keyDown(dialog, { key: "Escape" });

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(trigger).toHaveFocus();
  });

  it("does not restore focus to a detached async trigger", async () => {
    const request = deferredRequest();
    const onFinalFocus = vi.fn();
    render(
      <PendingActionFocusHarness
        request={request.promise}
        detachTriggerAfterOpen
        onFinalFocus={onFinalFocus}
      />,
    );
    const trigger = screen.getByRole("button", { name: "Delete project" });
    trigger.focus();
    fireEvent.click(trigger);
    expect(trigger).toBeDisabled();

    await act(async () => request.resolve());
    const dialog = await screen.findByRole("dialog");
    expect(screen.queryByRole("button", { name: "Delete project" })).toBeNull();
    fireEvent.keyDown(dialog, { key: "Escape" });

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(onFinalFocus).toHaveBeenCalledWith(false));
    expect(document.activeElement).not.toBe(trigger);
  });

  it("renders nothing until a request opens it", () => {
    render(<PendingActionApprovalDialog />);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it.each([
    "project_page",
    "cycle",
    "module",
    "dashboard",
    "service",
    "time_entry",
    "cost_entry",
    "automation",
    "webhook",
    "kb_category",
    "custom_field",
  ])("approves the registered %s click flow", async (targetType) => {
    mocks.targetType = targetType;
    usePendingActionDialogStore.setState({ pendingActionId: "pa-1" });
    render(<PendingActionApprovalDialog />);
    expect(
      await screen.findByRole("heading", {
        name: `pendingActions:registered.actions.${targetType}`,
      }),
    ).toBeVisible();
    expect(
      screen.queryByLabelText("pendingActions:registered.confirmName"),
    ).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: "common:actions.delete" }),
    );
    await waitFor(() =>
      expect(mocks.approve).toHaveBeenCalledWith({ id: "pa-1" }),
    );
  });

  it("requires an exact team name and approves without step-up", async () => {
    mocks.pathname = "/dashboard/settings/workspace/teams/team-1";
    mocks.action.current = {
      id: "pa-team",
      action: "delete",
      targetType: "team",
      targetIds: ["team-1"],
      summary: { name: "Support" },
      approvalSupported: true,
      confirmation: "typed_name",
      state: "pending",
      origin: "web",
      expiresAt: "2026-11-16T00:00:00.000Z",
    };
    usePendingActionDialogStore.setState({ pendingActionId: "pa-team" });
    render(<PendingActionApprovalDialog />);
    const input = await screen.findByLabelText(
      "pendingActions:registered.confirmName",
    );
    const approveButton = screen.getByRole("button", {
      name: "common:actions.delete",
    });
    expect(approveButton).toBeDisabled();
    for (const value of ["support", "Support ", " Support"]) {
      fireEvent.change(input, { target: { value } });
      expect(approveButton).toBeDisabled();
      fireEvent.click(approveButton);
    }
    expect(mocks.approve).not.toHaveBeenCalled();
    expect(
      screen.queryByLabelText("pendingActions:dynamic.accountPassword"),
    ).toBeNull();
    fireEvent.change(input, { target: { value: "Support" } });
    expect(approveButton).toBeEnabled();
    fireEvent.click(approveButton);
    await waitFor(() =>
      expect(mocks.approve).toHaveBeenCalledWith({
        id: "pa-team",
        typedName: "Support",
      }),
    );
    expect(mocks.proof).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledWith({
        href: "/dashboard/settings/workspace/teams",
      }),
    );
  });

  it.each([
    ["GM-6", "organisation"],
    ["GM-6", "identity_connection"],
    ["ST-8", "project"],
    ["ST-8", "workspace"],
  ] as const)(
    "%s: %s deletion needs the exact typed name and a step-up before it can be approved",
    async (_rule, targetType) => {
      mocks.action.current = {
        id: "pa-typed-name",
        action: "delete",
        targetType,
        targetIds: ["target-1"],
        summary: { name: "Acme" },
        approvalSupported: true,
        confirmation: "typed_name_step_up",
        state: "pending",
        origin: "web",
        expiresAt: "2026-11-16T00:00:00.000Z",
      };
      usePendingActionDialogStore.setState({
        pendingActionId: "pa-typed-name",
      });
      render(<PendingActionApprovalDialog />);
      const input = await screen.findByLabelText(
        targetType === "project"
          ? "pendingActions:registered.confirmProjectKey"
          : "pendingActions:registered.confirmName",
      );
      const password = screen.getByLabelText(
        "pendingActions:dynamic.accountPassword",
      );
      const approveButton = screen.getByRole("button", {
        name: "common:actions.delete",
      });
      fireEvent.change(password, { target: { value: "fresh-password" } });
      for (const value of ["", "acme", "Acme ", " Acme", "Acm"]) {
        fireEvent.change(input, { target: { value } });
        expect(approveButton).toBeDisabled();
        fireEvent.click(approveButton);
      }
      fireEvent.change(input, { target: { value: "Acme" } });
      fireEvent.change(password, { target: { value: "" } });
      expect(approveButton).toBeDisabled();
      expect(mocks.proof).not.toHaveBeenCalled();
      expect(mocks.approve).not.toHaveBeenCalled();

      fireEvent.change(password, { target: { value: "fresh-password" } });
      expect(approveButton).toBeEnabled();
      fireEvent.click(approveButton);
      await waitFor(() =>
        expect(mocks.approve).toHaveBeenCalledWith({
          id: "pa-typed-name",
          typedName: "Acme",
          stepUpToken: "proof-1",
        }),
      );
    },
  );

  it.each(["typed_count", "typed_count_step_up", "unknown"])(
    "refuses an unsupported registered team confirmation %s",
    async (confirmation) => {
      mocks.action.current = {
        id: "pa-team-invalid",
        action: "delete",
        targetType: "team",
        targetIds: ["team-1"],
        summary: { name: "Support" },
        approvalSupported: true,
        confirmation,
        state: "pending",
      };
      usePendingActionDialogStore.setState({
        pendingActionId: "pa-team-invalid",
      });
      render(<PendingActionApprovalDialog />);
      await screen.findByRole("dialog");
      expect(
        screen.queryByRole("button", { name: "common:actions.delete" }),
      ).toBeNull();
      expect(mocks.approve).not.toHaveBeenCalled();
      expect(mocks.proof).not.toHaveBeenCalled();
    },
  );

  it("titles a saved-view deletion with its translated action and refreshes the views", async () => {
    mocks.targetType = "saved_view";
    usePendingActionDialogStore.setState({ pendingActionId: "pa-view" });
    render(<PendingActionApprovalDialog />);
    expect(
      await screen.findByRole("heading", {
        name: "pendingActions:targets.saved_view",
      }),
    ).toBeVisible();
    expect(screen.queryByRole("heading", { name: "delete" })).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: "common:actions.delete" }),
    );
    await waitFor(() =>
      expect(usePendingActionDialogStore.getState().pendingActionId).toBeNull(),
    );
    const invalidated = mocks.invalidate.mock.calls.map(
      ([filters]) => (filters as { queryKey: unknown[] }).queryKey,
    );
    expect(invalidated).toEqual(
      expect.arrayContaining([
        ["saved-views"],
        ["saved-view"],
        ["saved-view-count"],
      ]),
    );
  });

  it("does not refresh saved views while the deletion is only approved, not executed", async () => {
    mocks.targetType = "saved_view";
    mocks.approve.mockResolvedValue({ state: "approved" });
    usePendingActionDialogStore.setState({ pendingActionId: "pa-view" });
    render(<PendingActionApprovalDialog />);
    fireEvent.click(
      await screen.findByRole("button", { name: "common:actions.delete" }),
    );
    await waitFor(() => expect(mocks.approve).toHaveBeenCalled());
    await waitFor(() => expect(mocks.invalidate).toHaveBeenCalled());
    const invalidated = mocks.invalidate.mock.calls.map(
      ([filters]) => (filters as { queryKey: unknown[] }).queryKey,
    );
    expect(invalidated).not.toContainEqual(["saved-views"]);
  });

  it("leaves a deleted service calendar's editor and refreshes the calendar list", async () => {
    mocks.targetType = "service_calendar";
    mocks.pathname = "/dashboard/settings/workspace/calendars/l1";
    usePendingActionDialogStore.setState({ pendingActionId: "pa-cal" });
    render(<PendingActionApprovalDialog />);
    expect(
      await screen.findByRole("heading", {
        name: "pendingActions:targets.service_calendar",
      }),
    ).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", { name: "common:actions.delete" }),
    );
    await waitFor(() =>
      expect(mocks.navigate).toHaveBeenCalledWith({
        href: "/dashboard/settings/workspace/calendars",
      }),
    );
    const invalidated = mocks.invalidate.mock.calls.map(
      ([filters]) => (filters as { queryKey: unknown[] }).queryKey,
    );
    expect(invalidated).toContainEqual(["service-calendars"]);
  });

  it("approves in a dialog, then closes it", async () => {
    usePendingActionDialogStore.setState({ pendingActionId: "pa-1" });
    render(<PendingActionApprovalDialog />);
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Bug");
    // The single confirmation is titled with the destructive action, not "pending action".
    expect(
      screen.getByRole("heading", {
        name: "pendingActions:registered.actions.label",
      }),
    ).toBeTruthy();
    // No navigation links inside the in-place approval.
    expect(dialog.querySelector("a")).toBeNull();
    fireEvent.click(
      screen.getByRole("button", { name: "common:actions.delete" }),
    );
    await waitFor(() =>
      expect(mocks.approve).toHaveBeenCalledWith({ id: "pa-1" }),
    );
    await waitFor(() =>
      expect(usePendingActionDialogStore.getState().pendingActionId).toBeNull(),
    );
    expect(mocks.toast).toHaveBeenCalledWith("pendingActions:dialog.executed");
  });

  it("adds target workspace terms after loading without losing the typed draft or focus", async () => {
    mocks.action.current = {
      id: "pa-project-scope",
      action: "delete",
      targetType: "project",
      targetIds: ["project-1"],
      summary: { name: "QA Project" },
      approvalSupported: true,
      confirmation: "typed_name_step_up",
      state: "pending",
      origin: "web",
      expiresAt: "2026-10-26T00:00:00.000Z",
      targetWorkspaceId: null,
    };
    usePendingActionDialogStore.setState({
      pendingActionId: "pa-project-scope",
    });
    const view = render(<PendingActionApprovalDialog />);
    const input = await screen.findByLabelText(
      "pendingActions:registered.confirmProjectKey",
    );
    fireEvent.change(input, { target: { value: "QA Project" } });
    input.focus();
    expect(screen.getByTestId("target-terms")).toHaveAttribute(
      "data-workspace-id",
      "instance",
    );

    mocks.action.current = {
      ...mocks.action.current,
      targetWorkspaceId: "workspace-1",
    };
    view.rerender(<PendingActionApprovalDialog />);

    expect(screen.getByTestId("target-terms")).toHaveAttribute(
      "data-workspace-id",
      "workspace-1",
    );
    expect(input).toHaveValue("QA Project");
    expect(input).toHaveFocus();
  });

  it("cancels the request from the dialog and closes it", async () => {
    usePendingActionDialogStore.setState({ pendingActionId: "pa-2" });
    render(<PendingActionApprovalDialog />);
    await screen.findByRole("dialog");
    fireEvent.click(
      screen.getByRole("button", { name: "pendingActions:copy.84837a216817" }),
    );
    await waitFor(() => expect(mocks.cancel).toHaveBeenCalledWith("pa-2"));
    await waitFor(() =>
      expect(usePendingActionDialogStore.getState().pendingActionId).toBeNull(),
    );
    expect(mocks.approve).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "shows organisation purge impact and protects the step-up proof (rejected: %s)",
    async (rejected) => {
      mocks.action.current = {
        id: "pa-purge-1",
        action: "purge",
        targetType: "organisation",
        targetIds: ["opaque-org-id"],
        summary: {
          targetType: "organisation",
          targetId: "opaque-org-id",
          label: "QA Customer",
          name: "QA Customer",
          legalHold: "none",
          retention: "soft_deleted",
          workItems: 4,
          comments: 5,
          attachments: 6,
          impact: {
            organisations: 1,
            projects: 2,
            people: 3,
            workItems: 4,
            comments: 5,
            submissions: 5,
            attachments: 6,
            storageObjectsQueued: 6,
          },
        },
        approvalSupported: true,
        confirmation: "typed_name_step_up",
        state: "pending",
        origin: "web",
        expiresAt: "2026-10-26T00:00:00.000Z",
      };
      usePendingActionDialogStore.setState({ pendingActionId: "pa-purge-1" });
      render(<PendingActionApprovalDialog />);
      const dialog = await screen.findByRole("dialog");
      expect(
        screen.getByRole("heading", {
          name: "pendingActions:hardPurge.organisationAction",
        }),
      ).toBeVisible();
      expect(dialog).toHaveTextContent("QA Customer");
      expect(dialog).toHaveTextContent("pendingActions:hardPurge.noLegalHold");
      expect(dialog).toHaveTextContent("pendingActions:hardPurge.retention");
      expect(dialog).not.toHaveTextContent("opaque-org-id");

      fireEvent.change(
        screen.getByLabelText("pendingActions:hardPurge.confirmTarget"),
        { target: { value: "QA Customer" } },
      );
      const password = screen.getByLabelText(
        "pendingActions:dynamic.accountPassword",
      );
      fireEvent.change(password, { target: { value: "fresh-password" } });
      expect(password).toHaveValue("fresh-password");
      const approveButton = screen.getByRole("button", {
        name: "common:actions.delete",
      });
      expect(approveButton).toBeEnabled();
      if (rejected) mocks.approve.mockRejectedValueOnce(new Error("failed"));
      fireEvent.click(approveButton);
      await waitFor(() =>
        expect(mocks.proof).toHaveBeenCalledWith({
          pendingActionId: "pa-purge-1",
          method: "password",
          secret: "fresh-password",
        }),
      );
      await waitFor(() =>
        expect(mocks.approve).toHaveBeenCalledWith({
          id: "pa-purge-1",
          typedName: "QA Customer",
          stepUpToken: "proof-1",
        }),
      );
      await waitFor(() =>
        expect(
          mocks.cache
            ?.getAll()
            .some((m) => m.state.status === (rejected ? "error" : "success")),
        ).toBe(true),
      );
      expect(
        JSON.stringify(
          mocks.cache?.getAll().map((m) => ({ state: m.state, meta: m.meta })),
        ),
      ).not.toContain("proof-1");
    },
  );

  it.each([
    { targetType: "project", label: "QA Project", workItems: 4 },
    { targetType: "work_item", label: "HELP-26", workItems: 1 },
  ])(
    "supports typed-name and fresh step-up for $targetType purge",
    async ({ targetType, label, workItems }) => {
      const targetId = `opaque-${targetType}-id`;
      mocks.action.current = {
        id: `pa-${targetType}-purge`,
        action: "purge",
        targetType,
        targetIds: [targetId],
        summary: {
          targetType,
          targetId,
          label,
          workItems,
          comments: 2,
          attachments: 3,
          legalHold: "none",
          retention: "soft_deleted",
        },
        approvalSupported: true,
        confirmation: "typed_name_step_up",
        state: "pending",
        origin: "web",
        expiresAt: "2026-10-26T00:00:00.000Z",
      };
      usePendingActionDialogStore.setState({
        pendingActionId: `pa-${targetType}-purge`,
      });
      render(<PendingActionApprovalDialog />);

      const dialog = await screen.findByRole("dialog");
      expect(dialog).toHaveTextContent(label);
      expect(dialog).not.toHaveTextContent(targetId);
      expect(
        screen.getByRole("heading", {
          name:
            targetType === "project"
              ? "pendingActions:hardPurge.projectAction"
              : "pendingActions:hardPurge.workItemAction",
        }),
      ).toBeVisible();
      fireEvent.change(
        screen.getByLabelText("pendingActions:hardPurge.confirmTarget"),
        { target: { value: label } },
      );
      const password = screen.getByLabelText(
        "pendingActions:dynamic.accountPassword",
      );
      fireEvent.change(password, { target: { value: "fresh-password" } });
      fireEvent.click(
        screen.getByRole("button", { name: "common:actions.delete" }),
      );
      await waitFor(() =>
        expect(mocks.proof).toHaveBeenCalledWith({
          pendingActionId: `pa-${targetType}-purge`,
          method: "password",
          secret: "fresh-password",
        }),
      );
      await waitFor(() =>
        expect(mocks.approve).toHaveBeenCalledWith({
          id: `pa-${targetType}-purge`,
          typedName: label,
          stepUpToken: "proof-1",
        }),
      );
    },
  );

  it.each(["work_item", "project", "organisation"])(
    "fails closed when %s purge facts are incomplete",
    (targetType) => {
      const targetId = `opaque-${targetType}-id`;
      mocks.action.current = {
        id: `pa-${targetType}-invalid`,
        action: "purge",
        targetType,
        targetIds: [targetId],
        summary: {
          targetType,
          targetId,
          label: "QA target",
          legalHold: "none",
          retention: "soft_deleted",
          ...(targetType === "organisation"
            ? { workItems: 1, comments: 2, attachments: 3 }
            : { workItems: 1, comments: 2 }),
        },
        approvalSupported: true,
        confirmation: "typed_name_step_up",
        state: "pending",
        origin: "web",
        expiresAt: "2026-10-26T00:00:00.000Z",
      };
      usePendingActionDialogStore.setState({
        pendingActionId: `pa-${targetType}-invalid`,
      });
      render(<PendingActionApprovalDialog />);
      expect(
        screen.getByText("pendingActions:hardPurge.unavailableDescription"),
      ).toBeVisible();
      expect(
        screen.queryByRole("button", { name: "common:actions.delete" }),
      ).toBeNull();
      expect(screen.getByRole("dialog")).not.toHaveTextContent(targetId);
    },
  );

  it("fails closed for an unsupported purge target without showing its raw id", () => {
    mocks.action.current = {
      id: "pa-unsupported-purge",
      action: "purge",
      targetType: "workspace",
      targetIds: ["opaque-workspace-id"],
      summary: { targetType: "workspace", targetId: "opaque-workspace-id" },
      approvalSupported: true,
      confirmation: "typed_name_step_up",
      state: "pending",
      origin: "web",
      expiresAt: "2026-10-26T00:00:00.000Z",
    };
    usePendingActionDialogStore.setState({
      pendingActionId: "pa-unsupported-purge",
    });
    render(<PendingActionApprovalDialog />);
    expect(
      screen.getByText("pendingActions:hardPurge.unavailableDescription"),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "common:actions.delete" }),
    ).toBeNull();
    expect(screen.getByRole("dialog")).not.toHaveTextContent(
      "opaque-workspace-id",
    );
  });

  it("fails closed on a purge action whose eligibility summary is missing", async () => {
    mocks.action.current = {
      id: "pa-purge-2",
      action: "purge",
      targetType: "organisation",
      targetIds: ["opaque-org-id"],
      summary: { name: "QA Customer" },
      approvalSupported: true,
      confirmation: "typed_name_step_up",
      state: "pending",
      origin: "web",
      expiresAt: "2026-10-26T00:00:00.000Z",
    };
    usePendingActionDialogStore.setState({ pendingActionId: "pa-purge-2" });
    render(<PendingActionApprovalDialog />);
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent(
      "pendingActions:hardPurge.unavailableDescription",
    );
    expect(dialog).not.toHaveTextContent("opaque-org-id");
    expect(
      screen.queryByRole("button", { name: "common:actions.delete" }),
    ).toBeNull();
  });

  it("never renders an Account password input when availableMethods is empty", async () => {
    mocks.factor.availableMethods = [];
    mocks.action.current = {
      id: "pa-no-methods",
      action: "delete",
      targetType: "label",
      targetIds: ["label-1"],
      summary: { name: "Urgent" },
      approvalSupported: true,
      confirmation: "typed_name_step_up",
      state: "pending",
      origin: "web",
      expiresAt: "2026-10-26T00:00:00.000Z",
    };
    usePendingActionDialogStore.setState({ pendingActionId: "pa-no-methods" });
    render(<PendingActionApprovalDialog />);
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("pendingActions:copy.02c7fa45ff1a");
    expect(dialog).toHaveTextContent(
      "identityConnections:stepUp.setupAuthenticator",
    );
    expect(
      screen.queryByLabelText("pendingActions:dynamic.accountPassword"),
    ).toBeNull();
    expect(document.querySelector('input[type="password"]')).toBeNull();
  });

  it("keeps the relation removal action name and stable busy state without switching to Deleting", async () => {
    const deferred = deferredRequest();
    mocks.approve.mockImplementationOnce(async () => {
      await deferred.promise;
      return { state: "executed" };
    });
    mocks.action.current = {
      id: "pa-relation",
      action: "delete",
      targetType: "relation",
      targetIds: ["rel-1"],
      summary: {
        sourceKey: "WLP-1",
        targetKey: "WLP-2",
        relationType: "blocks",
        sourceTitle: "First",
        targetTitle: "Second",
      },
      approvalSupported: true,
      confirmation: "click",
      state: "pending",
      origin: "web",
      expiresAt: "2026-10-26T00:00:00.000Z",
    };
    usePendingActionDialogStore.setState({ pendingActionId: "pa-relation" });
    render(<PendingActionApprovalDialog />);

    const removeButton = await screen.findByRole("button", {
      name: "tasksExtra:relations.removeRelation",
    });
    fireEvent.click(removeButton);

    await waitFor(() => {
      expect(removeButton).toHaveAttribute("aria-busy", "true");
    });
    expect(removeButton).not.toHaveAttribute("data-loading");
    expect(removeButton).toBeDisabled();
    expect(removeButton).toHaveTextContent(
      "tasksExtra:relations.removeRelation",
    );
    expect(removeButton).not.toHaveTextContent("common:actions.deleting");
    expect(
      removeButton.querySelector('[data-slot="button-loading-indicator"]'),
    ).not.toBeNull();
    expect(screen.queryByText("common:actions.deleting")).toBeNull();

    await act(async () => deferred.resolve());
    await waitFor(() =>
      expect(usePendingActionDialogStore.getState().pendingActionId).toBeNull(),
    );
  });

  it("retains the Delete label with spinner and announces Deleting for destructive deletions", async () => {
    const deferred = deferredRequest();
    mocks.approve.mockImplementationOnce(async () => {
      await deferred.promise;
      return { state: "executed" };
    });
    mocks.targetType = "label";
    usePendingActionDialogStore.setState({ pendingActionId: "pa-delete-busy" });
    render(<PendingActionApprovalDialog />);

    const deleteButton = await screen.findByRole("button", {
      name: "common:actions.delete",
    });
    expect(
      deleteButton.querySelector('[data-slot="button-loading-indicator"]'),
    ).toBeNull();
    expect(deleteButton.className).not.toContain("px-1 gap-1");
    fireEvent.click(deleteButton);

    await waitFor(() => {
      expect(deleteButton).toHaveAttribute("aria-busy", "true");
    });
    expect(deleteButton).not.toHaveAttribute("data-loading");
    expect(deleteButton).toHaveTextContent("common:actions.delete");
    expect(deleteButton.className).toContain("gap-1 px-1");
    const spinner = deleteButton.querySelector(
      '[data-slot="button-loading-indicator"]',
    );
    expect(spinner).not.toBeNull();
    expect(spinner?.getAttribute("class")).toContain("size-3.5");
    const progress = screen.getByRole("status");
    expect(progress).toHaveTextContent("common:actions.deleting");
    expect(progress).not.toHaveClass("sr-only");

    await act(async () => deferred.resolve());
    await waitFor(() =>
      expect(usePendingActionDialogStore.getState().pendingActionId).toBeNull(),
    );
  });

  it("enforces Retry-After cooldown and resets expired or failed email OTP challenges", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-14T10:00:00.000Z"));
    const originalGetAnimations = Element.prototype.getAnimations;
    Object.defineProperty(Element.prototype, "getAnimations", {
      configurable: true,
      value: () => [],
    });
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    try {
      mocks.factor = {
        enabled: false,
        required: false,
        availableMethods: ["email_otp"],
      };
      mocks.action.current = {
        id: "pa-email-otp",
        action: "delete",
        targetType: "label",
        targetIds: ["label-1"],
        summary: { name: "Urgent" },
        approvalSupported: true,
        confirmation: "typed_name_step_up",
        state: "pending",
        origin: "web",
        expiresAt: "2026-12-26T00:00:00.000Z",
      };
      mocks.sendEmailOtp.mockRejectedValueOnce(
        new PendingActionStepUpError(429, "step_up_rate_limited", 120),
      );
      usePendingActionDialogStore.setState({ pendingActionId: "pa-email-otp" });
      render(<PendingActionApprovalDialog />);

      const sendButton = screen.getByRole("button", {
        name: "identityConnections:stepUp.sendCode",
      });
      await act(async () => {
        fireEvent.click(sendButton);
      });

      expect(mocks.sendEmailOtp).toHaveBeenCalledTimes(1);
      expect(sendButton).toBeDisabled();
      expect(sendButton).toHaveTextContent(
        "identityConnections:stepUp.sendCode (120s)",
      );
      expect(screen.getByRole("alert")).toHaveTextContent(
        "pendingActions:rateLimited",
      );
      fireEvent.click(sendButton);
      expect(mocks.sendEmailOtp).toHaveBeenCalledTimes(1);

      act(() => {
        vi.advanceTimersByTime(120_000);
      });
      expect(sendButton).toBeEnabled();

      const serverNow = Date.now();
      const expiresAt = new Date(serverNow + 5 * 60_000).toISOString();
      mocks.sendEmailOtp.mockResolvedValueOnce({
        challengeId: "ch-1",
        nonce: "n-1",
        expiresAt,
        serverDate: new Date(serverNow).toUTCString(),
      });
      await act(async () => {
        fireEvent.click(sendButton);
      });
      expect(sendButton).toHaveTextContent("identityConnections:stepUp.resend");
      expect(mocks.approve).not.toHaveBeenCalled();

      fireEvent.change(
        screen.getByLabelText("pendingActions:registered.confirmName"),
        {
          target: { value: "Urgent" },
        },
      );
      const otpInput = document.querySelector("#pending-action-step-up-secret");
      expect(otpInput).not.toBeNull();
      fireEvent.change(otpInput as HTMLInputElement, {
        target: { value: "123456" },
      });
      expect(otpInput).toHaveValue("123456");

      act(() => {
        vi.advanceTimersByTime(5 * 60_000);
      });
      expect(sendButton).toHaveTextContent(
        "identityConnections:stepUp.sendCode",
      );
      expect(otpInput).toHaveValue("");
      expect(
        screen.getByRole("button", { name: "common:actions.delete" }),
      ).toBeDisabled();
      expect(mocks.approve).not.toHaveBeenCalled();

      mocks.sendEmailOtp.mockResolvedValueOnce({
        challengeId: "ch-2",
        nonce: "n-2",
        expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
      });
      await act(async () => {
        fireEvent.click(sendButton);
      });
      act(() => {
        vi.advanceTimersByTime(30_000);
      });
      fireEvent.change(otpInput as HTMLInputElement, {
        target: { value: "654321" },
      });
      mocks.sendEmailOtp.mockRejectedValueOnce(new Error("SMTP failed"));
      await act(async () => {
        fireEvent.click(sendButton);
      });
      expect(sendButton).toHaveTextContent(
        "identityConnections:stepUp.sendCode",
      );
      expect(otpInput).toHaveValue("");
      expect(mocks.approve).not.toHaveBeenCalled();
    } finally {
      if (originalGetAnimations) {
        Object.defineProperty(Element.prototype, "getAnimations", {
          configurable: true,
          value: originalGetAnimations,
        });
      } else {
        Reflect.deleteProperty(Element.prototype, "getAnimations");
      }
    }
  });

  it("keeps email OTP challenges usable under a fast clock via server Date and resets on actual server error when Date is absent", async () => {
    vi.useFakeTimers();
    const originalGetAnimations = Element.prototype.getAnimations;
    Object.defineProperty(Element.prototype, "getAnimations", {
      configurable: true,
      value: () => [],
    });
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    try {
      const serverNow = Date.parse("2026-12-14T10:00:00.000Z");
      vi.setSystemTime(serverNow + 6 * 60_000);
      mocks.factor = {
        enabled: false,
        required: false,
        availableMethods: ["email_otp"],
      };
      mocks.action.current = {
        id: "pa-clock-skew",
        action: "delete",
        targetType: "label",
        targetIds: ["label-1"],
        summary: { name: "Urgent" },
        approvalSupported: true,
        confirmation: "typed_name_step_up",
        state: "pending",
        origin: "web",
        expiresAt: "2026-12-26T00:00:00.000Z",
      };

      mocks.sendEmailOtp.mockResolvedValueOnce({
        challengeId: "ch-skew",
        nonce: "n-skew",
        expiresAt: new Date(serverNow + 5 * 60_000).toISOString(),
        serverDate: new Date(serverNow).toUTCString(),
      });
      mocks.proof.mockResolvedValueOnce("proof-skew");
      mocks.approve.mockResolvedValueOnce({ state: "executed" });

      render(<PendingActionApproval id="pa-clock-skew" layout="page" />);
      const sendButton = screen.getByRole("button", {
        name: "identityConnections:stepUp.sendCode",
      });
      await act(async () => {
        fireEvent.click(sendButton);
      });
      expect(sendButton).toHaveTextContent("identityConnections:stepUp.resend");

      fireEvent.change(
        screen.getByLabelText("pendingActions:registered.confirmName"),
        { target: { value: "Urgent" } },
      );
      const otpInput = document.querySelector(
        "#pending-action-step-up-secret",
      ) as HTMLInputElement;
      fireEvent.change(otpInput, { target: { value: "123456" } });
      const deleteButton = screen.getByRole("button", {
        name: "common:actions.delete",
      });
      expect(deleteButton).toBeEnabled();
      await act(async () => {
        fireEvent.click(deleteButton);
      });
      expect(mocks.proof).toHaveBeenCalledTimes(1);
      expect(mocks.approve).toHaveBeenCalledTimes(1);

      mocks.sendEmailOtp.mockResolvedValueOnce({
        challengeId: "ch-no-date",
        nonce: "n-no-date",
        expiresAt: new Date(serverNow + 5 * 60_000).toISOString(),
        serverDate: null,
      });
      mocks.proof.mockRejectedValueOnce(
        new PendingActionStepUpError(403, "step_up_unavailable"),
      );

      act(() => {
        vi.advanceTimersByTime(30_000);
      });
      await act(async () => {
        fireEvent.click(sendButton);
      });
      expect(mocks.sendEmailOtp).toHaveBeenCalledTimes(2);
      expect(sendButton).toHaveTextContent("identityConnections:stepUp.resend");
      act(() => {
        vi.advanceTimersByTime(5 * 60_000);
      });
      expect(sendButton).toHaveTextContent("identityConnections:stepUp.resend");

      fireEvent.change(
        screen.getByLabelText("pendingActions:registered.confirmName"),
        { target: { value: "Urgent" } },
      );
      fireEvent.change(otpInput, { target: { value: "654321" } });
      await act(async () => {
        fireEvent.click(deleteButton);
      });
      expect(mocks.proof).toHaveBeenCalledTimes(2);
      expect(screen.getByRole("alert")).toHaveTextContent(
        "pendingActions:stepUp.proofRejected",
      );
      expect(otpInput).toHaveValue("");
      expect(sendButton).toHaveTextContent(
        "identityConnections:stepUp.sendCode",
      );
    } finally {
      vi.unstubAllGlobals();
      if (originalGetAnimations) {
        Object.defineProperty(Element.prototype, "getAnimations", {
          configurable: true,
          value: originalGetAnimations,
        });
      } else {
        Reflect.deleteProperty(Element.prototype, "getAnimations");
      }
    }
  });

  it("keeps B locked when stale approval A or code send A settles after navigating A to B", async () => {
    const originalGetAnimations = Element.prototype.getAnimations;
    Object.defineProperty(Element.prototype, "getAnimations", {
      configurable: true,
      value: () => [],
    });
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    try {
      const proofA = deferredRequest();
      const proofB = deferredRequest();
      const sendA = deferredRequest();
      const sendB = deferredRequest();
      mocks.factor = {
        enabled: false,
        required: false,
        availableMethods: ["password"],
      };
      mocks.action.current = {
        id: "pa-a",
        action: "delete",
        targetType: "label",
        targetIds: ["label-1"],
        summary: { name: "Bug" },
        approvalSupported: true,
        confirmation: "typed_name_step_up",
        state: "pending",
        origin: "web",
        expiresAt: "2026-10-12T00:00:00.000Z",
      };
      mocks.proof
        .mockImplementationOnce(async () => {
          await proofA.promise;
          return "proof-a";
        })
        .mockImplementationOnce(async () => {
          await proofB.promise;
          return "proof-b";
        });
      mocks.approve.mockResolvedValue({ state: "executed" });

      const { rerender } = render(
        <PendingActionApproval id="pa-a" layout="page" />,
      );
      fireEvent.change(
        screen.getByLabelText("pendingActions:registered.confirmName"),
        { target: { value: "Bug" } },
      );
      fireEvent.change(
        document.querySelector(
          "#pending-action-step-up-secret",
        ) as HTMLInputElement,
        { target: { value: crypto.randomUUID() } },
      );
      const deleteA = await screen.findByRole("button", {
        name: "common:actions.delete",
      });
      fireEvent.click(deleteA);
      await waitFor(() => expect(mocks.proof).toHaveBeenCalledTimes(1));

      mocks.action.current = { ...mocks.action.current, id: "pa-b" };
      rerender(<PendingActionApproval id="pa-b" layout="page" />);
      fireEvent.change(
        screen.getByLabelText("pendingActions:registered.confirmName"),
        { target: { value: "Bug" } },
      );
      fireEvent.change(
        document.querySelector(
          "#pending-action-step-up-secret",
        ) as HTMLInputElement,
        { target: { value: crypto.randomUUID() } },
      );
      const deleteB = await screen.findByRole("button", {
        name: "common:actions.delete",
      });
      expect(deleteB).toBeEnabled();
      expect(deleteB).not.toHaveAttribute("aria-busy");

      fireEvent.click(deleteB);
      await waitFor(() => expect(mocks.proof).toHaveBeenCalledTimes(2));
      expect(deleteB).toHaveAttribute("aria-busy", "true");
      expect(deleteB).toBeDisabled();

      await act(async () => proofA.resolve());
      expect(deleteB).toHaveAttribute("aria-busy", "true");
      expect(deleteB).toBeDisabled();
      fireEvent.click(deleteB);
      expect(mocks.proof).toHaveBeenCalledTimes(2);

      await act(async () => proofB.resolve());
      await waitFor(() => expect(mocks.approve).toHaveBeenCalledTimes(1));

      mocks.action.current = {
        id: "pa-send-a",
        action: "delete",
        targetType: "label",
        targetIds: ["label-1"],
        summary: { name: "Bug" },
        approvalSupported: true,
        confirmation: "typed_name_step_up",
        state: "pending",
        origin: "web",
        expiresAt: "2026-10-12T00:00:00.000Z",
      };
      mocks.factor = {
        enabled: false,
        required: false,
        availableMethods: ["email_otp"],
      };
      mocks.sendEmailOtp
        .mockImplementationOnce(async () => {
          await sendA.promise;
          return {
            challengeId: "ch-a",
            nonce: "n-a",
            expiresAt: "2030-01-01T00:00:00.000Z",
            serverDate: null,
          };
        })
        .mockImplementationOnce(async () => {
          await sendB.promise;
          return {
            challengeId: "ch-b",
            nonce: "n-b",
            expiresAt: "2030-01-01T00:00:00.000Z",
            serverDate: null,
          };
        });

      rerender(<PendingActionApproval id="pa-send-a" layout="page" />);
      const sendButton = screen.getByRole("button", {
        name: "identityConnections:stepUp.sendCode",
      });
      fireEvent.click(sendButton);
      await waitFor(() => expect(mocks.sendEmailOtp).toHaveBeenCalledTimes(1));

      mocks.action.current = {
        ...mocks.action.current,
        id: "pa-send-b",
      };
      rerender(<PendingActionApproval id="pa-send-b" layout="page" />);
      expect(sendButton).toBeEnabled();
      fireEvent.click(sendButton);
      await waitFor(() => expect(mocks.sendEmailOtp).toHaveBeenCalledTimes(2));
      expect(sendButton).toBeDisabled();

      await act(async () => sendA.resolve());
      expect(sendButton).toBeDisabled();
      fireEvent.click(sendButton);
      expect(mocks.sendEmailOtp).toHaveBeenCalledTimes(2);

      await act(async () => sendB.resolve());
      await waitFor(() =>
        expect(sendButton).toHaveTextContent(
          "identityConnections:stepUp.resend",
        ),
      );
    } finally {
      vi.unstubAllGlobals();
      if (originalGetAnimations) {
        Object.defineProperty(Element.prototype, "getAnimations", {
          configurable: true,
          value: originalGetAnimations,
        });
      } else {
        Reflect.deleteProperty(Element.prototype, "getAnimations");
      }
    }
  });

  it.each(["workspace", "project", "workspace_role"] as const)(
    "honors offline queued %s approval A on reconnect after switching to B without navigating away or showing stale feedback",
    async (targetType) => {
      try {
        mocks.onlineManager?.setOnline(false);
        mocks.approve.mockResolvedValue({ state: "executed" });
        mocks.action.current = {
          id: `pa-offline-${targetType}`,
          action: "delete",
          targetType,
          targetIds: [`target-${targetType}`],
          summary: { name: "Queued Target" },
          approvalSupported: true,
          confirmation: "click",
          state: "pending",
          origin: "web",
          expiresAt: "2026-10-12T00:00:00.000Z",
        };

        const { rerender } = render(
          <PendingActionApproval
            id={`pa-offline-${targetType}`}
            layout="page"
          />,
        );
        const deleteA = await screen.findByRole("button", {
          name: "common:actions.delete",
        });
        fireEvent.click(deleteA);
        await waitFor(() =>
          expect(mocks.cache?.getAll().some((m) => m.state.isPaused)).toBe(
            true,
          ),
        );
        expect(mocks.approve).not.toHaveBeenCalled();

        mocks.action.current = {
          id: `pa-next-${targetType}`,
          action: "delete",
          targetType: "label",
          targetIds: ["label-2"],
          summary: { name: "Current Label" },
          approvalSupported: true,
          confirmation: "click",
          state: "pending",
          origin: "web",
          expiresAt: "2026-10-12T00:00:00.000Z",
        };
        rerender(
          <PendingActionApproval id={`pa-next-${targetType}`} layout="page" />,
        );
        const deleteB = await screen.findByRole("button", {
          name: "common:actions.delete",
        });
        expect(deleteB).toBeEnabled();
        expect(deleteB).not.toHaveAttribute("aria-busy");

        mocks.onlineManager?.setOnline(true);
        await act(async () => {
          await mocks.client?.resumePausedMutations();
        });

        await waitFor(() =>
          expect(mocks.approve).toHaveBeenCalledExactlyOnceWith({
            id: `pa-offline-${targetType}`,
          }),
        );
        expect(mocks.navigate).not.toHaveBeenCalled();
        expect(screen.queryByRole("alert")).toBeNull();
        expect(deleteB).toBeEnabled();
      } finally {
        mocks.onlineManager?.setOnline(true);
      }
    },
  );

  it("keeps queued A locked across A -> B -> A offline switch, prevents duplicate submit and stale cancel, and clears busy on reconnect", async () => {
    try {
      mocks.onlineManager?.setOnline(false);
      mocks.approve.mockResolvedValue({ state: "executed" });
      const actionA = {
        id: "pa-aba-a",
        action: "delete",
        targetType: "workspace",
        targetIds: ["ws-a"],
        summary: { name: "Workspace A" },
        approvalSupported: true,
        confirmation: "click",
        state: "pending",
        origin: "web",
        expiresAt: "2026-10-12T00:00:00.000Z",
      };
      const actionB = {
        id: "pa-aba-b",
        action: "delete",
        targetType: "label",
        targetIds: ["lbl-b"],
        summary: { name: "Label B" },
        approvalSupported: true,
        confirmation: "click",
        state: "pending",
        origin: "web",
        expiresAt: "2026-10-12T00:00:00.000Z",
      };

      mocks.action.current = actionA;
      const { rerender } = render(
        <PendingActionApproval id="pa-aba-a" layout="page" />,
      );
      fireEvent.click(
        await screen.findByRole("button", { name: "common:actions.delete" }),
      );
      await waitFor(() =>
        expect(mocks.cache?.getAll().some((m) => m.state.isPaused)).toBe(true),
      );

      mocks.action.current = actionB;
      rerender(<PendingActionApproval id="pa-aba-b" layout="page" />);
      const deleteB = await screen.findByRole("button", {
        name: "common:actions.delete",
      });
      expect(deleteB).toBeEnabled();
      fireEvent.click(deleteB);
      await waitFor(() =>
        expect(
          mocks.cache?.getAll().filter((m) => m.state.isPaused),
        ).toHaveLength(2),
      );

      mocks.action.current = actionA;
      rerender(<PendingActionApproval id="pa-aba-a" layout="page" />);
      const deleteAAgain = await screen.findByRole("button", {
        name: "common:actions.delete",
      });
      const cancelA = screen.getByRole("button", {
        name: "pendingActions:copy.84837a216817",
      });
      expect(deleteAAgain).toBeDisabled();
      expect(deleteAAgain).toHaveAttribute("aria-busy", "true");
      expect(cancelA).toBeDisabled();

      fireEvent.click(deleteAAgain);
      fireEvent.click(cancelA);
      expect(mocks.cancel).not.toHaveBeenCalled();
      expect(
        mocks.cache?.getAll().filter((m) => m.state.isPaused),
      ).toHaveLength(2);

      mocks.onlineManager?.setOnline(true);
      await act(async () => {
        await mocks.client?.resumePausedMutations();
      });

      await waitFor(() => expect(mocks.approve).toHaveBeenCalledTimes(2));
      expect(mocks.approve).toHaveBeenNthCalledWith(1, { id: "pa-aba-a" });
      expect(mocks.approve).toHaveBeenNthCalledWith(2, { id: "pa-aba-b" });
      expect(mocks.navigate).not.toHaveBeenCalled();
      expect(mocks.cancel).not.toHaveBeenCalled();
      await waitFor(() => {
        expect(deleteAAgain).not.toHaveAttribute("aria-busy");
      });
      expect(deleteAAgain).toBeEnabled();
      expect(cancelA).toBeEnabled();
    } finally {
      mocks.onlineManager?.setOnline(true);
    }
  });

  it("reconciles cached A state in onSuccess before lock release, cancels stale detail GET, leaves missing cache un-synthesized, and keeps A locked during deferred refresh", async () => {
    mocks.useRealActionQuery = true;
    const actionA = {
      id: "pa-reconcile-a",
      action: "delete",
      targetType: "workspace",
      targetIds: ["ws-a"],
      summary: { name: "Workspace A" },
      approvalSupported: true,
      confirmation: "click",
      state: "pending",
      origin: "web",
      expiresAt: "2026-10-12T00:00:00.000Z",
    };
    const actionB = {
      id: "pa-reconcile-b",
      action: "delete",
      targetType: "label",
      targetIds: ["lbl-b"],
      summary: { name: "Label B" },
      approvalSupported: true,
      confirmation: "click",
      state: "pending",
      origin: "web",
      expiresAt: "2026-10-12T00:00:00.000Z",
    };
    mocks.client?.setQueryData(
      ["me", "pending-action", "pa-reconcile-a"],
      actionA,
    );
    mocks.client?.setQueryData(
      ["me", "pending-action", "pa-reconcile-b"],
      actionB,
    );

    let resolveApproveA!: (value: unknown) => void;
    const approveAPromise = new Promise((resolve) => {
      resolveApproveA = resolve;
    });
    let resolveStaleGet!: (value: unknown) => void;
    const staleGetPromise = new Promise((resolve) => {
      resolveStaleGet = resolve;
    });
    let resolveDeferredRefresh!: (value: unknown) => void;
    const deferredRefreshPromise = new Promise((resolve) => {
      resolveDeferredRefresh = resolve;
    });
    let getCountA = 0;
    mocks.getAction.mockImplementation((id: unknown) => {
      if (id === "pa-reconcile-a") {
        getCountA += 1;
        return getCountA === 1 ? staleGetPromise : deferredRefreshPromise;
      }
      return Promise.resolve(actionB);
    });
    mocks.approve.mockImplementation(async (payload: { id: string }) => {
      if (payload.id === "pa-reconcile-a") {
        return approveAPromise;
      }
      return { id: payload.id, state: "executed" };
    });

    try {
      mocks.onlineManager?.setOnline(false);
      const { rerender } = render(
        <PendingActionApproval id="pa-reconcile-a" layout="page" />,
      );
      fireEvent.click(
        await screen.findByRole("button", { name: "common:actions.delete" }),
      );
      await waitFor(() =>
        expect(mocks.cache?.getAll().some((m) => m.state.isPaused)).toBe(true),
      );

      rerender(<PendingActionApproval id="pa-reconcile-b" layout="page" />);
      fireEvent.click(
        await screen.findByRole("button", { name: "common:actions.delete" }),
      );
      await waitFor(() =>
        expect(
          mocks.cache?.getAll().filter((m) => m.state.isPaused),
        ).toHaveLength(2),
      );

      rerender(<PendingActionApproval id="pa-reconcile-a" layout="page" />);
      expect(
        await screen.findByRole("button", { name: "common:actions.delete" }),
      ).toBeDisabled();

      mocks.invalidate.mockClear();
      mocks.onlineManager?.setOnline(true);
      const staleFetch = mocks.client?.invalidateQueries({
        queryKey: ["me", "pending-action", "pa-reconcile-a"],
        exact: true,
      });
      const resumePromise = mocks.client?.resumePausedMutations();

      // Confirm stale in-flight GET for A and POST /approve for A are both in flight before A settles.
      await waitFor(() => expect(getCountA).toBe(1));
      await waitFor(() =>
        expect(mocks.approve).toHaveBeenCalledWith({ id: "pa-reconcile-a" }),
      );

      await act(async () => {
        resolveApproveA({ id: "pa-reconcile-a", state: "executed" });
        await resumePromise;
      });

      await waitFor(() => expect(mocks.approve).toHaveBeenCalledTimes(2));
      await waitFor(() => {
        expect(mocks.invalidate).toHaveBeenCalledWith({
          queryKey: ["me", "pending-action", "pa-reconcile-a"],
        });
      });

      // Stale GET was cancelled by onSuccess and invalidateQueries kicked off deferred refresh #2.
      await waitFor(() => expect(getCountA).toBe(2));
      expect(
        mocks.client?.getQueryData(["me", "pending-action", "pa-reconcile-a"]),
      ).toEqual({
        ...actionA,
        state: "executed",
      });

      // Resolving the cancelled stale GET with "pending" must not revert executed cache or UI.
      await act(async () => {
        resolveStaleGet(actionA);
        await staleFetch?.catch(() => undefined);
      });

      // While post-approve refresh #2 is still deferred, lock has already released and A shows executed UI.
      await waitFor(() => {
        expect(
          mocks.cache?.getAll().filter((m) => m.state.status === "pending"),
        ).toHaveLength(0);
      });
      expect(
        mocks.client?.getQueryData(["me", "pending-action", "pa-reconcile-a"]),
      ).toEqual({
        ...actionA,
        state: "executed",
      });
      expect(
        screen.queryByRole("button", {
          name: "common:actions.delete",
        }),
      ).toBeNull();
      expect(
        screen.queryByRole("button", {
          name: "pendingActions:copy.84837a216817",
        }),
      ).toBeNull();

      await act(async () => {
        resolveDeferredRefresh({ ...actionA, state: "executed" });
        await Promise.resolve();
      });
      expect(mocks.approve).toHaveBeenCalledTimes(2);
      expect(mocks.approve).toHaveBeenNthCalledWith(1, {
        id: "pa-reconcile-a",
      });
      expect(mocks.approve).toHaveBeenNthCalledWith(2, {
        id: "pa-reconcile-b",
      });
      expect(mocks.cancel).not.toHaveBeenCalled();
    } finally {
      mocks.onlineManager?.setOnline(true);
    }
  });

  it("does not synthesize missing cache entries or overwrite mismatched cache records on approve onSuccess", async () => {
    mocks.useRealActionQuery = true;
    const pendingAction = {
      id: "pa-missing-record",
      action: "delete",
      targetType: "label",
      targetIds: ["lbl-1"],
      summary: { name: "Bug" },
      approvalSupported: true,
      confirmation: "click",
      state: "pending",
      origin: "web",
      expiresAt: "2026-10-12T00:00:00.000Z",
    };
    mocks.client?.setQueryData(
      ["me", "pending-action", "pa-missing-record"],
      pendingAction,
    );
    mocks.getAction.mockResolvedValue(pendingAction);
    mocks.approve.mockResolvedValue({
      id: "pa-missing-record",
      state: "executed",
    });

    try {
      mocks.onlineManager?.setOnline(false);
      const { unmount } = render(
        <PendingActionApproval id="pa-missing-record" layout="page" />,
      );
      fireEvent.click(
        await screen.findByRole("button", { name: "common:actions.delete" }),
      );
      await waitFor(() =>
        expect(mocks.cache?.getAll().some((m) => m.state.isPaused)).toBe(true),
      );

      unmount();
      // Remove cached detail before reconnect so onSuccess receives current === undefined.
      mocks.client?.removeQueries({
        queryKey: ["me", "pending-action", "pa-missing-record"],
        exact: true,
      });

      mocks.onlineManager?.setOnline(true);
      await act(async () => {
        await mocks.client?.resumePausedMutations();
      });

      await waitFor(() => expect(mocks.approve).toHaveBeenCalledTimes(1));
      expect(
        mocks.client?.getQueryData([
          "me",
          "pending-action",
          "pa-missing-record",
        ]),
      ).toBeUndefined();
    } finally {
      mocks.onlineManager?.setOnline(true);
    }
  });

  it("renders an MCP bulk-assign summary and approves it with a click", async () => {
    mocks.action.current = {
      id: "pa-bulk-assign",
      action: "mcp_destructive",
      targetType: "work_item_bulk_assign",
      targetIds: ["TD-1", "TD-2", "TD-3"],
      summary: {
        operation: "assign",
        affectedCount: 3,
        selection: { kind: "keys", keys: ["TD-1", "TD-2", "TD-3"] },
        representativeTargets: [
          { key: "TD-1", title: "First" },
          { key: "TD-2", title: "Second" },
        ],
        assignee: { id: "person-9", name: "Agent Smith" },
        projects: [{ id: "p1", name: "Core", count: 3 }],
        failed: [],
        requesterName: "mcp-key",
      },
      approvalSupported: true,
      confirmation: "click",
      state: "pending",
      origin: "mcp",
      expiresAt: "2026-11-16T00:00:00.000Z",
    };
    usePendingActionDialogStore.setState({
      pendingActionId: "pa-bulk-assign",
    });
    render(<PendingActionApprovalDialog />);
    expect(
      await screen.findByRole("heading", {
        name: "pendingActions:bulkAssign.action",
      }),
    ).toBeVisible();
    expect(screen.getByText("TD-1 · First")).toBeInTheDocument();
    expect(screen.getByText("TD-2 · Second")).toBeInTheDocument();
    expect(screen.getByText("TD-3")).toBeInTheDocument();
    expect(
      screen.getByText(/pendingActions:bulkAssign\.assignee/),
    ).toBeInTheDocument();
    const approveButton = screen.getByRole("button", {
      name: "pendingActions:bulkAssign.approve",
    });
    expect(approveButton).toBeEnabled();
    expect(
      screen.queryByRole("button", { name: "common:actions.delete" }),
    ).toBeNull();
    fireEvent.click(approveButton);
    await waitFor(() =>
      expect(mocks.approve).toHaveBeenCalledWith({ id: "pa-bulk-assign" }),
    );
  });

  it("hides a redacted MCP bulk-assign summary and refuses approval", async () => {
    mocks.action.current = {
      id: "pa-bulk-assign-redacted",
      action: "mcp_destructive",
      targetType: "work_item_bulk_assign",
      targetIds: [],
      summary: { redacted: true, targetCount: 51 },
      approvalSupported: false,
      confirmation: "click",
      state: "pending",
      origin: "mcp",
      expiresAt: "2026-11-16T00:00:00.000Z",
    };
    usePendingActionDialogStore.setState({
      pendingActionId: "pa-bulk-assign-redacted",
    });
    render(<PendingActionApprovalDialog />);
    await screen.findByRole("dialog");
    expect(
      screen.getByText("pendingActions:bulkAssign.hidden"),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", {
        name: "pendingActions:bulkAssign.approve",
      }),
    ).toBeNull();
    expect(mocks.approve).not.toHaveBeenCalled();
  });

  it("disables approval when MCP bulk-assign has a redacted assignee name (name: null)", async () => {
    mocks.action.current = {
      id: "pa-bulk-assign-redacted-assignee",
      action: "mcp_destructive",
      targetType: "work_item_bulk_assign",
      targetIds: ["TD-1", "TD-2"],
      summary: {
        operation: "assign",
        selectedCount: 2,
        affectedCount: 2,
        selection: { kind: "keys", keys: ["TD-1", "TD-2"] },
        representativeTargets: [
          { key: "TD-1", title: "First" },
          { key: "TD-2", title: "Second" },
        ],
        assignee: { personId: "person-9", name: null },
        projects: [{ id: "p1", name: "Core", count: 2 }],
        failed: [],
        requesterName: "mcp-key",
      },
      approvalSupported: true,
      confirmation: "click",
      state: "pending",
      origin: "mcp",
      expiresAt: "2026-11-16T00:00:00.000Z",
    };
    usePendingActionDialogStore.setState({
      pendingActionId: "pa-bulk-assign-redacted-assignee",
    });
    render(<PendingActionApprovalDialog />);
    await screen.findByRole("dialog");
    expect(
      screen.getByText("pendingActions:bulkAssign.hidden"),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", {
        name: "pendingActions:bulkAssign.approve",
      }),
    ).toBeNull();
    expect(mocks.approve).not.toHaveBeenCalled();
  });

  it("allows approval for MCP bulk-assign unassign when assignee is null", async () => {
    mocks.action.current = {
      id: "pa-bulk-unassign",
      action: "mcp_destructive",
      targetType: "work_item_bulk_assign",
      targetIds: ["TD-1"],
      summary: {
        operation: "assign",
        selectedCount: 1,
        affectedCount: 1,
        selection: { kind: "keys", keys: ["TD-1"] },
        representativeTargets: [{ key: "TD-1", title: "First" }],
        assignee: null,
        projects: [{ id: "p1", name: "Core", count: 1 }],
        failed: [],
        requesterName: "mcp-key",
      },
      approvalSupported: true,
      confirmation: "click",
      state: "pending",
      origin: "mcp",
      expiresAt: "2026-11-16T00:00:00.000Z",
    };
    usePendingActionDialogStore.setState({
      pendingActionId: "pa-bulk-unassign",
    });
    render(<PendingActionApprovalDialog />);
    const approveButton = await screen.findByRole("button", {
      name: "pendingActions:bulkAssign.approve",
    });
    expect(approveButton).toBeEnabled();
    fireEvent.click(approveButton);
    await waitFor(() =>
      expect(mocks.approve).toHaveBeenCalledWith({ id: "pa-bulk-unassign" }),
    );
  });

  it("shows an MCP member-add request and approves it with one click", async () => {
    mocks.action.current = {
      id: "pa-member-add",
      action: "mcp_destructive",
      targetType: "workspace_member_add",
      targetIds: ["ws-1", "user-1"],
      targetWorkspaceId: "ws-1",
      summary: {
        kind: "workspace_member_add",
        workspaceId: "ws-1",
        workspaceName: "Support",
        userId: "user-1",
        name: "Ari Agent",
        email: "ari@example.test",
        role: "member",
      },
      approvalSupported: true,
      confirmation: "click",
      state: "pending",
      origin: "mcp",
      expiresAt: "2026-11-16T00:00:00.000Z",
    };
    usePendingActionDialogStore.setState({ pendingActionId: "pa-member-add" });
    render(<PendingActionApprovalDialog />);

    expect(
      await screen.findByRole("heading", {
        name: "pendingActions:workspaceAccess.addAction",
      }),
    ).toBeVisible();
    const approveButton = screen.getByRole("button", {
      name: "pendingActions:workspaceAccess.approveAdd",
    });
    expect(approveButton).toBeEnabled();
    fireEvent.click(approveButton);
    await waitFor(() =>
      expect(mocks.approve).toHaveBeenCalledWith({ id: "pa-member-add" }),
    );
  });

  it("shows an MCP invitation request and approves it without asking for step-up", async () => {
    mocks.action.current = {
      id: "pa-invitation",
      action: "mcp_destructive",
      targetType: "workspace_invitation",
      targetIds: ["ws-1", "hashed-email-target"],
      targetWorkspaceId: "ws-1",
      summary: {
        kind: "workspace_invitation",
        workspaceId: "ws-1",
        workspaceName: "Support",
        email: "invitee@example.test",
        role: "member",
        resend: false,
      },
      approvalSupported: true,
      confirmation: "click",
      state: "pending",
      origin: "mcp",
      expiresAt: "2026-11-16T00:00:00.000Z",
    };
    usePendingActionDialogStore.setState({ pendingActionId: "pa-invitation" });
    render(<PendingActionApprovalDialog />);

    expect(
      await screen.findByRole("heading", {
        name: "pendingActions:workspaceAccess.invitationAction",
      }),
    ).toBeVisible();
    const approveButton = screen.getByRole("button", {
      name: "pendingActions:workspaceAccess.approveInvitation",
    });
    expect(approveButton).toBeEnabled();
    fireEvent.click(approveButton);
    await waitFor(() =>
      expect(mocks.approve).toHaveBeenCalledWith({ id: "pa-invitation" }),
    );
    expect(mocks.proof).not.toHaveBeenCalled();
  });

  it("uses the resend summary for an MCP invitation resend", async () => {
    mocks.action.current = {
      id: "pa-invitation-resend",
      action: "mcp_destructive",
      targetType: "workspace_invitation",
      targetIds: ["ws-1", "hashed-email-target"],
      targetWorkspaceId: "ws-1",
      summary: {
        kind: "workspace_invitation",
        workspaceId: "ws-1",
        workspaceName: "Support",
        email: "invitee@example.test",
        role: "member",
        resend: true,
      },
      approvalSupported: true,
      confirmation: "click",
      state: "pending",
      origin: "mcp",
      expiresAt: "2026-11-16T00:00:00.000Z",
    };
    usePendingActionDialogStore.setState({
      pendingActionId: "pa-invitation-resend",
    });
    render(<PendingActionApprovalDialog />);

    await screen.findByRole("heading", {
      name: "pendingActions:workspaceAccess.invitationAction",
    });
    expect(
      screen.getByText("pendingActions:workspaceAccess.resendSummary"),
    ).toBeInTheDocument();
  });

  it("does not approve workspace access when the validated workspace is unavailable", async () => {
    mocks.action.current = {
      id: "pa-workspace-access-hidden",
      action: "mcp_destructive",
      targetType: "workspace_member_add",
      targetIds: ["ws-1", "user-1"],
      targetWorkspaceId: null,
      summary: {
        kind: "workspace_member_add",
        workspaceId: "ws-1",
        workspaceName: "Support",
        userId: "user-1",
        name: "Ari Agent",
        email: "ari@example.test",
        role: "member",
      },
      approvalSupported: true,
      confirmation: "click",
      state: "pending",
      origin: "mcp",
      expiresAt: "2026-11-16T00:00:00.000Z",
    };
    usePendingActionDialogStore.setState({
      pendingActionId: "pa-workspace-access-hidden",
    });
    render(<PendingActionApprovalDialog />);
    await screen.findByRole("dialog");

    expect(
      screen.getByText("pendingActions:workspaceAccess.hidden"),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", {
        name: "pendingActions:workspaceAccess.approveAdd",
      }),
    ).toBeNull();
    expect(mocks.approve).not.toHaveBeenCalled();
  });

  it("uses invitation-specific rate-limit copy only for its quota code", () => {
    expect(
      approvalErrorKey(
        new PendingActionStepUpError(
          429,
          "rate limited",
          45,
          "invitation_rate_limited",
        ),
        false,
      ),
    ).toBe("pendingActions:workspaceAccess.rateLimited");
    expect(
      approvalErrorKey(
        new PendingActionStepUpError(429, "rate limited", 45),
        false,
      ),
    ).toBe("pendingActions:rateLimited");
    expect(
      approvalErrorKey(
        new PendingActionStepUpError(429, "rate limited", 45),
        false,
      ),
    ).toBe("pendingActions:rateLimited");
  });

  it.each([
    {
      status: 403,
      code: "rank_guard",
      expectedKey: "pendingActions:workspaceAccess.rankChanged",
    },
    {
      status: 409,
      code: "workspace_invitation_already_pending",
      expectedKey: "pendingActions:workspaceAccess.invitationAlreadyPending",
    },
  ])(
    "localizes workspace-access refusal $code",
    ({ status, code, expectedKey }) => {
      expect(
        approvalErrorKey(
          new PendingActionRefusal(status, "private server message", code, {}),
          false,
        ),
      ).toBe(expectedKey);
    },
  );
});
