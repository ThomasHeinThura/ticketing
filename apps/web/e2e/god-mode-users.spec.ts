import { expect, test } from "@playwright/test";
import { fillSensitive } from "../../../tests/e2e/helpers/fill-sensitive";
import { seriousOrCriticalViolations } from "./helpers/axe";
import { redactSecretErrorContext } from "./helpers/redact-secret-error-context";

test.afterEach(({ browserName: _browserName }, testInfo) => {
  redactSecretErrorContext(testInfo);
});

test.use({ trace: "off", video: "off", screenshot: "off" });

test("God Mode users directory supports filters and audited account actions", async ({
  page,
}, testInfo) => {
  const user = {
    id: "staff-user-1",
    name: "Taylor Staff",
    email: "taylor@example.test",
    emailVerified: true,
    createdAt: "2026-10-01T12:00:00.000Z",
    locale: "en-US",
    isInstanceAdmin: false,
    isSuspended: false,
    suspensionExpiresAt: null as string | null,
    twoFactorEnabled: true,
    person: {
      id: "person-1",
      side: "staff" as const,
      organisationId: null,
      organisationName: null,
      active: true,
      isPlaceholder: false,
    },
  };
  const received: string[] = [];
  let finishApproval!: () => void;
  const approvalResponse = new Promise<void>((resolve) => {
    finishApproval = resolve;
  });
  let pendingActionState = "pending";
  let suspendChallengeBinding: unknown;
  let suspendProofBinding: unknown;
  let suspensionRequest: unknown;
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const method = request.method();
    received.push(`${method} ${path}`);
    const json = (body: unknown, status = 200) => {
      return route.fulfill({
        status,
        contentType: "application/json",
        body: JSON.stringify(body),
      });
    };

    if (path === "/api/auth/get-session") {
      return json({
        session: {
          id: "current-session",
          userId: "actor-admin",
          activeOrganizationId: "workspace-1",
          expiresAt: "2026-10-06T00:00:00.000Z",
          createdAt: "2026-10-05T00:00:00.000Z",
        },
        user: {
          id: "actor-admin",
          name: "Instance Admin",
          email: "admin@example.test",
          role: "admin",
          emailVerified: true,
          createdAt: "2026-09-01T00:00:00.000Z",
        },
      });
    }
    if (path === "/api/config") {
      return json({
        disableRegistration: false,
        disablePasswordRegistration: false,
        disableEmailOtpSignIn: true,
        disableWorkspaceCreation: false,
        hasSmtp: true,
        hasGithubSignIn: false,
        hasGoogleSignIn: false,
        hasDiscordSignIn: false,
        hasCustomOAuth: false,
        disableLoginForm: false,
        customOAuthAutoLogin: false,
        customOAuthLogoutUrl: null,
      });
    }
    if (path === "/api/workspace") {
      return json([
        {
          id: "workspace-1",
          name: "Operations",
          slug: "operations",
          createdAt: "2026-09-01T00:00:00.000Z",
          updatedAt: "2026-09-01T00:00:00.000Z",
        },
      ]);
    }
    if (path === "/api/project" && method === "GET") return json([]);
    if (/^\/api\/workspace\/[^/]+\/members$/u.test(path) && method === "GET")
      return json([]);
    // The shell's notification bell reads the paged agent inbox.
    if (path === "/api/notification/inbox" && method === "GET")
      return json({
        data: [],
        unreadCount: 0,
        hasMore: false,
        nextCursor: null,
      });
    if (path === "/api/invitation/pending") return json([]);
    if (path === "/api/me/security/factors") {
      return json({
        enabled: true,
        required: false,
        bootstrapRequired: false,
        policyMode: "optional",
        // Matches GET /api/me/security/factors for an enrolled authenticator.
        availableMethods: ["totp", "backup_code"],
      });
    }
    if (path === "/api/me/csrf-token")
      return json({
        token: "csrf-fixture",
        expiresAt: "2030-01-01T00:00:00.000Z",
      });
    if (path === "/api/instance/users" && method === "GET") {
      return json({ data: [user], page: { nextCursor: null, hasMore: false } });
    }
    if (path === "/api/instance/users/staff-user-1" && method === "GET") {
      return json(user);
    }
    if (path === "/api/me/pending-actions" && method === "GET") {
      return json({
        data:
          pendingActionState === "pending"
            ? [
                {
                  id: "pending-deactivation-1",
                  action: "delete",
                  origin: "web",
                  targetType: "user",
                  targetIds: ["staff-user-1"],
                  summary: { email: "taylor@example.test" },
                  confirmation: "typed_name_step_up",
                  approvalSupported: true,
                  state: "pending",
                  createdAt: "2026-10-05T00:00:00.000Z",
                  expiresAt: "2026-10-05T00:15:00.000Z",
                },
              ]
            : [],
        page: { nextCursor: null, hasMore: false },
      });
    }
    if (
      path === "/api/me/pending-actions/pending-deactivation-1" &&
      method === "GET"
    ) {
      return json({
        id: "pending-deactivation-1",
        action: "delete",
        origin: "web",
        targetType: "user",
        targetIds: ["staff-user-1"],
        summary: { email: "taylor@example.test" },
        confirmation: "typed_name_step_up",
        approvalSupported: true,
        state: pendingActionState,
        createdAt: "2026-10-05T00:00:00.000Z",
        expiresAt: "2026-10-05T00:15:00.000Z",
        invalidationReason: null,
      });
    }
    if (path === "/api/me/step-up/challenges" && method === "POST") {
      const body = request.postDataJSON() as {
        operation?: string;
      };
      if (body.operation === "instance_admin_suspend") {
        suspendChallengeBinding = body;
      }
      return json({
        challengeId: "challenge-fixture",
        nonce: "n".repeat(43),
        expiresAt: "2026-10-05T00:05:00.000Z",
      });
    }
    if (path === "/api/me/step-up" && method === "POST") {
      const body = request.postDataJSON() as {
        operation?: string;
      };
      if (body.operation === "instance_admin_suspend") {
        suspendProofBinding = body;
      }
      return json({
        token: "p".repeat(43),
        expiresAt: "2026-10-05T00:05:00.000Z",
      });
    }
    if (path.endsWith("/grant-admin") && method === "POST") {
      user.isInstanceAdmin = true;
      return json({ outcome: "granted" });
    }
    if (path.endsWith("/reset-mfa") && method === "POST") {
      user.twoFactorEnabled = false;
      return json({ reset: true, notificationEmailSent: true });
    }
    if (path.endsWith("/suspend") && method === "POST") {
      suspensionRequest = request.postDataJSON();
      user.isSuspended = true;
      user.suspensionExpiresAt =
        (suspensionRequest as { expiresAt?: string }).expiresAt ?? null;
      return json({ suspended: true, expiresAt: user.suspensionExpiresAt });
    }
    if (path.endsWith("/unsuspend") && method === "POST") {
      user.isSuspended = false;
      user.suspensionExpiresAt = null;
      return json({ suspended: false });
    }
    if (path.endsWith("/sign-out") && method === "POST") {
      return json({ revokedSessions: 3 });
    }
    if (path.endsWith("/deactivate") && method === "POST") {
      return json(
        {
          pendingActionId: "pending-deactivation-1",
          action: "delete",
          confirmation: "typed_name_step_up",
          summary: { personId: "person-1", email: user.email },
          expiresAt: "2026-10-05T00:15:00.000Z",
          approveUrl:
            "/dashboard/settings/account/pending-actions/pending-deactivation-1",
        },
        202,
      );
    }
    if (
      path === "/api/me/pending-actions/pending-deactivation-1/approve" &&
      method === "POST"
    ) {
      const body = request.postDataJSON() as { typedName?: string };
      if (body.typedName !== user.email) {
        return json({ message: "confirmation_mismatch" }, 400);
      }
      await approvalResponse;
      pendingActionState = "executed";
      user.person.active = false;
      return json({ id: "pending-deactivation-1", state: "executed" });
    }
    if (
      path === "/api/me/pending-actions/pending-deactivation-1/cancel" &&
      method === "POST"
    ) {
      pendingActionState = "cancelled";
      return json({ id: "pending-deactivation-1", state: "cancelled" });
    }
    return json({ message: "Unexpected API request in this fixture" }, 500);
  });

  await page.goto("/dashboard");
  await page.getByRole("button", { name: "Operations" }).click();
  // L-03: the switcher has one God Mode item; Instance users is in the God Mode menu.
  await page.getByRole("menuitem", { name: "God Mode" }).click();
  await expect(page).toHaveURL(/\/god-mode$/u);
  await page.locator('a[href="/god-mode/users"]').click();
  await expect(page).toHaveURL(/\/god-mode\/users$/);
  await expect(
    page.getByRole("heading", { name: "Instance users" }),
  ).toBeVisible();
  await page.getByLabel("Search users").fill("Taylor");
  const userRow = page
    .getByRole("row")
    .filter({ hasText: "taylor@example.test" });
  await expect(userRow).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath("instance-users-directory.png"),
    fullPage: true,
  });
  // The link's accessible name is its visible text (WCAG 2.5.3, #1279).
  const userLink = page.getByRole("link", {
    name: "Taylor Staff taylor@example.test",
  });
  await userLink.focus();
  await userLink.press("Enter");
  await expect(page).toHaveURL(/user=staff-user-1/);
  await expect(page.getByTestId("instance-user-details")).toBeVisible();
  expect(await seriousOrCriticalViolations(page)).toEqual([]);
  await page.screenshot({
    path: testInfo.outputPath("instance-user-details.png"),
    fullPage: true,
  });

  await page.getByRole("button", { name: "Grant instance admin" }).click();
  await fillSensitive(page.getByLabel("Authenticator code"), "123456");
  await page
    .getByRole("button", { name: "Grant instance administrator" })
    .click();
  await expect(page.getByText("Administrator", { exact: true })).toBeVisible();
  await expect(page.getByRole("status")).toContainText(
    "Instance administrator access granted",
  );

  await page.getByRole("button", { name: "Reset MFA" }).click();
  await page
    .getByLabel("Identity verification note")
    .fill("Verified by support call");
  await fillSensitive(page.getByLabel("Authenticator code"), "123456");
  await page
    .getByRole("button", { name: "Reset authenticator factor" })
    .click();
  await expect(page.getByText("Not enabled", { exact: true })).toBeVisible();
  await expect(page.getByRole("status")).toContainText(
    "authenticator factor was reset",
  );

  await page.getByRole("button", { name: "Suspend account" }).click();
  await page.getByLabel("Reason (optional)").fill("Security review");
  const expiry = await page.evaluate(() => {
    const now = new Date();
    const date = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1, 12),
    );
    return {
      iso: date.toISOString(),
      month: date.toLocaleString("en-US", { month: "long", timeZone: "UTC" }),
      year: date.getUTCFullYear(),
    };
  });
  await page.getByRole("button", { name: "Expiry (optional)" }).click();
  const expiryPicker = page.getByRole("dialog", { name: "Expiry (optional)" });
  await expect(
    expiryPicker.locator('input[type="datetime-local"]'),
  ).toHaveCount(0);
  await expiryPicker
    .getByRole("button", { name: "Go to the Next Month" })
    .click();
  await expiryPicker
    .getByRole("button", {
      name: new RegExp(`${expiry.month} 1st, ${expiry.year}`),
    })
    .click();
  await expiryPicker.getByRole("combobox", { name: "Hour" }).click();
  await page.getByRole("option", { name: "12", exact: true }).click();
  await expect(
    expiryPicker.getByRole("combobox", { name: "Minute" }),
  ).toHaveText("00");
  await expiryPicker.getByRole("button", { name: "Save", exact: true }).click();
  await fillSensitive(page.getByLabel("Authenticator code"), "123456");
  await page.getByRole("button", { name: "Suspend account" }).last().click();
  await expect(page.getByText("Suspended", { exact: true })).toBeVisible();
  await expect(page.getByRole("status")).toContainText("Account suspended");

  await page.getByRole("button", { name: "Unsuspend account" }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Unsuspend account" })
    .click();
  await expect(page.getByText("Suspended", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("status")).toContainText(
    "Account suspension cleared",
  );

  await page.getByRole("button", { name: "Sign out all sessions" }).click();
  await page.getByRole("button", { name: "Sign out sessions" }).click();
  await expect(page.getByTestId("instance-user-details")).toBeVisible();
  await expect(page.getByRole("status")).toContainText(
    "All current sessions for this account were signed out",
  );
  await page.getByRole("button", { name: "Deactivate person" }).click();
  await page
    .getByRole("button", { name: "Request person deactivation" })
    .click();
  await expect(page.getByRole("status")).toContainText(
    "The account is unchanged until approval",
  );
  await page.getByRole("link", { name: "Review pending approval" }).click();
  await expect(
    page.getByRole("heading", { name: "Approve person deactivation" }),
  ).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath("pending-action-deactivation-approval.png"),
    fullPage: true,
  });
  await expect(
    page.getByRole("definition").filter({ hasText: "taylor@example.test" }),
  ).toBeVisible();
  await page
    .getByLabel("Type the exact current email")
    .fill("old@example.test");
  await fillSensitive(page.getByLabel("Authenticator code"), "123456");
  await expect(
    page.getByRole("button", { name: "Approve and deactivate" }),
  ).toBeDisabled();
  await page
    .getByLabel("Type the exact current email")
    .fill("taylor@example.test");
  const userListReadsBeforeApproval = received.filter(
    (entry) => entry === "GET /api/instance/users",
  ).length;
  const approve = page.getByRole("button", { name: "Approve and deactivate" });
  const layoutWidth = () => approve.evaluate((button) => button.offsetWidth);
  const idleWidth = await layoutWidth();
  await approve.click();
  try {
    await expect(approve).toHaveAttribute("aria-busy", "true");
    await expect(approve).toBeDisabled();
    await expect(
      approve.locator('[data-slot="button-loading-indicator"]'),
    ).toBeVisible();
    expect(await layoutWidth()).toBe(idleWidth);
  } finally {
    finishApproval();
  }
  await expect(page.getByRole("status")).toContainText(
    "The approved deactivation completed",
  );
  expect(received).toContain("GET /api/instance/users");
  await page.getByRole("link", { name: "Open Users" }).click();
  await expect(page).toHaveURL(/\/god-mode\/users$/);
  await page.goBack();
  await page.goBack();
  await expect(page).toHaveURL(/user=staff-user-1/);
  await expect(
    page.getByTestId("instance-user-details").getByText("Inactive", {
      exact: true,
    }),
  ).toBeVisible();
  expect(
    received.filter((entry) => entry === "GET /api/instance/users").length,
  ).toBeGreaterThan(userListReadsBeforeApproval);
  expect(received).toContain(
    "POST /api/instance/users/staff-user-1/deactivate",
  );
  expect(received).toContain(
    "GET /api/me/pending-actions/pending-deactivation-1",
  );
  expect(received).toContain(
    "POST /api/me/pending-actions/pending-deactivation-1/approve",
  );
  expect(received).toContain("GET /api/notification/inbox");
  expect(received).toContain(
    "POST /api/instance/users/staff-user-1/grant-admin",
  );
  expect(received).toContain("POST /api/instance/users/staff-user-1/reset-mfa");
  expect(received).toContain("POST /api/instance/users/staff-user-1/suspend");
  expect(suspensionRequest).toMatchObject({
    reason: "Security review",
    expiresAt: expiry.iso,
  });
  expect(suspendChallengeBinding).toMatchObject({
    kind: "operation",
    operation: "instance_admin_suspend",
    targetUserId: "staff-user-1",
    request: suspensionRequest,
  });
  expect(suspendProofBinding).toMatchObject({
    kind: "operation",
    operation: "instance_admin_suspend",
    targetUserId: "staff-user-1",
    request: suspensionRequest,
  });
  expect(received).toContain("POST /api/instance/users/staff-user-1/unsuspend");
  expect(received).toContain("POST /api/instance/users/staff-user-1/sign-out");
});
