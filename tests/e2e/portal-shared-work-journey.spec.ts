import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { APIRequestContext, Page, Response } from "@playwright/test";
import { redactSecretErrorContext } from "../../apps/web/e2e/helpers/redact-secret-error-context";
import { completePendingFirstAdminInBrowser } from "./helpers/complete-bootstrap-enrollment";
import { fillSensitive } from "./helpers/fill-sensitive";
import {
  fixtureOwnershipJournal,
  type MfaCsrfAppFixture,
  type MfaCsrfAppFixtureSetup,
  withMfaCsrfApp,
} from "./helpers/mfa-csrf-app-fixture";
import { uniqueProjectKey } from "./helpers/project-key";

/**
 * CP-16 (29 Nov 2026): staff share a work item with the customer organisation, end to end on the
 * real API, database and both web builds. Staff raise an item with no customer requester and share
 * it with the agent popover ("Visible to customer organisation"); a customer of the organisation
 * finds it in the portal case list as a direct row; staff unshare it and it disappears. Another
 * organisation's customer never sees it (CP-2).
 */

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const webRequire = createRequire(resolve(repoRoot, "apps/web/package.json"));
const playwright = webRequire(
  "@playwright/test",
) as typeof import("@playwright/test");
const { expect, test } = playwright;

test.use({ trace: "off", video: "off", screenshot: "off" });

test.afterEach(({ browserName: _browserName }, testInfo) => {
  redactSecretErrorContext(testInfo);
});

type PortalPerson = {
  email: string;
  password: string;
  personId: string;
  organisationId: string;
};

type FixtureProcess = Pick<
  MfaCsrfAppFixtureSetup,
  "databaseUrl" | "fixtureDir" | "spawnChild"
>;

function apiResponse(
  page: Page,
  method: string,
  pathname: string,
): Promise<Response> {
  return page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === pathname && response.request().method() === method;
  });
}

async function runPrivateCommand(
  fixture: FixtureProcess,
  args: string[],
  logPrefix: string,
) {
  const child = await fixture.spawnChild(
    process.execPath,
    [resolve(repoRoot, "apps/api/node_modules/tsx/dist/cli.mjs"), ...args],
    logPrefix,
  );
  await new Promise<void>((resolveClose, rejectClose) => {
    child.once("close", (code) => {
      if (code === 0) resolveClose();
      else
        rejectClose(
          new Error(
            `The private ${logPrefix} setup failed (exit ${String(code)}); logs remain in the private fixture directory.`,
          ),
        );
    });
  });
}

async function seedScript(
  fixture: FixtureProcess,
  script: string,
  input: Record<string, unknown>,
  name: string,
) {
  const inputPath = resolve(fixture.fixtureDir, `${name}-input.json`);
  const outputPath = resolve(fixture.fixtureDir, `${name}-output.json`);
  writeFileSync(inputPath, JSON.stringify(input), { mode: 0o600 });
  await runPrivateCommand(
    fixture,
    [
      "--tsconfig",
      resolve(repoRoot, "apps/api/tsconfig.tests.json"),
      resolve(repoRoot, script),
      inputPath,
      outputPath,
    ],
    name,
  );
  return JSON.parse(readFileSync(outputPath, "utf8")) as unknown;
}

async function postWithCsrf(
  context: APIRequestContext,
  origin: string,
  path: string,
  data: Record<string, unknown>,
) {
  const tokenResponse = await context.get(
    new URL("/api/me/csrf-token", origin).toString(),
    { headers: { Origin: origin } },
  );
  expect(tokenResponse.status()).toBe(200);
  const { token } = (await tokenResponse.json()) as { token?: string };
  expect(token).toBeTruthy();
  return context.post(new URL(path, origin).toString(), {
    data,
    headers: { Origin: origin, "x-taskdesk-csrf": token ?? "" },
  });
}

async function signUpStaff(page: Page, fixture: MfaCsrfAppFixture) {
  await page.goto(new URL("/auth/sign-up", fixture.origin).toString());
  await page.getByLabel("Full name").fill("Portal shared work agent");
  await page.getByLabel("Email").fill(fixture.email);
  await fillSensitive(page.locator('input[name="password"]'), fixture.password);
  const responsePromise = apiResponse(page, "POST", "/api/auth/sign-up/email");
  await page.getByRole("button", { name: /^create account$/i }).click();
  expect((await responsePromise).status()).toBe(200);
}

