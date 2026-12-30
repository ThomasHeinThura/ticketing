import { expect, type Page, type Route, test } from "@playwright/test";
import {
  DEFAULT_RESOLVED_FEATURES,
  installPerformanceApiFixture,
  PROJECT_ID,
  TYPE_ID,
  WORKSPACE_ID,
} from "./helpers/g11-performance-fixture";
import { expectNoSeriousAxeViolations } from "./helpers/identity-admin-fixture";
import { mountBuiltPortal, PORTAL_ORIGIN } from "./helpers/portal-dist-fixture";
import { redactSecretErrorContext } from "./helpers/redact-secret-error-context";

test.afterEach(({ browserName: _browserName }, testInfo) => {
  redactSecretErrorContext(testInfo);
});

test.use({ trace: "off", video: "off", screenshot: "off" });

const VIEWPORTS = [
  { name: "phone", width: 390, height: 844 },
  { name: "tablet", width: 768, height: 1024 },
  { name: "desktop", width: 1440, height: 900 },
] as const;

const jsonHeaders = {
  "Access-Control-Allow-Origin": "http://127.0.0.1:4178",
  "Access-Control-Allow-Credentials": "true",
  "Access-Control-Allow-Headers":
    "Content-Type, X-TaskDesk-Window-Id, X-TaskDesk-CSRF, If-Match",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
};

function fulfillJson(route: Route, body: unknown) {
  return route.fulfill({
    status: 200,
    contentType: "application/json",
    headers: jsonHeaders,
    body: JSON.stringify(body),
  });
}

function geometryUser(index: number) {
  const first = index === 1;
  return {
    id: first ? "staff-user-1" : `geometry-user-${index}`,
    name: first ? "Taylor Staff" : `Geometry User ${index}`,
    email: first
      ? "taylor@example.test"
      : `geometry-user-${index}@example.test`,
    emailVerified: true,
    createdAt: "2026-10-01T12:00:00.000Z",
    locale: "en-US",
    isInstanceAdmin: first,
    isSuspended: false,
    suspensionExpiresAt: null,
    twoFactorEnabled: false,
    person: {
      id: first ? "person-1" : `geometry-person-${index}`,
      side: "staff",
      organisationId: null,
      organisationName: null,
      active: true,
      isPlaceholder: false,
    },
  };
}

const GEOMETRY_USERS = Array.from({ length: 36 }, (_, index) =>
  geometryUser(index + 1),
);

async function mockInstanceUsers(page: Page) {
  // Registered after installPerformanceApiFixture, so these rows take precedence over that
  // fixture's empty instance-admin directory while unrelated reads still fall through.
  await page.route("**/api/instance/users**", (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname.replace(/\/+$/, "");
    if (path === "/api/instance/users" && request.method() === "GET") {
      return fulfillJson(route, {
        data: GEOMETRY_USERS,
        page: { nextCursor: null, hasMore: false },
      });
    }
    const detail = /^\/api\/instance\/users\/([^/]+)$/u.exec(path);
    if (detail && request.method() === "GET") {
      const user = GEOMETRY_USERS.find((row) => row.id === detail[1]);
      if (user) return fulfillJson(route, user);
    }
    return route.fallback();
  });
}

async function mockTriage(page: Page) {
  await page.route("**/api/submissions**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/api/submissions/SUB-7/attachments")) {
      return fulfillJson(route, []);
    }
    if (path.endsWith("/api/submissions/SUB-7/duplicates")) {
      return fulfillJson(route, { suggestions: [] });
    }
    if (path.endsWith("/api/submissions/SUB-7")) {
      return fulfillJson(route, {
        submission: {
          state: "new",
          formData: { title: "Request access to the support workspace" },
          requesterId: "geometry-requester",
          organisationId: "geometry-organisation",
          workItemId: null,
        },
        requestType: { name: "Access request" },
        version: {
          defaultProjectId: PROJECT_ID,
          workItemTypeId: TYPE_ID,
          formSchema: {
            fields: [
              { key: "title", label: "Summary", type: "text", required: true },
            ],
          },
        },
        messages: [],
      });
    }
    if (path.endsWith("/api/submissions")) {
      return fulfillJson(route, {
        submissions: [
          {
            ref: "SUB-7",
            summary: "Request access to the support workspace",
            submission: {
              state: "new",
              createdAt: "2026-09-15T00:00:00.000Z",
            },
            requestType: {
              id: "geometry-request-type",
              name: "Access request",
            },
            requester: { displayName: "Ada Example" },
            organisation: { name: "Northstar Support" },
          },
        ],
        page: { hasMore: false, nextCursor: null },
      });
    }
    return route.fallback();
  });
  await page.route("**/api/request-types**", (route) =>
    fulfillJson(route, { requestTypes: [] }),
  );
  await page.route("**/api/intake/queues**", (route) => fulfillJson(route, []));
  await page.route("**/api/kb/deflection**", (route) =>
    fulfillJson(route, {
      articles: [],
      portalBaseUrl: "https://portal.example.test",
    }),
  );
}

async function mockPendingInvitations(page: Page) {
  const invitations = Array.from({ length: 25 }, (_, index) => ({
    id: `geometry-invitation-${index + 1}`,
    email: "g11@example.test",
    workspaceId: `geometry-workspace-${index + 1}`,
    workspaceName: `Geometry workspace ${index + 1}`,
    inviterName: `Inviter ${index + 1}`,
    role: "member",
    expiresAt: new Date(Date.UTC(2026, 10, 10 + (index % 8), 12)).toISOString(),
    createdAt: "2026-10-01T12:00:00.000Z",
    status: "pending",
  }));
  await page.route("**/api/invitation/pending**", (route) => {
    if (route.request().method() === "GET")
      return fulfillJson(route, invitations);
    return route.fallback();
  });
}

const INSTANCE_SETTINGS_RESPONSE = {
  updatedAt: "2026-10-25T00:00:00.000Z",
  settings: {
    approvalDefaultExpiryDays: 7,
    clarificationWindowDays: 14,
    reopenWindowDays: 14,
    notificationRetentionDays: 90,
    cspMode: "report_only",
    invitationLifetimeHours: 48,
    customerInvitationCreateWindowMinutes: 60,
    customerInvitationPerInviterLimit: 20,
    customerInvitationPerOrganisationLimit: 50,
    customerInvitationResendCooldownSeconds: 60,
    anonymousRateLimitWindowMs: 600_000,
    anonymousRateLimitMax: 100,
    mcpWriteCeilingPerMinute: 30,
    apiKeyBurstThreshold: 300,
    portalSubmissionDailyCap: 20,
    timezone: "UTC",
    workspaceManagersMayCreateOrganisations: false,
    workspaceOrganisationCap: 25,
    attachmentMaxBytes: 25 * 1024 * 1024,
    attachmentMaxPerItem: 100,
    attachmentAllowedExtensions: ["pdf"],
  },
};

async function mockInstanceGeneralSettings(page: Page) {
  await page.route("**/api/instance/settings**", (route) => {
    if (route.request().method() === "GET") {
      return fulfillJson(route, INSTANCE_SETTINGS_RESPONSE);
    }
    return route.fallback();
  });
  await page.route("**/api/instance/terminology**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (
      path.endsWith("/api/instance/terminology") &&
      route.request().method() === "GET"
    ) {
      return fulfillJson(route, {
        overrides: [],
        etag: '"geometry-terminology"',
      });
    }
    return route.fallback();
  });
}

async function mockImpersonation(page: Page) {
  const session = {
    session: {
      id: "geometry-impersonation-session",
      userId: "user-g11",
      token: "geometry-impersonation-token",
      expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
      createdAt: "2026-09-30T00:00:00.000Z",
      updatedAt: "2026-09-30T00:00:00.000Z",
      activeOrganizationId: WORKSPACE_ID,
      impersonatedBy: "geometry-admin",
    },
    user: {
      id: "user-g11",
      name: "G11 Agent",
      email: "g11@example.test",
      emailVerified: true,
      createdAt: "2026-09-30T00:00:00.000Z",
      updatedAt: "2026-09-30T00:00:00.000Z",
    },
  };
  await page.route("**/api/auth/get-session**", (route) =>
    fulfillJson(route, session),
  );
  await page.route("**/api/instance/impersonate**", (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    return fulfillJson(route, {
      impersonating: true,
      impersonator: { id: "geometry-admin", name: "Ada Admin" },
      target: { id: "user-g11", name: "G11 Agent" },
      reason: "Layout geometry verification",
      expiresAt: new Date(Date.now() + 25 * 60 * 1000).toISOString(),
    });
  });
}

