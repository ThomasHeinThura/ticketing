import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { expect, type Page, test } from "@playwright/test";
import { redactSecretErrorContext } from "./helpers/redact-secret-error-context";

test.afterEach(({ browserName: _browserName }, testInfo) => {
  redactSecretErrorContext(testInfo);
});

const uiRequire = createRequire(
  new URL("../../../packages/ui/package.json", import.meta.url),
);
const axeCoreSource = readFileSync(
  uiRequire.resolve("axe-core/axe.min.js"),
  "utf8",
);

const workspaceId = "workspace-calendar-e2e";
const calendarId = "calendar-e2e-1";
const loadingCalendarId = "calendar-e2e-loading";

async function chooseWindowTime(page: Page, label: string, value: string) {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const trigger = page.getByRole("button", {
    name: new RegExp(`^${escaped}(?::|$)`),
  });
  await trigger.click();
  const picker = page.getByRole("dialog", { name: label, exact: true });
  const [hour, minute] = value.split(":");
  for (const [name, next] of [
    ["Hour", hour],
    ["Minute", minute],
  ]) {
    const select = picker.getByRole("combobox", { name });
    await select.click();
    await expect(select).toHaveAttribute("aria-expanded", "true");
    const listbox = page.getByRole("listbox", { name, exact: true });
    const option = listbox.getByRole("option", { name: next, exact: true });
    await option.scrollIntoViewIfNeeded();
    await option.click();
  }
  await picker.getByRole("button", { name: "Save", exact: true }).click();
  await expect(trigger).toHaveText(value);
}

async function chooseHolidayDate(page: Page, index: number, date: string) {
  await page.locator(`#holiday-${index}-date`).click();
  const picker = page.getByRole("dialog", { name: "Date", exact: true });
  await picker
    .getByRole("textbox", { name: "Date (YYYY-MM-DD)", exact: true })
    .fill(date);
  await picker.getByRole("button", { name: "Save", exact: true }).click();
  await expect(picker).toBeHidden();
}

type CalendarFixture = {
  id: string;
  workspaceId: string;
  key: string;
  name: string;
  timezone: string;
  windows: Record<
    "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun",
    Array<{ from: number; to: number }>
  >;
  holidays: Array<{ date: string; name?: string }>;
  version: number;
  createdAt: string;
  updatedAt: string;
};

const calendar: CalendarFixture = {
  id: calendarId,
  workspaceId,
  key: "support-coverage",
  name: "Support coverage",
  timezone: "Europe/London",
  windows: {
    mon: [{ from: 540, to: 1020 }],
    tue: [{ from: 540, to: 1020 }],
    wed: [{ from: 540, to: 1020 }],
    thu: [{ from: 540, to: 1020 }],
    fri: [{ from: 540, to: 1020 }],
    sat: [],
    sun: [],
  },
  holidays: [{ date: "2026-12-25", name: "Winter closure" }],
  version: 1,
  createdAt: "2026-09-29T00:00:00.000Z",
  updatedAt: "2026-09-29T00:00:00.000Z",
};

async function expectNoSeriousAxeViolations(page: Page) {
  if (
    !(await page.evaluate(() =>
      Boolean((window as Window & { axe?: unknown }).axe),
    ))
  ) {
    await page.addScriptTag({ content: axeCoreSource });
  }
  const seriousOrCriticalViolations = await page.evaluate(async () => {
    type BrowserAxe = {
      run: (context: Document) => Promise<{
        violations: Array<{
          id: string;
          impact: string | null;
          help: string;
          nodes: Array<{ target: string[] }>;
        }>;
      }>;
    };
    const axe = (window as typeof window & { axe: BrowserAxe }).axe;
    const { violations } = await axe.run(document);
    return violations
      .filter(
        (violation) =>
          violation.impact === "serious" || violation.impact === "critical",
      )
      .map(({ id, impact, nodes }) => ({
        id,
        impact,
        targets: nodes.map(({ target }) => target.join(" ")),
      }));
  });
  expect(seriousOrCriticalViolations).toEqual([]);
}

