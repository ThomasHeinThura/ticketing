import { expect, type Page, test } from "@playwright/test";
import { seriousOrCriticalViolations } from "./helpers/axe";
import { installPerformanceApiFixture } from "./helpers/g11-performance-fixture";
import { redactSecretErrorContext } from "./helpers/redact-secret-error-context";

test.afterEach(({ browserName: _browserName }, testInfo) => {
  redactSecretErrorContext(testInfo);
});

/**
 * Personal project sorting, pinning and arrangement (#1476), against the mocked API.
 * The fixture serves two projects ("Performance fixture" WLP ahead of "Performance board"
 * BRD) and keeps the scoped preference write state, so a reload reads back what was saved.
 * Every write is a PATCH on `/api/me/settings/workspaces/ws-g11/project-list`; the legacy
 * shared `/api/project/reorder` endpoint must never be called.
 */

const PREFERENCE_PATH = "/api/me/settings/workspaces/ws-g11/project-list";

type PreferenceWrite = { value: unknown; ifRevision?: unknown };

function capturePreferenceWrites(page: Page) {
  const writes: PreferenceWrite[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "PATCH" &&
      new URL(request.url()).pathname === PREFERENCE_PATH
    ) {
      writes.push(request.postDataJSON() as PreferenceWrite);
    }
  });
  return writes;
}

function captureLegacyReorderCalls(page: Page) {
  const calls: string[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/project/reorder")
      calls.push(request.url());
  });
  return calls;
}

async function openSidebarOptions(page: Page) {
  await page
    .getByRole("button", { name: "Project list options", exact: true })
    .click();
  await expect(
    page.getByRole("dialog", { name: "Project list options" }),
  ).toBeVisible();
}

async function serveOptionsPopoverWithRenderFault(page: Page) {
  await page.route("**/*nav-projects-options-popover*", async (route) => {
    const response = await route.fetch();
    const body = await response.text();
    const defaultExport = /export\{([A-Za-z_$][\w$]*) as default\};?\s*$/u.exec(
      body,
    );
    if (!defaultExport)
      throw new Error("Could not find the options popover default export.");
    const transformed = `${body.slice(
      0,
      defaultExport.index,
    )}const __taskdeskOptionsOriginal = ${defaultExport[1]};
function __taskdeskOptionsRenderProbe(properties) {
  if (globalThis.__failOptionsRenderOnce === true)
    throw new Error("transient options failure");
  return __taskdeskOptionsOriginal(properties);
}
export{__taskdeskOptionsRenderProbe as default};
`;
    const headers = { ...response.headers() };
    delete headers["content-encoding"];
    delete headers["content-length"];
    await route.fulfill({
      status: response.status(),
      headers,
      body: transformed,
    });
  });
}

async function setOptionsRenderFault(page: Page, enabled: boolean) {
  await page.evaluate((value) => {
    (
      window as typeof window & { __failOptionsRenderOnce?: boolean }
    ).__failOptionsRenderOnce = value;
  }, enabled);
}

function sidebarProjectLinks(page: Page) {
  return page
    .locator('[data-sidebar="menu-button"]')
    .filter({ hasText: /Performance (?:fixture|board)/ });
}

function sidebarNav(page: Page) {
  return page.getByRole("navigation", { name: "Sidebar" });
}

function projectsTableRows(page: Page) {
  return page
    .getByTestId("g13-projects-content")
    .locator("[data-project-item]");
}

function projectsTableRow(page: Page, name: string) {
  return page
    .getByTestId("g13-projects-content")
    .locator("[data-project-item]")
    .filter({ hasText: name });
}

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1360, height: 820 });
});

test("pinning from the sidebar row menu writes the personal preference, syncs the page and never calls the legacy reorder", async ({
  page,
}) => {
  await installPerformanceApiFixture(page, { boardProject: true });
  const writes = capturePreferenceWrites(page);
  const legacyCalls = captureLegacyReorderCalls(page);
  await page.goto("/agent");
  const links = sidebarProjectLinks(page);
  await expect(links).toHaveCount(2);
  await expect(links.first()).toHaveText(/Performance fixture/);
  await expect(projectsTableRows(page)).toHaveCount(2);
  await expect(projectsTableRows(page).first()).toHaveText(
    /Performance fixture/,
  );

  const boardRow = sidebarNav(page)
    .locator('[data-sidebar="menu-item"]')
    .filter({ hasText: "Performance board" });
  await boardRow.hover();
  await boardRow
    .getByRole("button", { name: "More Performance board" })
    .click();
  await page.getByRole("menuitem", { name: "Pin to top" }).click();

  await expect.poll(() => writes.length).toBe(1);
  const value = writes[0].value as {
    sort: string;
    pinnedIds: string[];
    order: string[];
  };
  expect(value.pinnedIds).toHaveLength(1);
  // The pinned row jumps above the fixture project and shows the pin marker.
  await expect(links.first()).toHaveText(/Performance board/);
  await expect(boardRow.getByText("Pinned", { exact: true })).toBeAttached();
  // Both surfaces share the same controller, so the table reorders in the same session
  // without a reload or a projects-query write.
  await expect(projectsTableRows(page).first()).toHaveText(/Performance board/);
  expect(legacyCalls).toEqual([]);
});