const tallWorkItemDescription = {
  type: "doc",
  content: Array.from({ length: 20 }, (_, index) => ({
    type: "paragraph",
    content: [
      {
        type: "text",
        text: `Geometry detail paragraph ${index + 1}: enough copy to make the full-page work-item frame vertically scrollable at every tested viewport.`,
      },
    ],
  })),
};

/**
 * Geometry needs a work-item page that really scrolls; the shared performance detail is
 * intentionally small. Only this read is overridden — mutations and sibling endpoints still
 * belong to the shared fixture.
 */
async function mockTallWorkItemDetail(page: Page) {
  await page.route("**/api/work-items/WLP-1", (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    return fulfillJson(route, {
      id: "work-item-1",
      projectId: PROJECT_ID,
      workspaceId: WORKSPACE_ID,
      typeId: TYPE_ID,
      number: 1,
      key: "WLP-1",
      title: "Seeded work item 1",
      description: tallWorkItemDescription,
      stateId: "state-g11",
      stateName: "Backlog",
      stateCategory: "backlog",
      priority: "medium",
      assigneeId: null,
      assigneeName: null,
      requesterId: null,
      parentId: null,
      position: "1.0000000000",
      customerVisibility: "private",
      startDate: null,
      dueDate: null,
      archivedAt: null,
      deletedAt: null,
      version: 1,
      createdAt: "2026-09-30T00:00:00.000Z",
      updatedAt: "2026-09-30T00:00:00.000Z",
      assigneeActive: null,
      assigneeOnProject: null,
    });
  });
}

async function installAgentGeometryFixture(
  page: Page,
  { impersonated = false }: { impersonated?: boolean } = {},
) {
  await installPerformanceApiFixture(page, { triageCapability: true });
  await mockTriage(page);
  await mockTallWorkItemDetail(page);
  if (impersonated) await mockImpersonation(page);
}

async function expectSingleScrollOwner(
  page: Page,
  { requireScrollable = false }: { requireScrollable?: boolean } = {},
) {
  const result = await page.evaluate(() => {
    const main = document.querySelector("main");
    if (!main) return { count: -1, owners: [] as string[] };
    const elements = [main, ...main.querySelectorAll<HTMLElement>("*")];
    const owners = elements.filter((element) => {
      if (element.closest('[role="dialog"], [role="listbox"]')) return false;
      if (
        element.matches(
          '[data-scroll-owner="aside"], [data-scroll-owner="nav"], [data-scroll-owner="board-column"]',
        )
      )
        return false;
      if (
        element.closest(
          '[data-scroll-owner="aside"], [data-scroll-owner="nav"], [data-scroll-owner="board-column"]',
        )
      )
        return false;
      const style = getComputedStyle(element);
      return (
        (style.overflowY === "auto" || style.overflowY === "scroll") &&
        element.scrollHeight > element.clientHeight + 1
      );
    });
    return {
      count: owners.length,
      owners: owners.map(
        (element) =>
          `${element.tagName.toLowerCase()}${element.id ? `#${element.id}` : ""}.${element.className}`,
      ),
    };
  });
  if (requireScrollable) {
    expect(
      result.count,
      `exactly one scrollable vertical owner in main: ${result.owners.join(", ")}`,
    ).toBe(1);
    return;
  }
  expect(
    result.count,
    `vertical scroll owners in main: ${result.owners.join(", ")}`,
  ).toBeLessThanOrEqual(1);
}

async function expectDocumentShellContained(page: Page) {
  const result = await page.evaluate(() => {
    const scrollingElement = document.scrollingElement;
    return {
      scrollHeight: scrollingElement?.scrollHeight ?? 0,
      innerHeight: window.innerHeight,
    };
  });
  expect(result.scrollHeight).toBeLessThanOrEqual(result.innerHeight + 1);
}

async function scrollMainOwnerToEnd(
  page: Page,
  { requireScrollable = false }: { requireScrollable?: boolean } = {},
) {
  const result = await page.evaluate(() => {
    const main = document.querySelector("main");
    if (!main) return { found: false, before: 0, after: 0, owner: "main" };
    const elements = [main, ...main.querySelectorAll<HTMLElement>("*")];
    const candidates = elements.filter((element) => {
      if (element.closest('[role="dialog"], [role="listbox"]')) return false;
      if (
        element.closest(
          '[data-scroll-owner="aside"], [data-scroll-owner="nav"], [data-scroll-owner="board-column"]',
        )
      )
        return false;
      const style = getComputedStyle(element);
      return (
        (style.overflowY === "auto" || style.overflowY === "scroll") &&
        element.scrollHeight > element.clientHeight + 1
      );
    });
    const owner =
      candidates.find((element) => element.hasAttribute("data-scroll-owner")) ??
      candidates[0];
    if (!owner) return { found: false, before: 0, after: 0, owner: "none" };
    const before = owner.scrollTop;
    owner.scrollTop = owner.scrollHeight;
    return {
      found: true,
      before,
      after: owner.scrollTop,
      owner: `${owner.tagName.toLowerCase()}${owner.id ? `#${owner.id}` : ""}.${owner.className}`,
    };
  });
  if (!requireScrollable) return;
  expect(result.found, `scrollable owner ${result.owner}`).toBe(true);
  expect(
    result.after,
    `scrollTop in ${result.owner} did not advance (${result.before} -> ${result.after})`,
  ).toBeGreaterThan(result.before);
}

