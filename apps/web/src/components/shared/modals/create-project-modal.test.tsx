import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import CreateProjectModal from "./create-project-modal";

const mocks = vi.hoisted(() => ({
  organisations: vi.fn(),
  refetch: vi.fn(),
  createProject: vi.fn(),
  createProjectArgs: vi.fn(),
  navigate: vi.fn(),
  canBind: true,
  canManageOrgs: false,
  instanceAdmin: false,
  canManageSettings: true,
  workspaceDefaultCalendarId: "calendar-default" as string | null,
  calendars: {
    data: {
      data: [
        { id: "calendar-default", name: "Office hours" },
        { id: "calendar-247", name: "Around the clock" },
      ],
    },
    isPending: false,
    isError: false,
    refetch: vi.fn(),
  },
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}));

vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn(async () => undefined) }),
  // Only the workspace project settings (default calendar) read goes through here.
  useQuery: ({ enabled }: { enabled: boolean }) =>
    enabled
      ? {
          isSuccess: true,
          data: { defaultServiceCalendarId: mocks.workspaceDefaultCalendarId },
        }
      : { isSuccess: false, data: undefined },
}));

vi.mock("@/hooks/queries/service-calendar/use-service-calendars", () => ({
  useServiceCalendars: () => mocks.calendars,
}));

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => mocks.navigate,
}));

vi.mock("@/hooks/queries/workspace/use-active-workspace", () => ({
  default: () => ({ data: { id: "workspace-1", name: "Ops" } }),
}));

vi.mock("@/hooks/use-workspace-permission", () => ({
  useWorkspacePermission: () => ({
    canBindProjectOrganisation: () => mocks.canBind,
    canManageOrganisations: () => mocks.canManageOrgs,
    canManageWorkspaceSettings: () => mocks.canManageSettings,
  }),
}));

vi.mock("@/hooks/queries/project/use-customer-organisations", () => ({
  default: (...args: unknown[]) => mocks.organisations(...args),
}));

vi.mock("@/hooks/mutations/project/use-create-project", () => ({
  default: (args: unknown) => {
    mocks.createProjectArgs(args);
    return { mutateAsync: mocks.createProject };
  },
}));

vi.mock("@/lib/auth-client", () => ({
  authClient: {
    useSession: () => ({
      data: { user: { role: mocks.instanceAdmin ? "admin" : "user" } },
    }),
  },
}));

vi.mock("@/lib/toast", () => ({
  toast: { error: mocks.toastError, success: mocks.toastSuccess },
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) =>
      key === "common:modals.createProject.keyLabel" ? "Key:" : key,
  }),
  initReactI18next: { type: "3rdParty", init: vi.fn() },
}));

const loaded = (
  data: {
    id: string;
    name: string;
    inheritedServiceCalendarId?: string | null;
  }[],
) => ({
  data,
  isPending: false,
  isError: false,
  refetch: mocks.refetch,
});

function lastCreateArgs() {
  return mocks.createProjectArgs.mock.calls.at(-1)?.[0] as {
    organisationId: string | null;
    workspaceId: string;
    kind?: string;
    supportLevel?: string | null;
    serviceCalendarId?: string | null;
  };
}

function fillAndSubmit() {
  fireEvent.change(
    screen.getByPlaceholderText("common:modals.createProject.projectName"),
    { target: { value: "Acme support" } },
  );
  fireEvent.click(
    screen.getByRole("button", {
      name: "common:modals.createProject.createButton",
    }),
  );
}

beforeEach(() => {
  mocks.canBind = true;
  mocks.canManageOrgs = false;
  mocks.instanceAdmin = false;
  mocks.canManageSettings = true;
  mocks.workspaceDefaultCalendarId = "calendar-default";
  mocks.calendars.data.data = [
    { id: "calendar-default", name: "Office hours" },
    { id: "calendar-247", name: "Around the clock" },
  ];
  mocks.createProject.mockResolvedValue({ id: "project-1" });
  mocks.toastSuccess.mockClear();
});

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
  vi.clearAllMocks();
});