test("keyboard drag reorders with an announcement, saves once and restores handle focus", async ({
  page,
}) => {
  await installPerformanceApiFixture(page, { boardProject: true });
  const writes = capturePreferenceWrites(page);
  await page.goto("/agent");
  // Wait for the deferred sortable enhancement: drag handles replace the plain rows.
  const boardHandle = sidebarNav(page).getByRole("button", {
    name: "Reorder Performance board",
  });
  await expect(boardHandle).toBeVisible({ timeout: 15000 });

  await boardHandle.focus();
  await page.keyboard.press("Space");
  // dnd-kit measures the collision asynchronously: the drop key must land after the move
  // frame, or the drop is a same-slot no-op (which correctly writes nothing).
  await page.waitForTimeout(150);
  await page.keyboard.press("ArrowUp");
  await page.waitForTimeout(150);
  await page.keyboard.press("Space");

  await expect.poll(() => writes.length, { timeout: 10000 }).toBe(1);
  const value = writes[0].value as { sort: string; order: string[] };
  expect(value.sort).toBe("custom");
  expect(value.order[0]).toBeTruthy();
  // The move is announced in the portaled live region with the final position.
  await expect(
    page.getByText("Performance board moved to position 1 of 2"),
  ).toBeAttached();
  // Focus is back on the same project's drag handle after the drop.
  await expect(boardHandle).toBeFocused();
  const links = sidebarProjectLinks(page);
  await expect(links.first()).toHaveText(/Performance board/);
});

test("escape cancels a keyboard drag without writing", async ({ page }) => {
  await installPerformanceApiFixture(page, { boardProject: true });
  const writes = capturePreferenceWrites(page);
  await page.goto("/agent");
  const boardHandle = sidebarNav(page).getByRole("button", {
    name: "Reorder Performance board",
  });
  await expect(boardHandle).toBeVisible({ timeout: 15000 });
  await boardHandle.focus();
  await page.keyboard.press("Space");
  await page.waitForTimeout(150);
  // Proof the pickup really happened: without it a no-write pass would be vacuous.
  await expect(page.getByText("Picked up Performance board.")).toBeAttached();
  await page.keyboard.press("ArrowUp");
  await page.waitForTimeout(150);
  await page.keyboard.press("Escape");
  await expect(
    page.getByText("Moving Performance board was cancelled."),
  ).toBeAttached({ timeout: 5000 });
  await page.waitForTimeout(600);
  expect(writes).toEqual([]);
  const links = sidebarProjectLinks(page);
  await expect(links.first()).toHaveText(/Performance fixture/);
});

test("a deep-link kind read never writes, and kind=all overrides the saved kind on the projects table", async ({
  page,
}) => {
  await installPerformanceApiFixture(page, {
    boardProject: true,
    initialProjectListPreference: {
      sort: "custom",
      kind: "managed_service",
      pinnedIds: [],
      order: [],
    },
  });
  const writes = capturePreferenceWrites(page);
  // The saved non-"all" kind empties the active table because both fixture rows are
  // delivery projects. Asserting the table keeps this test meaningful if the sidebar
  // contains no matching links for an unrelated reason.
  await page.goto("/agent");
  await expect(page.getByTestId("projects-kind-empty")).toBeVisible({
    timeout: 15000,
  });
  await expect(projectsTableRows(page)).toHaveCount(0);
  await page.waitForTimeout(600);
  expect(writes).toEqual([]);

  // An explicit kind=all is honoured as a filter selection (both table rows visible)
  // rather than collapsing into an absent param or writing the override back.
  await page.goto("/agent?kind=all");
  await expect(projectsTableRows(page)).toHaveCount(2, { timeout: 15000 });
  await expect(projectsTableRows(page).first()).toHaveText(
    /Performance fixture/,
  );
  expect(writes).toEqual([]);

  await page.goto("/agent?kind=managed_service");
  await expect(page.getByTestId("projects-kind-empty")).toBeVisible({
    timeout: 15000,
  });
  expect(writes).toEqual([]);
});

test("the sidebar kind selection writes the preference without rewriting the deep link", async ({
  page,
}) => {
  await installPerformanceApiFixture(page, { boardProject: true });
  const writes = capturePreferenceWrites(page);
  await page.goto("/agent?kind=managed_service");
  await openSidebarOptions(page);
  await page
    .getByRole("dialog", { name: "Project list options" })
    .getByLabel("Filter by kind", { exact: true })
    .click();
  await page
    .getByRole("option", { name: "Delivery Projects", exact: true })
    .click();
  await expect.poll(() => writes.length, { timeout: 10000 }).toBe(1);
  const value = writes[0].value as { kind: string };
  expect(value.kind).toBe("project");
  // Sidebar selections never rewrite a page deep link: the URL kind is untouched.
  expect(new URL(page.url()).searchParams.get("kind")).toBe("managed_service");
});

for (const dismissal of ["escape", "outside"] as const) {
  test(`a pending options chunk stays closed after ${dismissal} dismissal`, async ({
    page,
  }) => {
    await installPerformanceApiFixture(page, { boardProject: true });
    let releaseChunk: () => void = () => undefined;
    const chunkGate = new Promise<void>((resolve) => {
      releaseChunk = resolve;
    });
    let chunkRequested = false;
    await page.route("**/*nav-projects-options-popover*", async (route) => {
      chunkRequested = true;
      await chunkGate;
      await route.continue();
    });

    const trigger = sidebarNav(page).getByRole("button", {
      name: "Project list options",
      exact: true,
    });
    const dialog = page.getByRole("dialog", { name: "Project list options" });
    try {
      await page.goto("/agent");
      await expect(sidebarProjectLinks(page).first()).toBeVisible({
        timeout: 15000,
      });
      await trigger.click();
      await expect(trigger).toHaveAttribute("aria-expanded", "true");
      await expect.poll(() => chunkRequested, { timeout: 10000 }).toBe(true);

      if (dismissal === "escape") {
        await page.keyboard.press("Escape");
      } else {
        await page.mouse.click(1100, 420);
      }
      await expect(trigger).toHaveAttribute("aria-expanded", "false");

      releaseChunk();
      await page.waitForTimeout(400);
      await expect(dialog).toHaveCount(0);
      await expect(trigger).toHaveAttribute("aria-expanded", "false");
    } finally {
      releaseChunk();
    }
  });
}

