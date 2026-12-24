import { expect, type Page, test } from "@playwright/test";
import { fillSensitive } from "../../../tests/e2e/helpers/fill-sensitive";
import {
  navigateToSetup,
  withMfaCsrfApp,
} from "../../../tests/e2e/helpers/mfa-csrf-app-fixture";
import { uniqueProjectKey } from "../../../tests/e2e/helpers/project-key";
import {
  createFirstWorkspace,
  enrollFirstAdmin,
} from "./helpers/enroll-first-admin";
import { redactSecretErrorContext } from "./helpers/redact-secret-error-context";

test.use({ trace: "off", video: "off", screenshot: "off" });

// The fixture signs up with a disposable password; a failure snapshot would print it.
test.afterEach(({ page: _page }, testInfo) => {
  redactSecretErrorContext(testInfo);
});

const day = (offset: number) =>
  `${new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10)}T00:00:00.000Z`;

async function send<T>(
  page: Page,
  origin: string,
  method: "GET" | "POST" | "PATCH",
  path: string,
  data?: unknown,
): Promise<T> {
  const csrf = await page.request.get(`${origin}/api/me/csrf-token`, {
    headers: { Origin: origin },
  });
  const { token } = (await csrf.json()) as { token: string };
  const response = await page.request.fetch(`${origin}${path}`, {
    method,
    headers: {
      Origin: origin,
      "X-TaskDesk-CSRF": token,
      "content-type": "application/json",
    },
    data,
  });
  expect(response.ok(), `${method} ${path}: ${response.status()}`).toBe(true);
  return (await response.json()) as T;
}

test("timelines show real work, persist a resize and close with the feature", async ({
  page,
}, testInfo) => {
  test.setTimeout(180_000);
  page.setDefaultTimeout(10_000);
  await withMfaCsrfApp(async ({ origin, email, password, setupUrl }) => {
    await navigateToSetup(page, setupUrl);
    await page.getByLabel("Full name").fill("Disposable Timeline Owner");
    await page.getByLabel("Email").fill(email);
    await fillSensitive(
      page.locator('input[autocomplete="new-password"]'),
      password,
    );
    await page.getByRole("button", { name: "Create account" }).click();
    await enrollFirstAdmin(page, origin, password);
    await createFirstWorkspace(page, "Persisted Timeline Workspace");

    const [workspace] = await send<Array<{ id: string }>>(
      page,
      origin,
      "GET",
      "/api/workspace",
    );
    if (!workspace) throw new Error("The new owner has no workspace.");
    const setTimeline = (enabled: boolean) =>
      send(page, origin, "PATCH", `/api/workspaces/${workspace.id}/features`, {
        changes: [{ key: "feature.timeline", enabled }],
      });
    await setTimeline(true);
    const slug = uniqueProjectKey(6);
    const project = await send<{ id: string }>(
      page,
      origin,
      "POST",
      "/api/project",
      {
        name: "Persisted Timeline",
        icon: "Folder",
        slug,
        workspaceId: workspace.id,
      },
    );
    await send(page, origin, "POST", `/api/project/${project.id}/milestones`, {
      name: "Go-live",
      date: day(12),
    });
    const [type] = await send<Array<{ id: string }>>(
      page,
      origin,
      "GET",
      `/api/projects/${project.id}/creatable-work-item-types`,
    );
    const item = await send<{ key: string }>(
      page,
      origin,
      "POST",
      `/api/projects/${project.id}/work-items`,
      {
        typeId: type?.id,
        title: "Move the database",
        startDate: day(0),
        dueDate: day(0),
      },
    );
    for (const [width, height] of [
      [1440, 900],
      [820, 1180],
      [390, 844],
    ] as const) {
      await page.setViewportSize({ width, height });
      for (const theme of ["light", "dark"] as const) {
        await page.evaluate((next) => {
          const key = "user-preferences";
          const stored = JSON.parse(
            localStorage.getItem(key) ?? '{"state":{},"version":0}',
          );
          stored.state.theme = next;
          localStorage.setItem(key, JSON.stringify(stored));
        }, theme);
        for (const [name, path] of [
          ["workspace", "/agent/timeline?scale=weeks"],
          ["project", `/agent/projects/${slug}/timeline?scale=months`],
        ] as const) {
          await page.goto(`${origin}${path}`);
          await expect(
            page.getByText("Go-live", { exact: false }).first(),
          ).toBeAttached();
          await expect(
            page.getByText("Move the database", { exact: false }).first(),
          ).toBeAttached();
          await expect(page.locator("html")).toHaveClass(
            theme === "dark" ? /\bdark\b/ : /^(?!.*\bdark\b)/,
          );
          expect(
            await page.evaluate(
              () =>
                document.documentElement.scrollWidth <=
                document.documentElement.clientWidth,
            ),
          ).toBe(true);
          if (name === "project") {
            const label = await page
              .getByText("Go-live", { exact: false })
              .first()
              .evaluate((element) => element.scrollWidth - element.clientWidth);
            expect(label).toBeLessThanOrEqual(0);
          }
          await page.screenshot({
            path: testInfo.outputPath(`${name}-${width}-${theme}.png`),
          });
        }
      }
    }

    // Drag the due date two days later; the change survives a reload in both timelines.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${origin}/agent/projects/${slug}/timeline?scale=weeks`);
    const row = page.locator(`[data-gantt-row="${item.key}"]`);
    const handle = row.getByRole("button", { name: "Resize due date" });
    await expect(handle).toBeEnabled();
    const grip = await handle.boundingBox();
    if (!grip) throw new Error("no resize handle");
    const saved = page.waitForResponse(
      (response) =>
        response.url().endsWith(`/api/work-items/${item.key}`) &&
        response.request().method() === "PATCH",
    );
    await page.mouse.move(grip.x + 4, grip.y + grip.height / 2);
    await page.mouse.down();
    await page.mouse.move(grip.x + 92, grip.y + grip.height / 2, { steps: 4 });
    await page.mouse.up();
    expect((await saved).status()).toBe(200);
    const reread = await send<{ dueDate: string }>(
      page,
      origin,
      "GET",
      `/api/work-items/${item.key}`,
    );
    expect(reread.dueDate.slice(0, 10)).toBe(day(2).slice(0, 10));
    await page.goto(`${origin}/agent/timeline`);
    await page
      .getByRole("link", { name: new RegExp(`^${item.key} · `) })
      .click();
    await expect(page).toHaveURL(new RegExp(`/agent/work-items/${item.key}`));

    await setTimeline(false);
    await page.goto(`${origin}/agent/timeline`);
    await expect(
      page.getByTestId("feature-off-workspaceTimeline"),
    ).toBeVisible();
    const off = await page.request.get(
      `${origin}/api/workspaces/${workspace.id}/timeline?from=2026-01-01&to=2026-12-31`,
      { headers: { Origin: origin } },
    );
    expect(off.status()).toBe(404);
  });
});
