import { open, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { brotliCompress, constants } from "node:zlib";

const brotliCompressAsync = promisify(brotliCompress);

/**
 * Built assets worth a `.br` sibling. `.html` is left out on purpose: the API injects a per-request
 * CSP nonce into every document, which needs the plain bytes. Source maps never ship. Already
 * compressed formats (png, jpg, woff2, zip) are not listed, so they are never touched.
 */
const CONTENT_TYPES = new Map([
  [".js", "text/javascript; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".svg", "image/svg+xml"],
  [".json", "application/json"],
  [".webmanifest", "application/manifest+json"],
  [".wasm", "application/wasm"],
]);

async function* walk(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    // `.vite` holds build metadata the product never serves.
    if (entry.isDirectory()) {
      if (entry.name !== ".vite") yield* walk(full);
    } else if (entry.isFile()) yield full;
  }
}

/**
 * Writes `<file>.br` (quality 11) beside every compressible file under `directory`, a few at a
 * time on the libuv pool. A `.br` that is not smaller than its source is not kept, so a serving
 * layer never picks a worse encoding. Returns the sources that got a `.br`.
 */
export async function precompressDirectory(directory) {
  const files = [];
  for await (const file of walk(directory))
    if (CONTENT_TYPES.has(path.extname(file))) files.push(file);
  const written = [];
  let next = 0;
  const worker = async () => {
    while (next < files.length) {
      const file = files[next++];
      const source = await readFile(file);
      const compressed = await brotliCompressAsync(source, {
        params: {
          [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY,
          [constants.BROTLI_PARAM_SIZE_HINT]: source.length,
        },
      });
      if (compressed.length < source.length) {
        await writeFile(`${file}.br`, compressed);
        written.push(file);
      } else {
        await rm(`${file}.br`, { force: true });
      }
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(availableParallelism(), files.length) },
      worker,
    ),
  );
  return written;
}

/** True when the Accept-Encoding header allows brotli (listed, with a quality above zero). */
export function acceptsBrotli(header) {
  if (!header) return false;
  return header.split(",").some((part) => {
    const [token, ...params] = part.trim().split(";");
    if (token.trim().toLowerCase() !== "br") return false;
    const quality = params
      .map((param) => param.trim().match(/^q=([0-9.]+)$/iu))
      .find(Boolean);
    return !quality || Number(quality[1]) > 0;
  });
}

/**
 * Connect-style middleware for the G11 harness (`vite preview`): answers with the `.br` sibling
 * the product's static server would pick, and calls `next()` for everything else (gzip, identity,
 * a missing `.br`), so the preview server's own handling is unchanged.
 */
export function brotliStaticMiddleware(root) {
  const resolvedRoot = path.resolve(root);
  return async (req, res, next) => {
    /** @type {import("node:fs/promises").FileHandle | undefined} */
    let handle;
    try {
      if (req.method !== "GET" && req.method !== "HEAD") return next();
      const pathname = decodeURIComponent(
        new URL(req.url ?? "/", "http://localhost").pathname,
      );
      const contentType = CONTENT_TYPES.get(path.extname(pathname));
      const file = path.join(resolvedRoot, pathname);
      if (!contentType || !file.startsWith(resolvedRoot + path.sep))
        return next();
      // Open before touching headers: a .br that vanishes or is unreadable falls through to the plain file.
      handle = await open(`${file}.br`).catch(() => undefined);
      const info = await handle?.stat();
      if (!handle || !info?.isFile()) return next();
      // Set once a `.br` exists, even for a client that gets the plain file, so caches key on it.
      // Append, never replace: the preview server's cors middleware already sets `Vary: Origin`.
      const vary = String(res.getHeader("Vary") ?? "");
      if (!/(?:^|,)\s*(?:accept-encoding|\*)\s*(?:,|$)/iu.test(vary))
        res.setHeader(
          "Vary",
          vary ? `${vary}, Accept-Encoding` : "Accept-Encoding",
        );
      if (!acceptsBrotli(req.headers["accept-encoding"])) return next();
      const stream = handle.createReadStream();
      handle = undefined;
      res.statusCode = 200;
      res.setHeader("Content-Type", contentType);
      res.setHeader("Content-Encoding", "br");
      res.setHeader("Content-Length", info.size);
      if (req.method === "HEAD") {
        stream.destroy();
        return res.end();
      }
      await pipeline(stream, res);
    } catch (error) {
      // Headers already sent: the stream failed mid-body, so end the connection rather than
      // falling through to a second response.
      if (res.headersSent) res.destroy(error);
      else if (res.destroyed || res.writableEnded) return;
      else {
        // Fall through to the plain file, so drop the brotli headers set above.
        for (const name of [
          "Content-Encoding",
          "Content-Length",
          "Content-Type",
        ])
          res.removeHeader(name);
        next();
      }
    } finally {
      await handle?.close().catch(() => undefined);
    }
  };
}