test("a failed options chunk reloads and the recovered popover filters projects", async ({
  page,
}) => {
  await installPerformanceApiFixture(page, { boardProject: true });
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  let abortChunk = true;
  await page.route("**/*nav-projects-options-popover*", async (route) => {
    if (abortChunk) return route.abort();
    return route.continue();
  });

  await page.goto("/agent");
  await expect(sidebarProjectLinks(page).first()).toBeVisible({
    timeout: 15000,
  });
  const trigger = sidebarNav(page).getByRole("button", {
    name: "Project list options",
    exact: true,
  });
  await trigger.focus();
  await trigger.click();

  const alert = page.getByRole("alert");
  await expect(trigger).toHaveAttribute("aria-expanded", "false", {
    timeout: 15000,
  });
  await expect(alert).toBeVisible({ timeout: 15000 });
  await expect(alert).toContainText("Part of this page didn't load");
  await expect(sidebarProjectLinks(page)).toHaveCount(2);
  expect(pageErrors).toEqual([]);

  abortChunk = false;
  const pageReload = page.waitForNavigation({
    waitUntil: "domcontentloaded",
  });
  await page.getByRole("button", { name: "Try Again", exact: true }).click();
  await pageReload;
  await expect(sidebarProjectLinks(page).first()).toBeVisible({
    timeout: 15000,
  });

  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "Project list options" });
  await expect(dialog).toBeVisible({ timeout: 15000 });
  await dialog.getByLabel("Search", { exact: true }).fill("board");
  await expect(sidebarProjectLinks(page)).toHaveCount(1);
  await expect(sidebarProjectLinks(page).first()).toHaveText(
    /Performance board/,
  );
  expect(pageErrors).toEqual([]);
});

test("a non-chunk options failure retries by keyboard in tab order and by pointer on the trigger", async ({
  page,
}) => {
  await installPerformanceApiFixture(page, { boardProject: true });
  await serveOptionsPopoverWithRenderFault(page);
  await page.goto("/agent");
  await expect(sidebarProjectLinks(page).first()).toBeVisible({
    timeout: 15000,
  });
  const trigger = sidebarNav(page).getByRole("button", {
    name: "Project list options",
    exact: true,
  });
  const dialog = page.getByRole("dialog", { name: "Project list options" });
  const alert = page.getByRole("alert");

  await setOptionsRenderFault(page, true);
  await trigger.focus();
  await page.keyboard.press("Enter");
  await expect(alert).toContainText("An unexpected error occurred.", {
    timeout: 15000,
  });
  await expect(
    alert.getByRole("button", { name: "Retry", exact: true }),
  ).toBeVisible();
  await expect(trigger).toHaveAttribute("aria-expanded", "false");

  await setOptionsRenderFault(page, false);
  await alert.getByRole("button", { name: "Retry", exact: true }).focus();
  await page.keyboard.press("Enter");
  await expect(dialog).toBeVisible({ timeout: 15000 });
  const search = dialog.getByLabel("Search", { exact: true });
  const kind = dialog.getByLabel("Filter by kind", { exact: true });
  const sort = dialog.getByLabel("Sort", { exact: true });
  const pinnedOnly = dialog.getByRole("switch", { name: "Pinned only" });
  const reset = dialog.getByRole("button", {
    name: "Reset to default",
    exact: true,
  });
  await expect(search).toBeFocused();
  await expect(page.locator("body")).not.toBeFocused();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await expect(alert).toHaveCount(0);

  await page.keyboard.press("Tab");
  await expect(kind).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(sort).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(pinnedOnly).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(reset).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(dialog).toHaveCount(0);
  await expect(
    sidebarNav(page).getByRole("button", {
      name: "Performance fixture",
      exact: true,
    }),
  ).toBeFocused();
  await expect(page.locator("body")).not.toBeFocused();
  await expect(
    page.getByRole("link", { name: "Skip to main content" }),
  ).not.toBeFocused();

  await setOptionsRenderFault(page, true);
  await trigger.click();
  await expect(alert).toContainText("An unexpected error occurred.", {
    timeout: 15000,
  });
  await expect(trigger).toHaveAttribute("aria-expanded", "false");

  await setOptionsRenderFault(page, false);
  await alert.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(dialog).toBeVisible({ timeout: 15000 });
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await expect(trigger).toBeFocused();
  await expect(search).not.toBeFocused();
  await expect(page.locator("body")).not.toBeFocused();
});