async function createStaffWorkspace(page: Page, origin: string) {
  const api = page.context().request;
  const sessionResponse = await api.get(
    new URL("/api/auth/get-session", origin).toString(),
    { headers: { Origin: origin } },
  );
  expect(sessionResponse.status()).toBe(200);
  const ownerUserId =
    (
      (await sessionResponse.json()) as {
        user?: { id?: string };
      } | null
    )?.user?.id ?? "";
  expect(ownerUserId).toBeTruthy();
  const workspaceResponse = await postWithCsrf(api, origin, "/api/workspace", {
    name: `Portal shared work ${randomUUID().slice(0, 8)}`,
    ownerUserId,
  });
  expect(workspaceResponse.status()).toBe(200);
  const workspaceId =
    ((await workspaceResponse.json()) as { id?: string }).id ?? "";
  expect(workspaceId).toBeTruthy();
  const projectResponse = await postWithCsrf(api, origin, "/api/project", {
    name: "Portal shared work customer project",
    workspaceId,
    icon: "Folder",
    slug: uniqueProjectKey(),
  });
  expect(projectResponse.status()).toBe(200);
  const project = (await projectResponse.json()) as { id?: string };
  expect(project.id).toBeTruthy();
  const typesResponse = await api.get(
    new URL(
      `/api/workspace/${encodeURIComponent(workspaceId)}/work-item-types`,
      origin,
    ).toString(),
    { headers: { Origin: origin } },
  );
  expect(typesResponse.status()).toBe(200);
  const types = (await typesResponse.json()) as Array<{ id: string }>;
  return {
    workspaceId,
    projectId: project.id ?? "",
    workItemTypeId: types[0]?.id ?? "",
  };
}

async function signInThroughPortal(
  page: Page,
  portalOrigin: string,
  person: PortalPerson,
) {
  await page.goto(new URL("/sign-in", portalOrigin).toString());
  await page.getByLabel("Email").fill(person.email);
  await page.getByRole("button", { name: /^sign in$/i }).click();
  await fillSensitive(
    page.getByLabel("Password", { exact: true }),
    person.password,
  );
  const responsePromise = apiResponse(page, "POST", "/api/auth/sign-in/email");
  await page.getByRole("button", { name: /^sign in$/i }).click();
  expect((await responsePromise).status()).toBe(200);
  const sessionResponse = await page
    .context()
    .request.get(new URL("/api/auth/get-session", portalOrigin).toString());
  expect(sessionResponse.status()).toBe(200);
  const session = (await sessionResponse.json()) as {
    session?: unknown;
  } | null;
  expect(Boolean(session?.session)).toBe(true);
}

async function setSharing(page: Page, key: string, shared: boolean) {
  const toggle = page.getByRole("switch", {
    name: "Visible to customer organisation",
  });
  if (!(await toggle.isVisible()))
    await page.getByTestId("work-item-customer-visibility-control").click();
  await expect(toggle).toBeVisible();
  const saved = apiResponse(page, "PATCH", `/api/work-items/${key}`);
  await toggle.click();
  expect((await saved).status()).toBe(200);
  if (shared) await expect(toggle).toBeChecked();
  else await expect(toggle).not.toBeChecked();
  await page.keyboard.press("Escape");
}

