import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Route } from "./users";

const mocks = vi.hoisted(() => ({
  search: { user: "user-a" } as Record<string, string | undefined>,
  changed: (() => {}) as () => void,
  directoryPending: false,
  selectedError: false,
  grantAdmin: vi.fn(),
  suspend: vi.fn(),
  createProof: vi.fn(),
  factorStatus: {
    enabled: true,
    required: true,
    availableMethods: ["totp", "backup_code"] as string[],
  },
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: { component: React.ComponentType }) => ({
    options,
    fullPath: "/god-mode/users",
    useSearch: () => mocks.search,
  }),
  useNavigate:
    () =>
    (options: {
      search: (current: typeof mocks.search) => typeof mocks.search;
    }) => {
      mocks.search = options.search(mocks.search);
      mocks.changed();
    },
  Link: ({
    children,
    ...props
  }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => (
    <a {...props}>{children}</a>
  ),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({ data: mocks.factorStatus }),
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));

vi.mock("@/fetchers/god-mode/instance-users", () => ({
  createUserOperationProof: (...args: unknown[]) => mocks.createProof(...args),
  getCurrentFactorStatus: vi.fn(),
}));

vi.mock("@/hooks/queries/god-mode/use-instance-users", () => ({
  useInstanceUsers: () => ({
    isPending: mocks.directoryPending,
    isSuccess: !mocks.directoryPending,
    isError: false,
    isFetching: false,
    data: { data: [userA, userB], page: { hasMore: false } },
    refetch: vi.fn(),
  }),
  useInstanceUser: (id?: string) => ({
    data: id === userB.id ? userB : userA,
    isPending: false,
    isError: mocks.selectedError,
  }),
  useInstanceUserActions: () => ({
    suspend: { isPending: false, mutateAsync: mocks.suspend },
    unsuspend: { isPending: false, mutateAsync: vi.fn() },
    signOut: { isPending: false, mutateAsync: vi.fn() },
    deactivate: { isPending: false, mutateAsync: vi.fn() },
    grantAdmin: { isPending: false, mutateAsync: mocks.grantAdmin },
    resetMfa: { isPending: false, mutateAsync: vi.fn() },
    impersonate: { isPending: false, mutateAsync: vi.fn() },
  }),
}));

const userA = {
  id: "user-a",
  name: "Account A",
  email: "a@example.test",
  emailVerified: true,
  createdAt: "2026-01-01T00:00:00.000Z",
  locale: "en",
  isInstanceAdmin: false,
  isSuspended: false,
  suspensionExpiresAt: null,
  twoFactorEnabled: false,
  person: {
    id: "person-a",
    side: "staff",
    organisationId: null,
    organisationName: null,
    active: true,
    isPlaceholder: false,
  },
};
const userB = {
  ...userA,
  id: "user-b",
  name: "Account B",
  email: "b@example.test",
};

function Harness() {
  const [, rerender] = useState(0);
  mocks.changed = () => rerender((value) => value + 1);
  const RouteComponent = Route.options.component;
  if (!RouteComponent) throw new Error("Users route component is missing");
  return <RouteComponent />;
}

async function flushActionContextEffect() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe("God Mode Users table", () => {
  afterEach(() => cleanup());

  it("shows a selected-user error during the retained directory placeholder", () => {
    mocks.search = { user: userA.id };
    mocks.directoryPending = true;
    mocks.selectedError = false;
    vi.useFakeTimers();
    try {
      render(<Harness />);
      act(() => vi.advanceTimersByTime(200));
      mocks.directoryPending = false;
      act(() => mocks.changed());
      act(() => vi.advanceTimersByTime(20));
      mocks.selectedError = true;
      act(() => mocks.changed());
      expect(screen.getByText("instanceUsers:copy.2dc7a078a492")).toBeVisible();
      expect(screen.queryByRole("status")).toBeNull();
    } finally {
      cleanup();
      mocks.directoryPending = false;
      mocks.selectedError = false;
      vi.useRealTimers();
    }
  });

  it("shows a status badge for an ordinary active account and titles truncated cells", () => {
    mocks.search = {};
    render(<Harness />);
    expect(
      screen.getAllByText("instanceUsers:dynamic.personActive").length,
    ).toBeGreaterThan(0);
    expect(screen.getAllByTitle("a@example.test").length).toBeGreaterThan(0);
  });
});

describe("God Mode Users action context", () => {
  afterEach(() => cleanup());

  beforeEach(() => {
    mocks.search = { user: userA.id };
    mocks.grantAdmin.mockReset();
    mocks.suspend.mockReset();
    mocks.createProof.mockReset();
  });

  it("keeps an omitted expiry indefinite when the library picker is cancelled", async () => {
    render(<Harness />);
    fireEvent.click(
      screen.getByRole("button", { name: "instanceUsers:copy.6361cbb3f6ca" }),
    );
    await waitFor(() => expect(mocks.search.action).toBe("suspend"));
    const expiry = screen.getByRole("button", {
      name: "instanceUsers:copy.728bac665663: workItems:customFieldValue.notSet",
    });
    expiry.focus();
    fireEvent.click(expiry);
    expect(document.querySelector('input[type="datetime-local"]')).toBeNull();
    expect(
      screen.getByRole("dialog", { name: "instanceUsers:copy.728bac665663" }),
    ).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("grid"), { key: "Escape" });
    await waitFor(() => expect(expiry).toHaveFocus());
    fireEvent.click(
      screen.getByRole("button", {
        name: "instanceUsers:dynamic.actions.suspend",
      }),
    );
    await waitFor(() =>
      expect(mocks.suspend).toHaveBeenCalledExactlyOnceWith({
        id: userA.id,
        request: {},
      }),
    );
  });

  it("submits a complete local date/time as the same UTC expiry used by the API", async () => {
    vi.stubEnv("TZ", "Asia/Yangon");
    vi.setSystemTime(new Date("2026-10-30T00:00:00.000Z"));
    try {
      render(<Harness />);
      fireEvent.click(
        screen.getByRole("button", { name: "instanceUsers:copy.6361cbb3f6ca" }),
      );
      await waitFor(() => expect(mocks.search.action).toBe("suspend"));
      fireEvent.click(
        screen.getByRole("button", {
          name: "instanceUsers:copy.728bac665663: workItems:customFieldValue.notSet",
        }),
      );
      fireEvent.click(screen.getByRole("button", { name: /October 31.*2026/ }));
      for (const [part, value] of [
        ["hour", "18"],
        ["minute", "42"],
      ]) {
        fireEvent.click(
          screen.getByRole("combobox", {
            name: `workItems:customFieldValue.${part}`,
          }),
        );
        const option = screen.getByRole("option", { name: value });
        fireEvent.pointerDown(option, { pointerType: "mouse", button: 0 });
        fireEvent.click(option);
      }
      expect(mocks.suspend).not.toHaveBeenCalled();
      fireEvent.click(
        screen.getByRole("button", { name: "common:actions.save" }),
      );
      fireEvent.click(
        screen.getByRole("button", {
          name: "instanceUsers:dynamic.actions.suspend",
        }),
      );
      await waitFor(() =>
        expect(mocks.suspend).toHaveBeenCalledExactlyOnceWith({
          id: userA.id,
          request: { expiresAt: "2026-10-31T12:12:00.000Z" },
        }),
      );
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });

  it("clears action fields and refuses a proof completed after the URL target changes", async () => {
    let finishProof: ((value: string) => void) | undefined;
    mocks.createProof.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          finishProof = resolve;
        }),
    );
    render(<Harness />);

    fireEvent.click(
      screen.getByRole("button", { name: "instanceUsers:copy.d6ac6adb7aa6" }),
    );
    await waitFor(() => expect(mocks.search.action).toBe("grant-admin"));
    await flushActionContextEffect();
    fireEvent.change(
      screen.getByLabelText("instanceUsers:dynamic.authenticatorCode"),
      {
        target: { value: "sensitive-password" },
      },
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: "instanceUsers:dynamic.actions.grantAdmin",
      }),
    );
    await waitFor(() => expect(mocks.createProof).toHaveBeenCalledOnce());

    act(() => {
      mocks.search = { user: userB.id };
      mocks.changed();
    });
    await waitFor(() =>
      expect(
        screen.queryByText("instanceUsers:dynamic.actions.grantAdmin"),
      ).toBeNull(),
    );
    expect(mocks.search.action).toBeUndefined();
    expect(screen.queryByDisplayValue("sensitive-password")).toBeNull();

    fireEvent.click(
      screen.getByRole("button", {
        name: "instanceUsers:copy.d6ac6adb7aa6",
      }),
    );
    await waitFor(() => expect(mocks.search.action).toBe("grant-admin"));
    expect(
      screen.getByLabelText("instanceUsers:dynamic.authenticatorCode"),
    ).toHaveValue("");

    await act(async () => finishProof?.("proof-for-a"));
    expect(mocks.grantAdmin).not.toHaveBeenCalled();
  });

  it("invalidates a pending proof when Back restores the same URL action context", async () => {
    let finishProof: ((value: string) => void) | undefined;
    mocks.createProof.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          finishProof = resolve;
        }),
    );
    render(<Harness />);

    fireEvent.click(
      screen.getByRole("button", { name: "instanceUsers:copy.d6ac6adb7aa6" }),
    );
    await waitFor(() => expect(mocks.search.action).toBe("grant-admin"));
    await flushActionContextEffect();
    fireEvent.input(
      screen.getByLabelText("instanceUsers:dynamic.authenticatorCode"),
      { target: { value: "first-secret" } },
    );
    await waitFor(() =>
      expect(
        screen.getByLabelText("instanceUsers:dynamic.authenticatorCode"),
      ).toHaveValue("first-secret"),
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: "instanceUsers:dynamic.actions.grantAdmin",
      }),
    );
    await waitFor(() => expect(mocks.createProof).toHaveBeenCalledOnce());

    act(() => {
      mocks.search = { user: userB.id };
      mocks.changed();
    });
    await waitFor(() =>
      expect(
        screen.queryByText("instanceUsers:dynamic.actions.grantAdmin"),
      ).toBeNull(),
    );
    act(() => {
      mocks.search = { user: userA.id, action: "grant-admin" };
      mocks.changed();
    });
    await waitFor(() => expect(screen.getByRole("dialog")).toBeTruthy());
    await flushActionContextEffect();

    await act(async () => finishProof?.("proof-from-first-context"));
    expect(mocks.grantAdmin).not.toHaveBeenCalled();
  });

  it("ignores a rejected proof after cancel and reopening the same action", async () => {
    let rejectProof: ((error: Error) => void) | undefined;
    mocks.createProof.mockImplementation(
      () =>
        new Promise<string>((_resolve, reject) => {
          rejectProof = reject;
        }),
    );
    render(<Harness />);

    fireEvent.click(
      screen.getByRole("button", { name: "instanceUsers:copy.d6ac6adb7aa6" }),
    );
    await waitFor(() => expect(mocks.search.action).toBe("grant-admin"));
    await flushActionContextEffect();
    fireEvent.input(
      screen.getByLabelText("instanceUsers:dynamic.authenticatorCode"),
      { target: { value: "first-secret" } },
    );
    await waitFor(() =>
      expect(
        screen.getByLabelText("instanceUsers:dynamic.authenticatorCode"),
      ).toHaveValue("first-secret"),
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: "instanceUsers:dynamic.actions.grantAdmin",
      }),
    );
    await waitFor(() => expect(mocks.createProof).toHaveBeenCalledOnce());

    fireEvent.click(
      screen.getByRole("button", { name: "instanceUsers:copy.77dfd2135f4d" }),
    );
    await waitFor(() => expect(mocks.search.action).toBeUndefined());
    fireEvent.click(
      screen.getByRole("button", { name: "instanceUsers:copy.d6ac6adb7aa6" }),
    );
    await waitFor(() => expect(mocks.search.action).toBe("grant-admin"));
    await flushActionContextEffect();
    expect(
      screen.getByLabelText("instanceUsers:dynamic.authenticatorCode"),
    ).toHaveValue("");

    await act(async () => rejectProof?.(new Error("old proof failed")));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(mocks.grantAdmin).not.toHaveBeenCalled();
  });

  it("filters by side and status from Kaneo picker popovers and resets the cursor", async () => {
    mocks.search = { cursor: "page-2" };
    render(<Harness />);
    fireEvent.click(
      screen.getByRole("button", {
        name: /^instanceUsers:copy\.4dc97a606e2f(:|$)/,
      }),
    );
    fireEvent.click(
      await screen.findByRole("button", {
        name: "instanceUsers:copy.a4730a22cf49",
      }),
    );
    await waitFor(() => expect(mocks.search.side).toBe("staff"));
    expect(mocks.search.cursor).toBeUndefined();

    fireEvent.click(
      screen.getByRole("button", {
        name: /^instanceUsers:copy\.dd5947e50ac8(:|$)/,
      }),
    );
    fireEvent.click(
      await screen.findByRole("button", {
        name: "instanceUsers:copy.c51407d28beb",
      }),
    );
    await waitFor(() => expect(mocks.search.active).toBe("false"));
    expect(screen.queryByRole("combobox")).toBeNull();
  });

  it("shows the filter and step-up labels, never the raw option values", async () => {
    render(<Harness />);
    const sideTrigger = screen.getByLabelText(
      /^instanceUsers:copy\.4dc97a606e2f(:|$)/,
    );
    const activeTrigger = screen.getByLabelText(
      /^instanceUsers:copy\.dd5947e50ac8(:|$)/,
    );
    expect(sideTrigger.textContent).toContain(
      "instanceUsers:copy.ec137488beec",
    );
    expect(activeTrigger.textContent).toContain(
      "instanceUsers:copy.6405179d241b",
    );
    expect(sideTrigger.textContent).not.toMatch(/\ball\b/u);
    expect(activeTrigger.textContent).not.toMatch(/\ball\b/u);

    fireEvent.click(
      screen.getByRole("button", { name: "instanceUsers:copy.d6ac6adb7aa6" }),
    );
    await waitFor(() => expect(mocks.search.action).toBe("grant-admin"));
    await flushActionContextEffect();
    const method = document.getElementById("step-up-method");
    expect(method?.textContent).toContain("instanceUsers:copy.2908b4e9c428");
    expect(method?.textContent).not.toMatch(/\btotp\b/u);
  });

  it("keeps directory row links shrinkable so long emails wrap inside a 375px viewport", () => {
    // jsdom has no layout engine; this pins the class contract the real-browser
    // 375px probe measured (an inline link wrapping unbreakable block text made
    // the first column wider than the viewport).
    const { container } = render(<Harness />);
    // G13: the page root is a flex item of the app shell; without w-full it is as wide as
    // its content, so loading (narrow) and loaded (wide table + detail grid) lay
    // out differently and the filter row reflows (measured CLS 0.28 at 1280px).
    // The shell's inset is the page's <main>; the page renders a div root inside it.
    expect(
      (container.firstElementChild as HTMLElement | null)?.className,
    ).toMatch(/\bw-full\b/u);
    // The mocked Link renders an <a> without href; its name comes from its content.
    const link = container.querySelector("tbody a");
    if (!link) throw new Error("directory row link missing");
    expect(link.className).toMatch(/\bblock\b/u);
    expect(link.className).toMatch(/\bmin-w-0\b/u);
    expect(link.className).toMatch(/\bmax-w-full\b/u);
    // The cell must not be whitespace-nowrap (the table default), or break-all is inert.
    expect(link.closest("td")?.className).toMatch(/\bwhitespace-normal\b/u);
    // Type/Organisation columns drop below sm (no horizontal table scroll at
    // 320-375px, docs/02-design/accessibility.md "Zoom and reflow"); their content
    // stays available in the first cell.
    const hiddenCells = Array.from(document.querySelectorAll("td")).filter(
      (td) => td.className.includes("max-sm:hidden"),
    );
    expect(hiddenCells.length).toBe(4); // 2 users x (Type, Organisation)
    const email = screen.getAllByText(userA.email)[0];
    expect(email?.className).toMatch(/\bbreak-all\b/u);
  });

  it("invalidates a pending proof when the Users route unmounts", async () => {
    let finishProof: ((value: string) => void) | undefined;
    mocks.createProof.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          finishProof = resolve;
        }),
    );
    const { unmount } = render(<Harness />);

    fireEvent.click(
      screen.getByRole("button", { name: "instanceUsers:copy.d6ac6adb7aa6" }),
    );
    await waitFor(() => expect(mocks.search.action).toBe("grant-admin"));
    await flushActionContextEffect();
    fireEvent.input(
      screen.getByLabelText("instanceUsers:dynamic.authenticatorCode"),
      { target: { value: "first-secret" } },
    );
    await waitFor(() =>
      expect(
        screen.getByLabelText("instanceUsers:dynamic.authenticatorCode"),
      ).toHaveValue("first-secret"),
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: "instanceUsers:dynamic.actions.grantAdmin",
      }),
    );
    await waitFor(() => expect(mocks.createProof).toHaveBeenCalledOnce());

    unmount();
    await act(async () => finishProof?.("proof-after-unmount"));
    expect(mocks.grantAdmin).not.toHaveBeenCalled();
  });
});
