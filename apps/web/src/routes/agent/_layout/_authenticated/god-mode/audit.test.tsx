import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const fakeQuery = vi.hoisted(() => ({
  data: {
    rows: [
      {
        id: "audit-1",
        seq: "1",
        createdAt: "2026-10-21T12:00:00.000Z",
        actorId: "user-1",
        actorType: "user",
        impersonatorId: null,
        workspaceId: "ws-1",
        organisationId: null,
        action: "workspace.role.create",
        entityType: "workspace_role",
        entityId: "role-1",
        before: null,
        after: null,
      },
    ],
  },
  isLoading: false,
  isError: false,
  isFetching: false,
  refetch: vi.fn(),
}));

let fakeIsAdmin = true;

vi.mock("@/hooks/queries/god-mode/use-instance-audit", () => ({
  useInstanceAudit: () => fakeQuery,
}));

vi.mock("@/hooks/use-instance-admin-signal", () => ({
  useInstanceAdminSignal: () => fakeIsAdmin,
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (config: { component: React.ComponentType }) =>
    Object.assign(config.component, {
      useSearch: () => ({ action: "", limit: 50 }),
      fullPath: "/god-mode/audit",
    }),
  useLocation: () => ({ pathname: "/god-mode/audit", searchStr: "" }),
  useNavigate: () => vi.fn(),
  Link: ({ children }: React.PropsWithChildren) => <span>{children}</span>,
  Outlet: () => null,
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, opts?: { defaultValue?: string }) =>
      opts?.defaultValue || key,
  }),
}));

vi.mock("@/components/page-title", () => ({
  default: () => null,
}));

import { Route } from "./audit";

describe("GodModeAuditRoute", () => {
  afterEach(cleanup);

  it("renders audit rows when caller is an instance administrator", () => {
    fakeIsAdmin = true;
    const Component = Route as unknown as React.ComponentType;
    render(<Component />);

    expect(screen.getByRole("heading", { name: "Audit log" })).toBeTruthy();
    expect(screen.getByText("workspace.role.create")).toBeTruthy();
    expect(screen.getByText("workspace_role")).toBeTruthy();
  });

  it("shows access denied when caller is not an instance administrator", () => {
    fakeIsAdmin = false;
    const Component = Route as unknown as React.ComponentType;
    render(<Component />);

    expect(screen.getByRole("alert")).toBeTruthy();
    expect(screen.getByText("list.deniedTitle")).toBeTruthy();
  });

  it("reveals a visible selectable reference when both clipboard paths fail and clears it on retry success", async () => {
    fakeIsAdmin = true;
    const originalClipboard = navigator.clipboard;
    const originalExecCommand = Object.getOwnPropertyDescriptor(
      document,
      "execCommand",
    );
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: vi.fn().mockRejectedValue(new Error("denied")) },
    });
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      value: vi.fn(() => false),
    });

    try {
      const Component = Route as unknown as React.ComponentType;
      render(<Component />);

      expect(screen.queryByTestId("audit-copy-fallback-audit-1")).toBeNull();

      const copyButton = screen.getByRole("button", {
        name: "common:error.copyReference · audit-1",
      });
      expect(copyButton).toHaveAttribute(
        "title",
        "common:error.copyReference · audit-1",
      );
      await act(async () => {
        fireEvent.click(copyButton);
      });

      const fallback = screen.getByTestId("audit-copy-fallback-audit-1");
      expect(fallback).toBeInTheDocument();
      const referenceCode = fallback.querySelector("code");
      expect(referenceCode).toHaveTextContent("audit-1");
      expect(referenceCode).toHaveClass("select-all");
      expect(referenceCode).not.toHaveClass("sr-only");

      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText: vi.fn().mockResolvedValue(undefined) },
      });
      await act(async () => {
        fireEvent.click(copyButton);
      });
      expect(screen.queryByTestId("audit-copy-fallback-audit-1")).toBeNull();
    } finally {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: originalClipboard,
      });
      if (originalExecCommand)
        Object.defineProperty(document, "execCommand", originalExecCommand);
      else Reflect.deleteProperty(document, "execCommand");
    }
  });
});
