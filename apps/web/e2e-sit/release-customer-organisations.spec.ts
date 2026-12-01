import { expect, type Page, test } from "@playwright/test";
import { redactSecretErrorContext } from "../e2e/helpers/redact-secret-error-context";
import {
  agentOrigin,
  discoverTarget,
  hasAccount,
  portalOrigin,
  rowsOf,
  type Session,
  signIn,
} from "./release-helpers";

test.afterEach(({ browserName: _browserName }, testInfo) => {
  redactSecretErrorContext(testInfo);
});

/**
 * Release journeys: workspace customer organisations (docs/screens.md "Workspace - customer
 * organisations", design 29 Nov 2026). Local SIT only, run by the coordinator through
 * `pnpm test:release`. Accounts: manager, lead, member, viewer, customer and instance-admin.
 *
 * The journeys own ONE organisation (key `release-suite-org`) and ONE project (`RSORGPRJ`),
 * found again by key on every run: no delete route is open to a manager, so nothing
 * accumulates and the per-workspace cap is never approached. The instance switch is turned on
 * for the run and put back in `finally`. The invited address is a fixed `.test` address; the
 * seeded customer already belongs to another organisation, so the journey does not accept the
 * invitation (sign-in as an invited customer stays covered by release-portal-to-agent).
 */
const orgKey = "release-suite-org";
const orgName = "Release suite organisation";
const renamed = "Release suite organisation (edited)";
const projectKey = "RSORGPRJ";
const invitee = "release-suite-customer@example.test";

test.describe.configure({ mode: "serial" });

let admin: Session;
let manager: Session;
let workspaceId = "";
let switchBefore: boolean | null = null;

const base = () => `/workspace/${workspaceId}/customer-organisations`;

type ManagedRow = {
  id: string;
  key: string;
  name: string;
  status: string;
  portalAccess: boolean;
  profileEtag: string;
  editable: boolean;
};

async function managed(session: Session) {
  const reply = await session.call("GET", `${base()}/manage`);
  expect(reply.status).toBe(200);
  return reply.body as { organisations: ManagedRow[]; createEnabled: boolean };
}

async function setSwitch(on: boolean) {
  const current = await admin.call("GET", "/instance/settings");
  expect(current.status).toBe(200);
  const before = current.body.settings
    .workspaceManagersMayCreateOrganisations as boolean;
  if (before !== on) {
    const changed = await admin.call("PATCH", "/instance/settings", {
      expectedUpdatedAt: current.body.updatedAt,
      changes: { workspaceManagersMayCreateOrganisations: on },
    });
    expect(changed.status).toBe(200);
  }
  return before;
}

async function openPage(session: Session) {
  const page = await session.context.newPage();
  await page.goto(
    `${agentOrigin}/dashboard/settings/workspace/customer-organisations`,
  );
  return page;
}

const rowOf = (page: Page, name: string) =>
  page.getByRole("row").filter({ hasText: name });

test.beforeAll(async ({ browser }) => {
  // The release suite only runs this journey when an instance-admin account exists.
  if (!hasAccount("instance-admin"))
    throw new Error(
      "release-customer-organisations needs an instance-admin account",
    );
  admin = await signIn(browser, "instance-admin");
  manager = await signIn(browser, "manager");
  workspaceId = (await discoverTarget(manager)).workspaceId;
  switchBefore = await setSwitch(true);
});

test.afterAll(async () => {
  if (switchBefore !== null) await setSwitch(switchBefore);
  await manager?.context.close();
  await admin?.context.close();
});