describe("CreateProjectModal customer organisation selector", () => {
  it("hides the selector and never fetches without the strict project:create capability", async () => {
    mocks.canBind = false;
    mocks.organisations.mockReturnValue({
      data: undefined,
      isPending: true,
      isError: false,
      refetch: mocks.refetch,
    });
    render(<CreateProjectModal open onClose={vi.fn()} />);
    expect(mocks.organisations).toHaveBeenCalledWith(
      { workspaceId: "workspace-1" },
      false,
    );
    expect(screen.queryByTestId("project-organisation")).toBeNull();
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();

    fillAndSubmit();
    await waitFor(() => expect(mocks.createProject).toHaveBeenCalledTimes(1));
    expect(lastCreateArgs().organisationId).toBeNull();
  });

  it("never shows the native required bubble: the form skips browser validation but keeps required semantics", () => {
    mocks.organisations.mockReturnValue(loaded([]));
    render(<CreateProjectModal open onClose={vi.fn()} />);
    const name = screen.getByPlaceholderText(
      "common:modals.createProject.projectName",
    );
    expect(name.closest("form")?.noValidate).toBe(true);
    expect((name as HTMLInputElement).required).toBe(true);
  });

  it("shows the selector and fetches with the capability", () => {
    mocks.organisations.mockReturnValue(
      loaded([{ id: "org-1", name: "Acme Ltd" }]),
    );
    render(<CreateProjectModal open onClose={vi.fn()} />);
    expect(mocks.organisations).toHaveBeenCalledWith(
      { workspaceId: "workspace-1" },
      true,
    );
    expect(screen.getByTestId("project-organisation")).toBeTruthy();
  });

  it("only loads organisations while the modal is open, for the active workspace", () => {
    mocks.organisations.mockReturnValue(loaded([]));
    render(<CreateProjectModal open={false} onClose={vi.fn()} />);
    expect(mocks.organisations).toHaveBeenCalledWith(
      { workspaceId: "workspace-1" },
      false,
    );
  });

  it("shows a loading state and no selector while organisations load", () => {
    mocks.organisations.mockReturnValue({
      data: undefined,
      isPending: true,
      isError: false,
      refetch: mocks.refetch,
    });
    render(<CreateProjectModal open onClose={vi.fn()} />);
    expect(screen.getByTestId("project-organisation-loading")).toBeTruthy();
    expect(screen.queryByRole("combobox")).toBeNull();
  });

  it("shows an error with retry, and still lets an internal project be created", async () => {
    mocks.organisations.mockReturnValue({
      data: undefined,
      isPending: false,
      isError: true,
      refetch: mocks.refetch,
    });
    render(<CreateProjectModal open onClose={vi.fn()} />);
    expect(screen.getByRole("alert").textContent).toContain(
      "common:modals.createProject.organisationError",
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: "common:modals.createProject.organisationRetry",
      }),
    );
    expect(mocks.refetch).toHaveBeenCalledTimes(1);

    fillAndSubmit();
    await waitFor(() => expect(mocks.createProject).toHaveBeenCalledTimes(1));
    expect(lastCreateArgs().organisationId).toBeNull();
  });

  it("shows an empty state when no customer organisation is active", () => {
    mocks.organisations.mockReturnValue(loaded([]));
    render(<CreateProjectModal open onClose={vi.fn()} />);
    expect(screen.getByTestId("project-organisation-empty")).toHaveTextContent(
      "common:modals.createProject.organisationLinkHint",
    );
    expect(screen.queryByRole("combobox")).toBeNull();
  });

  it("links to Customer organisations when the user holds organisation:manage", () => {
    mocks.canManageOrgs = true;
    mocks.organisations.mockReturnValue(loaded([]));
    const onClose = vi.fn();
    render(<CreateProjectModal open onClose={onClose} />);
    expect(screen.getByTestId("project-organisation-empty")).toHaveTextContent(
      "common:modals.createProject.organisationCreateHint",
    );
    fireEvent.click(screen.getByTestId("project-organisation-manage"));
    expect(mocks.navigate).toHaveBeenCalledWith({
      to: "/dashboard/settings/workspace/customer-organisations",
    });
  });

  it("shows the normal empty state to an instance administrator", () => {
    mocks.instanceAdmin = true;
    mocks.organisations.mockReturnValue(loaded([]));
    render(<CreateProjectModal open onClose={vi.fn()} />);
    expect(screen.getByTestId("project-organisation-empty")).toHaveTextContent(
      "common:modals.createProject.organisationEmpty",
    );
  });

  it("defaults to an internal project (null organisation)", async () => {
    mocks.organisations.mockReturnValue(
      loaded([{ id: "org-1", name: "Acme Ltd" }]),
    );
    render(<CreateProjectModal open onClose={vi.fn()} />);
    expect(screen.getByRole("combobox").textContent).toContain(
      "common:modals.createProject.organisationNone",
    );
    expect(lastCreateArgs().organisationId).toBeNull();
    fillAndSubmit();
    await waitFor(() => expect(mocks.createProject).toHaveBeenCalledTimes(1));
  });

  it("passes the chosen customer organisation to the create call", async () => {
    mocks.organisations.mockReturnValue(
      loaded([
        { id: "org-1", name: "Acme Ltd" },
        { id: "org-2", name: "Globex" },
      ]),
    );
    render(<CreateProjectModal open onClose={vi.fn()} />);

    fireEvent.click(screen.getByRole("combobox"));
    const option = await screen.findByRole("option", { name: "Globex" });
    fireEvent.pointerDown(option);
    fireEvent.mouseDown(option);
    fireEvent.pointerUp(option);
    fireEvent.mouseUp(option);
    fireEvent.click(option);

    await waitFor(() => expect(lastCreateArgs().organisationId).toBe("org-2"));
    expect(screen.getByRole("combobox").textContent).toContain("Globex");
    fillAndSubmit();
    await waitFor(() => expect(mocks.createProject).toHaveBeenCalledTimes(1));
  });

  async function chooseGlobex() {
    fireEvent.click(screen.getByRole("combobox"));
    const option = await screen.findByRole("option", { name: "Globex" });
    fireEvent.pointerDown(option);
    fireEvent.mouseDown(option);
    fireEvent.pointerUp(option);
    fireEvent.mouseUp(option);
    fireEvent.click(option);
    await waitFor(() => expect(lastCreateArgs().organisationId).toBe("org-2"));
  }

  it("resets the selection to internal when the modal is closed", async () => {
    const organisations = [
      { id: "org-1", name: "Acme Ltd" },
      { id: "org-2", name: "Globex" },
    ];
    mocks.organisations.mockReturnValue(loaded(organisations));
    const onClose = vi.fn();
    render(<CreateProjectModal open onClose={onClose} />);
    await chooseGlobex();

    fireEvent.click(
      screen.getByRole("button", { name: "common:actions.cancel" }),
    );

    expect(onClose).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(lastCreateArgs().organisationId).toBeNull());
    expect(screen.getByRole("combobox").textContent).toContain(
      "common:modals.createProject.organisationNone",
    );
  });

  it("falls back to internal when the chosen organisation disappears", async () => {
    const organisations = [
      { id: "org-1", name: "Acme Ltd" },
      { id: "org-2", name: "Globex" },
    ];
    mocks.organisations.mockReturnValue(loaded(organisations));
    const view = render(<CreateProjectModal open onClose={vi.fn()} />);
    await chooseGlobex();

    // A refetch no longer lists Globex (deactivated meanwhile).
    mocks.organisations.mockReturnValue(loaded([organisations[0]]));
    view.rerender(<CreateProjectModal open onClose={vi.fn()} />);

    await waitFor(() => expect(lastCreateArgs().organisationId).toBeNull());
    expect(screen.getByRole("combobox").textContent).toContain(
      "common:modals.createProject.organisationNone",
    );
  });
});