type CalendarPageFixture = {
  get savedCalendar(): CalendarFixture;
  set savedCalendar(value: CalendarFixture);
  get listIsEmpty(): boolean;
  set listIsEmpty(value: boolean);
  get listRequestFailure(): boolean;
  set listRequestFailure(value: boolean);
  get rejectedCursorRequestCount(): number;
  get paginationEnabled(): boolean;
  set paginationEnabled(value: boolean);
  get editorRequestFailure(): boolean;
  set editorRequestFailure(value: boolean);
  get previewRequestFailure(): boolean;
  set previewRequestFailure(value: boolean);
  get holdListResponse(): boolean;
  set holdListResponse(value: boolean);
  get holdEditorResponse(): boolean;
  set holdEditorResponse(value: boolean);
  listResponseHeldPromise: Promise<void>;
  editorResponseHeldPromise: Promise<void>;
  releaseListResponse(): void;
  releaseEditorResponse(): void;
  get patchPayload(): CalendarFixture | undefined;
  get createPayload(): CalendarCreatePayload | undefined;
  get canManageServiceCalendars(): boolean;
  set canManageServiceCalendars(value: boolean);
  get usageCounts(): UsageCounts;
  set usageCounts(value: UsageCounts);
  get deleteRequestCount(): number;
};

type CalendarCreatePayload = Omit<
  CalendarFixture,
  "id" | "version" | "createdAt" | "updatedAt"
>;

type UsageCounts = {
  projects: number;
  slaPolicyVersions: number;
  currentSlaPolicies: number;
  workItems: number;
};