test("manager creates an organisation, links a project, invites a contact, admin enables the portal", async () => {
  test.setTimeout(240_000);
  const page = await openPage(manager);
  await expect(
    page.getByRole("heading", { name: "Customer organisations", exact: true }),
  ).toBeVisible();

  // Create through the screen, unless an earlier run already made the fixture.
  let row = (await managed(manager)).organisations.find(
    (item) => item.key === orgKey,
  );
  if (!row) {
    await page.getByRole("button", { name: "New organisation" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("Name").fill(orgName);
    await dialog.getByLabel("Key").fill(orgKey);
    await dialog.getByRole("button", { name: "Create organisation" }).click();
    await expect(rowOf(page, orgName)).toBeVisible();
    row = (await managed(manager)).organisations.find(
      (item) => item.key === orgKey,
    );
  }
  if (!row) throw new Error("The organisation was not created.");
  expect(row.editable).toBe(true);

  // Edit the name through the screen and back, so a rerun finds the same starting name.
  const current = row.name;
  const next = current === orgName ? renamed : orgName;
  await rowOf(page, current).getByRole("button", { name: "Edit" }).click();
  const edit = page.getByRole("dialog");
  await edit.getByLabel("Name").fill(next);
  await edit.getByRole("button", { name: "Save organisation" }).click();
  await expect(rowOf(page, next)).toBeVisible();

  // Link a project to it (chosen at creation only), reusing the fixture project.
  const projects = rowsOf<{ id: string; key?: string; slug?: string }>(
    (await manager.call("GET", `/project?workspaceId=${workspaceId}`)).body,
  );
  const project = projects.find(
    (item) => (item.key ?? item.slug) === projectKey,
  );
  if (!project) {
    const created = await manager.call("POST", "/project", {
      name: "Release suite organisation project",
      workspaceId,
      icon: "Layout",
      slug: projectKey,
      organisationId: row.id,
    });
    expect(created.status).toBe(200);
  }
  await page.reload();
  await expect(
    rowOf(page, next).getByRole("link", { name: "Open projects" }),
  ).toBeVisible();

  // Invite a contact through the existing invitation flow, once.
  const invitations = await manager.call(
    "GET",
    `/workspace/${workspaceId}/organisations/${row.id}/invitations`,
  );
  expect(invitations.status).toBe(200);
  const open = (
    invitations.body.invitations as Array<{ email: string; status: string }>
  ).some((item) => item.email === invitee && item.status === "pending");
  if (!open) {
    const sent = await manager.call(
      "POST",
      `/workspace/${workspaceId}/organisations/${row.id}/invitations`,
      { email: invitee, projectIds: project ? [project.id] : [] },
    );
    expect(sent.status).toBeLessThan(300);
  }
  await expect(
    rowOf(page, next).getByRole("link", { name: "Invite customers" }),
  ).toHaveAttribute("href", new RegExp(`organisation=${row.id}`));

  // Until an admin acts, the portal is off and the screen says so.
  const fresh = (await managed(manager)).organisations.find(
    (item) => item.id === row.id,
  );
  if (fresh && !fresh.portalAccess)
    await expect(
      rowOf(page, next).getByText("Waiting for an admin to enable the portal"),
    ).toBeVisible();

  // The admin turns the portal on and assigns a catalogue type; managers cannot.
  const directory = await admin.call("GET", "/instance/organisations");
  expect(directory.status).toBe(200);
  const entry = (
    directory.body.data as Array<{
      id: string;
      name: string;
      key: string;
      emailDomains: string[];
      portalAccess: boolean;
      defaultCustomerVisibility: string;
      quota: unknown;
      projectDefaults: unknown[];
      profileEtag: string;
      catalogue: { etag: string; requestTypeIds: string[] };
    }>
  ).find((item) => item.id === row.id);
  if (!entry) throw new Error("The admin directory does not list the fixture.");
  const patched = await admin.call(
    "PATCH",
    `/instance/organisations/${row.id}`,
    {
      name: entry.name,
      key: entry.key,
      emailDomains: entry.emailDomains,
      portalAccess: true,
      defaultCustomerVisibility: entry.defaultCustomerVisibility,
      quota: entry.quota,
      projectDefaults: entry.projectDefaults,
      expectedProfileEtag: entry.profileEtag,
    },
  );
  expect(patched.status).toBe(200);
  if (entry.catalogue.requestTypeIds.length === 0) {
    const option = (
      directory.body.options as Array<{ id: string; autoAccept: boolean }>
    ).find((item) => !item.autoAccept);
    if (option) {
      const assigned = await admin.call(
        "PUT",
        `/instance/organisations/${row.id}/catalogue`,
        {
          requestTypeIds: [option.id],
          expectedCatalogueEtag: entry.catalogue.etag,
        },
      );
      expect(assigned.status).toBe(200);
    }
  }
  await page.reload();
  await expect(rowOf(page, next)).toBeVisible();
  await expect(
    rowOf(page, next).getByText("Waiting for an admin to enable the portal"),
  ).toHaveCount(0);
  await page.close();
});

test("lead, member, viewer and customer cannot see the page or call the routes", async ({
  browser,
}) => {
  test.setTimeout(240_000);
  for (const role of ["lead", "member", "viewer"] as const) {
    const session = await signIn(browser, role);
    try {
      expect((await session.call("GET", `${base()}/manage`)).status).toBe(403);
      expect(
        (
          await session.call("POST", base(), {
            name: "Denied",
            key: "release-suite-denied",
            defaultCustomerVisibility: "organisation",
          })
        ).status,
      ).toBe(403);
      const page = await session.context.newPage();
      await page.goto(`${agentOrigin}/dashboard/settings/workspace/general`);
      await expect(
        page.getByRole("link", { name: "Customer organisations" }),
      ).toHaveCount(0);
      await page.goto(
        `${agentOrigin}/dashboard/settings/workspace/customer-organisations`,
      );
      await expect(page.getByRole("table")).toHaveCount(0);
      await expect(
        page.getByRole("button", { name: "New organisation" }),
      ).toHaveCount(0);
    } finally {
      await session.context.close();
    }
  }
  // A customer holds no agent session: the route never answers 200.
  const customer = await signIn(browser, "customer");
  try {
    const refused = await customer.context.request.get(
      `${portalOrigin}/api${base()}/manage`,
    );
    expect(refused.status()).not.toBe(200);
  } finally {
    await customer.context.close();
  }
});

test("keyboard: the create dialog traps focus, restores it and closes on Escape", async () => {
  const page = await openPage(manager);
  const open = page.getByRole("button", { name: "New organisation" });
  await open.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expect
    .poll(() =>
      page.evaluate(() =>
        Boolean(document.activeElement?.closest('[role="dialog"]')),
      ),
    )
    .toBe(true);
  for (let step = 0; step < 12; step += 1) {
    await page.keyboard.press("Tab");
    // Base UI's modal FocusGuard sits immediately outside [role="dialog"] and
    // wraps focus back to the first tabbable inside via requestAnimationFrame.
    const trapped = await page.evaluate(() => {
      const active = document.activeElement;
      return Boolean(
        active?.closest('[role="dialog"]') ||
          active?.hasAttribute("data-base-ui-focus-guard"),
      );
    });
    expect(trapped, `Tab ${step + 1} escaped to background`).toBe(true);
    await expect
      .poll(
        () =>
          page.evaluate(() =>
            Boolean(document.activeElement?.closest('[role="dialog"]')),
          ),
        { message: `Tab ${step + 1} left the dialog`, timeout: 1_000 },
      )
      .toBe(true);
  }
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(open).toBeFocused();
  await page.close();
});

for (const viewport of [
  { name: "desktop", width: 1440, height: 960 },
  { name: "tablet", width: 820, height: 1180 },
  { name: "mobile", width: 390, height: 844 },
]) {
  for (const colorScheme of ["light", "dark"] as const) {
    test(`${viewport.name} ${colorScheme}: renders without horizontal scroll`, async () => {
      const page = await manager.context.newPage();
      await page.setViewportSize({
        width: viewport.width,
        height: viewport.height,
      });
      await page.emulateMedia({ colorScheme });
      await page.goto(
        `${agentOrigin}/dashboard/settings/workspace/customer-organisations`,
      );
      await expect(
        page.getByRole("heading", {
          name: "Customer organisations",
          exact: true,
        }),
      ).toBeVisible();
      const overflow = await page.evaluate(() => {
        const doc = document.documentElement;
        return doc.scrollWidth - window.innerWidth;
      });
      expect(overflow).toBeLessThanOrEqual(0);
      await page.close();
    });
  }
}