function measureBottomClip() {
  const main = document.querySelector("main");
  if (!main) return null;
  const focusable = [
    ...main.querySelectorAll<HTMLElement>(
      'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    ),
  ].filter((element) => {
    const rect = element.getBoundingClientRect();
    return (
      rect.width > 0 &&
      rect.height > 0 &&
      getComputedStyle(element).visibility !== "hidden"
    );
  });
  const last = focusable.at(-1);

  const elements = [main, ...main.querySelectorAll<HTMLElement>("*")];
  const candidates = elements.filter((element) => {
    if (element.closest('[role="dialog"], [role="listbox"]')) return false;
    if (
      element.closest(
        '[data-scroll-owner="aside"], [data-scroll-owner="nav"], [data-scroll-owner="board-column"]',
      )
    )
      return false;
    const style = getComputedStyle(element);
    return (
      (style.overflowY === "auto" || style.overflowY === "scroll") &&
      element.scrollHeight > element.clientHeight + 1
    );
  });
  const owner =
    candidates.find((element) => element.hasAttribute("data-scroll-owner")) ??
    candidates[0] ??
    null;

  const ancestorBottoms: number[] = [];
  for (
    let current = last?.parentElement ?? null;
    current;
    current = current.parentElement
  ) {
    if (
      ["hidden", "clip", "auto", "scroll"].includes(
        getComputedStyle(current).overflowY,
      )
    ) {
      const rect = current.getBoundingClientRect();
      ancestorBottoms.push(rect.top + current.clientTop + current.clientHeight);
    }
  }
  const clipLimit = Math.min(window.innerHeight, ...ancestorBottoms);

  return {
    innerHeight: window.innerHeight,
    mainBottom: main.getBoundingClientRect().bottom,
    ownerBottom: owner?.getBoundingClientRect().bottom ?? null,
    clipLimit,
    ancestorBottoms,
    lastBottom: last?.getBoundingClientRect().bottom ?? null,
    lastText: last?.textContent?.trim().slice(0, 80) ?? null,
  };
}

async function expectNoBottomClip(page: Page) {
  const result = await page.evaluate(measureBottomClip);
  expect(result).not.toBeNull();
  if (!result) return;
  expect(result.mainBottom).toBeLessThanOrEqual(result.innerHeight + 1);
  if (result.lastBottom !== null) {
    expect(
      result.lastBottom,
      `last focusable element clipped: ${result.lastText}; limit ${result.clipLimit} (viewport ${result.innerHeight}, owner ${result.ownerBottom}, ancestors ${result.ancestorBottoms.join(",")})`,
    ).toBeLessThanOrEqual(result.clipLimit + 1);
  }
}

async function expectImpersonationBannerGeometry(page: Page) {
  const banner = page.getByTestId("impersonation-banner");
  await expect(banner).toBeVisible();
  const probe = await banner
    .locator('[data-slot="alert-title"]')
    .first()
    .evaluate((titleElement) => {
      const title = titleElement as HTMLElement;
      const bannerElement = title.closest(
        '[data-testid="impersonation-banner"]',
      ) as HTMLElement;
      const titleRect = title.getBoundingClientRect();
      const hit = document.elementFromPoint(
        titleRect.left + Math.min(8, Math.max(1, titleRect.width / 2)),
        titleRect.top + titleRect.height / 2,
      );
      const wrapper = bannerElement.parentElement;
      return {
        hitInside: hit ? bannerElement.contains(hit) : false,
        hit: hit?.tagName ?? null,
        innerWidth: window.innerWidth,
        wrapperWidth: wrapper?.getBoundingClientRect().width ?? 0,
      };
    });
  expect(probe.hitInside, `elementFromPoint hit ${probe.hit}`).toBe(true);
  expect(Math.abs(probe.wrapperWidth - probe.innerWidth)).toBeLessThanOrEqual(
    1,
  );

  const positions = await page.evaluate(() => {
    const bannerElement = document.querySelector(
      '[data-testid="impersonation-banner"]',
    );
    const sidebar = document.querySelector('[data-slot="sidebar-container"]');
    return {
      bannerBottom: bannerElement?.getBoundingClientRect().bottom ?? null,
      sidebarTop: sidebar?.getBoundingClientRect().top ?? null,
    };
  });
  expect(positions.sidebarTop).not.toBeNull();
  expect(positions.bannerBottom).not.toBeNull();
  if (positions.sidebarTop === null || positions.bannerBottom === null) {
    throw new Error("desktop impersonation geometry probe is missing");
  }
  expect(positions.sidebarTop).toBeGreaterThanOrEqual(
    positions.bannerBottom - 1,
  );
}

function findUnexpectedHorizontalOverflows() {
  const main = document.querySelector("main");
  if (!main) return ["missing main"];
  return [main, ...main.querySelectorAll<HTMLElement>("*")]
    .filter((element) => {
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return false;
      if (style.display === "none" || style.visibility === "hidden")
        return false;
      if (["hidden", "clip"].includes(style.overflowX)) return false;
      if (element.closest('[role="region"][aria-label]')) return false;
      if (
        element.closest(
          'button, input, select, textarea, [role="switch"], [role="combobox"], [data-slot="input-group"]',
        )
      )
        return false;
      if (style.display === "inline") return false;
      return element.scrollWidth > element.clientWidth + 1;
    })
    .slice(0, 10)
    .map((element) => {
      const label = `${element.tagName.toLowerCase()}${element.id ? `#${element.id}` : ""}.${String(element.className)}`;
      return `${label} scrollWidth ${element.scrollWidth} > clientWidth ${element.clientWidth}`;
    });
}

async function expectNoUnexpectedHorizontalOverflow(page: Page) {
  const offenders = await page.evaluate(findUnexpectedHorizontalOverflows);
  expect(
    offenders,
    `unexpected horizontal overflow: ${offenders.join("; ")}`,
  ).toEqual([]);
}

test("geometry predicates catch inner clipping and unlabelled main overflow", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.setContent(
    `<main style="height:120px;overflow:auto"><div style="height:40px"></div><section style="height:30px;overflow:clip"><button style="margin-top:20px;height:30px">Last</button></section><div style="height:200px"></div></main>`,
  );
  const clip = await page.evaluate(measureBottomClip);
  if (!clip || clip.lastBottom === null) {
    throw new Error("clipping fixture did not expose its final button");
  }
  expect(clip.lastBottom).toBeGreaterThan(clip.clipLimit + 1);

  await page.setContent(
    `<main style="width:200px;height:100px"><div style="width:500px;height:40px"></div></main>`,
  );
  const overflows = await page.evaluate(findUnexpectedHorizontalOverflows);
  expect(overflows.some((entry) => entry.startsWith("main."))).toBe(true);

  await page.setContent(
    `<main style="height:200px;overflow:auto"><section style="height:92px;box-sizing:border-box;border-bottom:12px solid black;overflow:hidden"><button style="margin-top:68px;height:20px">Clipped</button></section></main>`,
  );
  const borderClip = await page.evaluate(measureBottomClip);
  if (!borderClip || borderClip.lastBottom === null) {
    throw new Error("border clipping fixture did not expose its button");
  }
  expect(borderClip.lastBottom).toBeGreaterThan(borderClip.clipLimit + 1);

  await page.setContent(
    `<main style="width:200px;height:120px;overflow:auto"><div style="width:500px;height:30px"></div><div role="region" aria-label="Items" style="width:200px;height:40px;overflow:auto"><div style="width:510px;height:20px"></div></div></main>`,
  );
  const maskedOverflows = await page.evaluate(
    findUnexpectedHorizontalOverflows,
  );
  expect(maskedOverflows.some((entry) => entry.startsWith("main."))).toBe(true);
});

