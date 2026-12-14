import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IdentityAdminError } from "@/fetchers/god-mode/identity-admin-error";
import { staffConnection } from "@/test/identity-test-harness";
import { IdentityConnectionEditor } from "./identity-connection-editor";

const mocks = vi.hoisted(() => ({
  prove: vi.fn(),
  configure: vi.fn(),
  create: vi.fn(),
  requestDeletion: vi.fn(),
  openPending: vi.fn(),
  factorStatus: {
    enabled: false,
    required: false,
    availableMethods: ["password"] as string[],
  },
}));

vi.mock("react-i18next", async (importOriginal) => {
  const { translate } = await import("@/test/en-translation");
  return {
    ...(await importOriginal<typeof import("react-i18next")>()),
    useTranslation: (namespace: string) => ({
      t: (key: string, options?: Record<string, unknown>) =>
        translate(key.includes(":") ? key : `${namespace}:${key}`, options),
      i18n: { language: "en-US" },
    }),
  };
});
vi.mock("@/fetchers/god-mode/identity-step-up", () => ({
  proveIdentityOperation: (...args: unknown[]) => mocks.prove(...args),
  sendEmailOtpStepUpCode: vi.fn(),
}));
vi.mock("@/fetchers/god-mode/instance-users", () => ({
  getCurrentFactorStatus: async () => mocks.factorStatus,
  getScopedFactorStatus: async () => mocks.factorStatus,
}));
vi.mock("@/fetchers/god-mode/identity-connections", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/fetchers/god-mode/identity-connections")
  >()),
  configureIdentityConnection: (...args: unknown[]) => mocks.configure(...args),
  createIdentityConnection: (...args: unknown[]) => mocks.create(...args),
  requestIdentityConnectionDeletion: (...args: unknown[]) =>
    mocks.requestDeletion(...args),
}));
vi.mock("@/components/settings/settings-history", () => ({
  SettingsHistory: ({
    target,
  }: {
    target: { type: string; id: string; scope: { kind: string } };
  }) => (
    <div data-testid="history-target">
      {`${target.type}:${target.id}:${target.scope.kind}`}
    </div>
  ),
}));
vi.mock("@/hooks/use-open-pending-action", () => ({
  useOpenPendingAction: () => mocks.openPending,
}));

