import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  brotliCompressSync,
  brotliDecompressSync,
  gunzipSync,
} from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createApp,
  resolvePort,
  resolveStaticRoot,
} from "../../apps/api/src/index";

describe("resolvePort", () => {
  it("uses the documented default when TASKDESK_PORT is unset", () => {
    expect(resolvePort(undefined)).toEqual({ port: 5173, invalid: false });
  });

  it("accepts a valid port", () => {
    expect(resolvePort("8080")).toEqual({ port: 8080, invalid: false });
  });

  it("accepts the boundary port 65535", () => {
    expect(resolvePort("65535")).toEqual({ port: 65535, invalid: false });
  });

  it("accepts the boundary port 1", () => {
    expect(resolvePort("1")).toEqual({ port: 1, invalid: false });
  });

  it("falls back and flags invalid for 0", () => {
    expect(resolvePort("0")).toEqual({ port: 5173, invalid: true });
  });

  it("falls back and flags invalid for a negative number", () => {
    expect(resolvePort("-1")).toEqual({ port: 5173, invalid: true });
  });

  it("falls back and flags invalid for a port above 65535", () => {
    expect(resolvePort("65536")).toEqual({ port: 5173, invalid: true });
  });

  it("falls back and flags invalid for a very large number", () => {
    expect(resolvePort("4294967296")).toEqual({ port: 5173, invalid: true });
  });

  it("falls back and flags invalid for a non-numeric string", () => {
    expect(resolvePort("not-a-port")).toEqual({ port: 5173, invalid: true });
  });

  it("falls back and flags invalid for an empty string", () => {
    expect(resolvePort("")).toEqual({ port: 5173, invalid: true });
  });

  it("falls back and flags invalid for a float", () => {
    expect(resolvePort("5173.5")).toEqual({ port: 5173, invalid: true });
  });

  it("does not flag invalid when the raw value already equals the default", () => {
    expect(resolvePort("5173")).toEqual({ port: 5173, invalid: false });
  });
});

describe("resolveStaticRoot", () => {
  it("returns undefined when no candidate contains an index.html", () => {
    const emptyDir = mkdtempSync(join(tmpdir(), "taskdesk-static-empty-"));
    try {
      expect(
        resolveStaticRoot([
          join(tmpdir(), "taskdesk-definitely-does-not-exist"),
          emptyDir,
        ]),
      ).toBeUndefined();
    } finally {
      rmSync(emptyDir, { recursive: true, force: true });
    }
  });

  it("returns the first candidate that is a real build", () => {
    const buildDir = mkdtempSync(join(tmpdir(), "taskdesk-static-build-"));
    try {
      writeFileSync(join(buildDir, "index.html"), "<!doctype html>");
      expect(
        resolveStaticRoot([
          join(tmpdir(), "taskdesk-definitely-does-not-exist"),
          buildDir,
        ]),
      ).toBe(buildDir);
    } finally {
      rmSync(buildDir, { recursive: true, force: true });
    }
  });
});

const BIG_ASSET = "console.log('big-asset-marker');\n".repeat(100);