test("reports, projects, members, and inbox keep CLS below 0.02 with delayed APIs", async ({
  page,
}) => {
  await installAgentGeometryFixture(page);
  await page.route("**/api/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (
      path === "/api/features/resolved" ||
      path === `/api/workspaces/${WORKSPACE_ID}/features/resolved`
    ) {
      return fulfillJson(route, {
        features: DEFAULT_RESOLVED_FEATURES.map((feature) =>
          ["feature.intake", "feature.reports"].includes(feature.key)
            ? { ...feature, enabled: true }
            : feature,
        ),
      });
    }
    if (path === "/api/reports") {
      return fulfillJson(route, {
        data: [
          {
            key: "sla_attainment",
            title: "SLA attainment",
            category: "promises",
            tier: 1,
            live: false,
            available: true,
            options: [],
          },
          {
            key: "throughput",
            title: "Throughput",
            category: "delivery",
            tier: 1,
            live: false,
            available: true,
            options: [],
          },
          {
            key: "at_risk_now",
            title: "At-risk now",
            category: "promises",
            tier: 1,
            live: true,
            available: true,
            options: [],
          },
          {
            key: "ageing",
            title: "Ageing",
            category: "delivery",
            tier: 1,
            live: true,
            available: true,
            options: [],
          },
        ],
      });
    }
    const report =
      /^\/api\/reports\/(sla_attainment|throughput|at_risk_now|ageing)$/u.exec(
        path,
      );
    if (report) {
      const metrics: Record<string, [string, number]> = {
        sla_attainment: ["attainment", 95],
        throughput: ["completed", 42],
        at_risk_now: ["at_risk", 3],
        ageing: ["over_30", 2],
      };
      const metric = metrics[report[1]];
      if (!metric) return route.fallback();
      return fulfillJson(route, {
        key: report[1],
        title: report[1],
        category: "delivery",
        metrics: [
          {
            key: metric[0],
            label: metric[0],
            unit: "count",
            value: metric[1],
            n: metric[1],
          },
        ],
        scope: { kind: "all", projectCount: 1 },
        empty: null,
      });
    }
    if (
      path === `/api/workspace/${WORKSPACE_ID}` &&
      route.request().method() === "GET"
    ) {
      return fulfillJson(route, {
        workspace: {
          id: WORKSPACE_ID,
          name: "Performance workspace",
          slug: "performance",
          logo: null,
          description: null,
          createdAt: "2026-09-30T00:00:00.000Z",
        },
        members: [
          {
            id: "user-g11",
            name: "G11 Agent",
            email: "g11@example.test",
            image: null,
            role: "owner",
            personId: "person-g11",
          },
        ],
        pendingInvitations: [],
      });
    }
    if (path === "/api/views")
      return fulfillJson(route, [
        {
          id: "geometry-saved-report",
          name: "Saved report",
          layout: "table",
          query: {},
        },
      ]);
    return route.fallback();
  });
  await page.addInitScript(() => {
    let cls = 0;
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as Array<{
        hadRecentInput: boolean;
        value: number;
      }>) {
        if (!entry.hadRecentInput) cls += entry.value;
      }
      (window as Window & { __layoutShiftScore?: number }).__layoutShiftScore =
        cls;
    }).observe({ type: "layout-shift", buffered: true });
  });
  await page.route("**/api/**", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 300));
    await route.fallback();
  });
  const expectSettledCls = async (path: string) => {
    await page.waitForTimeout(350);
    const cls = await page.evaluate(
      () =>
        (window as Window & { __layoutShiftScore?: number })
          .__layoutShiftScore ?? 0,
    );
    expect(cls, `${path} CLS`).toBeLessThan(0.02);
  };

  await page.goto("/agent/reports");
  await expect(
    page.getByRole("heading", { name: "Reports", exact: true }),
  ).toBeVisible();
  await expect(page.getByText("95", { exact: true })).toBeVisible();
  await expect(page.getByText("SLA attainment", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: /Saved report/ })).toBeVisible();
  await expect(page.getByText(/feature off/i)).toHaveCount(0);
  await expectSettledCls("/agent/reports");

  await page.goto("/agent");
  const projects = page.getByTestId("g13-projects-content");
  await expect(projects).toBeVisible();
  await expect(
    projects.getByText("Performance fixture", { exact: true }),
  ).toBeVisible();
  await expect(page.getByText("Active", { exact: true })).toBeVisible();
  await expect(page.getByText("1", { exact: true })).toBeVisible();
  await expectSettledCls("/agent");

  await page.goto("/dashboard/settings/workspace/members");
  await expect(
    page.getByRole("heading", { name: "Members", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("main").getByText("G11 Agent", { exact: true }),
  ).toBeVisible();
  await expectSettledCls("/dashboard/settings/workspace/members");

  await page.goto("/agent/inbox");
  await expect(
    page.getByRole("tab", { name: "Read", exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("tab", { name: /^Unread\b/ })).toBeVisible();
  await expect(
    page.getByText("No notifications yet", { exact: true }),
  ).toBeVisible();
  await expectSettledCls("/agent/inbox");
});

test("Request Types start-side selector precedes its editor on phone and desktop", async ({
  page,
}) => {
  await installPerformanceApiFixture(page, {
    triageCapability: true,
  });
  await page.route("**/api/**", (route) => {
    if (new URL(route.request().url()).pathname.endsWith("/api/capabilities")) {
      return fulfillJson(route, {
        manageRequestTypes: true,
        triageIntake: true,
      });
    }
    return route.fallback();
  });
  await page.route("**/api/request-types**", (route) => {
    const pathname = new URL(route.request().url()).pathname;
    if (pathname.endsWith("/api/request-types/visual-request-type")) {
      return fulfillJson(route, {
        id: "visual-request-type",
        key: "visual-access",
        name: "Access request",
        description: "Request access.",
        group: "Access",
        workItemTypeId: TYPE_ID,
        defaultProjectId: PROJECT_ID,
        formSchema: {
          fields: [
            { key: "title", label: "Summary", type: "text", required: true },
          ],
        },
        published: true,
        version: 3,
        autoAccept: false,
        customerVisible: true,
        forcePrivate: false,
        position: 0,
      });
    }
    if (pathname.endsWith("/api/request-types")) {
      return fulfillJson(route, {
        requestTypes: [
          {
            id: "visual-request-type",
            key: "visual-access",
            name: "Access request",
            description: "Request access.",
            group: "Access",
            workItemTypeId: TYPE_ID,
            defaultProjectId: PROJECT_ID,
            formSchema: {
              fields: [
                {
                  key: "title",
                  label: "Summary",
                  type: "text",
                  required: true,
                },
              ],
            },
            published: true,
            version: 3,
            autoAccept: false,
            customerVisible: true,
            forcePrivate: false,
            position: 0,
          },
        ],
      });
    }
    return route.fallback();
  });
  await page.route("**/api/request-type-groups/order**", (route) =>
    fulfillJson(route, { groupOrder: { groups: ["Access"], version: 1 } }),
  );

  for (const viewport of [
    { width: 390, height: 844 },
    { width: 1440, height: 900 },
  ]) {
    await page.setViewportSize(viewport);
    await page.goto(
      "/dashboard/settings/workspace/request-types?requestTypeId=visual-request-type",
    );
    const aside = page.locator('main aside[data-scroll-owner="aside"]');
    const editor = page.getByRole("heading", {
      name: "Edit Access request",
      level: 2,
    });
    await expect(aside).toBeVisible();
    await expect(editor).toBeVisible();
    const selectorButton = aside.getByRole("button", {
      name: /Access request/i,
    });
    await expect(selectorButton).toBeVisible();
    const nameInput = page.getByLabel("Name", { exact: true });
    await expect(nameInput).toBeVisible();
    await selectorButton.focus();
    await expect(selectorButton).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(nameInput).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(selectorButton).toBeFocused();
    if (viewport.width === 390) {
      const asideBox = await aside.boundingBox();
      const editorBox = await editor.boundingBox();
      expect(asideBox).not.toBeNull();
      expect(editorBox).not.toBeNull();
      if (asideBox && editorBox) expect(asideBox.y).toBeLessThan(editorBox.y);
    } else {
      const follows = await page.evaluate(() => {
        const asideElement = document.querySelector(
          'main aside[data-scroll-owner="aside"]',
        );
        const editorElement = [...document.querySelectorAll("h2")].find(
          (heading) => heading.textContent?.trim() === "Edit Access request",
        );
        return Boolean(
          asideElement &&
            editorElement &&
            asideElement.compareDocumentPosition(editorElement) &
              Node.DOCUMENT_POSITION_FOLLOWING,
        );
      });
      expect(follows).toBe(true);
    }
  }
});

async function settleAgentScreen(page: Page, path: string) {
  await expect(page.locator("main").first()).toBeVisible();
  if (path.startsWith("/agent/triage")) {
    await expect(page.getByTestId("triage-content")).toBeVisible();
  } else if (path.startsWith("/agent/work-items/")) {
    await expect(page.getByTestId("work-item-detail")).toBeVisible();
  } else {
    await expect(page.getByText("Performance fixture").first()).toBeVisible();
  }
}

for (const viewport of VIEWPORTS) {
  for (const impersonated of [false, true] as const) {
    test(`agent shell geometry (${viewport.name}, impersonation ${impersonated ? "on" : "off"})`, async ({
      page,
    }) => {
      await page.setViewportSize({
        width: viewport.width,
        height: viewport.height,
      });
      await installAgentGeometryFixture(page, { impersonated });

      for (const path of [
        "/agent",
        "/agent/triage",
        "/agent/work-items/WLP-1",
      ]) {
        await page.goto(path);
        await settleAgentScreen(page, path);
        const tallDetail = path === "/agent/work-items/WLP-1";
        await expectSingleScrollOwner(page, {
          requireScrollable: tallDetail,
        });
        await expectDocumentShellContained(page);
        await scrollMainOwnerToEnd(page, { requireScrollable: tallDetail });
        await expectNoBottomClip(page);
        await expectNoUnexpectedHorizontalOverflow(page);
        if (path === "/agent/triage") {
          expect(await page.locator("main header").count()).toBe(1);
        }
        await expectNoSeriousAxeViolations(page);
      }

      if (impersonated && viewport.name === "desktop") {
        await expectImpersonationBannerGeometry(page);
      }
    });
  }
}

for (const viewport of VIEWPORTS) {
  test(`god-mode users table geometry (${viewport.name})`, async ({ page }) => {
    await page.setViewportSize({
      width: viewport.width,
      height: viewport.height,
    });
    await installPerformanceApiFixture(page, { instanceAdmin: true });
    await mockInstanceUsers(page);
    await page.goto("/god-mode/users");
    await expect(page.locator("main").first()).toBeVisible();
    await expect(
      page.getByRole("heading", { name: "Instance users" }),
    ).toBeVisible();
    await expect(page.locator('[data-slot="badge"]').first()).toBeVisible();

    await expectSingleScrollOwner(page, { requireScrollable: true });
    await expectDocumentShellContained(page);

    const tableContainer = page
      .locator('[data-slot="table-container"]')
      .first();
    await expect(tableContainer.getByText("Administrator")).toBeVisible();
    await expect(tableContainer.getByText("Active").first()).toBeVisible();
    const table = await tableContainer.evaluate((containerElement) => {
      const container = containerElement as HTMLElement;
      const viewportElement = (container.querySelector(
        '[data-slot="scroll-area-viewport"]',
      ) ?? container) as HTMLElement;
      const viewportRect = viewportElement.getBoundingClientRect();
      const horizontalScrollbar = container.querySelector(
        '[data-slot="scroll-area-scrollbar"][data-orientation="horizontal"]',
      );
      return {
        role: container.getAttribute("role"),
        label: container.getAttribute("aria-label") ?? "",
        scrollbar: horizontalScrollbar
          ? {
              opacity: Number.parseFloat(
                getComputedStyle(horizontalScrollbar).opacity,
              ),
              display: getComputedStyle(horizontalScrollbar).display,
              visibility: getComputedStyle(horizontalScrollbar).visibility,
            }
          : null,
        viewport: {
          left: viewportRect.left,
          right: viewportRect.right,
          scrollWidth: viewportElement.scrollWidth,
          clientWidth: viewportElement.clientWidth,
        },
        badges: [
          ...container.querySelectorAll<HTMLElement>('[data-slot="badge"]'),
        ].map((badge) => {
          const rect = badge.getBoundingClientRect();
          return {
            text: badge.textContent ?? "",
            scrollWidth: badge.scrollWidth,
            clientWidth: badge.clientWidth,
            left: rect.left,
            right: rect.right,
          };
        }),
      };
    });
    expect(table.badges.length).toBeGreaterThan(0);
    const horizontalOverflow =
      table.viewport.scrollWidth > table.viewport.clientWidth + 1;
    const horizontalScrollbarVisible =
      table.scrollbar !== null &&
      table.scrollbar.opacity > 0 &&
      table.scrollbar.display !== "none" &&
      table.scrollbar.visibility === "visible";
    if (horizontalOverflow) {
      expect(
        horizontalScrollbarVisible,
        `overflowing table horizontal scrollbar state: ${JSON.stringify(table.scrollbar)}`,
      ).toBe(true);
      const horizontalScroll = await tableContainer.evaluate(
        (containerElement) => {
          const viewportElement = (containerElement.querySelector(
            '[data-slot="scroll-area-viewport"]',
          ) ?? containerElement) as HTMLElement;
          const before = viewportElement.scrollLeft;
          viewportElement.scrollLeft = before + 40;
          return { before, after: viewportElement.scrollLeft };
        },
      );
      expect(
        horizontalScroll.after,
        `horizontal scrollLeft did not advance (${horizontalScroll.before} -> ${horizontalScroll.after})`,
      ).toBeGreaterThan(horizontalScroll.before);
    }
    const labelledVisibleScroller =
      table.role === "region" &&
      table.label.trim().length > 0 &&
      (!horizontalOverflow || horizontalScrollbarVisible);
    for (const badge of table.badges) {
      const badgeFits =
        badge.scrollWidth <= badge.clientWidth + 1 &&
        badge.left >= table.viewport.left - 1 &&
        badge.right <= table.viewport.right + 1;
      expect(
        badgeFits || labelledVisibleScroller,
        `badge ${badge.text} is clipped without a labelled visible horizontal scrollbar`,
      ).toBe(true);
    }

    await scrollMainOwnerToEnd(page, { requireScrollable: true });
    await expectNoBottomClip(page);
    await expectNoUnexpectedHorizontalOverflow(page);
    await expectNoSeriousAxeViolations(page);
  });
}

test("god-mode users split pane geometry", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await installPerformanceApiFixture(page, { instanceAdmin: true });
  await mockInstanceUsers(page);

  await page.goto("/god-mode/users");
  await expect(
    page.getByRole("heading", { name: "Instance users" }),
  ).toBeVisible();
  await expect(page.locator('[data-scroll-owner="aside"]')).toHaveCount(0);
  const fullWidth = await page
    .locator('[data-slot="card"]')
    .first()
    .evaluate((card) => {
      const parent = card.parentElement;
      return {
        cardWidth: card.getBoundingClientRect().width,
        parentWidth: parent?.getBoundingClientRect().width ?? 0,
      };
    });
  expect(
    Math.abs(fullWidth.cardWidth - fullWidth.parentWidth),
  ).toBeLessThanOrEqual(1);

  await page.goto("/god-mode/users?user=staff-user-1");
  await expect(page.getByTestId("instance-user-details")).toBeVisible();
  const aside = page.locator('[data-scroll-owner="aside"]').first();
  await expect(aside).toBeVisible();
  const owner = page.locator("#settings-content");
  await expect(owner).toBeVisible();
  const before = await owner.evaluate((element) => {
    const asideElement = document.querySelector(
      '[data-scroll-owner="aside"]',
    ) as HTMLElement | null;
    return {
      ownerTop: element.getBoundingClientRect().top,
      asideTop: asideElement?.getBoundingClientRect().top ?? 0,
      scrollableBy: element.scrollHeight - element.clientHeight,
    };
  });
  expect(before.scrollableBy).toBeGreaterThanOrEqual(600);
  await owner.evaluate((element) => {
    element.scrollTop = 600;
  });
  await expect
    .poll(() => owner.evaluate((element) => element.scrollTop))
    .toBeGreaterThanOrEqual(600);
  const asideTop = await aside.evaluate(
    (element) => element.getBoundingClientRect().top,
  );
  expect(asideTop).toBeGreaterThanOrEqual(before.ownerTop - 1);
  expect(asideTop).toBeLessThanOrEqual(before.ownerTop + 24);
});

for (const viewport of [
  { name: "short-phone", width: 390, height: 520 },
  { name: "desktop", width: 1440, height: 900 },
] as const) {
  test(`standalone invitations geometry (${viewport.name})`, async ({
    page,
  }) => {
    await page.setViewportSize({
      width: viewport.width,
      height: viewport.height,
    });
    await installPerformanceApiFixture(page);
    await mockPendingInvitations(page);
    await page.goto("/invitations");

    await expect(
      page.getByRole("heading", { name: "Pending Invitations" }),
    ).toBeVisible();
    await expect(
      page.getByRole("cell", { name: "Geometry workspace 1", exact: true }),
    ).toBeVisible();
    const owner = page.locator('main[data-scroll-owner="page"]').first();
    await expect(owner).toBeVisible();
    const firstRowTop = await page
      .locator("tbody tr")
      .first()
      .evaluate((row) => row.getBoundingClientRect().top);
    expect(firstRowTop).toBeGreaterThanOrEqual(0);

    await expectSingleScrollOwner(page, { requireScrollable: true });
    await expectDocumentShellContained(page);
    await scrollMainOwnerToEnd(page, { requireScrollable: true });
    await expect(
      page.getByRole("cell", { name: "Geometry workspace 25", exact: true }),
    ).toBeInViewport();
    await expect(
      page.getByRole("button", { name: "Skip for now" }),
    ).toBeInViewport();
    await expectNoBottomClip(page);
    await expectNoUnexpectedHorizontalOverflow(page);
    await expectNoSeriousAxeViolations(page);
  });
}

for (const viewport of [
  { name: "desktop", width: 1440, height: 900 },
  { name: "phone", width: 390, height: 844 },
] as const) {
  test(`god-mode users keyboard focus restoration (${viewport.name})`, async ({
    page,
  }) => {
    await page.setViewportSize({
      width: viewport.width,
      height: viewport.height,
    });
    await installPerformanceApiFixture(page, { instanceAdmin: true });
    await mockInstanceUsers(page);
    await page.goto("/god-mode/users");
    await expect(
      page.getByRole("heading", { name: "Instance users" }),
    ).toBeVisible();

    const userLink = page.getByRole("link", {
      name: "Geometry User 22 geometry-user-22@example.test",
    });
    await userLink.scrollIntoViewIfNeeded();
    await userLink.focus();
    await expect(userLink).toBeFocused();
    await userLink.press("Enter");

    await expect(page).toHaveURL(/user=geometry-user-22/);
    await expect(page.getByTestId("instance-user-details")).toBeVisible();
    if (viewport.name === "desktop") {
      await expect(userLink).toBeFocused();
      const close = page
        .getByTestId("instance-user-details")
        .getByRole("button", { name: "Close", exact: true });
      await close.press("Enter");
      await expect(page).not.toHaveURL(/user=geometry-user-22/);
      await expect(page.getByTestId("instance-user-details")).toHaveCount(0);
      await expect(userLink).toBeFocused();
    } else {
      const sheet = page.getByRole("dialog");
      await expect(sheet).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(sheet).toHaveCount(0);
      await expect(page).not.toHaveURL(/user=geometry-user-22/);
      await expect(userLink).toBeFocused();
    }
  });
}

test("members and dashboard invitations show retry alerts on API failure", async ({
  page,
}) => {
  await installPerformanceApiFixture(page);
  await page.route("**/api/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    return path === "/api/features/resolved" ||
      path === `/api/workspaces/${WORKSPACE_ID}/features/resolved`
      ? route.fulfill({
          status: 200,
          contentType: "application/json",
          headers: jsonHeaders,
          body: JSON.stringify({
            features: DEFAULT_RESOLVED_FEATURES.map((feature) =>
              ["feature.reports", "feature.timeline"].includes(feature.key)
                ? { ...feature, enabled: true }
                : feature,
            ),
          }),
        })
      : route.fallback();
  });
  await page.route(`**/api/workspace/${WORKSPACE_ID}`, (route) =>
    route.fulfill({ status: 500, contentType: "application/json", body: "{}" }),
  );
  await page.goto("/dashboard/settings/workspace/members");
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(page.getByRole("button", { name: "Retry" })).toBeVisible();
  await expect(page.getByText("No team members yet")).toHaveCount(0);

  await page.route("**/api/invitation/pending**", (route) => {
    if (route.request().method() === "GET")
      return route.fulfill({
        status: 500,
        contentType: "application/json",
        headers: jsonHeaders,
        body: "{}",
      });
    return route.fallback();
  });
  await page.goto("/dashboard/invitations");
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(page.getByRole("button", { name: "Retry" })).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "No pending invitations" }),
  ).toHaveCount(0);

  await page.route("**/api/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    return path === "/api/reports" && route.request().method() === "GET"
      ? route.fulfill({
          status: 500,
          contentType: "application/json",
          headers: jsonHeaders,
          body: "{}",
        })
      : route.fallback();
  });
  const reportsFailure = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/api/reports" &&
      response.status() === 500,
  );
  await page.goto("/agent/reports");
  await reportsFailure;
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(page.getByRole("button", { name: "Retry" })).toBeVisible();
  await expect(
    page.getByText("No saved table or chart reports yet.", { exact: false }),
  ).toHaveCount(0);

  await page.route("**/api/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    return path === "/api/projects/project-g11/work-items" &&
      route.request().method() === "GET"
      ? route.fulfill({
          status: 500,
          contentType: "application/json",
          headers: jsonHeaders,
          body: "{}",
        })
      : route.fallback();
  });
  const timelineFailure = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname ===
        "/api/projects/project-g11/work-items" && response.status() === 500,
  );
  await page.goto("/agent/projects/WLP/timeline");
  await timelineFailure;
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(page.getByRole("button", { name: "Retry" })).toBeVisible();
  await expect(page.getByRole("heading", { name: /No .* found/ })).toHaveCount(
    0,
  );
});