test("a failed row-menu chunk on the work page keeps the route mounted and recovers after reload", async ({
  page,
}) => {
  await installPerformanceApiFixture(page);
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  let abortChunk = true;
  await page.route("**/*nav-projects-item-menu*", async (route) => {
    if (abortChunk) return route.abort();
    return route.continue();
  });

  await page.goto("/agent/projects/WLP/work");
  const workItemsView = page
    .locator("[data-testid=work-item-list-populated]")
    .first();
  await expect(workItemsView).toBeVisible({ timeout: 15000 });
  const trigger = sidebarNav(page).getByRole("button", {
    name: "More Performance fixture",
    exact: true,
  });
  await trigger.focus();
  await trigger.click();

  const alert = page.getByRole("alert");
  await expect(trigger).toHaveAttribute("aria-expanded", "false", {
    timeout: 15000,
  });
  await expect(workItemsView).toBeVisible();
  await expect(alert).toBeVisible({ timeout: 15000 });
  await expect(alert).toContainText("Part of this page didn't load");
  await expect(
    alert.getByRole("button", { name: "Try Again", exact: true }),
  ).toBeVisible();
  await expect(page).toHaveURL(/\/agent\/projects\/WLP\/work(?:\?|$)/);
  expect(pageErrors).toEqual([]);

  abortChunk = false;
  const pageReload = page.waitForNavigation({
    waitUntil: "domcontentloaded",
  });
  await alert.getByRole("button", { name: "Try Again", exact: true }).click();
  await pageReload;
  await expect(workItemsView).toBeVisible({ timeout: 15000 });
  await expect(
    sidebarNav(page).getByRole("button", {
      name: "Performance fixture",
      exact: true,
    }),
  ).toBeVisible({ timeout: 15000 });

  await trigger.click();
  await expect(
    page.getByRole("menuitem", { name: "Pin to top", exact: true }),
  ).toBeVisible({ timeout: 15000 });
  await expect(
    page.getByRole("menuitem", { name: "Project settings", exact: true }),
  ).toBeVisible();
  expect(pageErrors).toEqual([]);
});

test("tabbing past the last option closes the popover into the sidebar tab order", async ({
  page,
}) => {
  await installPerformanceApiFixture(page, { boardProject: true });
  await page.goto("/agent");
  await expect(sidebarProjectLinks(page).first()).toBeVisible({
    timeout: 15000,
  });
  const trigger = sidebarNav(page).getByRole("button", {
    name: "Project list options",
    exact: true,
  });
  await expect(trigger).toHaveAttribute("aria-haspopup", "dialog");
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await trigger.focus();
  await page.keyboard.press("Enter");
  await expect(trigger).toHaveAttribute("aria-expanded", "true");

  const dialog = page.getByRole("dialog", { name: "Project list options" });
  const search = dialog.getByLabel("Search", { exact: true });
  const kind = dialog.getByLabel("Filter by kind", { exact: true });
  const sort = dialog.getByLabel("Sort", { exact: true });
  const pinnedOnly = dialog.getByRole("switch", { name: "Pinned only" });
  const reset = dialog.getByRole("button", {
    name: "Reset to default",
    exact: true,
  });
  await expect(search).toBeFocused();

  await page.keyboard.press("Tab");
  await expect(kind).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(sort).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(pinnedOnly).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(reset).toBeFocused();
  await page.keyboard.press("Tab");

  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(dialog).toHaveCount(0);
  await expect(
    sidebarNav(page).getByRole("button", {
      name: "Performance fixture",
      exact: true,
    }),
  ).toBeFocused();
  await expect(page.locator("body")).not.toBeFocused();
  await expect(
    page.getByRole("link", { name: "Skip to main content" }),
  ).not.toBeFocused();
});

test("shift-tab out of options returns through the trigger, then closes backward in tab order", async ({
  page,
}) => {
  await installPerformanceApiFixture(page, { boardProject: true });
  await page.goto("/agent");
  await expect(sidebarProjectLinks(page).first()).toBeVisible({
    timeout: 15000,
  });
  const trigger = sidebarNav(page).getByRole("button", {
    name: "Project list options",
    exact: true,
  });
  await trigger.focus();
  await page.keyboard.press("Enter");

  const dialog = page.getByRole("dialog", { name: "Project list options" });
  await expect(dialog.getByLabel("Search", { exact: true })).toBeFocused();

  await page.keyboard.press("Shift+Tab");
  await expect(trigger).toBeFocused();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await expect(dialog).toBeVisible();

  await page.keyboard.press("Shift+Tab");
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(dialog).toHaveCount(0);
  await expect(trigger).not.toBeFocused();
  await expect(
    sidebarNav(page)
      .locator('[data-sidebar="group-label"]')
      .filter({ hasText: "Projects" })
      .first(),
  ).toBeFocused();
});

test("a pending options chunk stays closed after Tab moves to the first project", async ({
  page,
}) => {
  await installPerformanceApiFixture(page, { boardProject: true });
  let releaseChunk: () => void = () => undefined;
  const chunkGate = new Promise<void>((resolve) => {
    releaseChunk = resolve;
  });
  let chunkRequested = false;
  await page.route("**/*nav-projects-options-popover*", async (route) => {
    chunkRequested = true;
    await chunkGate;
    await route.continue();
  });

  const trigger = sidebarNav(page).getByRole("button", {
    name: "Project list options",
    exact: true,
  });
  const dialog = page.getByRole("dialog", { name: "Project list options" });
  try {
    await page.goto("/agent");
    await expect(sidebarProjectLinks(page).first()).toBeVisible({
      timeout: 15000,
    });
    await trigger.focus();
    await page.keyboard.press("Enter");
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    await expect.poll(() => chunkRequested, { timeout: 10000 }).toBe(true);

    await page.keyboard.press("Tab");
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
    await expect(
      sidebarNav(page).getByRole("button", {
        name: "Performance fixture",
        exact: true,
      }),
    ).toBeFocused();

    releaseChunk();
    await page.waitForTimeout(400);
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
  } finally {
    releaseChunk();
  }
});

