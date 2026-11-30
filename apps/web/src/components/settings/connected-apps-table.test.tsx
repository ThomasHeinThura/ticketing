import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConnectedApp } from "@/fetchers/mcp-oauth";
import { ConnectedAppsTable } from "./connected-apps-table";

const mocks = vi.hoisted(() => ({
  revoke: vi.fn(),
  toastSuccess: vi.fn(),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, string>) =>
      options?.name ? `${key} ${options.name}` : key,
  }),
}));
vi.mock("@/hooks/mutations/mcp-oauth/use-revoke-connected-app", () => ({
  default: () => ({ mutateAsync: mocks.revoke }),
}));
vi.mock("@/lib/toast", () => ({
  toast: { error: vi.fn(), success: mocks.toastSuccess },
}));

const app: ConnectedApp = {
  id: "grant-1",
  clientName: "Claude Code",
  capabilities: ["work_item:read", "work_item:create"],
  lastUsedAt: null,
  createdAt: "2026-11-30T00:00:00.000Z",
};

afterEach(() => {
  cleanup();
  mocks.revoke.mockReset();
  mocks.toastSuccess.mockReset();
});

describe("ConnectedAppsTable", () => {
  it("renders client, capabilities, last used and a revoke action", () => {
    render(<ConnectedAppsTable apps={[app]} isLoading={false} />);
    expect(screen.getByText("Claude Code")).toBeInTheDocument();
    expect(
      screen.getByText("settings:connectedApps.accessReadWrite"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("settings:connectedApps.neverUsed"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", {
        name: "settings:connectedApps.revokeAria Claude Code",
      }),
    ).toBeInTheDocument();
  });

  it("shows read-only access for a read grant and an empty state", () => {
    const { rerender } = render(
      <ConnectedAppsTable
        apps={[{ ...app, capabilities: ["work_item:read"] }]}
        isLoading={false}
      />,
    );
    expect(
      screen.getByText("settings:connectedApps.accessReadOnly"),
    ).toBeInTheDocument();
    rerender(<ConnectedAppsTable apps={[]} isLoading={false} />);
    expect(
      screen.getByText("settings:connectedApps.empty"),
    ).toBeInTheDocument();
  });

  it("revokes after confirmation", async () => {
    mocks.revoke.mockResolvedValue(undefined);
    render(<ConnectedAppsTable apps={[app]} isLoading={false} />);
    fireEvent.click(
      screen.getByRole("button", {
        name: "settings:connectedApps.revokeAria Claude Code",
      }),
    );
    fireEvent.click(
      await screen.findByRole("button", {
        name: "settings:connectedApps.revoke",
      }),
    );
    await waitFor(() => expect(mocks.revoke).toHaveBeenCalledWith("grant-1"));
    expect(mocks.toastSuccess).toHaveBeenCalled();
  });
});