describe("CreateProjectModal project key validation (PR-13)", () => {
  it("associates the key label with the editable key", () => {
    render(<CreateProjectModal open onClose={vi.fn()} />);
    expect(screen.getByRole("textbox", { name: /^Key:?$/i })).toHaveAttribute(
      "id",
      "project-key",
    );
  });

  function typeName(value: string) {
    fireEvent.change(
      screen.getByPlaceholderText("common:modals.createProject.projectName"),
      { target: { value } },
    );
  }

  it("explains an invalid key and blocks creation until it is 2-15 uppercase letters", async () => {
    render(<CreateProjectModal open onClose={vi.fn()} />);
    typeName("2024");
    expect(screen.getByPlaceholderText("PRO")).toHaveValue("");
    fireEvent.change(screen.getByPlaceholderText("PRO"), {
      target: { value: "2024" },
    });
    expect(screen.getByTestId("project-key-error").textContent).toBe(
      "common:modals.createProject.keyInvalid",
    );
    const create = screen.getByRole("button", {
      name: "common:modals.createProject.createButton",
    }) as HTMLButtonElement;
    expect(create.disabled).toBe(true);
    fireEvent.click(create);
    expect(mocks.createProject).not.toHaveBeenCalled();

    // Typing a key folds to uppercase and clears the message.
    fireEvent.change(screen.getByPlaceholderText("PRO"), {
      target: { value: "web" },
    });
    expect(screen.queryByTestId("project-key-error")).toBeNull();
    expect(create.disabled).toBe(false);
  });

  it("keeps a manually edited key when the name changes and resets on close", () => {
    const view = render(<CreateProjectModal open onClose={vi.fn()} />);
    typeName("Customer Support");
    expect(screen.getByPlaceholderText("PRO")).toHaveValue("CUSTOMERSUPPORT");
    fireEvent.change(screen.getByPlaceholderText("PRO"), {
      target: { value: "WWWWWWWWWWWWWWW" },
    });
    typeName("Different name");
    expect(screen.getByPlaceholderText("PRO")).toHaveValue("WWWWWWWWWWWWWWW");
    fireEvent.click(
      screen.getByRole("button", { name: "common:actions.cancel" }),
    );
    view.rerender(<CreateProjectModal open onClose={vi.fn()} />);
    typeName("Service Desk");
    expect(screen.getByPlaceholderText("PRO")).toHaveValue("SERVICEDESK");
  });

  it("resets a manual key when the parent closes and reopens the dialog", () => {
    const view = render(<CreateProjectModal open onClose={vi.fn()} />);
    typeName("Original name");
    fireEvent.change(screen.getByPlaceholderText("PRO"), {
      target: { value: "MANUAL" },
    });
    view.rerender(<CreateProjectModal open={false} onClose={vi.fn()} />);
    view.rerender(<CreateProjectModal open onClose={vi.fn()} />);
    expect(screen.getByPlaceholderText("PRO")).toHaveValue("");
    typeName("New service");
    expect(screen.getByPlaceholderText("PRO")).toHaveValue("NEWSERVICE");
  });

  it("preserves a deliberately cleared key when the name changes", () => {
    render(<CreateProjectModal open onClose={vi.fn()} />);
    typeName("Service Desk");
    fireEvent.change(screen.getByPlaceholderText("PRO"), {
      target: { value: "" },
    });
    typeName("Different name");
    expect(screen.getByPlaceholderText("PRO")).toHaveValue("");
    expect(
      screen.getByRole("button", {
        name: "common:modals.createProject.createButton",
      }),
    ).toBeDisabled();
  });

  it.each(["AB", "ABCDEFGH", "ABCDEFGHIJ", "ABCDEFGHIJKLMNO"])(
    "accepts a %s key",
    (key) => {
      render(<CreateProjectModal open onClose={vi.fn()} />);
      typeName("Project name");
      fireEvent.change(screen.getByPlaceholderText("PRO"), {
        target: { value: key },
      });
      expect(screen.getByPlaceholderText("PRO")).toHaveValue(key);
      expect(
        screen.getByRole("button", {
          name: "common:modals.createProject.createButton",
        }),
      ).toBeEnabled();
    },
  );

  it("submits the complete 15-letter key and refuses an overlong value", async () => {
    render(<CreateProjectModal open onClose={vi.fn()} />);
    typeName("Project name");
    const key = screen.getByPlaceholderText("PRO");
    expect(key).toHaveAttribute("maxLength", "15");
    fireEvent.change(key, { target: { value: "ABCDEFGHIJKLMNOP" } });
    expect(
      screen.getByRole("button", {
        name: "common:modals.createProject.createButton",
      }),
    ).toBeDisabled();
    fireEvent.change(key, { target: { value: "ABCDEFGHIJKLMNO" } });
    expect(lastCreateArgs()).toMatchObject({ slug: "ABCDEFGHIJKLMNO" });
    fireEvent.click(
      screen.getByRole("button", {
        name: "common:modals.createProject.createButton",
      }),
    );
    await waitFor(() => expect(mocks.createProject).toHaveBeenCalledOnce());
  });

  it("flags a single-letter key as too short", () => {
    render(<CreateProjectModal open onClose={vi.fn()} />);
    typeName("Zed");
    fireEvent.change(screen.getByPlaceholderText("PRO"), {
      target: { value: "Z" },
    });
    expect(screen.getByTestId("project-key-error")).toBeTruthy();
  });
});

