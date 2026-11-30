import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ComponentType } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Route } from "./developer";

const mocks = vi.hoisted(() => ({
  history: vi.fn(),
  keys: vi.fn(),
  refetch: vi.fn(),
}));
vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: Record<string, unknown>) => options,
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@/components/page-title", () => ({ default: () => null }));
vi.mock("@/components/settings/api-key-table", () => ({
  ApiKeyTable: () => <p>Personal key table</p>,
}));
vi.mock("@/components/settings/create-api-key-dialog", () => ({
  CreateApiKeyDialog: () => null,
}));
vi.mock("@/components/settings/api-key-created-modal", () => ({
  ApiKeyCreatedModal: () => null,
}));
vi.mock("@/components/settings/service-keys-card", () => ({
  ServiceKeysCard: () => <p>Service keys</p>,
}));
vi.mock("@/components/settings/settings-history", () => ({
  SettingsHistory: (props: unknown) => {
    mocks.history(props);
    return <p>Personal key history</p>;
  },
}));
vi.mock("@/hooks/queries/use-get-api-keys", () => ({
  default: () => mocks.keys(),
}));
vi.mock("@/hooks/queries/use-get-connected-apps", () => ({
  default: () => ({ data: [], isLoading: false, isError: false }),
}));
vi.mock("@/components/settings/connected-apps-table", () => ({
  ConnectedAppsTable: () => <p>Connected apps table</p>,
}));

const Developer = (Route as unknown as { component: ComponentType }).component;
beforeEach(() => {
  mocks.keys.mockReturnValue({ data: [], isLoading: false });
});
afterEach(() => {
  cleanup();
  mocks.history.mockReset();
  mocks.keys.mockReset();
  mocks.refetch.mockReset();
});

it("keeps the personal-key table and service keys while mounting self History", async () => {
  render(<Developer />);
  expect(screen.getByText("Personal key table")).toBeInTheDocument();
  expect(screen.getByText("Service keys")).toBeInTheDocument();
  expect(screen.getByText("Connected apps table")).toBeInTheDocument();
  expect(await screen.findByText("Personal key history")).toBeInTheDocument();
  expect(mocks.history).toHaveBeenCalledWith({
    target: { kind: "self", audience: "staff", section: "apiKeys" },
  });
});

it("shows a retryable error instead of an empty key list when the load fails", () => {
  mocks.keys.mockReturnValue({
    data: undefined,
    isLoading: false,
    isError: true,
    refetch: mocks.refetch,
  });
  render(<Developer />);
  expect(screen.queryByText("Personal key table")).not.toBeInTheDocument();
  expect(
    screen.getByText("settings:instanceApiKeys.loadError"),
  ).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "common:actions.retry" }));
  expect(mocks.refetch).toHaveBeenCalledTimes(1);
});