for (const viewport of [
  { name: "desktop", width: 1440, height: 900 },
  { name: "phone", width: 390, height: 844 },
] as const) {
  test(`god-mode general settings frame geometry (${viewport.name})`, async ({
    page,
  }) => {
    await page.setViewportSize({
      width: viewport.width,
      height: viewport.height,
    });
    await installPerformanceApiFixture(page, { instanceAdmin: true });
    await mockInstanceGeneralSettings(page);
    await page.goto("/god-mode/general");

    await expect(
      page.getByRole("heading", { name: "General", exact: true }).first(),
    ).toBeVisible();
    const owner = page.locator("#settings-content");
    await expect(owner).toBeVisible();
    await expect(owner.locator("form").first()).toBeVisible();

    await expectSingleScrollOwner(page, { requireScrollable: true });
    await expectDocumentShellContained(page);

    const alignment = await page.evaluate(() => {
      const main = document.querySelector("main#main-content");
      const frame = main?.firstElementChild;
      const headerInner = main?.parentElement?.querySelector(
        ":scope > header > div",
      );
      return {
        frameLeft: frame?.getBoundingClientRect().left ?? null,
        frameWidth: frame?.getBoundingClientRect().width ?? null,
        headerLeft: headerInner?.getBoundingClientRect().left ?? null,
        headerWidth: headerInner?.getBoundingClientRect().width ?? null,
      };
    });
    expect(alignment.frameLeft).not.toBeNull();
    expect(alignment.headerLeft).not.toBeNull();
    expect(
      Math.abs((alignment.frameLeft ?? 0) - (alignment.headerLeft ?? 0)),
    ).toBeLessThanOrEqual(1);
    expect(
      Math.abs((alignment.frameWidth ?? 0) - (alignment.headerWidth ?? 0)),
    ).toBeLessThanOrEqual(1);

    const sidebar = page.locator('aside[data-scroll-owner="nav"]').first();
    const sidebarVisible = await sidebar.isVisible();
    const sidebarBefore = sidebarVisible ? await sidebar.boundingBox() : null;

    await scrollMainOwnerToEnd(page, { requireScrollable: true });
    if (sidebarBefore) {
      const sidebarAfter = await sidebar.boundingBox();
      expect(sidebarAfter).not.toBeNull();
      expect(
        Math.abs((sidebarAfter?.x ?? 0) - sidebarBefore.x),
      ).toBeLessThanOrEqual(1);
      expect(
        Math.abs((sidebarAfter?.y ?? 0) - sidebarBefore.y),
      ).toBeLessThanOrEqual(1);
    }
    await expectNoBottomClip(page);
    await expectNoUnexpectedHorizontalOverflow(page);
    await expectNoSeriousAxeViolations(page);
  });
}