beforeEach(() => {
  mocks.factorStatus = {
    enabled: false,
    required: false,
    availableMethods: ["password"],
  };
  mocks.prove.mockResolvedValue("proof-token");
  mocks.configure.mockResolvedValue({ ...staffConnection, configVersion: 8 });
  mocks.requestDeletion.mockResolvedValue({ pendingActionId: "pending-1" });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function enterPassword(value = "placeholder-password") {
  fireEvent.change(screen.getByLabelText("Password"), {
    target: { value },
  });
}

function renderEditor(onReload = vi.fn()) {
  renderWithFactor(
    <IdentityConnectionEditor
      connection={staffConnection}
      onReload={onReload}
    />,
  );
  return onReload;
}

function renderWithFactor(ui: ReactElement) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  client.setQueryData(["god-mode", "step-up-factor"], mocks.factorStatus);
  const result = render(
    <QueryClientProvider client={client}>{ui}</QueryClientProvider>,
  );
  return { client, ...result };
}

describe("IdentityConnectionEditor (edit)", () => {
  it("supports an SSO-only account when the server advertises prompt-login", async () => {
    mocks.factorStatus = {
      enabled: true,
      required: true,
      availableMethods: ["sso_prompt_login"],
    };
    renderEditor();
    fireEvent.change(screen.getByLabelText("Connection name"), {
      target: { value: "Renamed" },
    });
    expect(screen.queryByLabelText("Password")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await screen.findByText("Identity connection saved");
    const announcements = screen
      .getAllByRole("status")
      .filter((node) => node.textContent?.trim());
    expect(announcements).toHaveLength(1);
    expect(announcements[0]).toHaveTextContent("Identity connection saved");
    expect(
      screen
        .queryAllByRole("alert")
        .some((node) =>
          node.textContent?.includes("Identity connection saved"),
        ),
    ).toBe(false);
    expect(mocks.prove).toHaveBeenCalledWith(
      {
        operation: "identity_connection_configure",
        connectionId: "conn-1",
        request: { configVersion: 7, displayName: "Renamed" },
      },
      { method: "sso_prompt_login", secret: "" },
    );
    expect(mocks.configure.mock.calls[0]?.[0]).toEqual({
      id: "conn-1",
      body: { configVersion: 7, displayName: "Renamed" },
      token: "proof-token",
    });
  });

  it("fails closed when the required factor has no server-authorized method", async () => {
    mocks.factorStatus = {
      enabled: true,
      required: true,
      availableMethods: [],
    };
    renderEditor();
    await screen.findByText(
      "No supported fresh verification method is available for this account.",
    );
    expect(screen.queryByLabelText("Password")).toBeNull();
    fireEvent.change(screen.getByLabelText("Connection name"), {
      target: { value: "Renamed" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await screen.findByText(
      "Enter the selected verification factor to confirm this change.",
    );
    expect(mocks.prove).not.toHaveBeenCalled();
    expect(mocks.configure).not.toHaveBeenCalled();
  });

  it("binds the exact changed fields and version to the proof and the write, then clears the secret", async () => {
    renderEditor();
    fireEvent.change(screen.getByLabelText("Connection name"), {
      target: { value: "Renamed" },
    });
    enterPassword();
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await screen.findByText("Identity connection saved");
    expect(mocks.prove).toHaveBeenCalledWith(
      {
        operation: "identity_connection_configure",
        connectionId: "conn-1",
        request: { configVersion: 7, displayName: "Renamed" },
      },
      { method: "password", secret: "placeholder-password" },
    );
    expect(mocks.configure.mock.calls[0]?.[0]).toEqual({
      id: "conn-1",
      body: { configVersion: 7, displayName: "Renamed" },
      token: "proof-token",
    });
    expect(screen.getByLabelText("Password")).toHaveValue("");
    expect(screen.getByText(/now at version 8/u)).toBeInTheDocument();
  });

  it("does nothing, and spends no proof, when nothing changed", async () => {
    renderEditor();
    enterPassword();
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await screen.findByText("Nothing changed, so nothing was saved.");
    expect(mocks.prove).not.toHaveBeenCalled();
  });

  it("opens typed-name approval after requesting deletion without changing connection settings", async () => {
    renderEditor();
    fireEvent.click(
      screen.getByRole("button", { name: "Delete identity connection" }),
    );
    await waitFor(() => {
      expect(mocks.requestDeletion).toHaveBeenCalledWith("conn-1");
      expect(mocks.openPending).toHaveBeenCalledWith({
        pendingActionId: "pending-1",
      });
    });
    expect(mocks.prove).not.toHaveBeenCalled();
    expect(mocks.configure).not.toHaveBeenCalled();
  });

  it("requires the verification factor before any request", async () => {
    renderEditor();
    fireEvent.change(screen.getByLabelText("Connection name"), {
      target: { value: "Renamed" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await screen.findByText(
      "Enter the selected verification factor to confirm this change.",
    );
    expect(mocks.prove).not.toHaveBeenCalled();
    expect(mocks.configure).not.toHaveBeenCalled();
  });

  it("keeps the draft and offers a reload on a stale version (409)", async () => {
    mocks.configure.mockRejectedValue(
      new IdentityAdminError(409, "x", "version_conflict", 9),
    );
    const onReload = renderEditor();
    fireEvent.change(screen.getByLabelText("Connection name"), {
      target: { value: "My edit" },
    });
    enterPassword();
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await screen.findByText(/now at version 9/u);
    expect(screen.getByLabelText("Connection name")).toHaveValue("My edit");
    expect(screen.getByLabelText("Password")).toHaveValue("");
    fireEvent.click(
      screen.getByRole("button", { name: "Reload latest settings" }),
    );
    expect(onReload).toHaveBeenCalledOnce();
    // Reload discards the stale draft; the refetched snapshot is then adopted.
    expect(screen.getByLabelText("Connection name")).toHaveValue("Staff Entra");
    expect(screen.queryByText(/now at version 9/u)).toBeNull();
  });

  it("reports unavailable or expired fresh verification without writing", async () => {
    mocks.prove.mockRejectedValue(
      new IdentityAdminError(403, "x", "step_up_unavailable", null),
    );
    renderEditor();
    fireEvent.change(screen.getByLabelText("Connection name"), {
      target: { value: "Renamed" },
    });
    enterPassword();
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await screen.findByText(/Fresh verification was unavailable/u);
    expect(mocks.configure).not.toHaveBeenCalled();
  });

  it("rejects the write when the API refuses the token after proof (403 step-up)", async () => {
    mocks.configure.mockRejectedValue(
      new IdentityAdminError(403, "x", "step_up_unavailable", null),
    );
    renderEditor();
    fireEvent.change(screen.getByLabelText("Connection name"), {
      target: { value: "Renamed" },
    });
    enterPassword();
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await screen.findByText(/Fresh verification was unavailable/u);
    expect(screen.getByLabelText("Connection name")).toHaveValue("Renamed");
  });

  it("shows API 5xx failures truthfully and keeps the draft", async () => {
    mocks.configure.mockRejectedValue(
      new IdentityAdminError(503, "x", "", null),
    );
    renderEditor();
    fireEvent.change(screen.getByLabelText("Connection name"), {
      target: { value: "Renamed" },
    });
    enterPassword();
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await screen.findByText(/temporarily unavailable/u);
    expect(screen.getByLabelText("Connection name")).toHaveValue("Renamed");
  });

  it("sends a replacement secret only when typed and never displays the stored one", async () => {
    renderEditor();
    expect(screen.queryByDisplayValue("not-a-real-secret")).toBeNull();
    fireEvent.change(
      screen.getByLabelText("Replace client secret (optional)"),
      {
        target: { value: "replacement-placeholder" },
      },
    );
    enterPassword();
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(mocks.configure).toHaveBeenCalled());
    expect(mocks.configure.mock.calls[0]?.[0].body).toEqual({
      configVersion: 7,
      clientSecret: "replacement-placeholder",
    });
    await screen.findByText("Identity connection saved");
    expect(
      screen.getByLabelText("Replace client secret (optional)"),
    ).toHaveValue("");
  });

  it("offers the claim-mapping repair only for a malformed stored map", async () => {
    cleanup();
    renderWithFactor(
      <IdentityConnectionEditor
        connection={{
          ...staffConnection,
          claimMapping: null,
          claimMappingState: "invalid",
        }}
        onReload={vi.fn()}
      />,
    );
    fireEvent.click(
      screen.getByRole("checkbox", {
        name: "Save the default profile claim mapping",
      }),
    );
    enterPassword();
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(mocks.configure).toHaveBeenCalled());
    expect(mocks.configure.mock.calls[0]?.[0].body).toEqual({
      configVersion: 7,
      claimMapping: { version: 1, displayName: "name" },
    });
  });

  it("mounts History for a stored connection only", async () => {
    renderEditor();
    expect(
      await screen.findByText(
        `identity_connection:${staffConnection.id}:instance`,
      ),
    ).toBeInTheDocument();
  });

  it("does not offer immutable fields for editing", () => {
    renderEditor();
    expect(screen.getByLabelText("Entra tenant ID")).toBeDisabled();
    expect(screen.queryByLabelText(/organisation/iu)).toBeNull();
  });

  it("shows visible localized failure beside redirect URI when both clipboard paths fail and clears on retry", async () => {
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
      renderEditor();
      expect(screen.queryByTestId("identity-redirect-copy-error")).toBeNull();

      const copyButton = screen.getByRole("button", { name: "Copy" });
      await act(async () => {
        fireEvent.click(copyButton);
      });

      expect(screen.getByText(staffConnection.redirectUri)).toBeInTheDocument();
      expect(
        screen.getByTestId("identity-redirect-copy-error"),
      ).toHaveTextContent(
        "Could not copy. Select and copy the reference below.",
      );

      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText: vi.fn().mockResolvedValue(undefined) },
      });
      await act(async () => {
        fireEvent.click(copyButton);
      });

      expect(screen.queryByTestId("identity-redirect-copy-error")).toBeNull();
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

describe("IdentityConnectionEditor (create)", () => {
  it("creates a disabled staff connection bound to the complete body and reports the new id", async () => {
    mocks.create.mockResolvedValue({ ...staffConnection, id: "new-id" });
    const onCreated = vi.fn();
    renderWithFactor(
      <IdentityConnectionEditor
        connection={null}
        onCreated={onCreated}
        onReload={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByLabelText("Connection name"), {
      target: { value: "Staff" },
    });
    fireEvent.change(screen.getByLabelText("Entra tenant ID"), {
      target: { value: "11111111-1111-4111-8111-111111111111" },
    });
    fireEvent.change(screen.getByLabelText("Application (client) ID"), {
      target: { value: "22222222-2222-4222-8222-222222222222" },
    });
    fireEvent.change(screen.getByLabelText("Client secret"), {
      target: { value: "not-a-real-secret" },
    });
    fireEvent.change(screen.getByLabelText("Required Entra app role"), {
      target: { value: "TaskDesk.User" },
    });
    fireEvent.change(screen.getByLabelText("Maximum role rank"), {
      target: { value: "10" },
    });
    enterPassword();
    fireEvent.click(
      screen.getByRole("button", { name: "Create disabled connection" }),
    );
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith("new-id"));
    const binding = mocks.prove.mock.calls[0]?.[0];
    expect(binding.operation).toBe("identity_connection_create");
    expect(binding.request).toMatchObject({
      portalScope: "agent",
      organisationId: null,
    });
    expect(mocks.create.mock.calls[0]?.[0].body).toEqual(binding.request);
    expect(
      screen.queryByRole("checkbox", { name: "Connection enabled" }),
    ).toBeNull();
  });

  it("has no History before the connection exists", () => {
    renderWithFactor(
      <IdentityConnectionEditor connection={null} onReload={vi.fn()} />,
    );
    expect(screen.queryByTestId("history-target")).toBeNull();
  });

  it("shows field errors and sends nothing for an invalid form", async () => {
    renderWithFactor(
      <IdentityConnectionEditor connection={null} onReload={vi.fn()} />,
    );
    enterPassword();
    fireEvent.click(
      screen.getByRole("button", { name: "Create disabled connection" }),
    );
    await screen.findByText("Enter the tenant ID as a UUID.");
    expect(mocks.prove).not.toHaveBeenCalled();
  });

  it("forgets a typed client secret from the input and the mutation cache once the write settles, on success", async () => {
    const SECRET = "typed-secret-placeholder";
    const { client } = renderWithFactor(
      <IdentityConnectionEditor
        connection={staffConnection}
        onReload={vi.fn()}
      />,
    );
    fireEvent.change(
      screen.getByLabelText("Replace client secret (optional)"),
      {
        target: { value: SECRET },
      },
    );
    enterPassword();
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await screen.findByText("Identity connection saved");
    expect(
      screen.getByLabelText("Replace client secret (optional)"),
    ).toHaveValue("");
    expect(
      JSON.stringify(
        client
          .getMutationCache()
          .getAll()
          .map((mutation) => mutation.state),
      ),
    ).not.toContain(SECRET);
  });

  it("forgets a typed client secret on failure too, and the user must re-enter it", async () => {
    const SECRET = "typed-secret-placeholder";
    mocks.configure.mockRejectedValue(
      new IdentityAdminError(503, "x", "", null),
    );
    const { client } = renderWithFactor(
      <IdentityConnectionEditor
        connection={staffConnection}
        onReload={vi.fn()}
      />,
    );
    fireEvent.change(
      screen.getByLabelText("Replace client secret (optional)"),
      {
        target: { value: SECRET },
      },
    );
    enterPassword();
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await screen.findByText(/temporarily unavailable/u);
    expect(
      screen.getByLabelText("Replace client secret (optional)"),
    ).toHaveValue("");
    expect(
      JSON.stringify(
        client
          .getMutationCache()
          .getAll()
          .map((mutation) => mutation.state),
      ),
    ).not.toContain(SECRET);
  });

  it("forgets the client secret after create settles", async () => {
    const SECRET = "typed-secret-placeholder";
    mocks.create.mockResolvedValue({ ...staffConnection, id: "new-id" });
    const { client } = renderWithFactor(
      <IdentityConnectionEditor
        connection={null}
        onCreated={vi.fn()}
        onReload={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByLabelText("Connection name"), {
      target: { value: "Staff" },
    });
    fireEvent.change(screen.getByLabelText("Entra tenant ID"), {
      target: { value: "11111111-1111-4111-8111-111111111111" },
    });
    fireEvent.change(screen.getByLabelText("Application (client) ID"), {
      target: { value: "22222222-2222-4222-8222-222222222222" },
    });
    fireEvent.change(screen.getByLabelText("Client secret"), {
      target: { value: SECRET },
    });
    fireEvent.change(screen.getByLabelText("Required Entra app role"), {
      target: { value: "TaskDesk.User" },
    });
    fireEvent.change(screen.getByLabelText("Maximum role rank"), {
      target: { value: "10" },
    });
    enterPassword();
    fireEvent.click(
      screen.getByRole("button", { name: "Create disabled connection" }),
    );
    await waitFor(() => expect(mocks.create).toHaveBeenCalled());
    await waitFor(() =>
      expect(screen.getByLabelText("Client secret")).toHaveValue(""),
    );
    expect(
      JSON.stringify(
        client
          .getMutationCache()
          .getAll()
          .map((mutation) => mutation.state),
      ),
    ).not.toContain(SECRET);
  });
});
