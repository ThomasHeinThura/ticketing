import { createReadStream } from "node:fs";
import { readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { brotliCompressSync, constants } from "node:zlib";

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
    if (entry.isDirectory()) yield* walk(full);
    else if (entry.isFile()) yield full;
  }
}

/**
 * Writes `<file>.br` (quality 11) beside every compressible file under `directory`. A `.br` that
 * is not smaller than its source is not kept, so a serving layer never picks a worse encoding.
 * Returns the sources that got a `.br`.
 */
export async function precompressDirectory(directory) {
  const written = [];
  for await (const file of walk(directory)) {
    if (!CONTENT_TYPES.has(path.extname(file))) continue;
    const source = await readFile(file);
    const compressed = brotliCompressSync(source, {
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
    try {
      if (req.method !== "GET" && req.method !== "HEAD") return next();
      const pathname = decodeURIComponent(
        new URL(req.url ?? "/", "http://localhost").pathname,
      );
      const contentType = CONTENT_TYPES.get(path.extname(pathname));
      const file = path.join(resolvedRoot, pathname);
      if (!contentType || !file.startsWith(resolvedRoot + path.sep))
        return next();
      res.setHeader("Vary", "Accept-Encoding");
      if (!acceptsBrotli(req.headers["accept-encoding"])) return next();
      const info = await stat(`${file}.br`).catch(() => undefined);
      if (!info?.isFile()) return next();
      res.statusCode = 200;
      res.setHeader("Content-Type", contentType);
      res.setHeader("Content-Encoding", "br");
      res.setHeader("Content-Length", info.size);
      if (req.method === "HEAD") return res.end();
      createReadStream(`${file}.br`).pipe(res);
    } catch {
      next();
    }
  };
}