test("empty triage geometry keeps one header and one shell scroll contract", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await installPerformanceApiFixture(page, { triageCapability: true });
  await mockTriage(page);
  await page.route("**/api/submissions**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (
      path.endsWith("/api/submissions") &&
      route.request().method() === "GET"
    ) {
      return fulfillJson(route, {
        submissions: [],
        page: { hasMore: false, nextCursor: null },
      });
    }
    return route.fallback();
  });

  await page.goto("/agent/triage");
  await expect(page.getByTestId("triage-content")).toBeVisible();
  expect(await page.locator("main header").count()).toBe(1);
  await expectSingleScrollOwner(page);
  await expectDocumentShellContained(page);
  await scrollMainOwnerToEnd(page);
  await expectNoBottomClip(page);
  await expectNoUnexpectedHorizontalOverflow(page);
  await expectNoSeriousAxeViolations(page);
});

const portalCases = Array.from({ length: 32 }, (_, index) => ({
  ref: `GEO-${index + 1}`,
  source: "submission",
  title: `Geometry request ${index + 1}: verify that the portal's sticky header remains attached while this long list scrolls`,
  requestTypeName: "Access request",
  priority: index % 3 === 0 ? "high" : "medium",
  customerStatus: index % 4 === 0 ? "need_more_info" : "in_progress",
  createdAt: "2026-09-15T00:00:00.000Z",
  updatedAt: "2026-09-16T09:30:00.000Z",
  project: {
    key: "INFRA",
    name: "Infrastructure managed services platform",
  },
  createdBy: { name: null, isYou: true },
  isRequester: true,
  customerVisibility: "private",
  sla: null,
}));

const PORTAL_SESSION = {
  session: {
    id: "geometry-portal-session",
    userId: "geometry-portal-customer",
    activeOrganizationId: null,
    expiresAt: "2030-01-01T00:00:00.000Z",
    token: "geometry-portal-token",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  },
  user: {
    id: "geometry-portal-customer",
    name: "Ada Example",
    email: "ada@example.test",
    emailVerified: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    image: null,
  },
};

function portalApiBody(pathname: string): unknown {
  switch (pathname) {
    case "/api/auth/get-session":
      return PORTAL_SESSION;
    case "/api/config":
      return { disableRegistration: true, disableLoginForm: false };
    case "/api/public/terminology":
      return {};
    case "/api/me/settings":
      return { settings: {} };
    case "/api/portal/feature-state":
      return { state: "on" };
    case "/api/portal/me":
      return {
        name: "Ada Example",
        email: "ada@example.test",
        image: null,
        jobTitle: null,
        organisation: { name: "Contoso" },
      };
    case "/api/portal/home":
      return {
        actionRequired: { total: 2, cases: 1, approvals: 1 },
        outstanding: 3,
        closedLast30Days: 5,
        averageFirstResponse: { seconds: 5400, sampleSize: 4 },
      };
    case "/api/portal/projects":
      return {
        data: Array.from({ length: 12 }, (_, index) => ({
          key: index === 0 ? "INFRA" : `GEO-P${index + 1}`,
          name:
            index === 0
              ? "Infrastructure managed services platform"
              : `Geometry project ${index + 1}`,
          kind: "managed_service",
          status: "active",
          health: "amber",
          counts: { actionRequired: 2, outstanding: 3 },
        })),
      };
    case "/api/portal/requests":
      return {
        cases: portalCases,
        page: { hasMore: false, nextCursor: null },
        meta: { total: portalCases.length },
      };
    case "/api/portal/catalogue":
      return {
        defaultCustomerVisibility: "organisation",
        requestTypes: [
          {
            key: "general-ops",
            name: "Something else",
            group: "General",
            projects: [],
          },
        ],
      };
    case "/api/portal/approvals":
      return { approvals: [] };
    case "/api/portal/submissions":
      return { submissions: [], page: { hasMore: false, nextCursor: null } };
    case "/api/portal/kb":
      return { articles: [], total: 0 };
    case "/api/portal/kb/categories":
      return { categories: [] };
    case "/api/portal/releases":
      return { data: [], nextCursor: null };
    case "/api/portal/announcements":
      return { data: [], nextCursor: null };
    case "/api/portal/notification/v2/inbox":
      return { data: [], unreadCount: 0, hasMore: false, nextCursor: null };
    default:
      return undefined;
  }
}

