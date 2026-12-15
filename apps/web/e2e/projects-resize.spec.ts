import { expect, type Locator, test } from "@playwright/test";
import { installPerformanceApiFixture } from "./helpers/g11-performance-fixture";
import { redactSecretErrorContext } from "./helpers/redact-secret-error-context";

test.afterEach(({ browserName: _browserName }, testInfo) => {
  redactSecretErrorContext(testInfo);
});

test("Projects dividers resize independently, cancel, persist and reset", async ({
  page,
}, testInfo) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.setViewportSize({ width: 1360, height: 820 });
  await installPerformanceApiFixture(page);
  await page.goto("/agent");
  const sidebar = page.locator('[data-slot="sidebar-container"]');
  const row = sidebar
    .locator('[data-sidebar="menu-item"]')
    .filter({
      has: page.locator('button[aria-haspopup="menu"] svg'),
    })
    .last();
  await row.hover();
  const dots = row.locator('button[aria-haspopup="menu"] svg');
  await expect(dots).toBeVisible();
  const center = (element: Element) => {
    const rect = element.getBoundingClientRect();
    return rect.top + rect.height / 2;
  };
  const labelY = await row
    .locator('[data-sidebar="menu-button"] span')
    .evaluate(center);
  expect(Math.abs(labelY - (await dots.evaluate(center)))).toBeLessThanOrEqual(
    1,
  );
  const rail = page.getByTestId("sidebar-resize");
  const title = page.getByTestId("projects-resize-title");
  const headers = page
    .getByTestId("g13-projects-content")
    .getByRole("columnheader");
  const width = (target: Locator) =>
    target.evaluate((el) => Math.round(el.getBoundingClientRect().width));
  async function drag(target: Locator, by: number, cancel = false) {
    await target.scrollIntoViewIfNeeded();
    const box = await target.boundingBox();
    if (!box) throw new Error("Missing divider");
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    try {
      await page.mouse.move(x + by, y, { steps: 5 });
      if (target === rail)
        await expect(sidebar).toHaveCSS("transition-duration", "0s");
      if (cancel) await page.keyboard.press("Escape");
    } finally {
      await page.mouse.up();
    }
  }
  await expect(rail).toBeVisible();
  await expect(rail).toHaveAttribute("aria-label", "Resize sidebar");
  await expect(title).toBeVisible();
  await expect.poll(() => width(sidebar)).toBe(240);
  await drag(rail, 110);
  await expect.poll(() => width(sidebar)).toBe(350);
  await rail.press("Shift+ArrowRight");
  await expect.poll(() => width(sidebar)).toBe(382);
  await drag(rail, -60, true);
  await expect.poll(() => width(sidebar)).toBe(382);
  const before = await width(headers.first());
  const progress = await width(headers.nth(1));
  await drag(title, 64);
  await expect.poll(() => width(headers.first())).toBe(before + 64);
  expect(await width(headers.nth(1))).toBe(progress);
  await drag(title, -35, true);
  await expect.poll(() => width(headers.first())).toBe(before + 64);
  await title.press("ArrowLeft");
  await expect.poll(() => width(headers.first())).toBe(before + 56);

  const progressDivider = page.getByTestId("projects-resize-progress");
  await progressDivider.focus();
  await title.scrollIntoViewIfNeeded();
  const titleBox = await title.boundingBox();
  if (!titleBox) throw new Error("Missing Title divider");
  const tx = titleBox.x + titleBox.width / 2;
  const ty = titleBox.y + titleBox.height / 2;
  await page.mouse.move(tx, ty);
  await page.mouse.down();
  try {
    await page.mouse.move(tx + 80, ty, { steps: 5 });
    await page.keyboard.press("ArrowRight");
    await progressDivider.dispatchEvent("pointerdown", {
      pointerId: 99,
      button: 0,
      clientX: tx + 100,
    });
    await progressDivider.dispatchEvent("pointermove", {
      pointerId: 99,
      clientX: tx + 160,
    });
    await progressDivider.dispatchEvent("pointerup", {
      pointerId: 99,
      clientX: tx + 160,
    });
    await page.keyboard.press("Escape");
  } finally {
    await page.mouse.up();
  }
  await expect.poll(() => width(headers.first())).toBe(before + 56);
  expect(await width(headers.nth(1))).toBe(progress);

  await page.reload();
  await expect(rail).toBeVisible();
  await expect.poll(() => width(sidebar)).toBe(382);
  await expect.poll(() => width(headers.first())).toBe(before + 56);
  expect(await width(headers.nth(1))).toBe(progress);
  await page.screenshot({ path: testInfo.outputPath("projects-resized.png") });
  await title.press("Enter");
  await expect.poll(() => width(headers.first())).toBe(before);
  await rail.dblclick();
  await expect.poll(() => width(sidebar)).toBe(240);
  await rail.press("End");
  await expect.poll(() => width(sidebar)).toBe(800);
  await page.setViewportSize({ width: 1024, height: 820 });
  await expect.poll(() => width(sidebar)).toBe(464);
  await expect(rail).toHaveAttribute("aria-valuenow", "464");
  await rail.press("Home");
  await expect.poll(() => width(sidebar)).toBe(200);
  await rail.press("Enter");
  await expect.poll(() => width(sidebar)).toBe(240);
  await title.press("End");
  await expect.poll(() => width(headers.first())).toBe(1600);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(rail).toHaveCount(0);
  await expect(title).toHaveCount(0);
  await expect(page.getByTestId("g13-projects-content")).not.toHaveClass(
    /max-sm:mx-4/,
  );
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
});