describe("CreateProjectModal kind (S5)", () => {
  async function choose(trigger: HTMLElement, name: string) {
    fireEvent.click(trigger);
    // The i18n mock renders every support level with the same key: take the first.
    const [option] = await screen.findAllByRole("option", { name });
    fireEvent.pointerDown(option);
    fireEvent.mouseDown(option);
    fireEvent.pointerUp(option);
    fireEvent.mouseUp(option);
    fireEvent.click(option);
  }

  function createButton() {
    return screen.getByRole("button", {
      name: "common:modals.createProject.createButton",
    }) as HTMLButtonElement;
  }

  function typeProject() {
    fireEvent.change(
      screen.getByPlaceholderText("common:modals.createProject.projectName"),
      { target: { value: "Acme support" } },
    );
  }

  beforeEach(() => {
    mocks.canBind = false;
    mocks.organisations.mockReturnValue(loaded([]));
  });

  it("creates a delivery project by default, with no managed-service fields", async () => {
    render(<CreateProjectModal open onClose={vi.fn()} />);
    const delivery = screen.getByRole("radio", {
      name: /common:modals.createProject.kindDelivery/,
    });
    expect(delivery.getAttribute("aria-checked")).toBe("true");
    expect(screen.queryByTestId("project-managed-service-fields")).toBeNull();

    fillAndSubmit();
    await waitFor(() => expect(mocks.createProject).toHaveBeenCalledTimes(1));
    expect(lastCreateArgs()).toMatchObject({
      kind: "project",
      supportLevel: null,
      serviceCalendarId: null,
    });
    // The success toast is the localized catalog key, never a hardcoded English sentence.
    await waitFor(() =>
      expect(mocks.toastSuccess).toHaveBeenCalledWith(
        "common:modals.createProject.successToast",
      ),
    );
  });

  it("presets managed service and blocks creation until a support level is chosen", async () => {
    render(
      <CreateProjectModal
        open
        onClose={vi.fn()}
        defaultKind="managed_service"
      />,
    );
    expect(
      screen
        .getByRole("radio", {
          name: /common:modals.createProject.kindManaged/,
        })
        .getAttribute("aria-checked"),
    ).toBe("true");
    expect(screen.getByTestId("project-managed-service-fields")).toBeTruthy();
    typeProject();
    expect(createButton().disabled).toBe(true);

    await choose(
      screen.getByLabelText("common:modals.createProject.supportLevelLabel"),
      "common:modals.createProject.supportLevelOption",
    );
    await waitFor(() => expect(createButton().disabled).toBe(false));
    // The default calendar is inherited: no calendar id is sent.
    expect(lastCreateArgs()).toMatchObject({
      kind: "managed_service",
      serviceCalendarId: null,
    });
    fireEvent.click(createButton());
    await waitFor(() => expect(mocks.createProject).toHaveBeenCalledTimes(1));
  });

  it("sends an explicitly chosen service calendar", async () => {
    render(
      <CreateProjectModal
        open
        onClose={vi.fn()}
        defaultKind="managed_service"
      />,
    );
    await choose(
      screen.getByLabelText("common:modals.createProject.calendarLabel"),
      "Around the clock",
    );
    await waitFor(() =>
      expect(lastCreateArgs().serviceCalendarId).toBe("calendar-247"),
    );
  });

  function calendarTrigger() {
    return screen.getByLabelText("common:modals.createProject.calendarLabel");
  }

  async function chooseSupportLevel() {
    await choose(
      screen.getByLabelText("common:modals.createProject.supportLevelLabel"),
      "common:modals.createProject.supportLevelOption",
    );
  }

  async function chooseOrganisation(name: string) {
    fireEvent.click(
      screen.getByLabelText("common:modals.createProject.organisationLabel"),
    );
    const option = await screen.findByRole("option", { name });
    fireEvent.pointerDown(option);
    fireEvent.mouseDown(option);
    fireEvent.pointerUp(option);
    fireEvent.mouseUp(option);
    fireEvent.click(option);
  }

  function renderManaged() {
    return render(
      <CreateProjectModal
        open
        onClose={vi.fn()}
        defaultKind="managed_service"
      />,
    );
  }

  it("asks for a calendar when an internal managed service has no workspace default", async () => {
    mocks.workspaceDefaultCalendarId = null;
    renderManaged();
    typeProject();
    await chooseSupportLevel();
    expect(screen.getByTestId("project-calendar-no-default").textContent).toBe(
      "common:modals.createProject.calendarNoDefault",
    );
    expect(calendarTrigger().textContent).toContain(
      "common:modals.createProject.calendarPlaceholder",
    );
    expect(calendarTrigger().getAttribute("aria-invalid")).toBe("true");
    expect(createButton().disabled).toBe(true);

    // The default is not offered: only real calendars.
    const trigger = calendarTrigger();
    fireEvent.click(trigger);
    const options = await screen.findAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual([
      "Office hours",
      "Around the clock",
    ]);
    const [, aroundTheClock] = options;
    fireEvent.pointerDown(aroundTheClock);
    fireEvent.mouseDown(aroundTheClock);
    fireEvent.pointerUp(aroundTheClock);
    fireEvent.mouseUp(aroundTheClock);
    fireEvent.click(aroundTheClock);
    await waitFor(() => expect(createButton().disabled).toBe(false));
    expect(screen.queryByTestId("project-calendar-no-default")).toBeNull();
    expect(lastCreateArgs().serviceCalendarId).toBe("calendar-247");
    fireEvent.click(createButton());
    await waitFor(() => expect(mocks.createProject).toHaveBeenCalledTimes(1));
  });

  it("asks for a calendar when the chosen organisation's default resolves to none", async () => {
    // Workspace default exists, but the organisation's default row sets only an SLA policy,
    // so the API resolves no calendar (PR-9) and the dialog must ask.
    mocks.canBind = true;
    mocks.organisations.mockReturnValue(
      loaded([
        { id: "org-1", name: "Acme Ltd", inheritedServiceCalendarId: null },
        {
          id: "org-2",
          name: "Globex",
          inheritedServiceCalendarId: "calendar-247",
        },
      ]),
    );
    renderManaged();
    typeProject();
    await chooseSupportLevel();
    // Internal: the workspace default resolves.
    await waitFor(() => expect(createButton().disabled).toBe(false));

    await chooseOrganisation("Acme Ltd");
    await waitFor(() => expect(createButton().disabled).toBe(true));
    expect(screen.getByTestId("project-calendar-no-default")).toBeTruthy();

    await choose(calendarTrigger(), "Office hours");
    await waitFor(() => expect(createButton().disabled).toBe(false));
    expect(lastCreateArgs()).toMatchObject({
      organisationId: "org-1",
      serviceCalendarId: "calendar-default",
    });
  });

  it("names and inherits the organisation's resolved default calendar", async () => {
    mocks.canBind = true;
    mocks.workspaceDefaultCalendarId = null;
    mocks.organisations.mockReturnValue(
      loaded([
        {
          id: "org-2",
          name: "Globex",
          inheritedServiceCalendarId: "calendar-247",
        },
      ]),
    );
    renderManaged();
    typeProject();
    await chooseSupportLevel();
    expect(createButton().disabled).toBe(true);

    await chooseOrganisation("Globex");
    await waitFor(() => expect(createButton().disabled).toBe(false));
    expect(calendarTrigger().textContent).toContain(
      "common:modals.createProject.calendarInheritNamed",
    );
    expect(screen.queryByTestId("project-calendar-no-default")).toBeNull();
    expect(lastCreateArgs().serviceCalendarId).toBeNull();
  });

  it("explains that no calendar can be chosen when there are no calendars or default", async () => {
    mocks.workspaceDefaultCalendarId = null;
    mocks.calendars.data.data = [];
    renderManaged();
    typeProject();
    await chooseSupportLevel();
    expect(screen.getByTestId("project-calendar-no-default").textContent).toBe(
      "common:modals.createProject.calendarNoneAvailable",
    );
    expect(calendarTrigger().hasAttribute("disabled")).toBe(true);
    expect(createButton().disabled).toBe(true);
  });

  it("leaves the decision to the API when the default calendar cannot be read", async () => {
    mocks.canManageSettings = false;
    mocks.workspaceDefaultCalendarId = null;
    renderManaged();
    typeProject();
    await chooseSupportLevel();
    await waitFor(() => expect(createButton().disabled).toBe(false));
    expect(screen.queryByTestId("project-calendar-no-default")).toBeNull();
    expect(lastCreateArgs().serviceCalendarId).toBeNull();
  });

  it("lists and lets a managed service select a calendar independently of SLA", async () => {
    mocks.workspaceDefaultCalendarId = null;
    renderManaged();
    typeProject();
    await chooseSupportLevel();
    fireEvent.click(calendarTrigger());
    const options = await screen.findAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual([
      "Office hours",
      "Around the clock",
    ]);
    const option = options[1];
    if (!option) throw new Error("calendar option missing");
    fireEvent.pointerDown(option);
    fireEvent.mouseDown(option);
    fireEvent.pointerUp(option);
    fireEvent.mouseUp(option);
    fireEvent.click(option);
    await waitFor(() => expect(createButton().disabled).toBe(false));
    expect(lastCreateArgs().serviceCalendarId).toBe("calendar-247");
    fireEvent.click(createButton());
    await waitFor(() => expect(mocks.createProject).toHaveBeenCalledTimes(1));
  });

  it("turns the API's PR-9 refusal into a clear message", async () => {
    mocks.createProject.mockRejectedValueOnce(
      new Error(
        "PR-9: managed services require a support level and service calendar",
      ),
    );
    render(
      <CreateProjectModal
        open
        onClose={vi.fn()}
        defaultKind="managed_service"
      />,
    );
    typeProject();
    await choose(
      screen.getByLabelText("common:modals.createProject.supportLevelLabel"),
      "common:modals.createProject.supportLevelOption",
    );
    await waitFor(() => expect(createButton().disabled).toBe(false));
    fireEvent.click(createButton());
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        "common:modals.createProject.managedServiceIncomplete",
      ),
    );
  });
});
