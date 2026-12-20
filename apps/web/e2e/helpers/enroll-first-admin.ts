import { expect, type Page, type Response } from "@playwright/test";
import { fillSensitive } from "../../../../tests/e2e/helpers/fill-sensitive";
import { totpForUri } from "../../../../tests/e2e/helpers/mfa-csrf-app-fixture";

/** Complete the first administrator's required enrollment before onboarding. */
export async function enrollFirstAdmin(
  page: Page,
  origin: string,
  password: string,
) {
  await expect(page).toHaveURL(
    /\/dashboard\/settings\/account\/security\?enrollmentRequired=true/,
  );
  await fillSensitive(page.locator("#factor-password"), password);
  const enable = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/auth/two-factor/enable") &&
      response.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Set up authenticator" }).click();
  const enabled = await enable;
  expect(enabled.ok()).toBe(true);
  const enrollment = (await enabled.json()) as {
    totpURI?: string;
    backupCodes?: string[];
  };
  expect(Boolean(enrollment.totpURI && enrollment.backupCodes?.length)).toBe(
    true,
  );
  const provisioningUri = enrollment.totpURI ?? "";
  const backupCodes = enrollment.backupCodes ?? [];
  expect(provisioningUri.startsWith("otpauth://totp/")).toBe(true);
  expect(backupCodes.length).toBeGreaterThanOrEqual(3);
  const before = (await page.context().cookies()).find(
    (cookie) => cookie.name === "__Host-tdk_agent_session",
  )?.value;
  const verify = page.waitForResponse(
    (response) =>
      response.url().endsWith("/api/auth/two-factor/verify-totp") &&
      response.request().method() === "POST",
  );
  await fillSensitive(
    page.locator("#enrollment-code"),
    totpForUri(provisioningUri),
  );
  const save = page.getByRole("button", { name: "I saved these codes" });
  const responses: string[] = [];
  const observe = (response: Response) => {
    const url = new URL(response.url());
    if (url.origin !== origin) return;
    const category =
      url.pathname === "/api/auth/two-factor/verify-totp"
        ? "verify"
        : url.pathname === "/api/auth/get-session"
          ? "session"
          : url.pathname === "/api/me/security/factors"
            ? "factors"
            : "other";
    if (category !== "other" || response.status() === 401) {
      responses.push(`${category}:${response.status()}`);
      if (responses.length > 16) responses.shift();
    }
  };
  page.on("response", observe);
  try {
    await page.getByRole("button", { name: "Verify and enable" }).click();
    expect((await verify).ok()).toBe(true);
    const after = (await page.context().cookies()).find(
      (cookie) => cookie.name === "__Host-tdk_agent_session",
    )?.value;
    expect(Boolean(before && after && before !== after)).toBe(true);
    await expect(save).toBeVisible();
  } catch (error) {
    // Record only fixed categories and statuses. This page handles MFA secrets.
    let currentSession: boolean | "unknown" = "unknown";
    try {
      const session = await page.request.get(
        new URL("/api/auth/get-session", origin).toString(),
        { timeout: 2_000, maxRedirects: 0 },
      );
      if (session.ok()) {
        currentSession = Boolean((await session.json())?.session);
      } else if (session.status() === 401) {
        currentSession = false;
      }
    } catch {
      // Keep the original failure if the diagnostic request also fails.
    }
    console.warn(
      "First-admin MFA response sequence:",
      responses.join(", "),
      "current session:",
      currentSession,
    );
    throw error;
  } finally {
    page.off("response", observe);
  }
  await expect
    .poll(() => page.locator('[role="alert"] li').count())
    .toBeGreaterThanOrEqual(3);
  await save.click();
  await expect(save).toBeHidden();
  await page.goto(new URL("/onboarding", origin).toString());
  await expect(page).toHaveURL(/\/onboarding(?:\?|$)/);
  return { provisioningUri, backupCodes };
}

/** Create and activate the first workspace through onboarding's real UI. */
export async function createFirstWorkspace(page: Page, name: string) {
  await page.getByLabel("Workspace name").fill(name);
  const created = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/workspace" &&
      response.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Create workspace" }).click();
  const response = await created;
  expect(response.status()).toBe(200);
  const workspace = (await response.json()) as { id: string; name: string };
  expect(workspace.id).toBeTruthy();
  expect(workspace.name).toBe(name);
  await expect(page).toHaveURL(/\/agent(?:\?|$)/);
  // /agent no longer carries the workspace id. The shell resolves it from
  // the authenticated session; also prove onboarding activated the one created.
  await expect
    .poll(async () => {
      const session = await page.request.get(
        new URL("/api/auth/get-session", page.url()).toString(),
      );
      expect(session.ok()).toBe(true);
      const body = (await session.json()) as {
        session: { activeOrganizationId: string | null };
      };
      return body.session.activeOrganizationId;
    })
    .toBe(workspace.id);
  return workspace.id;
}
