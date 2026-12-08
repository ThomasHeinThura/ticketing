import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../../apps/api/src/index";
import {
  createAttachmentDownloadUrl,
  createAttachmentUploadUrl,
  createPortalAttachmentUploadUrl,
  createPortalDownloadV2,
} from "../../apps/api/src/storage/filesystem";

const portalState = vi.hoisted(() => ({
  userState: null as "on" | "off" | "unknown" | null,
}));
// Unit tests run without a database; the portal host is on unless a flag row turns it off.
vi.mock("../../apps/api/src/feature-flag/enforce", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../apps/api/src/feature-flag/enforce")
  >()),
  featureStateSomewhere: async () => "on" as const,
  customerPortalStateForUser: async () => portalState.userState,
  customerPortalStateForSubmission: async () => "on" as const,
}));
// Unit tests run without a database: the portal session resolves to this customer person (or to
// nobody), so the person-bound download route's own check is exercised without one.
const sessionPerson = vi.hoisted(() => ({ id: "person-a" as string | null }));
vi.mock("../../apps/api/src/storage/portal-session-person", () => ({
  portalSessionPersonId: async () => sessionPerson.id,
}));

const downloadReach = vi.hoisted(() => ({ key: "", size: 0 }));
vi.mock("../../apps/api/src/storage/portal-download-reach", () => ({
  resolvePortalDownload: async () => ({
    objectKey: downloadReach.key,
    size: downloadReach.size,
    filename: "report.pdf",
    mimeType: "application/pdf",
  }),
}));
vi.mock(
  "../../apps/api/src/utils/authenticate-api-request",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("../../apps/api/src/utils/authenticate-api-request")
    >()),
    resolveOptionalCookieSession: async () => ({ user: { id: "user-a" } }),
  }),
);

const PORTAL = "http://portal.localhost:5174";
const PORTAL_HOST = "portal.localhost:5174";
const AGENT = "http://localhost:5173";
const SUBMISSION_KEY =
  "workspace/ws1/submission/sub1/attachment/att1/report.pdf";
const OTHER_SUBMISSION_KEY =
  "workspace/ws1/submission/sub2/attachment/att2/other.pdf";
const WORK_ITEM_KEY = "workspace/ws1/work-item/wi1/attachment/att3/agent.pdf";