async function setupCalendarPage(page: Page): Promise<CalendarPageFixture> {
  let savedCalendar = { ...calendar };
  let listIsEmpty = false;
  let listRequestFailure = false;
  let rejectedCursorRequestCount = 0;
  let paginationEnabled = false;
  let editorRequestFailure = false;
  let previewRequestFailure = false;
  let holdListResponse = false;
  let holdEditorResponse = false;
  let releaseListResponse: (() => void) | undefined;
  let releaseEditorResponse: (() => void) | undefined;
  let listResponseHeld: (() => void) | undefined;
  let editorResponseHeld: (() => void) | undefined;
  const listResponseHeldPromise = new Promise<void>((resolve) => {
    listResponseHeld = resolve;
  });
  const editorResponseHeldPromise = new Promise<void>((resolve) => {
    editorResponseHeld = resolve;
  });
  let patchPayload: CalendarFixture | undefined;
  let createPayload: CalendarCreatePayload | undefined;
  let canManageServiceCalendars = true;
  let usageCounts: UsageCounts = {
    projects: 0,
    slaPolicyVersions: 0,
    currentSlaPolicies: 0,
    workItems: 0,
  };
  let deleteRequestCount = 0;

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await page.addInitScript(() => {
    const shifts: Array<{ value: number; startTime: number }> = [];
    Object.assign(window, { __calendarLayoutShifts: shifts });
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as Array<{
        hadRecentInput: boolean;
        value: number;
        startTime: number;
      }>) {
        if (!entry.hadRecentInput) {
          shifts.push({ value: entry.value, startTime: entry.startTime });
        }
      }
    }).observe({ type: "layout-shift", buffered: true });
  });

  await page.route("**/api/auth/get-session**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        session: {
          id: "session-e2e",
          userId: "user-e2e",
          token: "session-token-e2e",
          expiresAt: "2027-01-01T00:00:00.000Z",
          createdAt: "2026-09-29T00:00:00.000Z",
          updatedAt: "2026-09-29T00:00:00.000Z",
          activeOrganizationId: workspaceId,
        },
        user: {
          id: "user-e2e",
          name: "Calendar Admin",
          email: "calendar-admin@example.test",
          emailVerified: true,
          image: null,
          createdAt: "2026-09-29T00:00:00.000Z",
          updatedAt: "2026-09-29T00:00:00.000Z",
        },
      }),
    }),
  );
  await page.route("**/api/workspace", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([
        {
          id: workspaceId,
          name: "Support workspace",
          slug: "support",
          logo: null,
          description: null,
          createdAt: "2026-09-29T00:00:00.000Z",
          role: "owner",
        },
      ]),
    }),
  );
  await page.route("**/api/workspace/*/members", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify([
        {
          id: "user-e2e",
          role: canManageServiceCalendars ? "admin" : "viewer",
        },
      ]),
    }),
  );
  await page.route("**/api/capabilities**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        manageProjects: false,
        createProjects: false,
        updateProjects: false,
        deleteProjects: false,
        updateTasks: false,
        createTasks: false,
        deleteTasks: false,
        assignTasks: false,
        createLabels: false,
        updateLabels: false,
        deleteLabels: false,
        manageWorkspace: false,
        deleteWorkspace: false,
        inviteUsers: false,
        manageTeam: false,
        removeMembers: false,
        manageServiceCalendars: canManageServiceCalendars,
      }),
    }),
  );
  // P4R1-M2: the calendar screens sit behind the default-off `feature.sla` flag,
  // read from the workspace's resolved features; an unanswered read fails closed.
  await page.route("**/api/workspaces/*/features/resolved", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        features: [{ key: "feature.sla", enabled: true }],
      }),
    }),
  );
  await page.route("**/api/me/csrf-token", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      headers: {
        "set-cookie":
          "tdk_csrf_dev=e2e-csrf-token; Path=/; SameSite=Strict; HttpOnly",
      },
      body: JSON.stringify({
        token: "e2e-csrf-token",
        expiresAt: "2027-01-01T00:00:00.000Z",
      }),
    }),
  );
  await page.route("**/api/service-calendars**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;

    if (request.method() === "GET" && path === "/api/service-calendars") {
      if (holdListResponse) {
        listResponseHeld?.();
        await new Promise<void>((resolve) => {
          releaseListResponse = resolve;
        });
      }
      const requestedCursor = url.searchParams.get("cursor");
      if (requestedCursor === "unsupported-cursor") {
        rejectedCursorRequestCount += 1;
        await route.fulfill({
          status: 400,
          contentType: "application/json",
          body: JSON.stringify({ error: "Invalid calendar cursor" }),
        });
        return;
      }
      if (listRequestFailure) {
        await route.fulfill({
          status: 503,
          body: "Calendar service unavailable",
        });
        return;
      }
      const firstPage =
        !requestedCursor || requestedCursor === "previous-page-cursor";
      const secondPage =
        requestedCursor === "next-page-cursor" ||
        requestedCursor === "previous-to-second";
      const thirdPage = requestedCursor === "third-page-cursor";
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          data: listIsEmpty
            ? []
            : paginationEnabled && secondPage
              ? [
                  {
                    ...savedCalendar,
                    id: "calendar-e2e-2",
                    name: "Second page calendar",
                  },
                ]
              : paginationEnabled && thirdPage
                ? [
                    {
                      ...savedCalendar,
                      id: "calendar-e2e-3",
                      name: "Third page calendar",
                    },
                  ]
                : [savedCalendar],
          page: {
            previousCursor:
              listIsEmpty || !paginationEnabled || firstPage
                ? null
                : secondPage
                  ? "previous-page-cursor"
                  : "previous-to-second",
            nextCursor:
              listIsEmpty || !paginationEnabled || thirdPage
                ? null
                : firstPage
                  ? "next-page-cursor"
                  : "third-page-cursor",
            hasMore: paginationEnabled && !listIsEmpty && !thirdPage,
          },
          meta: { total: paginationEnabled ? 3 : listIsEmpty ? 0 : 1 },
        }),
      });
      return;
    }

    if (request.method() === "GET" && path.endsWith("/preview")) {
      if (previewRequestFailure) {
        await route.fulfill({ status: 503, body: "Preview unavailable" });
        return;
      }
      const year = Number(url.searchParams.get("year"));
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          calendarId: path.split("/").at(-2),
          year,
          weeklyCoverMinutes: 2400,
          annualCoverMinutes: year === 2027 ? 104400 : 104160,
          hasCover: true,
        }),
      });
      return;
    }

    if (request.method() === "GET" && path.endsWith("/holidays/presets")) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ datasetVersion: "e2e-2026", presets: [] }),
      });
      return;
    }

    if (request.method() === "GET" && path.endsWith("/usage")) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          calendarId: path.split("/").at(-2),
          counts: usageCounts,
        }),
      });
      return;
    }

    if (
      request.method() === "DELETE" &&
      path === `/api/service-calendars/${savedCalendar.id}`
    ) {
      deleteRequestCount += 1;
      await route.fulfill({
        status: 202,
        contentType: "application/json",
        body: JSON.stringify({
          pendingActionId: "pending-calendar-delete-e2e",
          action: "delete",
          summary: {},
          confirmation: "click",
          expiresAt: "2027-01-01T00:00:00.000Z",
          approveUrl:
            "/api/me/pending-actions/pending-calendar-delete-e2e/approve",
        }),
      });
      return;
    }

    if (
      request.method() === "GET" &&
      (path === `/api/service-calendars/${savedCalendar.id}` ||
        path === `/api/service-calendars/${loadingCalendarId}`)
    ) {
      if (holdEditorResponse) {
        editorResponseHeld?.();
        await new Promise<void>((resolve) => {
          releaseEditorResponse = resolve;
        });
      }
      if (editorRequestFailure) {
        await route.fulfill({ status: 503, body: "Calendar unavailable" });
        return;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(savedCalendar),
      });
      return;
    }

    if (
      request.method() === "PATCH" &&
      path === `/api/service-calendars/${savedCalendar.id}`
    ) {
      patchPayload = request.postDataJSON() as CalendarFixture;
      savedCalendar = {
        ...savedCalendar,
        ...patchPayload,
        version: savedCalendar.version + 1,
      };
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ...savedCalendar, affectedWorkItemCount: 0 }),
      });
      return;
    }

    if (request.method() === "POST" && path === "/api/service-calendars") {
      createPayload = request.postDataJSON() as CalendarCreatePayload;
      savedCalendar = {
        id: "calendar-created-e2e",
        ...createPayload,
        version: 1,
        createdAt: "2026-10-03T00:00:00.000Z",
        updatedAt: "2026-10-03T00:00:00.000Z",
      };
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify(savedCalendar),
      });
      return;
    }

    await route.fulfill({ status: 404, body: "Not found in browser fixture" });
  });

  return {
    get savedCalendar() {
      return savedCalendar;
    },
    set savedCalendar(value) {
      savedCalendar = value;
    },
    get listIsEmpty() {
      return listIsEmpty;
    },
    set listIsEmpty(value) {
      listIsEmpty = value;
    },
    get listRequestFailure() {
      return listRequestFailure;
    },
    set listRequestFailure(value) {
      listRequestFailure = value;
    },
    get rejectedCursorRequestCount() {
      return rejectedCursorRequestCount;
    },
    get paginationEnabled() {
      return paginationEnabled;
    },
    set paginationEnabled(value) {
      paginationEnabled = value;
    },
    get editorRequestFailure() {
      return editorRequestFailure;
    },
    set editorRequestFailure(value) {
      editorRequestFailure = value;
    },
    get previewRequestFailure() {
      return previewRequestFailure;
    },
    set previewRequestFailure(value) {
      previewRequestFailure = value;
    },
    get holdListResponse() {
      return holdListResponse;
    },
    set holdListResponse(value) {
      holdListResponse = value;
    },
    get holdEditorResponse() {
      return holdEditorResponse;
    },
    set holdEditorResponse(value) {
      holdEditorResponse = value;
    },
    listResponseHeldPromise,
    editorResponseHeldPromise,
    releaseListResponse: () => releaseListResponse?.(),
    releaseEditorResponse: () => releaseEditorResponse?.(),
    get patchPayload() {
      return patchPayload;
    },
    get createPayload() {
      return createPayload;
    },
    get canManageServiceCalendars() {
      return canManageServiceCalendars;
    },
    set canManageServiceCalendars(value) {
      canManageServiceCalendars = value;
    },
    get usageCounts() {
      return usageCounts;
    },
    set usageCounts(value) {
      usageCounts = value;
    },
    get deleteRequestCount() {
      return deleteRequestCount;
    },
  };
}