test("sidebar options opened by keyboard focus search and Escape restores the trigger", async ({
  page,
}) => {
  await installPerformanceApiFixture(page, { boardProject: true });
  await page.goto("/agent");
  await expect(sidebarProjectLinks(page).first()).toBeVisible({
    timeout: 15000,
  });
  const trigger = sidebarNav(page).getByRole("button", {
    name: "Project list options",
    exact: true,
  });
  await trigger.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Project list options" });
  await expect(dialog.getByLabel("Search", { exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
});

test("search is transient: it never reaches the URL or storage and hides non-matches", async ({
  page,
}) => {
  await installPerformanceApiFixture(page, { boardProject: true });
  await page.goto("/agent");
  await openSidebarOptions(page);
  const dialog = page.getByRole("dialog", { name: "Project list options" });
  await dialog.getByLabel("Search", { exact: true }).fill("board");
  await expect(sidebarProjectLinks(page)).toHaveCount(1);
  await expect(sidebarProjectLinks(page).first()).toHaveText(
    /Performance board/,
  );
  expect(new URL(page.url()).search).not.toContain("board");
  const stored = await page.evaluate(() =>
    Object.keys(localStorage).filter((key) =>
      (localStorage.getItem(key) ?? "").includes("board"),
    ),
  );
  expect(stored).toEqual([]);
  // No axe violations in the options surface.
  expect(await seriousOrCriticalViolations(page)).toEqual([]);
});

test("reset clears the server value in one write and restores the default arrangement", async ({
  page,
}) => {
  await installPerformanceApiFixture(page, { boardProject: true });
  const writes = capturePreferenceWrites(page);
  await page.goto("/agent");
  // Pin the board project first so there is something to reset.
  const boardRow = sidebarNav(page)
    .locator('[data-sidebar="menu-item"]')
    .filter({ hasText: "Performance board" });
  await boardRow.hover();
  await boardRow
    .getByRole("button", { name: "More Performance board" })
    .click();
  await page.getByRole("menuitem", { name: "Pin to top" }).click();
  await expect.poll(() => writes.length).toBe(1);
  await expect(sidebarProjectLinks(page).first()).toHaveText(
    /Performance board/,
  );

  await openSidebarOptions(page);
  await page
    .getByRole("dialog", { name: "Project list options" })
    .getByRole("button", { name: "Reset to default" })
    .click();
  await expect.poll(() => writes.length, { timeout: 10000 }).toBe(2);
  expect(writes[1].value).toBeNull();
  await expect(sidebarProjectLinks(page).first()).toHaveText(
    /Performance fixture/,
  );
  await expect(boardRow.getByText("Pinned", { exact: true })).toHaveCount(0);
});

test("sidebar reset clears the page search and URL kind override", async ({
  page,
}) => {
  await installPerformanceApiFixture(page, { boardProject: true });
  const writes = capturePreferenceWrites(page);
  await page.goto("/agent?kind=all");
  const search = page.getByTestId("projects-search");
  await expect(projectsTableRows(page)).toHaveCount(2, { timeout: 15000 });
  await search.fill("board");
  await expect(projectsTableRows(page)).toHaveCount(1);
  await expect(projectsTableRows(page).first()).toHaveText(/Performance board/);
  expect(new URL(page.url()).searchParams.get("kind")).toBe("all");

  await openSidebarOptions(page);
  await page
    .getByRole("dialog", { name: "Project list options" })
    .getByRole("button", { name: "Reset to default" })
    .click();

  await expect.poll(() => writes.length, { timeout: 10000 }).toBe(1);
  expect(writes[0].value).toBeNull();
  await expect(search).toHaveValue("");
  await expect
    .poll(() => new URL(page.url()).searchParams.get("kind"), {
      timeout: 10000,
    })
    .toBeNull();
  await expect(projectsTableRows(page)).toHaveCount(2, { timeout: 15000 });
});

test("an active-list reset does not wipe the recovery deep-link kind when navigating back", async ({
  page,
}) => {
  await installPerformanceApiFixture(page, { recoveryProjects: true });
  const writes = capturePreferenceWrites(page);
  await page.goto("/agent?view=archived&kind=managed_service");
  await expect(page.getByTestId("recovery-kind-filter")).toBeVisible({
    timeout: 15000,
  });

  await page
    .getByRole("button", { name: "Back to Projects", exact: true })
    .click();
  await expect
    .poll(() => new URL(page.url()).searchParams.get("view"))
    .toBeNull();
  await page.getByTestId("projects-sort-trigger").click();
  await page
    .getByRole("button", { name: "Reset to default", exact: true })
    .click();
  await expect
    .poll(() => writes.some((write) => write.value === null), {
      timeout: 10000,
    })
    .toBe(true);

  let returnedToArchived = false;
  for (let attempt = 0; attempt < 5 && !returnedToArchived; attempt += 1) {
    await page.goBack();
    returnedToArchived =
      new URL(page.url()).searchParams.get("view") === "archived";
  }
  expect(returnedToArchived).toBe(true);
  await expect(page.getByTestId("recovery-kind-filter")).toBeVisible({
    timeout: 15000,
  });
  await page.waitForTimeout(300);
  expect(new URL(page.url()).searchParams.get("kind")).toBe("managed_service");
  await expect(page.getByTestId("workspace-projects-archived")).toHaveCount(0);
});

test("the saved arrangement survives a reload through the scoped read", async ({
  page,
}) => {
  await installPerformanceApiFixture(page, { boardProject: true });
  const writes = capturePreferenceWrites(page);
  await page.goto("/agent");
  const boardHandle = sidebarNav(page).getByRole("button", {
    name: "Reorder Performance board",
  });
  await expect(boardHandle).toBeVisible({ timeout: 15000 });
  await boardHandle.focus();
  await page.keyboard.press("Space");
  await page.waitForTimeout(150);
  await page.keyboard.press("ArrowUp");
  await page.waitForTimeout(150);
  await page.keyboard.press("Space");
  await expect.poll(() => writes.length, { timeout: 10000 }).toBe(1);

  await page.reload();
  await expect(sidebarProjectLinks(page).first()).toHaveText(
    /Performance board/,
    { timeout: 15000 },
  );
});

test("projects page toolbar search, kind, sort, pinned-only, clear and reset keep arrangement data until reset", async ({
  page,
}) => {
  await installPerformanceApiFixture(page, { boardProject: true });
  const writes = capturePreferenceWrites(page);
  await page.goto("/agent");
  await expect(projectsTableRows(page)).toHaveCount(2, { timeout: 15000 });
  await expect(projectsTableRows(page).first()).toHaveText(
    /Performance fixture/,
  );

  const search = page.getByTestId("projects-search");
  await search.fill("board");
  await expect(projectsTableRows(page)).toHaveCount(1);
  await expect(projectsTableRows(page).first()).toHaveText(/Performance board/);
  await page.waitForTimeout(400);
  expect(writes).toEqual([]);
  await search.fill("");

  await page
    .getByRole("combobox", { name: "Filter by kind", exact: true })
    .click();
  await page
    .getByRole("option", { name: "Delivery Projects", exact: true })
    .click();
  await expect
    .poll(
      () =>
        writes.some(
          (write) =>
            (write.value as { kind?: string } | null)?.kind === "project",
        ),
      { timeout: 10000 },
    )
    .toBe(true);
  expect(new URL(page.url()).searchParams.get("kind")).toBe("project");

  await page.getByTestId("projects-sort-trigger").click();
  await page.locator("#projects-page-sort").click();
  await page.getByRole("option", { name: "Name (A–Z)", exact: true }).click();
  await expect
    .poll(
      () =>
        writes.some(
          (write) =>
            (write.value as { sort?: string } | null)?.sort === "name_asc",
        ),
      { timeout: 10000 },
    )
    .toBe(true);
  await expect(projectsTableRows(page).first()).toHaveText(/Performance board/);
  await page.keyboard.press("Escape");
  await expect(page.locator("#projects-page-sort")).toHaveCount(0);

  // Pin through the inline row menu: the trigger name is unique to this row.
  const boardRow = projectsTableRow(page, "Performance board");
  await boardRow.hover();
  await boardRow
    .getByRole("button", { name: "More Performance board", exact: true })
    .click();
  await page.getByRole("menuitem", { name: "Pin to top" }).click();
  await expect
    .poll(
      () =>
        writes.some((write) =>
          (
            (write.value as { pinnedIds?: string[] } | null)?.pinnedIds ?? []
          ).includes("project-g11-board"),
        ),
      { timeout: 10000 },
    )
    .toBe(true);

  await page.getByTestId("projects-sort-trigger").click();
  await page.getByRole("switch", { name: "Pinned only" }).click();
  await expect(projectsTableRows(page)).toHaveCount(1);
  await expect(projectsTableRows(page).first()).toHaveText(/Performance board/);
  await page.keyboard.press("Escape");
  await expect(page.locator("#projects-page-sort")).toHaveCount(0);

  // A zero-match search offers the non-destructive Clear action. It removes only the
  // transient constraints and kind; the named sort and pin survive in the next write.
  await search.fill("no matching project");
  await expect(page.getByTestId("projects-kind-empty")).toBeVisible();
  await page.getByRole("button", { name: "Clear", exact: true }).click();
  await expect(projectsTableRows(page)).toHaveCount(2, { timeout: 15000 });
  await expect
    .poll(
      () =>
        writes.some((write) => {
          const value = write.value as {
            kind?: string;
            sort?: string;
            pinnedIds?: string[];
          } | null;
          return (
            value?.kind === "all" &&
            value.sort === "name_asc" &&
            (value.pinnedIds ?? []).includes("project-g11-board")
          );
        }),
      { timeout: 10000 },
    )
    .toBe(true);
  await expect(boardRow.getByText("Pinned", { exact: true })).toBeAttached();
  await expect(search).toBeFocused();

  await page.getByTestId("projects-sort-trigger").click();
  await page
    .getByRole("button", { name: "Reset to default", exact: true })
    .click();
  await expect
    .poll(() => writes.some((write) => write.value === null), {
      timeout: 10000,
    })
    .toBe(true);
  await expect(projectsTableRows(page).first()).toHaveText(
    /Performance fixture/,
  );
  await expect(
    projectsTableRow(page, "Performance board").getByText("Pinned", {
      exact: true,
    }),
  ).toHaveCount(0);
  await expect
    .poll(() => new URL(page.url()).searchParams.get("kind"))
    .toBeNull();
});

test("unpinning the only pinned row in a pinned-only view restores focus to search", async ({
  page,
}) => {
  await installPerformanceApiFixture(page, {
    boardProject: true,
    initialProjectListPreference: {
      sort: "custom",
      kind: "all",
      pinnedIds: ["project-g11-board"],
      order: [],
    },
  });
  const writes = capturePreferenceWrites(page);
  await page.goto("/agent");
  await expect(projectsTableRows(page)).toHaveCount(2, { timeout: 15000 });

  const search = page.getByTestId("projects-search");
  await page.getByTestId("projects-sort-trigger").click();
  await page.getByRole("switch", { name: "Pinned only" }).click();
  await expect(projectsTableRows(page)).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(page.locator("#projects-page-sort")).toHaveCount(0);

  const boardRow = projectsTableRow(page, "Performance board");
  await boardRow.hover();
  await boardRow
    .getByRole("button", { name: "More Performance board", exact: true })
    .click();
  await page.getByRole("menuitem", { name: "Unpin" }).click();
  await expect(page.getByTestId("projects-kind-empty")).toBeVisible();
  await expect(search).toBeFocused();
  await expect
    .poll(
      () =>
        writes.some((write) => {
          const value = write.value as { pinnedIds?: string[] } | null;
          return value !== null && (value?.pinnedIds ?? []).length === 0;
        }),
      { timeout: 10000 },
    )
    .toBe(true);
});

test("the projects page inline row menu moves a row without navigating", async ({
  page,
}) => {
  await installPerformanceApiFixture(page, { boardProject: true });
  const writes = capturePreferenceWrites(page);
  await page.goto("/agent");
  await expect(projectsTableRows(page)).toHaveCount(2, { timeout: 15000 });

  const boardRow = projectsTableRow(page, "Performance board");
  await boardRow.hover();
  await boardRow
    .getByRole("button", { name: "More Performance board", exact: true })
    .click();
  await page.getByRole("menuitem", { name: "Move up" }).click();

  await expect.poll(() => writes.length, { timeout: 10000 }).toBe(1);
  const value = writes[0].value as { sort: string; order: string[] };
  expect(value.sort).toBe("custom");
  expect(value.order[0]).toBe("project-g11-board");
  await expect(projectsTableRows(page).first()).toHaveText(/Performance board/);
  expect(new URL(page.url()).pathname).toBe("/agent");
});

test("projects table keyboard drag reorders with an announcement and restores handle focus", async ({
  page,
}) => {
  await installPerformanceApiFixture(page, { boardProject: true });
  const writes = capturePreferenceWrites(page);
  await page.goto("/agent");
  const table = page.getByTestId("g13-projects-content");
  const boardHandle = table.getByRole("button", {
    name: "Reorder Performance board",
  });
  await expect(boardHandle).toBeVisible({ timeout: 15000 });

  await boardHandle.focus();
  await page.keyboard.press("Space");
  await page.waitForTimeout(150);
  await page.keyboard.press("ArrowUp");
  await page.waitForTimeout(150);
  await page.keyboard.press("Space");

  await expect.poll(() => writes.length, { timeout: 10000 }).toBe(1);
  expect((writes[0].value as { order: string[] }).order[0]).toBe(
    "project-g11-board",
  );
  await expect(
    page.getByText("Performance board moved to position 1 of 2"),
  ).toBeAttached();
  await expect(boardHandle).toBeFocused();
  await expect(projectsTableRows(page).first()).toHaveText(/Performance board/);
  // The same controller pushes the page-originated move back into the sidebar live.
  await expect(sidebarProjectLinks(page).first()).toHaveText(
    /Performance board/,
  );
});

test("projects table column resizing stays isolated from arrangement writes", async ({
  page,
}) => {
  await installPerformanceApiFixture(page, { boardProject: true });
  const writes = capturePreferenceWrites(page);
  await page.goto("/agent");
  await expect(projectsTableRows(page)).toHaveCount(2, { timeout: 15000 });
  const resizeHandle = page.getByTestId("projects-resize-title");
  await expect(resizeHandle).toBeVisible();
  const before = Number(await resizeHandle.getAttribute("aria-valuenow"));
  await resizeHandle.focus();
  await page.keyboard.press("ArrowRight");
  await expect
    .poll(async () => Number(await resizeHandle.getAttribute("aria-valuenow")))
    .toBeGreaterThan(before);

  await page.waitForTimeout(600);
  expect(writes).toEqual([]);
  await expect(projectsTableRows(page).first()).toHaveText(
    /Performance fixture/,
  );
});

test("offline pending state stays visible on both surfaces after a reload", async ({
  page,
}) => {
  await installPerformanceApiFixture(page, { boardProject: true });
  // The catch-all fixture keeps serving GETs; only preference PATCHes fail as offline.
  await page.route(`**${PREFERENCE_PATH}`, async (route) => {
    if (route.request().method() === "PATCH") return route.abort();
    return route.fallback();
  });
  const writes = capturePreferenceWrites(page);
  await page.goto("/agent");

  const boardRow = sidebarNav(page)
    .locator('[data-sidebar="menu-item"]')
    .filter({ hasText: "Performance board" });
  await boardRow.hover();
  await boardRow
    .getByRole("button", { name: "More Performance board" })
    .click();
  await page.getByRole("menuitem", { name: "Pin to top" }).click();
  await expect.poll(() => writes.length, { timeout: 10000 }).toBe(1);
  await expect(page.getByTestId("sidebar-project-list-unsent")).toBeVisible();
  await expect(page.getByTestId("projects-project-list-unsent")).toBeVisible();

  await page.reload();
  await expect(page.getByTestId("sidebar-project-list-unsent")).toBeVisible({
    timeout: 15000,
  });
  await expect(page.getByTestId("projects-project-list-unsent")).toBeVisible();
  await expect(sidebarProjectLinks(page).first()).toHaveText(
    /Performance board/,
  );
});

test("recovery kind controls fit the phone header and keyboard clear restores focus", async ({
  page,
}) => {
  await installPerformanceApiFixture(page, { recoveryProjects: true });
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto("/agent?view=archived&kind=managed_service");
  const back = page.getByRole("button", {
    name: "Back to Projects",
    exact: true,
  });
  await expect(back).toBeVisible({ timeout: 15000 });
  await expect(page.getByTestId("recovery-kind-filter")).toBeVisible();

  const header = page.locator("header").first();
  await expect
    .poll(async () =>
      header.evaluate((element) => element.scrollWidth - element.clientWidth),
    )
    .toBeLessThanOrEqual(0);

  await page
    .getByRole("button", { name: "Show all kinds", exact: true })
    .focus();
  await page.keyboard.press("Enter");
  await expect
    .poll(() => new URL(page.url()).searchParams.get("kind"))
    .toBeNull();
  await expect(back).toBeFocused();
});

test("empty active list keeps an aborted reset pending on both surfaces after reload", async ({
  page,
}) => {
  await installPerformanceApiFixture(page);
  await page.route("**/api/project**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (
      request.method() === "GET" &&
      url.pathname.replace(/\/+$/, "") === "/api/project" &&
      url.searchParams.get("includeArchived") !== "true" &&
      url.searchParams.get("includeDeleted") !== "true"
    ) {
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: "[]",
      });
    }
    return route.fallback();
  });
  await page.route(`**${PREFERENCE_PATH}`, async (route) => {
    if (route.request().method() === "PATCH") return route.abort();
    return route.fallback();
  });
  const writes = capturePreferenceWrites(page);
  await page.goto("/agent");
  await expect(page.getByText("No Projects yet", { exact: true })).toBeVisible({
    timeout: 15000,
  });

  await openSidebarOptions(page);
  await page
    .getByRole("dialog", { name: "Project list options" })
    .getByRole("button", { name: "Reset to default" })
    .click();
  await expect.poll(() => writes.length, { timeout: 10000 }).toBe(1);
  expect(writes[0].value).toBeNull();

  await page.reload();
  await expect(page.getByTestId("sidebar-project-list-unsent")).toBeVisible({
    timeout: 15000,
  });
  await expect(page.getByTestId("projects-project-list-unsent")).toBeVisible();
});