async function runJourney(
  fixture: MfaCsrfAppFixture,
  evidencePath: (name: string) => string,
) {
  const portalOrigin = new URL(fixture.origin);
  portalOrigin.hostname = `portal.${portalOrigin.hostname}`;
  const portal = portalOrigin.toString();
  const browser = await playwright.chromium.launch({ headless: true });
  const staffContext = await browser.newContext({
    viewport: { width: 1280, height: 900 },
  });
  const customerContext = await browser.newContext({
    viewport: { width: 1280, height: 900 },
  });
  const outsiderContext = await browser.newContext({
    viewport: { width: 1280, height: 900 },
  });
  try {
    const staffPage = await staffContext.newPage();
    await signUpStaff(staffPage, fixture);
    await completePendingFirstAdminInBrowser(staffPage, fixture);
    const support = await createStaffWorkspace(staffPage, fixture.origin);
    const tenant = (await seedScript(
      fixture,
      "tests/e2e/scripts/seed-intake-primary.ts",
      { phase: "workspace", ...support },
      "portal-shared-work-tenant",
    )) as { customer: PortalPerson; outsider: PortalPerson };

    // Staff raise an item with no customer requester. It starts private.
    const created = await postWithCsrf(
      staffPage.context().request,
      fixture.origin,
      `/api/projects/${support.projectId}/work-items`,
      { typeId: support.workItemTypeId, title: "Planned maintenance window" },
    );
    expect(created.status()).toBe(200);
    const { key } = (await created.json()) as { key: string };

    const customerPage = await customerContext.newPage();
    await signInThroughPortal(customerPage, portal, tenant.customer);
    await customerPage.goto(new URL("/requests?scope=all", portal).toString());
    await expect(customerPage.getByRole("heading", { level: 1 })).toBeVisible();
    await expect(customerPage.getByRole("link", { name: key })).toHaveCount(0);

    // Staff share it with the agent popover.
    await staffPage.goto(
      new URL(`/agent/work-items/${key}`, fixture.origin).toString(),
    );
    await staffPage
      .getByTestId("work-item-customer-visibility-control")
      .click();
    await expect(
      staffPage.getByTestId("work-item-customer-visibility-preview"),
    ).toContainText("Public comments");
    await staffPage.screenshot({
      path: evidencePath("agent-share-popover.png"),
      fullPage: true,
    });
    await setSharing(staffPage, key, true);

    // The customer finds a direct row and can open it.
    await customerPage.reload();
    const row = customerPage.getByRole("link", { name: key }).first();
    await expect(row).toBeVisible();
    await customerPage.screenshot({
      path: evidencePath("portal-shared-row.png"),
      fullPage: true,
    });
    const detail = apiResponse(
      customerPage,
      "GET",
      `/api/portal/requests/${key}`,
    );
    await row.click();
    expect((await detail).status()).toBe(200);
    await expect(
      customerPage.getByRole("heading", {
        level: 1,
        name: "Planned maintenance window",
      }),
    ).toBeVisible();

    // CP-2: another organisation's customer never sees it.
    const outsiderPage = await outsiderContext.newPage();
    await signInThroughPortal(outsiderPage, portal, tenant.outsider);
    const foreign = apiResponse(
      outsiderPage,
      "GET",
      `/api/portal/requests/${key}`,
    );
    await outsiderPage.goto(new URL(`/requests/${key}`, portal).toString());
    expect((await foreign).status()).toBe(404);

    // Staff unshare it; it disappears on the next request.
    await staffPage.reload();
    await setSharing(staffPage, key, false);
    const gone = apiResponse(
      customerPage,
      "GET",
      `/api/portal/requests/${key}`,
    );
    await customerPage.goto(new URL(`/requests/${key}`, portal).toString());
    expect((await gone).status()).toBe(404);
    await customerPage.goto(new URL("/requests?scope=all", portal).toString());
    await expect(customerPage.getByRole("link", { name: key })).toHaveCount(0);
  } finally {
    await Promise.allSettled([
      staffContext.close(),
      customerContext.close(),
      outsiderContext.close(),
      browser.close(),
    ]);
  }
}

test("staff share a work item with the customer organisation, the customer sees it, and unsharing removes it", async ({
  browserName: _browserName,
}, testInfo) => {
  test.setTimeout(240_000);
  await withMfaCsrfApp(
    async (fixture) => runJourney(fixture, (name) => testInfo.outputPath(name)),
    {
      ...fixtureOwnershipJournal(
        testInfo.outputPath("fixture-ownership.jsonl"),
      ),
      beforeStart: async (setup) => {
        await runPrivateCommand(
          setup,
          [
            resolve(
              repoRoot,
              "tests/e2e/scripts/seed-approval-auth-provider.ts",
            ),
          ],
          "portal-shared-work-customer-auth-provider",
        );
        await seedScript(
          setup,
          "tests/e2e/scripts/seed-intake-primary.ts",
          { phase: "instance" },
          "portal-shared-work-instance",
        );
        await seedScript(
          setup,
          "tests/e2e/scripts/seed-portal-projects.ts",
          { phase: "instance" },
          "portal-shared-work-portal-flag",
        );
      },
    },
  );
});