describe("static file serving", () => {
  let staticRoot: string;

  const requestAsAgent = (
    app: ReturnType<typeof createApp>["app"],
    path: string,
  ) => app.request(path, { headers: { host: "localhost:5173" } });
  let privateFile: string;

  beforeAll(() => {
    // A throwaway fixture standing in for `apps/web/dist`, so these tests
    // are deterministic regardless of whether the real web app has been
    // built in this environment.
    staticRoot = mkdtempSync(join(tmpdir(), "taskdesk-static-serving-"));
    privateFile = join(
      staticRoot,
      "..",
      "taskdesk-private-outside-static-root.txt",
    );
    mkdirSync(join(staticRoot, "assets"), { recursive: true });
    writeFileSync(
      join(staticRoot, "index.html"),
      "<!doctype html><title>index-marker</title>",
    );
    writeFileSync(
      join(staticRoot, "assets", "app.js"),
      "console.log('asset-marker');",
    );
    // Build output names: `assets/[name]-[hash][extname]` (apps/web/vite.config.ts).
    writeFileSync(
      join(staticRoot, "assets", "work-route-Bq3x_9Zk.js"),
      "console.log('hashed-asset-marker');",
    );
    mkdirSync(join(staticRoot, "assets", "pdf-preview"), { recursive: true });
    writeFileSync(
      join(staticRoot, "assets", "pdf-preview", "viewer-Dk2-7aQp.js"),
      "console.log('pdf-preview-marker');",
    );
    writeFileSync(join(staticRoot, "favicon-96x96.png"), "png-marker");
    writeFileSync(privateFile, "private-marker");
    // Above Hono compress()'s 1 KiB threshold, so the gzip fallback is really exercised.
    writeFileSync(join(staticRoot, "assets", "big-Aa1_Bb2c.js"), BIG_ASSET);
    writeFileSync(
      join(staticRoot, "assets", "big-Aa1_Bb2c.js.br"),
      brotliCompressSync(BIG_ASSET),
    );
    // A precompressed sibling, as the web build emits it (apps/web/vite/precompress-assets.mjs).
    writeFileSync(
      join(staticRoot, "assets", "work-route-Bq3x_9Zk.js.br"),
      brotliCompressSync("console.log('hashed-asset-marker');"),
    );
  });

  afterAll(() => {
    rmSync(staticRoot, { recursive: true, force: true });
    rmSync(privateFile, { force: true });
  });

  it("serves a real static asset with a reasonable content-type", async () => {
    const { app } = createApp({ staticRoot });

    const response = await requestAsAgent(app, "/assets/app.js");

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("javascript");
    await expect(response.text()).resolves.toContain("asset-marker");
  });

  it("caches content-hashed build assets as immutable for GET and HEAD", async () => {
    const { app } = createApp({ staticRoot });

    for (const method of ["GET", "HEAD"]) {
      for (const path of [
        "/assets/work-route-Bq3x_9Zk.js",
        "/assets/pdf-preview/viewer-Dk2-7aQp.js",
      ]) {
        const response = await app.request(path, {
          method,
          headers: { host: "localhost:5173" },
        });
        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe(
          "public, max-age=31536000, immutable",
        );
      }
    }
    // The PDF preview's cross-origin asset headers survive the cache header.
    const preview = await requestAsAgent(
      app,
      "/assets/pdf-preview/viewer-Dk2-7aQp.js",
    );
    expect(preview.headers.get("cross-origin-resource-policy")).toBe(
      "cross-origin",
    );
    await expect(preview.text()).resolves.toContain("pdf-preview-marker");
  });

  it("caches a byte-range response for a content-hashed asset as immutable", async () => {
    const { app } = createApp({ staticRoot });

    const response = await app.request("/assets/work-route-Bq3x_9Zk.js", {
      headers: { host: "localhost:5173", range: "bytes=0-6" },
    });
    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toMatch(/^bytes 0-6\//u);
    await expect(response.text()).resolves.toBe("console");
    expect(response.headers.get("cache-control")).toBe(
      "public, max-age=31536000, immutable",
    );
  });

  it("serves the precompressed brotli sibling to a client that accepts br", async () => {
    const { app } = createApp({ staticRoot });

    const response = await app.request("/assets/work-route-Bq3x_9Zk.js", {
      headers: { host: "localhost:5173", "accept-encoding": "gzip, br" },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-encoding")).toBe("br");
    expect(response.headers.get("vary")).toContain("Accept-Encoding");
    expect(response.headers.get("content-type")).toContain("javascript");
    expect(response.headers.get("cache-control")).toBe(
      "public, max-age=31536000, immutable",
    );
    // Decoded exactly once: a second encoding on top would not decompress to the source.
    expect(
      brotliDecompressSync(
        Buffer.from(await response.arrayBuffer()),
      ).toString(),
    ).toBe("console.log('hashed-asset-marker');");
  });

  it("serves gzip or identity, never brotli, to a client that does not accept br", async () => {
    const { app } = createApp({ staticRoot });

    for (const [acceptEncoding, expected] of [
      ["gzip", "gzip"],
      ["br;q=0, gzip", "gzip"],
      ["identity", null],
    ] as const) {
      const response = await app.request("/assets/big-Aa1_Bb2c.js", {
        headers: { host: "localhost:5173", "accept-encoding": acceptEncoding },
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-encoding")).toBe(expected);
      expect(response.headers.get("content-type")).toContain("javascript");
      // `app.request` does not decode, so gzip is undone by hand.
      const bytes = Buffer.from(await response.arrayBuffer());
      expect((expected ? gunzipSync(bytes) : bytes).toString()).toBe(BIG_ASSET);
    }
  });

  it("falls back to the plain file when no .br exists, and never compresses HTML as br", async () => {
    const { app } = createApp({ staticRoot });
    const headers = { host: "localhost:5173", "accept-encoding": "br" };

    const noSibling = await app.request("/assets/app.js", { headers });
    expect(noSibling.status).toBe(200);
    expect(noSibling.headers.get("content-encoding")).not.toBe("br");
    await expect(noSibling.text()).resolves.toContain("asset-marker");

    const html = await app.request("/", { headers });
    expect(html.status).toBe(200);
    expect(html.headers.get("content-encoding")).not.toBe("br");
    await expect(html.text()).resolves.toContain("index-marker");
  });

  it("never marks HTML, unhashed files or missing assets as immutable", async () => {
    const { app } = createApp({ staticRoot });

    for (const path of ["/", "/index.html", "/projects/some-project-id"]) {
      const response = await requestAsAgent(app, path);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/html");
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
    for (const path of ["/assets/app.js", "/favicon-96x96.png"]) {
      const response = await requestAsAgent(app, path);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control") ?? "").not.toContain(
        "immutable",
      );
    }
    const missing = await requestAsAgent(app, "/assets/missing-Bq3x_9Zk.js");
    expect(missing.status).toBe(404);
    expect(missing.headers.get("cache-control") ?? "").not.toContain(
      "immutable",
    );
  });

  it("falls back to index.html for an unmatched non-API route", async () => {
    const { app } = createApp({ staticRoot });

    const response = await requestAsAgent(app, "/projects/some-project-id");

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    await expect(response.text()).resolves.toContain("index-marker");
  });

  it("never falls back to index.html for an unmatched API-prefixed route", async () => {
    const { app } = createApp({ staticRoot });

    const response = await requestAsAgent(
      app,
      "/api/this-route-does-not-exist",
    );

    // The app-wide `/api/*` guard (apps/api/src/index.ts's `api.use("*", ...)`)
    // authenticates before routing can even decide "not found", so an
    // unauthenticated request to an unmatched API path 401s rather than
    // 404ing — verified against the real app rather than assumed. Either
    // way, the important thing this proves is what did NOT happen: the
    // static-serving fallback never touched this request.
    expect(response.status).toBe(401);
    expect(response.headers.get("content-type")).not.toContain("text/html");
    await expect(response.text()).resolves.not.toContain("index-marker");
  });

  it("404s a genuinely missing asset instead of serving index.html", async () => {
    const { app } = createApp({ staticRoot });

    const response = await requestAsAgent(app, "/assets/does-not-exist.js");

    expect(response.status).toBe(404);
    await expect(response.text()).resolves.not.toContain("index-marker");
  });

  it("does not serve private bytes through encoded traversal or obfuscated asset paths", async () => {
    const { app } = createApp({ staticRoot });

    for (const path of [
      "/%2e%2e/taskdesk-private-outside-static-root.txt",
      "/assets/%2Fapp.js",
      "/static/%61dmin/private.js",
    ]) {
      const response = await requestAsAgent(app, path);
      const body = await response.text();
      expect(body).not.toContain("private-marker");
      expect(body).not.toContain("asset-marker");
    }
  });

  it("keeps malformed API asset paths behind the authenticated API router", async () => {
    const { app } = createApp({ staticRoot });

    for (const path of ["/api/%2Fapp.js", "/api/%61dmin/private.js"]) {
      const response = await requestAsAgent(app, path);
      expect(response.status).toBe(401);
      expect(response.headers.get("content-type")).not.toContain("text/html");
      await expect(response.text()).resolves.not.toContain("index-marker");
    }
  });

  it("skips static serving gracefully when no build is found, without crashing", async () => {
    const missingRoot = join(tmpdir(), "taskdesk-static-missing-build");

    const { app } = createApp({ staticRoot: missingRoot });

    const response = await requestAsAgent(app, "/projects/some-project-id");

    expect(response.status).toBe(503);
  });
});