for (const viewport of VIEWPORTS) {
  test(`portal sticky header geometry (${viewport.name})`, async ({ page }) => {
    await page.setViewportSize({
      width: viewport.width,
      height: viewport.height,
    });
    const unmatched = await mountBuiltPortal(page, portalApiBody);
    await page.goto(`${PORTAL_ORIGIN}/requests`);
    await expect(page.locator("main").first()).toBeVisible();
    await expect(
      page.getByText("Geometry request 1", { exact: false }).first(),
    ).toBeVisible();

    const inset = page.locator('[data-scroll-owner="page"]').first();
    await expect(inset).toBeVisible();
    const before = await inset.evaluate((element) => {
      const header = element.querySelector("header");
      return {
        insetTop: element.getBoundingClientRect().top,
        headerTop: header?.getBoundingClientRect().top ?? null,
        scrollableBy: element.scrollHeight - element.clientHeight,
      };
    });
    expect(before.scrollableBy).toBeGreaterThanOrEqual(400);
    expect(before.headerTop).not.toBeNull();
    expect(
      Math.abs((before.headerTop ?? 0) - before.insetTop),
    ).toBeLessThanOrEqual(1);

    await inset.evaluate((element) => {
      element.scrollTop = 400;
    });
    await expect
      .poll(() => inset.evaluate((element) => element.scrollTop))
      .toBeGreaterThanOrEqual(400);
    const after = await inset.evaluate((element) => {
      const header = element.querySelector("header");
      return {
        insetTop: element.getBoundingClientRect().top,
        headerTop: header?.getBoundingClientRect().top ?? 0,
      };
    });
    expect(Math.abs(after.headerTop - after.insetTop)).toBeLessThanOrEqual(1);

    if (viewport.name === "phone") {
      const mobileClip = await inset.evaluate((element) => {
        const style = getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        return {
          marginLeft: Number.parseFloat(style.marginLeft),
          marginRight: Number.parseFloat(style.marginRight),
          borderLeft: Number.parseFloat(style.borderLeftWidth),
          borderRight: Number.parseFloat(style.borderRightWidth),
          left: rect.left,
          right: rect.right,
          innerWidth: window.innerWidth,
        };
      });
      expect(mobileClip.marginLeft).toBe(0);
      expect(mobileClip.marginRight).toBe(0);
      expect(mobileClip.borderLeft).toBe(0);
      expect(mobileClip.borderRight).toBe(0);
      expect(Math.abs(mobileClip.left)).toBeLessThanOrEqual(1);
      expect(
        Math.abs(mobileClip.right - mobileClip.innerWidth),
      ).toBeLessThanOrEqual(1);
    }

    await expectSingleScrollOwner(page, { requireScrollable: true });
    await expectDocumentShellContained(page);
    await scrollMainOwnerToEnd(page, { requireScrollable: true });
    await expectNoBottomClip(page);
    await expectNoUnexpectedHorizontalOverflow(page);
    await expectNoSeriousAxeViolations(page);
    expect(unmatched).toEqual([]);
  });
}

for (const viewport of [
  { name: "desktop", width: 1440, height: 900 },
  { name: "phone", width: 390, height: 844 },
] as const) {
  test(`workspace timeline scrolls inside its own frame and opens on today (${viewport.name})`, async ({
    page,
  }, testInfo) => {
    await page.setViewportSize({
      width: viewport.width,
      height: viewport.height,
    });
    await installPerformanceApiFixture(page);
    const day = (offset: number) =>
      `${new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10)}T00:00:00.000Z`;
    const project = {
      projectId: "project-g11",
      projectKey: "WLP",
      projectName: "Platform migration for Contoso managed services",
    };
    await page.route("**/api/**", (route) => {
      const path = new URL(route.request().url()).pathname;
      const body =
        path === "/api/features/resolved" ||
        path === `/api/workspaces/${WORKSPACE_ID}/features/resolved`
          ? {
              features: DEFAULT_RESOLVED_FEATURES.map((feature) =>
                feature.key === "feature.timeline"
                  ? { ...feature, enabled: true }
                  : feature,
              ),
            }
          : path === `/api/workspaces/${WORKSPACE_ID}/timeline`
            ? {
                items: ["started", "completed", "cancelled"].map(
                  (stateGroup, index) => ({
                    ...project,
                    id: `timeline-${index}`,
                    key: `WLP-${index + 1}`,
                    title: `Move the production database cluster ${index + 1}`,
                    stateId: `state-${index}`,
                    stateGroup,
                    stateColor: null,
                    startDate: day(index * 10 - 14),
                    dueDate: day(index * 10 + 7),
                    assigneeId: null,
                    assigneeName: null,
                  }),
                ),
                milestones: [
                  {
                    ...project,
                    id: "milestone-1",
                    name: "Go-live",
                    date: day(12),
                  },
                ],
                milestonesTruncated: false,
                nextCursor: null,
                outsideRangeCount: 2,
                undatedCount: 0,
              }
            : null;
      return body
        ? route.fulfill({
            status: 200,
            contentType: "application/json",
            headers: jsonHeaders,
            body: JSON.stringify(body),
          })
        : route.fallback();
    });

    for (const scale of ["weeks", "months"] as const) {
      await page.goto(`/agent/timeline?scale=${scale}`);
      const frame = page.getByTestId("workspace-timeline-scroll");
      await expect(frame).toBeVisible();
      await expect(
        page.getByTestId("workspace-timeline-today"),
      ).toBeInViewport();
      await expect(
        page.getByRole("link", { name: /^WLP-1 · / }),
      ).toBeInViewport();
      expect(
        await frame.evaluate(
          (element) => element.scrollWidth > element.clientWidth,
        ),
      ).toBe(true);
      expect(
        await page.evaluate(
          () =>
            document.documentElement.scrollWidth <=
            document.documentElement.clientWidth,
        ),
      ).toBe(true);
      await page.screenshot({
        path: testInfo.outputPath(`timeline-${viewport.name}-${scale}.png`),
      });
    }
  });
}

