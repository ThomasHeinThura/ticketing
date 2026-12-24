import { expect, type Page, test } from "@playwright/test";
import {
  installPerformanceApiFixture,
  PROJECT,
  WORKSPACE_ID,
} from "./helpers/g11-performance-fixture";
import { expectNoSeriousAxeViolations } from "./helpers/identity-admin-fixture";
import { redactSecretErrorContext } from "./helpers/redact-secret-error-context";

test.afterEach(({ browserName: _browserName }, testInfo) => {
  redactSecretErrorContext(testInfo);
});

test.use({ trace: "off", video: "off", screenshot: "off" });

// #1487: an inline horizontal scroll region (a table's ScrollArea viewport) must not trap
// vertical wheel scrolling — the gesture chains to the page's own scroll container.

const projects = Array.from({ length: 35 }, (_, index) => ({
  ...PROJECT,
  id: `project-scroll-${index + 1}`,
  slug: `PRJ-${index + 1}`,
  name: `Project ${index + 1}`,
  position: index + 1,
}));

const auditRows = Array.from({ length: 50 }, (_, index) => ({
  id: `audit-scroll-${index + 1}`,
  seq: String(index + 1),
  createdAt: new Date(Date.UTC(2026, 9, 30, 12, index)).toISOString(),
  actorId: "user-g11",
  actorType: "user",
  impersonatorId: null,
  workspaceId: WORKSPACE_ID,
  organisationId: null,
  action: `test.action.${index + 1}`,
  entityType: "workspace",
  entityId: `entity-${index + 1}`,
  before: null,
  after: null,
}));

async function mockProjects(page: Page) {
  await page.route("**/api/project**", (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/project" && route.request().method() === "GET")
      return route.fulfill({
        contentType: "application/json",
        body: JSON.stringify(projects),
      });
    return route.fallback();
  });
}

async function mockAudit(page: Page) {
  await page.route("**/api/instance/audit**", (route) =>
    route.fulfill({
      contentType: "application/json",
      body: JSON.stringify({ rows: auditRows }),
    }),
  );
}

async function wheelOver(page: Page, x: number, y: number, deltaY: number) {
  await page.mouse.move(x, y);
  await page.mouse.wheel(0, deltaY);
}

test("mouse wheel over the projects table chains to the page scroll and phone-width horizontal scrolling still works", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1360, height: 820 });
  await installPerformanceApiFixture(page);
  await mockProjects(page);
  await page.goto("/agent");

  const table = page.getByTestId("g13-projects-content");
  await expect(table).toBeVisible();
  const viewport = table.locator("xpath=..");
  const lastProject = page.getByRole("link", { name: "Project 35" });
  await expect(lastProject).not.toBeInViewport();

  const firstRow = table.locator("tbody tr").first();
  await expect(
    page.getByRole("link", { name: "Project 1", exact: true }),
  ).toBeVisible();
  await expect(firstRow).toBeVisible();
  const measured: {
    box: Awaited<ReturnType<typeof firstRow.boundingBox>>;
  } = { box: null };
  await expect
    .poll(async () => {
      measured.box = await firstRow.boundingBox();
      return measured.box !== null;
    })
    .toBe(true);
  if (!measured.box) throw new Error("Missing first project row");
  await wheelOver(
    page,
    measured.box.x + measured.box.width / 2,
    measured.box.y + measured.box.height / 2,
    1600,
  );

  // The chain must pass the table's own viewport by: the nearest scrollable
  // ancestor that actually moved is the page content column.
  const chainedScrollTop = () =>
    viewport.evaluate((node) => {
      let element = node.parentElement;
      while (element) {
        const style = getComputedStyle(element);
        if (
          (style.overflowY === "auto" || style.overflowY === "scroll") &&
          element.scrollHeight > element.clientHeight &&
          element.dataset.slot !== "scroll-area-viewport"
        )
          return element.scrollTop;
        element = element.parentElement;
      }
      return -1;
    });
  await expect.poll(chainedScrollTop).toBeGreaterThan(200);
  await expect(lastProject).toBeInViewport();
  await expect(page.locator("header").first()).toBeInViewport();

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(table).toBeVisible();
  expect(
    await viewport.evaluate((node) => node.scrollWidth - node.clientWidth),
  ).toBeGreaterThan(0);
  await viewport.focus();
  expect(
    await viewport.evaluate((node) => node === document.activeElement),
  ).toBe(true);
  const scrollLeftBefore = await viewport.evaluate((node) => node.scrollLeft);
  await page.keyboard.press("ArrowRight");
  await expect
    .poll(() => viewport.evaluate((node) => node.scrollLeft))
    .toBeGreaterThan(scrollLeftBefore);
  await expectNoSeriousAxeViolations(page);
});

test("mouse wheel over the audit table chains to the settings content scroll", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1360, height: 820 });
  await installPerformanceApiFixture(page, { instanceAdmin: true });
  await mockAudit(page);
  await page.goto("/god-mode/audit?limit=50");

  const region = page.getByRole("region", { name: "Audit log" });
  await expect(region).toBeVisible();
  const lastRow = page.getByText("(entity-50)", { exact: true });
  await expect(lastRow).not.toBeInViewport();

  const settingsContent = page.locator("#settings-content");
  const firstRowBox = await region.locator("tbody tr").first().boundingBox();
  if (!firstRowBox) throw new Error("Missing first audit row");
  await wheelOver(
    page,
    firstRowBox.x + firstRowBox.width / 2,
    firstRowBox.y + firstRowBox.height / 2,
    3200,
  );

  await expect
    .poll(() => settingsContent.evaluate((node) => node.scrollTop))
    .toBeGreaterThan(200);
  await expect(lastRow).toBeInViewport();
  await expectNoSeriousAxeViolations(page);
});

test("the phone-width God Mode drawer scrolls its menu so the last item is reachable", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 667 });
  await installPerformanceApiFixture(page, { instanceAdmin: true });
  await mockAudit(page);
  await page.goto("/god-mode/users");

  await page.getByRole("button", { name: "Open settings menu" }).click();
  const drawer = page.getByRole("dialog");
  await expect(drawer).toBeVisible();
  const menuScroller = drawer.locator("div.min-h-0.flex-1.overflow-y-auto");
  await expect(menuScroller).toBeVisible();
  const auditLink = drawer.getByRole("link", { name: "Audit log" });
  await expect(auditLink).not.toBeInViewport();

  const drawerBox = await drawer.boundingBox();
  if (!drawerBox) throw new Error("Missing settings drawer");
  await wheelOver(
    page,
    drawerBox.x + drawerBox.width / 2,
    drawerBox.y + drawerBox.height / 2,
    600,
  );

  await expect
    .poll(() => menuScroller.evaluate((node) => node.scrollTop))
    .toBeGreaterThan(0);
  await expect(auditLink).toBeInViewport();
  await expect(
    drawer.getByRole("button", { name: /back to/i }),
  ).toBeInViewport();
  await expectNoSeriousAxeViolations(page);
  await auditLink.click();
  await expect(page).toHaveURL(/\/god-mode\/audit/);
});