describe("portal host storage for submission attachments: person-bound upload and download (CP-19)", () => {
  let root: string;
  let previousRoot: string | undefined;

  beforeAll(() => {
    // biome-ignore lint/suspicious/noUndeclaredEnvVars: the test points storage at its own temporary root.
    previousRoot = process.env.TASKDESK_STORAGE_FILESYSTEM_ROOT;
    root = mkdtempSync(join(tmpdir(), "taskdesk-portal-storage-"));
    process.env.TASKDESK_STORAGE_FILESYSTEM_ROOT = root;
  });
  afterAll(() => {
    if (previousRoot === undefined)
      // biome-ignore lint/suspicious/noUndeclaredEnvVars: the test points storage at its own temporary root.
      delete process.env.TASKDESK_STORAGE_FILESYSTEM_ROOT;
    else process.env.TASKDESK_STORAGE_FILESYSTEM_ROOT = previousRoot;
    rmSync(root, { recursive: true, force: true });
  });

  const pathOf = (url: string) => {
    const parsed = new URL(url);
    return `${parsed.pathname}${parsed.search}`;
  };
  const put = (
    app: ReturnType<typeof createApp>["app"],
    url: string,
    host = PORTAL_HOST,
    body = "hello",
  ) =>
    app.request(pathOf(url), {
      method: "PUT",
      headers: { host, "content-type": "application/pdf" },
      body,
    });

  it("uploads a portal submission attachment through the portal origin and downloads it only through a person-bound link", async () => {
    const { app } = createApp();
    const upload = createPortalAttachmentUploadUrl(
      SUBMISSION_KEY,
      "application/pdf",
      1024,
      "person-a",
      `${PORTAL}/api`,
    );
    const generic = createAttachmentUploadUrl(
      SUBMISSION_KEY,
      "application/pdf",
      1024,
      `${PORTAL}/api`,
    );
    expect((await put(app, generic.uploadUrl)).status).toBe(404);
    const stored = await put(app, upload.uploadUrl);
    expect(stored.status).toBe(204);
    expect(readFileSync(join(root, SUBMISSION_KEY), "utf8")).toBe("hello");

    downloadReach.key = SUBMISSION_KEY;
    downloadReach.size = 5;
    const bound = await app.request(
      pathOf(
        createPortalDownloadV2({
          scope: "submission",
          ref: "SUB-1",
          id: "att1",
          personId: "person-a",
          apiBaseUrl: `${PORTAL}/api`,
        }),
      ),
      { headers: { host: PORTAL_HOST } },
    );
    expect(bound.status).toBe(200);
    expect(await bound.text()).toBe("hello");

    // The old unbound link for the same key is refused on the portal host before the handler,
    // and still serves staff on the agent host.
    const unbound = pathOf(
      createAttachmentDownloadUrl(
        SUBMISSION_KEY,
        "report.pdf",
        `${PORTAL}/api`,
      ),
    );
    expect(
      (await app.request(unbound, { headers: { host: PORTAL_HOST } })).status,
    ).toBe(404);
    const agent = await app.request(unbound, {
      headers: { host: "localhost:5173" },
    });
    expect(agent.status).toBe(200);
    expect(await agent.text()).toBe("hello");
  });

  it("keeps the token binding: another key, a larger body and a bad token are refused", async () => {
    const { app } = createApp();
    const upload = createPortalAttachmentUploadUrl(
      SUBMISSION_KEY,
      "application/pdf",
      4,
      "person-a",
      `${PORTAL}/api`,
    );
    try {
      sessionPerson.id = "person-b";
      expect((await put(app, upload.uploadUrl)).status).toBe(400);
      sessionPerson.id = null;
      expect((await put(app, upload.uploadUrl)).status).toBe(401);
    } finally {
      sessionPerson.id = "person-a";
    }
    const swapped = new URL(upload.uploadUrl);
    swapped.searchParams.set("key", OTHER_SUBMISSION_KEY);
    expect((await put(app, swapped.toString())).status).toBe(400);
    expect(existsSync(join(root, OTHER_SUBMISSION_KEY))).toBe(false);

    const tooLarge = await put(app, upload.uploadUrl, PORTAL_HOST, "12345678");
    expect(tooLarge.status).toBe(400);

    const forged = new URL(upload.uploadUrl);
    forged.searchParams.set("token", "x".repeat(43));
    expect((await put(app, forged.toString())).status).toBe(400);
  });

  it("refuses an agent/work-item token and every non-submission key on the portal host", async () => {
    const { app } = createApp();
    const agentToken = createAttachmentUploadUrl(
      WORK_ITEM_KEY,
      "application/pdf",
      1024,
      `${AGENT}/api`,
    );
    // Valid token, wrong host: denied before the handler, nothing written.
    const refused = await put(app, agentToken.uploadUrl);
    expect(refused.status).toBe(404);
    expect(existsSync(join(root, WORK_ITEM_KEY))).toBe(false);
    const download = await app.request(
      pathOf(
        createAttachmentDownloadUrl(WORK_ITEM_KEY, "agent.pdf", `${AGENT}/api`),
      ),
      { headers: { host: PORTAL_HOST } },
    );
    expect(download.status).toBe(404);

    for (const key of [
      "workspace/ws1/submission/sub1/attachment/att1/../../../x.pdf",
      "workspace/ws1/submission/sub1/x.pdf",
      "other/key.pdf",
    ]) {
      const url = createAttachmentUploadUrl(
        key,
        "application/pdf",
        1024,
        `${PORTAL}/api`,
      );
      expect((await put(app, url.uploadUrl)).status, key).toBe(404);
    }
  });

  const FINAL_KEY =
    "workspace/ws1/submission/sub1/attachment/att1/final/k3x9q2m7z1a8b4c6d0e5f2g1-report.pdf";
  /** A person-bound portal download link for `key`, minted for `person-a`. */
  const download = (
    app: ReturnType<typeof createApp>["app"],
    key: string,
    host = PORTAL_HOST,
    method = "GET",
  ) => {
    downloadReach.key = key;
    downloadReach.size = 15;
    return app.request(
      pathOf(
        createPortalDownloadV2({
          scope: "submission",
          ref: "SUB-1",
          id: "att1",
          personId: "person-a",
          apiBaseUrl: `${PORTAL}/api`,
        }),
      ),
      { method, headers: { host } },
    );
  };

  it("downloads a finalized portal submission attachment (final/<token>-<file>) on the portal host only for its person", async () => {
    const { app } = createApp();
    mkdirSync(dirname(join(root, FINAL_KEY)), { recursive: true });
    writeFileSync(join(root, FINAL_KEY), "finalized bytes");
    const response = await download(app, FINAL_KEY);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("finalized bytes");
    const head = await download(app, FINAL_KEY, PORTAL_HOST, "HEAD");
    expect(head.status).toBe(200);
    expect((await head.arrayBuffer()).byteLength).toBe(0);
    expect(head.headers.get("content-length")).toBe("15");
    for (const [range, expected, contentRange] of [
      ["bytes=1-999999999999999999999999", "inalized bytes", "bytes 1-14/15"],
      ["bytes=-999999999999999999999999", "finalized bytes", "bytes 0-14/15"],
    ] as const) {
      const url = createPortalDownloadV2({
        scope: "submission",
        ref: "SUB-1",
        id: "att1",
        personId: "person-a",
        apiBaseUrl: `${PORTAL}/api`,
      });
      const response = await app.request(pathOf(url), {
        headers: { host: PORTAL_HOST, range },
      });
      expect(response.status, range).toBe(206);
      expect(response.headers.get("content-range")).toBe(contentRange);
      expect(await response.text()).toBe(expected);
    }
    // Another signed-in customer, and no portal session at all.
    try {
      sessionPerson.id = "person-b";
      expect((await download(app, FINAL_KEY)).status).toBe(400);
      sessionPerson.id = null;
      expect((await download(app, FINAL_KEY)).status).toBe(401);
    } finally {
      sessionPerson.id = "person-a";
    }
    // The agent host does not serve the portal-bound route.
    expect((await download(app, FINAL_KEY, "localhost:5173")).status).toBe(404);
    // The unbound generic link, GET or HEAD, is refused on the portal host.
    for (const method of ["GET", "HEAD"])
      expect(
        (
          await app.request(
            pathOf(
              createAttachmentDownloadUrl(
                FINAL_KEY,
                "report.pdf",
                `${PORTAL}/api`,
              ),
            ),
            { method, headers: { host: PORTAL_HOST } },
          )
        ).status,
        method,
      ).toBe(404);
  });

  it("refuses finalized-key lookalikes on the portal host (traversal, prefix, extra segments, separators)", async () => {
    const { app } = createApp();
    const token = "k3x9q2m7z1a8b4c6d0e5f2g1";
    for (const key of [
      `workspace/ws1/submission/sub1/attachment/att1/final/${token}-../../x.pdf`,
      `workspace/ws1/submission/sub1/attachment/att1/final/../${token}-x.pdf`,
      `other/ws1/submission/sub1/attachment/att1/final/${token}-x.pdf`,
      `workspace/ws1/submission/sub1/attachment/att1/final/${token}-x.pdf/extra`,
      `workspace/ws1/submission/sub1/attachment/att1/final/extra/${token}-x.pdf`,
      `workspace/ws1/submission/sub1/attachment/att1/final/${token}.pdf`,
      "workspace/ws1/submission/sub1/attachment/att1/final/UPPER-x.pdf",
      `workspace/ws1/submission/sub1/attachment/att1/final/${token}-x%2Fy.pdf`,
      `workspace/ws1/submission/sub1/attachment/att1/final/${token}-x\\y.pdf`,
      `/workspace/ws1/submission/sub1/attachment/att1/final/${token}-x.pdf`,
    ]) {
      expect((await download(app, key)).status, key).toBe(404);
    }
    // A finalized key is never admitted for upload on the portal host.
    const upload = createPortalAttachmentUploadUrl(
      FINAL_KEY,
      "application/pdf",
      1024,
      "person-a",
      `${PORTAL}/api`,
    );
    expect((await put(app, upload.uploadUrl)).status).toBe(404);
  });

  it("keeps the rest of the storage surface and the agent host unchanged", async () => {
    const { app } = createApp();
    const upload = createAttachmentUploadUrl(
      SUBMISSION_KEY,
      "application/pdf",
      1024,
      `${PORTAL}/api`,
    );
    // Wrong method on the upload path, and the task-image upload route, stay denied.
    const wrongMethod = await app.request(pathOf(upload.uploadUrl), {
      method: "GET",
      headers: { host: PORTAL_HOST },
    });
    expect(wrongMethod.status).toBe(404);
    const taskImage = await app.request(
      "/api/storage/filesystem-upload?key=a",
      {
        method: "PUT",
        headers: { host: PORTAL_HOST },
        body: "x",
      },
    );
    expect(taskImage.status).toBe(404);
    // The agent host still accepts a valid agent token as before.
    const agent = createAttachmentUploadUrl(
      WORK_ITEM_KEY,
      "application/pdf",
      1024,
      `${AGENT}/api`,
    );
    expect((await put(app, agent.uploadUrl, "localhost:5173")).status).toBe(
      204,
    );
  });

  it("rejects old generic submission uploads with consecutive dots on the agent host", async () => {
    const { app } = createApp();
    const oldKey = SUBMISSION_KEY.replace("form.pdf", "form..final.pdf");
    const old = createAttachmentUploadUrl(
      oldKey,
      "application/pdf",
      1024,
      `${AGENT}/api`,
    );
    expect((await put(app, old.uploadUrl, "localhost:5173")).status).toBe(400);
  });

  it("uploads the way the portal page does (plain fetch, File body, image/png) once a storage root exists", async () => {
    const { app } = createApp();
    const png = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0,
    ]);
    const file = new File([png], "evidence.png", { type: "image/png" });
    const key = "workspace/ws1/submission/sub1/attachment/att9/evidence.png";
    const signed = createPortalAttachmentUploadUrl(
      key,
      file.type,
      1_000_000,
      "person-a",
      `${PORTAL}/api`,
    );
    const clientPut = () =>
      app.request(pathOf(signed.uploadUrl), {
        method: "PUT",
        headers: {
          host: PORTAL_HOST,
          origin: PORTAL,
          cookie: "__Host-tdk_portal_session=signed",
          ...signed.headers,
        },
        body: file,
      });

    const ok = await clientPut();
    expect(ok.status).toBe(204);
    expect(new Uint8Array(readFileSync(join(root, key)))).toEqual(png);

    // A host-run API without TASKDESK_STORAGE_FILESYSTEM_ROOT falls back to the Docker
    // path /app/data/attachments; the missing root surfaces as the generic 400 the real
    // browser run saw. The e2e fixture must therefore always provide a writable root.
    // biome-ignore lint/suspicious/noUndeclaredEnvVars: the test points storage at its own temporary root.
    const configured = process.env.TASKDESK_STORAGE_FILESYSTEM_ROOT;
    process.env.TASKDESK_STORAGE_FILESYSTEM_ROOT = join(root, "does-not-exist");
    try {
      const missingRoot = await clientPut();
      expect(missingRoot.status).toBe(400);
      expect(await missingRoot.text()).toBe("Upload failed.");
    } finally {
      process.env.TASKDESK_STORAGE_FILESYSTEM_ROOT = configured;
    }
  });

  it("refuses portal attachment upload when the customer organisation portal flag is off", async () => {
    const { app } = createApp();
    const key = "workspace/ws1/submission/sub1/attachment/att10/report.pdf";
    const signed = createPortalAttachmentUploadUrl(
      key,
      "application/pdf",
      1_000_000,
      "person-a",
      `${PORTAL}/api`,
    );
    portalState.userState = "off";
    try {
      const res = await app.request(pathOf(signed.uploadUrl), {
        method: "PUT",
        headers: {
          host: PORTAL_HOST,
          origin: PORTAL,
          cookie: "__Host-tdk_portal_session=signed",
          ...signed.headers,
        },
        body: new Uint8Array([1, 2, 3]),
      });
      expect(res.status).toBe(404);
    } finally {
      portalState.userState = null;
    }
  });

  it("rejects filesystem-download when filename query parameter is tampered", async () => {
    const { app } = createApp();
    const url = new URL(
      createAttachmentDownloadUrl(WORK_ITEM_KEY, "invoice.pdf", `${AGENT}/api`),
    );
    url.searchParams.set("filename", "update.exe");
    const res = await app.request(`${url.pathname}${url.search}`, {
      headers: { host: "localhost:5173" },
    });
    expect(res.status).toBe(400);
  });
});
