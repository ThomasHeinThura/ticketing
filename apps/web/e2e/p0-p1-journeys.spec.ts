import { expect, test } from "@playwright/test";
import {
  installPerformanceApiFixture,
  PROJECT,
  PROJECT_ID,
} from "./helpers/g11-performance-fixture";
import { installProjectOverviewFixture } from "./helpers/project-overview-fixture";
import { redactSecretErrorContext } from "./helpers/redact-secret-error-context";

test.afterEach(({ browserName: _browserName }, testInfo) => {
  redactSecretErrorContext(testInfo);
});

test.describe("Stage P0 & P1 Integrated E2E Journeys", () => {
  test.beforeEach(async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await installPerformanceApiFixture(page);
    await page.route("**/api/projects/*/states", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify([
          {
            id: "state-g11",
            stateTemplateId: "tpl-backlog",
            name: "Backlog",
            group: "backlog",
            position: 0,
            isDefault: true,
          },
          {
            id: "state-in-progress",
            stateTemplateId: "tpl-in-progress",
            name: "In progress",
            group: "started",
            position: 1,
            isDefault: false,
          },
        ]),
      }),
    );
    await page.route("**/api/capabilities**", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          manageProjects: true,
          createProjects: true,
          updateProjects: true,
          deleteProjects: true,
          updateTasks: true,
          createTasks: true,
          deleteTasks: true,
          assignTasks: true,
          exportTasks: true,
          createLabels: true,
          updateLabels: true,
          deleteLabels: true,
          manageWorkspace: true,
          deleteWorkspace: true,
          inviteUsers: true,
          manageTeam: true,
          removeMembers: true,
          manageServiceCalendars: true,
          shareSavedViews: true,
          manageWorkspaceSettings: true,
          manageRoles: true,
          manageWebhooks: true,
          manageCustomFields: true,
        }),
      }),
    );
  });

  test("Journey 1: Agent Workspace Home (/agent), Inbox (/agent/inbox), My Work (/agent/my-work), and Global Search (/agent/search)", async ({
    page,
  }) => {
    await page.goto("/agent");
    // `/agent` home is kaneo's projects page inside the kaneo shell (sidebar + breadcrumb).
    await expect(page.getByRole("button", { name: "Inbox" })).toBeVisible();
    await expect(page.getByTestId("g13-projects-content")).toBeVisible();

    await page.goto("/agent/inbox?filter=unread");
    await expect(page.getByRole("heading", { name: "Inbox" })).toBeVisible();
    await expect(page).toHaveURL(/\/agent\/inbox\?filter=unread/);

    await page.goto("/agent/my-work?lens=assigned");
    await expect(page.getByRole("heading", { name: "My work" })).toBeVisible();
    await expect(page).toHaveURL(/\/agent\/my-work\?lens=assigned/);

    // Search shows Kaneo's workspace search inside the /agent shell; the URL and q stay put.
    await page.goto("/agent/search?q=SSO&scope=work-items");
    await expect(page).toHaveURL(
      /\/agent\/search\?(?=.*q=SSO)(?=.*scope=work-items)/,
    );
    await expect(
      page.getByPlaceholder(/by key, title, description or comment text/),
    ).toHaveValue("SSO");
  });

  // U-14: on a phone the Inbox filters scroll instead of being cut off, and the project list
  // keeps the breadcrumb readable and project actions usable in the page.
  test("Journey 1b: phone Inbox filters and project list header stay usable", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto("/agent/inbox?filter=assignments");
    const assignments = page.getByRole("tab", { name: "Assignments" });
    await expect(assignments).toHaveAttribute("aria-selected", "true");
    // Visible on screen and clear of the strip's 24 px edge fade (the fade only covers an edge
    // that still has content to scroll to).
    const inViewport = (name: string | RegExp) =>
      page.getByRole("tab", { name }).evaluate((tab) => {
        const viewport = tab.closest<HTMLElement>(
          '[data-slot="scroll-area-viewport"]',
        );
        if (!viewport) return false;
        const box = tab.getBoundingClientRect();
        const frame = viewport.getBoundingClientRect();
        const maxScroll = viewport.scrollWidth - viewport.clientWidth;
        return (
          box.left >= 0 &&
          box.right <= innerWidth &&
          box.left - frame.left >= Math.min(24, viewport.scrollLeft) - 0.5 &&
          frame.right - box.right >=
            Math.min(24, maxScroll - viewport.scrollLeft) - 0.5
        );
      });
    // The overflowing filter list fades the edge that still has filters past it.
    expect(
      await page
        .getByTestId("inbox-filter-scroll")
        .locator('[data-slot="scroll-area-viewport"]')
        .evaluate((element) => getComputedStyle(element).maskImage),
    ).not.toBe("none");
    await expect.poll(() => inViewport("Assignments")).toBe(true);
    await page.getByRole("tab", { name: "All" }).focus();
    await expect.poll(() => inViewport("All")).toBe(true);
    for (const name of [/^Unread/, /^Read$/, "Mentions", "Assignments"]) {
      await page.keyboard.press("ArrowRight");
      await expect(page.getByRole("tab", { name })).toBeFocused();
      await expect.poll(() => inViewport(name)).toBe(true);
    }
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);

    await page.goto("/agent");
    await expect(page.getByTestId("g13-projects-content")).toBeVisible();
    const crumbs = page.locator("header nav span.truncate");
    await expect(crumbs.last()).toHaveText("Projects");
    // Like Kaneo, a long workspace name may still truncate both crumbs a little, but each
    // keeps a readable width (before this change both fell to a single letter).
    for (const width of await crumbs.evaluateAll((labels) =>
      labels.map((label) => label.clientWidth),
    ))
      expect(width).toBeGreaterThanOrEqual(32);
    await page.getByRole("button", { name: "Create Project" }).click();
    const createDialog = page.getByRole("dialog");
    await expect(createDialog).toBeVisible();
    await createDialog.getByRole("button", { name: "Cancel" }).click();
    await expect(createDialog).toBeHidden();
    const recentlyDeleted = page.getByRole("button", {
      name: "Recently deleted",
    });
    await expect(
      page.locator("header").getByRole("button", { name: "Recently deleted" }),
    ).toBeHidden();
    await expect(recentlyDeleted.filter({ visible: true })).toHaveCount(1);
    await recentlyDeleted.filter({ visible: true }).click();
    await expect(page).toHaveURL(/view=deleted/);
  });

  test("Journey 2: Project Overview (/agent/projects/$projectKey) and Work Layout Switcher (board, list, table)", async ({
    page,
  }) => {
    // S3: a project opens on its Overview; the work view keeps its own URL.
    await installProjectOverviewFixture(page, PROJECT_ID, { project: PROJECT });
    await page.goto("/agent/projects/WLP");
    await expect(page).toHaveURL(/\/agent\/projects\/WLP$/);
    await expect(page.getByTestId("project-overview-page")).toBeVisible();

    await page.goto("/agent/projects/WLP/work?layout=list");
    await expect(page.getByTestId("work-item-list-populated")).toBeVisible();

    await page.goto("/agent/projects/WLP/work?layout=table");
    await expect(page.getByTestId("work-item-list-populated")).toBeVisible();

    await page.goto("/agent/projects/WLP/work?layout=board");
    await expect(
      page.getByRole("heading", { name: "In progress" }),
    ).toBeVisible();
  });

  test("Journey 3: Table layout (?layout=table) column controls, sorting, and CSV export control", async ({
    page,
  }) => {
    await page.goto("/agent/projects/WLP/work?layout=table");
    const table = page.getByTestId("work-item-list-populated");
    await expect(table).toBeVisible();

    await page.getByRole("button", { name: "Columns" }).click();
    await expect(page.getByTestId("work-item-column-controls")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("work-item-export-csv")).toBeVisible();
  });

  test("Journey 4: Addressable work-item side pane (?item=WLP-1) open and close round-trip", async ({
    page,
  }) => {
    await page.goto("/agent/projects/WLP/work?layout=list&item=WLP-1");
    const sidePane = page.getByTestId("work-item-side-pane");
    await expect(sidePane).toBeVisible();
    await expect(sidePane).toContainText("WLP-1");

    // The close control is named through the runtime terminology ("Close Work item").
    await sidePane.getByRole("button", { name: /^Close work item$/iu }).click();
    await expect(sidePane).toBeHidden();
    await expect(page).not.toHaveURL(/item=WLP-1/);
  });

  test("Journey 5: Project Backlog (/agent/projects/$projectKey/backlog) ranking surface", async ({
    page,
  }) => {
    await page.goto("/agent/projects/WLP/backlog");
    const backlog = page.getByTestId("project-backlog-page");
    await expect(backlog).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Performance fixture · Backlog" }),
    ).toBeVisible();
  });

  // Journeys 6–8: the /agent settings URLs open kaneo's real, API-wired settings pages
  // (docs/02-design/design-principles.md § Integrate, don't add).
  test("Journey 6: profile settings URLs open kaneo account settings", async ({
    page,
  }) => {
    await page.goto("/agent/settings/profile");
    await expect(page).toHaveURL(
      /\/dashboard\/settings\/account\/information$/,
    );
    await page.goto("/agent/settings/profile/appearance");
    await expect(page).toHaveURL(
      /\/dashboard\/settings\/account\/preferences$/,
    );
  });

  test("Journey 7: workspace settings URLs open kaneo workspace settings", async ({
    page,
  }) => {
    for (const [from, to] of [
      ["/agent/settings", /\/dashboard\/settings\/workspace\/general$/],
      ["/agent/settings/labels", /\/dashboard\/settings\/workspace\/labels$/],
      ["/agent/settings/danger", /\/dashboard\/settings\/workspace\/general$/],
      // Members now live in the workspace settings frame (L-03).
      ["/agent/settings/members", /\/dashboard\/settings\/workspace\/members$/],
      // L-03: old workspace pages keep their path and search under workspace settings.
      // (Encoded ids are covered by src/lib/legacy-settings-redirect.test.ts.)
      [
        "/agent/settings/custom-fields?deleted=1",
        // The page's search schema normalises the kept flag to a boolean.
        /\/dashboard\/settings\/workspace\/custom-fields\?deleted=true$/,
      ],
      // Pending-action links already sent in notifications and emails open the account page.
      [
        "/agent/settings/profile/pending-actions",
        /\/dashboard\/settings\/account\/pending-actions$/,
      ],
      [
        "/agent/settings/profile/notifications",
        /\/dashboard\/settings\/account\/notifications$/,
      ],
    ] as const) {
      await page.goto(from);
      await expect(page).toHaveURL(to);
    }
  });

  test("Journey 8: project settings URLs open kaneo project settings", async ({
    page,
  }) => {
    for (const [from, to] of [
      [
        "/agent/projects/WLP/settings",
        /\/dashboard\/settings\/projects\/[^/]+\/general$/,
      ],
      // P1 gave project membership its own Kaneo settings page.
      [
        "/agent/projects/WLP/settings/members",
        /\/dashboard\/settings\/projects\/[^/]+\/members$/,
      ],
      [
        "/agent/projects/WLP/settings/states",
        /\/dashboard\/settings\/projects\/[^/]+\/workflow$/,
      ],
    ] as const) {
      await page.goto(from);
      await expect(page).toHaveURL(to);
    }
  });
});