test("calendar list server cursors support Previous, deep links, and browser Back", async ({
  page,
}) => {
  // Fixture cursors exercise UI navigation; PostgreSQL integration covers cursor issuance and seeking.
  const fixture = await setupCalendarPage(page);
  fixture.paginationEnabled = true;
  await page.goto("/dashboard/settings/workspace/calendars");
  await expect(
    page.getByRole("link", { name: "Support coverage" }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Previous" })).toBeDisabled();
  await page.getByRole("button", { name: "Next" }).click();
  await expect(page).toHaveURL(/cursor=next-page-cursor/);
  await expect(page).not.toHaveURL(/history=/);
  await expect(
    page.getByRole("link", { name: "Second page calendar" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Previous" }).click();
  await expect(page).toHaveURL(/cursor=previous-page-cursor/);
  await expect(
    page.getByRole("link", { name: "Support coverage" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Next" }).click();
  await page.goBack();
  await expect(page).toHaveURL(/cursor=previous-page-cursor/);
  await page.goto(
    "/dashboard/settings/workspace/calendars?cursor=third-page-cursor",
  );
  await expect(
    page.getByRole("link", { name: "Third page calendar" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Previous" }).click();
  await expect(page).toHaveURL(/cursor=previous-to-second/);
  await expect(
    page.getByRole("link", { name: "Second page calendar" }),
  ).toBeVisible();
});

test("calendar list resets a rejected cursor after Retry repeats the 400", async ({
  page,
}) => {
  const fixture = await setupCalendarPage(page);
  await page.goto(
    "/dashboard/settings/workspace/calendars?cursor=unsupported-cursor",
  );

  await expect(page.getByText("Calendars could not be loaded")).toBeVisible();
  await expect(page.getByRole("button", { name: "Retry" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Reset" })).toBeVisible();
  const initialRejectedRequestCount = fixture.rejectedCursorRequestCount;
  expect(initialRejectedRequestCount).toBe(1);

  await page.getByRole("button", { name: "Retry" }).click();
  await expect
    .poll(() => fixture.rejectedCursorRequestCount)
    .toBeGreaterThan(initialRejectedRequestCount);
  await expect(page).toHaveURL(/cursor=unsupported-cursor/);

  await page.getByRole("button", { name: "Reset" }).click();
  await expect(page).not.toHaveURL(/cursor=/);
  await expect(
    page.getByRole("link", { name: "Support coverage" }),
  ).toBeVisible();
});

test("calendar list and editor preserve URL state and confirm manual changes", async ({
  page,
}, testInfo) => {
  const fixture = await setupCalendarPage(page);
  await page.goto("/dashboard/settings/workspace/calendars");
  await expect(
    page.getByRole("heading", { name: "Service calendars" }),
  ).toBeVisible();
  await expect(page.getByText("40 h/week")).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath("calendar-list-dark.png"),
  });
  await expectNoSeriousAxeViolations(page);

  await page.getByRole("link", { name: "Support coverage" }).click();
  await expect(page).toHaveURL(
    /\/dashboard\/settings\/workspace\/calendars\/calendar-e2e-1/,
  );
  await expect(
    page.getByRole("heading", { name: "Support coverage" }),
  ).toBeVisible();
  await expect(page.getByText("40 hours of cover per week")).toBeVisible();

  await page.getByLabel("Preview year").fill("2027");
  await page.getByLabel("Preview year").press("Tab");
  await expect(page).toHaveURL(/year=2027/);
  await expect(page.getByText("2027 after holidays")).toBeVisible();

  const draggableWindow = page.getByRole("button", {
    name: /^Move Monday window 1: 09:00–17:00$/,
  });
  const dragBox = await draggableWindow.boundingBox();
  expect(dragBox).not.toBeNull();
  if (!dragBox) throw new Error("Calendar window drag handle has no bounds");
  await page.mouse.move(
    dragBox.x + dragBox.width / 2,
    dragBox.y + dragBox.height / 2,
  );
  await page.mouse.down();
  await page.mouse.move(
    dragBox.x + dragBox.width / 2 + 32,
    dragBox.y + dragBox.height / 2,
    {
      steps: 4,
    },
  );
  await page.mouse.up();
  await expect(page.getByLabel("Monday window 1 start")).not.toHaveText(
    "09:00",
  );

  await page.setViewportSize({ width: 375, height: 812 });
  await page.getByLabel("Name", { exact: true }).fill("London support");
  await page
    .getByLabel("IANA timezone", { exact: true })
    .fill("America/New_York");
  await page
    .getByRole("combobox", { name: "IANA timezone", exact: true })
    .press("Escape");
  await expect(
    page.getByRole("combobox", { name: "IANA timezone", exact: true }),
  ).toHaveValue("America/New_York");
  await chooseWindowTime(page, "Monday window 1 start", "10:00");
  await page.getByRole("button", { name: "Add holiday" }).click();
  await chooseHolidayDate(page, 1, "2026-12-26");
  await page.getByRole("button", { name: "Save changes" }).click();
  const timezoneDialog = page.getByRole("alertdialog", {
    name: "Confirm calendar timezone change",
  });
  await expect(timezoneDialog).toBeVisible();
  await expect(
    timezoneDialog.getByText(/live references to this calendar are shown/i),
  ).toBeVisible();
  await expect(
    timezoneDialog.getByText("Work items", { exact: true }),
  ).toBeVisible();
  expect(fixture.patchPayload).toBeUndefined();
  await expectNoSeriousAxeViolations(page);
  await timezoneDialog
    .getByRole("button", { name: "Confirm and save" })
    .click();

  await expect(page.getByText("Service calendar saved")).toBeVisible();
  expect(fixture.patchPayload?.name).toBe("London support");
  expect(fixture.patchPayload?.timezone).toBe("America/New_York");
  expect(fixture.patchPayload?.windows.mon[0]?.from).toBe(600);
  expect(fixture.patchPayload?.holidays).toHaveLength(2);
  expect(fixture.patchPayload?.holidays[1]?.date).toBe("2026-12-26");
  await page.screenshot({
    path: testInfo.outputPath("calendar-editor-mobile.png"),
  });

  await expectNoSeriousAxeViolations(page);
});

test("calendar creation supports keyboard input and read-only access", async ({
  page,
}, testInfo) => {
  const fixture = await setupCalendarPage(page);
  await page.goto("/dashboard/settings/workspace/calendars");
  await page.getByRole("link", { name: "New calendar" }).click();
  await page.getByLabel("Stable key").fill("new-regional-cover");
  await page.getByLabel("Name", { exact: true }).fill("New regional cover");
  await page
    .getByLabel("IANA timezone", { exact: true })
    .fill("America/New_York");
  await page
    .getByRole("combobox", { name: "IANA timezone", exact: true })
    .press("Escape");
  await expect(
    page.getByRole("combobox", { name: "IANA timezone", exact: true }),
  ).toHaveValue("America/New_York");
  await page.getByRole("button", { name: "Add window on Monday" }).click();
  await chooseWindowTime(page, "Monday window 1 start", "09:00");
  await chooseWindowTime(page, "Monday window 1 end", "17:00");
  await page.getByRole("button", { name: "Create calendar" }).click();
  await expect(page).toHaveURL(/calendar-created-e2e/);
  await expect(
    page.getByRole("heading", { name: "New regional cover" }),
  ).toBeVisible();
  expect(fixture.createPayload?.workspaceId).toBe(workspaceId);
  expect(fixture.createPayload?.key).toBe("new-regional-cover");
  expect(fixture.createPayload?.windows.mon).toEqual([{ from: 540, to: 1020 }]);

  // G10: edit weekly cover through the library picker using keyboard input.
  const keyboardStartTime = page.getByRole("button", {
    name: /^Monday window 1 start:/,
  });
  await keyboardStartTime.focus();
  await page.keyboard.press("Enter");
  const timePicker = page.getByRole("dialog", {
    name: "Monday window 1 start",
    exact: true,
  });
  const hour = timePicker.getByRole("combobox", { name: "Hour" });
  await expect(hour).toBeFocused();
  await page.keyboard.press("Enter");
  const hourOptions = page.getByRole("listbox", { name: "Hour", exact: true });
  await expect(hour).toHaveAttribute("aria-expanded", "true");
  await expect(
    hourOptions.getByRole("option", { name: "09", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Home");
  await expect(
    hourOptions.getByRole("option", { name: "00", exact: true }),
  ).toBeFocused();
  for (let i = 1; i <= 10; i++) {
    await page.keyboard.press("ArrowDown");
    await expect(
      hourOptions.getByRole("option", {
        name: String(i).padStart(2, "0"),
        exact: true,
      }),
    ).toBeFocused();
  }
  await page.keyboard.press("Enter");
  await expect(hour).toHaveText("10");
  await expect(hour).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(
    timePicker.getByRole("combobox", { name: "Minute" }),
  ).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(
    timePicker.getByRole("button", { name: "Cancel", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(
    timePicker.getByRole("button", { name: "Save", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(keyboardStartTime).toHaveText("10:00");
  await expect(keyboardStartTime).toBeFocused();

  const readOnlyWrites: string[] = [];
  page.on("request", (request) => {
    if (
      ["POST", "PUT", "PATCH", "DELETE"].includes(request.method()) &&
      new URL(request.url()).pathname.includes("/service-calendars")
    )
      readOnlyWrites.push(request.method());
  });
  fixture.canManageServiceCalendars = false;
  await page.goto("/dashboard/settings/workspace/calendars");
  await expect(page.getByText("Read-only access")).toBeVisible();
  await expect(page.getByRole("button", { name: "New calendar" })).toHaveCount(
    0,
  );
  await page.getByRole("link", { name: "New regional cover" }).click();
  await expect(page.getByRole("button", { name: "Save changes" })).toHaveCount(
    0,
  );
  // Viewers see the saved values as text rather than editing controls.
  for (const value of [
    "new-regional-cover",
    "New regional cover",
    "America/New_York",
  ]) {
    await expect(
      page
        .getByRole("definition")
        .filter({ hasText: new RegExp(`^${value}$`, "u") }),
    ).toBeVisible();
  }
  const monday = page.getByRole("region", { name: "Monday", exact: true });
  await expect(
    monday.getByText("Starts: 09:00", { exact: true }),
  ).toBeVisible();
  await expect(monday.getByText("Ends: 17:00", { exact: true })).toBeVisible();
  await expect(page.getByLabel("Name", { exact: true })).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: /^Monday window 1 start(?::|$)/ }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("combobox", { name: "IANA timezone", exact: true }),
  ).toHaveCount(0);
  await page.screenshot({
    path: testInfo.outputPath("calendar-read-only.png"),
    fullPage: true,
  });
  await page.goto("/dashboard/settings/workspace/calendars/new");
  await expect(
    page
      .getByTestId("settings-access-denied")
      .getByRole("heading", { level: 1 }),
  ).toBeVisible();
  expect(readOnlyWrites).toEqual([]);
});

test("calendar list and editor expose loading states and meet the G13 shift budget", async ({
  page,
}) => {
  const fixture = await setupCalendarPage(page);
  // G6 loading states and G13 skeleton-to-content layout shift are reachable in-browser.
  fixture.canManageServiceCalendars = true;
  fixture.savedCalendar = { ...calendar };
  fixture.holdListResponse = true;
  const loadingNavigation = page.goto(
    "/dashboard/settings/workspace/calendars",
  );
  await fixture.listResponseHeldPromise;
  await expect(
    page.getByRole("status", { name: "Loading service calendars" }),
  ).toBeVisible();
  await page.evaluate(() => performance.mark("calendar-skeleton-visible"));
  fixture.releaseListResponse();
  await loadingNavigation;
  fixture.holdListResponse = false;
  await expect(
    page.getByRole("link", { name: "Support coverage" }),
  ).toBeVisible();
  await page.evaluate(() => performance.mark("calendar-content-mounted"));
  const layoutShiftTotal = await page.evaluate(() => {
    const start = performance.getEntriesByName("calendar-skeleton-visible")[0]
      ?.startTime;
    const end = performance.getEntriesByName("calendar-content-mounted")[0]
      ?.startTime;
    const shifts = (
      window as typeof window & {
        __calendarLayoutShifts: Array<{ value: number; startTime: number }>;
      }
    ).__calendarLayoutShifts;
    if (start === undefined || end === undefined)
      return Number.POSITIVE_INFINITY;
    return shifts
      .filter((entry) => entry.startTime >= start && entry.startTime <= end)
      .reduce((total, entry) => total + entry.value, 0);
  });
  // G13: the list's skeleton-to-content layout shift must stay below 0.1.
  expect(layoutShiftTotal).toBeLessThan(0.1);

  fixture.holdEditorResponse = true;
  const editorLoadingNavigation = page.goto(
    `/dashboard/settings/workspace/calendars/${loadingCalendarId}`,
  );
  await fixture.editorResponseHeldPromise;
  const editorLoading = page.getByRole("status", {
    name: "Loading service calendar",
  });
  await expect(editorLoading).toBeVisible();
  // The shell must fill the layout; a shrink-wrapped main hides the skeleton.
  expect((await editorLoading.boundingBox())?.width ?? 0).toBeGreaterThan(300);
  fixture.releaseEditorResponse();
  await editorLoadingNavigation;
  fixture.holdEditorResponse = false;
  await expect(page.getByLabel("Name", { exact: true })).toHaveValue(
    "Support coverage",
  );
});

test("calendar list exposes empty state and stale-cursor reset", async ({
  page,
}) => {
  const fixture = await setupCalendarPage(page);
  fixture.listIsEmpty = true;
  await page.goto("/dashboard/settings/workspace/calendars");
  await expect(page.getByText("No service calendars yet")).toBeVisible();
  await page.goto(
    "/dashboard/settings/workspace/calendars?cursor=stale-boundary",
  );
  await expect(page.getByRole("button", { name: "Reset" })).toBeVisible();
  await page.getByRole("button", { name: "Reset" }).click();
  await expect(page).not.toHaveURL(/cursor=/);
});

test("calendar list error state recovers after Retry", async ({ page }) => {
  const fixture = await setupCalendarPage(page);
  fixture.listRequestFailure = true;
  await page.goto("/dashboard/settings/workspace/calendars");
  await expect(page.getByText("Calendars could not be loaded")).toBeVisible();
  await expect(page.getByRole("button", { name: "Retry" })).toBeVisible();
  fixture.listRequestFailure = false;
  await page.getByRole("button", { name: "Retry" }).click();
  await expect(page.getByText("40 h/week")).toBeVisible();
});

test("calendar editor error state links back to the calendar list", async ({
  page,
}) => {
  const fixture = await setupCalendarPage(page);
  fixture.editorRequestFailure = true;
  await page.goto(`/dashboard/settings/workspace/calendars/${calendarId}`);
  await expect(page.getByText("Calendar could not be loaded")).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Back to calendars" }),
  ).toBeVisible();
});

test("calendar preview error state offers Retry", async ({ page }) => {
  const fixture = await setupCalendarPage(page);
  fixture.previewRequestFailure = true;
  // Use a distinct year so the earlier successful preview cannot be reused from
  // TanStack Query's cache before the failure fixture receives a request.
  await page.goto(
    `/dashboard/settings/workspace/calendars/${calendarId}?year=2027`,
  );
  await expect(page.getByLabel("Name", { exact: true })).toHaveValue(
    "Support coverage",
  );
  await expect(
    page.getByText("Coverage preview is unavailable."),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Retry preview" }),
  ).toBeVisible();
});

test("calendar usage blocks deletion while referenced and requests a pending action when unused", async ({
  page,
}) => {
  const fixture = await setupCalendarPage(page);
  fixture.usageCounts = {
    projects: 1,
    slaPolicyVersions: 2,
    currentSlaPolicies: 1,
    workItems: 3,
  };
  await page.goto(`/dashboard/settings/workspace/calendars/${calendarId}`);
  const usage = page.getByText("Where it is used").locator("xpath=../../..");
  await expect(
    usage.getByText("SLA policy versions (all retained)"),
  ).toBeVisible();
  await expect(usage.getByText(/in use and cannot be deleted/i)).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Request deletion" }),
  ).toBeDisabled();
  expect(fixture.deleteRequestCount).toBe(0);

  fixture.usageCounts = {
    projects: 0,
    slaPolicyVersions: 0,
    currentSlaPolicies: 0,
    workItems: 0,
  };
  let pendingActionApprovals = 0;
  await page.route(
    "**/api/me/pending-actions/pending-calendar-delete-e2e**",
    async (route) => {
      if (route.request().url().endsWith("/approve")) {
        pendingActionApprovals += 1;
      }
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          id: "pending-calendar-delete-e2e",
          action: "delete",
          origin: "web",
          targetType: "service_calendar",
          targetIds: [calendarId],
          summary: { name: "Support coverage" },
          confirmation: "click",
          approvalSupported: true,
          state: "pending",
          createdAt: "2026-10-06T00:00:00.000Z",
          expiresAt: "2027-01-01T00:00:00.000Z",
          invalidationReason: null,
          decidedAt: null,
          executedAt: null,
          requestingKeyName: null,
        }),
      });
    },
  );
  await page.reload();
  const request = page.getByRole("button", { name: "Request deletion" });
  await expect(request).toBeEnabled();
  await request.click();
  // The request opens its pending-action approval in place as the one confirm
  // dialog; the editor stays where it was and nothing is deleted yet.
  const approval = page.getByRole("dialog").filter({ hasText: calendarId });
  await expect(approval).toBeVisible();
  await expect(approval.getByText("Pending", { exact: true })).toBeVisible();
  await expect(page).toHaveURL(
    new RegExp(`/dashboard/settings/workspace/calendars/${calendarId}(\\?|$)`),
  );
  expect(fixture.deleteRequestCount).toBe(1);
  expect(pendingActionApprovals).toBe(0);
});

test("calendar usage hides deletion without manage permission", async ({
  page,
}) => {
  const fixture = await setupCalendarPage(page);
  fixture.canManageServiceCalendars = false;
  await page.goto(`/dashboard/settings/workspace/calendars/${calendarId}`);
  await expect(page.getByText("Where it is used")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Request deletion" }),
  ).toHaveCount(0);
});