test("archived and deleted recovery views isolate rows from the saved active-list kind", async ({
  page,
}) => {
  await installPerformanceApiFixture(page, {
    boardProject: true,
    recoveryProjects: true,
    initialProjectListPreference: {
      sort: "custom",
      kind: "managed_service",
      pinnedIds: [],
      order: [],
    },
  });
  const writes = capturePreferenceWrites(page);

  await page.goto("/agent?view=archived");
  const archivedTable = page.getByTestId("workspace-projects-archived");
  await expect(archivedTable).toBeVisible({ timeout: 15000 });
  await expect(archivedTable).toContainText("Performance archived");
  await expect(archivedTable).not.toContainText("Performance fixture");
  await expect(archivedTable).not.toContainText("Performance board");

  await page.goto("/agent?view=deleted");
  const deletedTable = page.getByTestId("workspace-projects-recovery");
  await expect(deletedTable).toBeVisible({ timeout: 15000 });
  await expect(deletedTable).toContainText("Performance deleted");
  await expect(deletedTable).not.toContainText("Performance fixture");
  await expect(deletedTable).not.toContainText("Performance board");

  // Ordinary view navigation does not carry an active/deep-link kind into recovery.
  await page.goto("/agent?kind=managed_service");
  await page
    .getByRole("button", { name: "Archived", exact: true })
    .first()
    .click();
  await expect
    .poll(() => new URL(page.url()).searchParams.get("view"))
    .toBe("archived");
  expect(new URL(page.url()).searchParams.get("kind")).toBeNull();
  await page
    .getByRole("button", { name: "Back to Projects", exact: true })
    .click();
  await page
    .getByRole("button", { name: "Recently deleted", exact: true })
    .first()
    .click();
  await expect
    .poll(() => new URL(page.url()).searchParams.get("view"))
    .toBe("deleted");
  expect(new URL(page.url()).searchParams.get("kind")).toBeNull();

  // An explicit archived deep link remains inspectable: the recovery-only selector does
  // not write a preference, and Show all kinds reveals rows hidden by the deep link.
  await page.goto("/agent?view=archived&kind=managed_service");
  const recoveryKind = page.getByTestId("recovery-kind-filter");
  await expect(recoveryKind).toBeVisible({ timeout: 15000 });
  await expect(page.getByTestId("workspace-projects-archived")).toHaveCount(0);
  await recoveryKind.click();
  await page
    .getByRole("option", { name: "Delivery Projects", exact: true })
    .click();
  expect(new URL(page.url()).searchParams.get("kind")).toBe("project");
  await expect(archivedTable).toContainText("Performance archived");
  await page
    .getByRole("button", { name: "Show all kinds", exact: true })
    .click();
  await expect
    .poll(() => new URL(page.url()).searchParams.get("kind"))
    .toBeNull();
  await expect(archivedTable).toContainText("Performance archived");

  // Recently deleted exposes the same clear action on an explicit kind deep link.
  await page.goto("/agent?view=deleted&kind=managed_service");
  await expect(page.getByTestId("recovery-kind-filter")).toBeVisible({
    timeout: 15000,
  });
  await expect(page.getByTestId("workspace-projects-recovery")).toHaveCount(0);
  await page
    .getByRole("button", { name: "Show all kinds", exact: true })
    .click();
  await expect
    .poll(() => new URL(page.url()).searchParams.get("kind"))
    .toBeNull();
  await expect(deletedTable).toContainText("Performance deleted");

  await page.waitForTimeout(600);
  expect(writes).toEqual([]);
});