test("workspace timeline keeps dates fixed on vertical scroll, adjusts to off-screen project dates, and shows project summary timeline when collapsed", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  page.on("pageerror", (error) => {
    pageErrors.push(error.message);
  });
  await installPerformanceApiFixture(page);
  const day = (offset: number) =>
    `${new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10)}T00:00:00.000Z`;
  const alpha = {
    projectId: "project-alpha",
    projectKey: "ALP",
    projectName: "Alpha historical rollout",
  };
  const beta = {
    projectId: "project-beta",
    projectKey: "BET",
    projectName: "Beta follow-up service",
  };
  await page.route("**/api/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    const body =
      path === "/api/features/resolved" ||
      path === `/api/workspaces/${WORKSPACE_ID}/features/resolved`
        ? {
            features: DEFAULT_RESOLVED_FEATURES.map((feature) =>
              feature.key === "feature.timeline"
                ? { ...feature, enabled: true }
                : feature,
            ),
          }
        : path === `/api/workspaces/${WORKSPACE_ID}/timeline`
          ? {
              items: [
                ...Array.from({ length: 25 }, (_, index) => ({
                  ...alpha,
                  id: `alpha-${index}`,
                  key: `ALP-${index + 1}`,
                  title: `Historical checklist item ${index + 1}`,
                  stateId: "state-open",
                  stateGroup: index < 5 ? "completed" : "started",
                  stateColor: null,
                  startDate: day(-240),
                  dueDate: day(-225),
                  assigneeId: null,
                  assigneeName: null,
                })),
                ...Array.from({ length: 20 }, (_, index) => ({
                  ...beta,
                  id: `beta-${index}`,
                  key: `BET-${index + 1}`,
                  title: `Later maintenance window ${index + 1}`,
                  stateId: "state-open",
                  stateGroup: index < 2 ? "completed" : "started",
                  stateColor: null,
                  startDate: day(-60),
                  dueDate: day(-40),
                  assigneeId: null,
                  assigneeName: null,
                })),
              ],
              milestones: [
                {
                  ...beta,
                  id: "beta-milestone-1",
                  name: "Beta review",
                  date: day(-42),
                },
              ],
              milestonesTruncated: false,
              nextCursor: null,
              outsideRangeCount: 0,
              undatedCount: 0,
            }
          : null;
    return body
      ? route.fulfill({
          status: 200,
          contentType: "application/json",
          headers: jsonHeaders,
          body: JSON.stringify(body),
        })
      : route.fallback();
  });

  await page.goto("/agent/timeline?scale=weeks");
  const frame = page.getByTestId("workspace-timeline-scroll");
  const axis = page.getByTestId("workspace-timeline-axis");
  await expect(frame).toBeVisible();
  await expect(axis).toBeVisible();
  await expect(page.getByRole("link", { name: /^ALP-1 · / })).toBeVisible();

  // All data is well before today, so initial load aligns to Project 1 instead of blank today space.
  const initialAlphaSpan = page.getByTestId(
    "workspace-timeline-project-span-ALP",
  );
  await expect(initialAlphaSpan).toBeInViewport();
  expect(
    await page.evaluate(
      () =>
        document.documentElement.scrollWidth <=
        document.documentElement.clientWidth,
    ),
  ).toBe(true);
  await page.screenshot({
    path: testInfo.outputPath("timeline-initial-alpha.png"),
  });

  // Scrolling vertically keeps the date axis pinned to the top edge of the scroll frame.
  await frame.evaluate((element) => {
    element.scrollTop = 450;
  });
  await page.waitForTimeout(50);
  const frameBox = await frame.boundingBox();
  const axisBox = await axis.boundingBox();
  expect(frameBox).not.toBeNull();
  expect(axisBox).not.toBeNull();
  expect(Math.abs((axisBox?.y ?? 0) - (frameBox?.y ?? 0))).toBeLessThanOrEqual(
    2,
  );
  await page.screenshot({
    path: testInfo.outputPath("timeline-sticky-scrolled.png"),
  });

  // Scrolling down into Project 2 adjusts horizontal scroll so Project 2's bar comes into view.
  const beforeScrollLeft = await frame.evaluate(
    (element) => element.scrollLeft,
  );
  const betaHeader = page.getByTestId("workspace-timeline-project-header-BET");
  await frame.evaluate((element) => {
    const target = element.querySelector(
      '[data-testid="workspace-timeline-project-header-BET"]',
    );
    if (!target) throw new Error("Beta header missing");
    // Move scrollTop so Project 2 becomes the top-most lane under the 32px sticky date axis.
    const alphaSection =
      target.parentElement?.parentElement?.previousElementSibling;
    element.scrollTop =
      alphaSection instanceof HTMLElement
        ? alphaSection.offsetHeight + 8
        : element.scrollHeight;
  });
  await page.waitForTimeout(50);
  await expect(betaHeader).toBeVisible();
  const afterScrollLeft = await frame.evaluate((element) => element.scrollLeft);
  expect(afterScrollLeft).toBeGreaterThan(beforeScrollLeft);
  await expect(
    page.getByTestId("workspace-timeline-project-span-BET"),
  ).toBeInViewport();

  // Collapsing Project 2 hides its task links while keeping its summary timeline bar & milestone visible.
  await page.getByRole("button", { name: /Beta follow-up service/ }).click();
  await expect(page.getByRole("link", { name: /^BET-1 · / })).toHaveCount(0);
  await expect(
    page.getByTestId("workspace-timeline-project-bar-BET"),
  ).toBeInViewport();
  await expect(
    page.getByTestId("workspace-timeline-project-milestone-beta-milestone-1"),
  ).toBeInViewport();
  await page.screenshot({
    path: testInfo.outputPath("timeline-collapsed-beta.png"),
  });

  // Jump to today brings the today marker line back into view.
  await page.getByRole("button", { name: "Jump to today" }).click();
  await expect(page.getByTestId("workspace-timeline-today")).toBeInViewport();

  expect(consoleErrors).toEqual([]);
  expect(pageErrors).toEqual([]);
});

function timelineWorkItem(date: string) {
  return {
    id: "timeline-one-day",
    projectId: "project-g11",
    workspaceId: WORKSPACE_ID,
    typeId: "type-task",
    number: 1,
    key: "WLP-1",
    title: "One day task",
    description: null,
    stateId: "state-started",
    stateName: "In progress",
    stateCategory: "started",
    priority: "medium",
    assigneeId: null,
    assigneeName: null,
    requesterId: null,
    requesterName: null,
    parentId: null,
    position: "1.0000000000",
    customerVisibility: "private",
    startDate: date,
    dueDate: date,
    archivedAt: null,
    deletedAt: null,
    version: 1,
    createdAt: date,
    updatedAt: date,
  };
}

for (const pointer of ["fine", "coarse"] as const) {
  test.describe(`project timeline with a ${pointer} pointer`, () => {
    test.use({
      hasTouch: pointer === "coarse",
      isMobile: pointer === "coarse",
    });

    test("opens and resizes a one-day bar, joins arrows to it and shows later milestones", async ({
      page,
    }, testInfo) => {
      await page.setViewportSize({ width: 1024, height: 768 });
      await installPerformanceApiFixture(page);
      const today = `${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`;
      const inTenDays = `${new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10)}T00:00:00.000Z`;
      const patches: Array<{ dueDate?: string }> = [];
      const later = new Date(Date.now() + 90 * 86_400_000).toISOString();
      await page.route("**/api/**", async (route) => {
        const path = new URL(route.request().url()).pathname;
        const fulfill = (body: unknown) =>
          route.fulfill({
            status: 200,
            contentType: "application/json",
            headers: jsonHeaders,
            body: JSON.stringify(body),
          });
        if (path.endsWith("/features/resolved"))
          return fulfill({
            features: DEFAULT_RESOLVED_FEATURES.map((feature) =>
              feature.key === "feature.timeline"
                ? { ...feature, enabled: true }
                : feature,
            ),
          });
        if (path === "/api/projects/WLP/dependencies")
          return fulfill({
            data: [
              {
                id: "edge",
                type: "blocks",
                sourceKey: "WLP-1",
                targetKey: "WLP-2",
              },
            ],
          });
        if (
          path === "/api/work-items/WLP-1" &&
          route.request().method() === "PATCH"
        ) {
          patches.push(route.request().postDataJSON());
          return fulfill({ ...timelineWorkItem(today), version: 2 });
        }
        if (path === "/api/project/project-g11/milestones")
          return fulfill([
            {
              id: "milestone-later",
              projectId: "project-g11",
              name: "Go-live",
              date: later,
              reachedAt: null,
              customerVisible: true,
            },
          ]);
        if (
          path === "/api/projects/project-g11/work-items" &&
          route.request().method() === "GET"
        ) {
          return fulfill({
            data: [
              timelineWorkItem(today),
              {
                ...timelineWorkItem(inTenDays),
                id: "timeline-second",
                number: 2,
                key: "WLP-2",
                title: "Second task",
              },
            ],
            page: { hasMore: false, nextCursor: null },
            meta: {},
          });
        }
        return route.fallback();
      });

      for (const scale of ["weeks", "months"] as const) {
        await page.goto(`/agent/projects/WLP/timeline?scale=${scale}&deps=1`);
        await expect(page.getByTestId("gantt-milestone-row")).toContainText(
          "Go-live",
        );
        const bar = page.getByRole("button", {
          name: /One day task: open or drag to move/,
        });
        await expect(bar).toBeInViewport();
        const box = await bar.boundingBox();
        expect(box?.width ?? 0).toBeGreaterThanOrEqual(
          pointer === "coarse" ? 40 : 16,
        );
        if (pointer === "fine" && scale === "weeks") {
          const handle = await page
            .getByRole("button", { name: "Resize start date" })
            .first()
            .boundingBox();
          expect(handle?.width ?? 0).toBeLessThanOrEqual(9);
        }
        await page.screenshot({
          path: testInfo.outputPath(`project-${pointer}-${scale}.png`),
        });
        const row = page.locator('[data-gantt-row="WLP-1"]');
        const [painted, line] = await Promise.all([
          row.locator("[data-gantt-bar]").boundingBox(),
          page
            .locator('[data-dependency-type="blocks"]')
            .evaluate((element: SVGPathElement) => {
              const start = element.getPointAtLength(0);
              const matrix = element.getScreenCTM();
              return matrix ? start.matrixTransform(matrix).x : Number.NaN;
            }),
        ]);
        expect(
          Math.abs(line - ((painted?.x ?? 0) + (painted?.width ?? 0))),
        ).toBeLessThanOrEqual(1);

        if (scale === "weeks") {
          const handle = row.getByRole("button", { name: "Resize due date" });
          await expect(handle).toBeEnabled();
          const grip = await handle.boundingBox();
          if (!grip) throw new Error("no resize handle");
          expect(grip.width).toBeGreaterThanOrEqual(
            pointer === "coarse" ? 44 : 8,
          );
          const x = grip.x + grip.width / 2;
          const y = grip.y + grip.height / 2;
          await page.mouse.move(x, y);
          await page.mouse.down();
          await page.mouse.move(x + 88, y, { steps: 4 });
          await page.mouse.up();
          await expect.poll(() => patches.length).toBe(1);
          expect(patches[0]?.dueDate?.slice(0, 10)).toBe(
            new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10),
          );
        }
        await bar.press("Enter");
        await expect(page).toHaveURL(/[?&]taskId=/);
      }
    });
  });
}
