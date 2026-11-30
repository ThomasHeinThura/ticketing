import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { brotliDecompressSync } from "node:zlib";
import {
  acceptsBrotli,
  brotliStaticMiddleware,
  precompressDirectory,
} from "../../../apps/web/vite/precompress-assets.mjs";

const SCRIPT = `console.log(${JSON.stringify("x".repeat(400))});`;

describe("precompressDirectory", () => {
  const root = mkdtempSync(path.join(tmpdir(), "precompress-"));
  after(() => rmSync(root, { recursive: true, force: true }));

  it("writes .br only for compressible text assets, and only when smaller", async () => {
    mkdirSync(path.join(root, "assets"));
    writeFileSync(path.join(root, "assets", "app.js"), SCRIPT);
    writeFileSync(
      path.join(root, "assets", "app.css"),
      "a{color:red}".repeat(50),
    );
    writeFileSync(path.join(root, "assets", "app.js.map"), SCRIPT);
    writeFileSync(path.join(root, "assets", "font.woff2"), SCRIPT);
    writeFileSync(path.join(root, "assets", "logo.png"), SCRIPT);
    writeFileSync(path.join(root, "index.html"), SCRIPT);
    writeFileSync(path.join(root, "tiny.json"), "{}");
    mkdirSync(path.join(root, ".vite"));
    writeFileSync(path.join(root, ".vite", "manifest.json"), SCRIPT);

    const written = await precompressDirectory(root);

    assert.deepEqual(written.map((file) => path.relative(root, file)).sort(), [
      "assets/app.css",
      "assets/app.js",
    ]);
    assert.ok(existsSync(path.join(root, "assets", "app.js.br")));
    for (const skipped of [
      "assets/app.js.map.br",
      "assets/font.woff2.br",
      "assets/logo.png.br",
      "index.html.br",
      "tiny.json.br",
      ".vite/manifest.json.br",
    ])
      assert.equal(existsSync(path.join(root, skipped)), false, skipped);
  });
});

describe("acceptsBrotli", () => {
  it("honours listed encodings and q=0", () => {
    assert.equal(acceptsBrotli("gzip, deflate, br, zstd"), true);
    assert.equal(acceptsBrotli("br;q=0.8, gzip"), true);
    assert.equal(acceptsBrotli("br;q=0, gzip"), false);
    assert.equal(acceptsBrotli("gzip"), false);
    assert.equal(acceptsBrotli("identity"), false);
    assert.equal(acceptsBrotli(undefined), false);
  });
});

describe("brotliStaticMiddleware", () => {
  const root = mkdtempSync(path.join(tmpdir(), "brotli-middleware-"));
  let server;
  let port;

  before(async () => {
    mkdirSync(path.join(root, "assets"));
    writeFileSync(path.join(root, "assets", "app.js"), SCRIPT);
    writeFileSync(path.join(root, "assets", "plain.js"), SCRIPT);
    await precompressDirectory(root);
    rmSync(path.join(root, "assets", "plain.js.br"), { force: true });
    const middleware = brotliStaticMiddleware(root);
    server = createServer((req, res) => {
      // As Vite preview's cors middleware does before ours runs.
      res.setHeader("Vary", "Origin");
      return middleware(req, res, () => {
        res.statusCode = 299;
        res.end("next");
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = server.address().port;
  });
  after(() => {
    server.close();
    rmSync(root, { recursive: true, force: true });
  });

  const get = (urlPath, headers = {}, method = "GET") =>
    new Promise((resolve, reject) => {
      request(
        { host: "127.0.0.1", port, path: urlPath, method, headers },
        (res) => {
          const chunks = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("end", () => resolve({ res, body: Buffer.concat(chunks) }));
        },
      )
        .on("error", reject)
        .end();
    });

  it("answers br with the right headers and a single encoding", async () => {
    const { res, body } = await get("/assets/app.js", {
      "accept-encoding": "gzip, br",
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["content-encoding"], "br");
    assert.match(res.headers["content-type"], /javascript/u);
    assert.match(res.headers.vary, /Origin/u);
    assert.match(res.headers.vary, /Accept-Encoding/u);
    assert.equal(Number(res.headers["content-length"]), body.length);
    assert.equal(brotliDecompressSync(body).toString(), SCRIPT);
  });

  it("answers HEAD with headers and no body", async () => {
    const { res, body } = await get(
      "/assets/app.js",
      { "accept-encoding": "br" },
      "HEAD",
    );
    assert.equal(res.headers["content-encoding"], "br");
    assert.equal(body.length, 0);
  });

  it("hands gzip, identity, a missing .br, other types and traversal to next()", async () => {
    for (const [urlPath, headers] of [
      ["/assets/app.js", { "accept-encoding": "gzip" }],
      ["/assets/app.js", {}],
      ["/assets/plain.js", { "accept-encoding": "br" }],
      ["/index.html", { "accept-encoding": "br" }],
      ["/assets/..%2f..%2fsecret.js", { "accept-encoding": "br" }],
    ]) {
      const { res, body } = await get(urlPath, headers);
      assert.equal(res.statusCode, 299, urlPath);
      assert.equal(body.toString(), "next");
      assert.equal(res.headers["content-encoding"], undefined);
    }
  });

  it("adds Vary once a .br exists, even when it falls through, and keeps Vary: Origin", async () => {
    const { res } = await get("/assets/app.js", { "accept-encoding": "gzip" });
    assert.equal(res.statusCode, 299);
    assert.match(res.headers.vary, /Origin/u);
    assert.match(res.headers.vary, /Accept-Encoding/u);
    const plain = await get("/assets/plain.js", { "accept-encoding": "br" });
    assert.equal(plain.res.headers.vary, "Origin");
  });

  it("serves the plain file when the .br cannot be opened after stat", async (t) => {
    if (process.getuid?.() === 0) return t.skip("root ignores file modes");
    const br = path.join(root, "assets", "app.js.br");
    chmodSync(br, 0o000);
    try {
      const { res, body } = await get("/assets/app.js", {
        "accept-encoding": "br",
      });
      assert.equal(res.statusCode, 299);
      assert.equal(body.toString(), "next");
      assert.equal(res.headers["content-encoding"], undefined);
    } finally {
      chmodSync(br, 0o644);
    }
  });
});
