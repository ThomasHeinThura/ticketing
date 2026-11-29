/**
 * Storage-driver-agnostic types and pure helpers.
 *
 * Everything here is free of I/O and free of environment-variable reads, on purpose: it is
 * shared verbatim between `s3.ts` and `filesystem.ts` so the object-key shape, the
 * traversal-safety check on a finalized key, and the upload-size validation behave
 * identically no matter which backend is active. A driver module supplies only the config
 * (key prefix, max bytes) these functions take as explicit parameters — neither this file nor
 * its callers may read the environment here, because `check:env`
 * (scripts/ci/check-env.mjs) attributes every environment read to the literal file it
 * appears in, and centralizing those reads through a shared parameterized helper would turn
 * them into computed, unattributable reads in a file `configuration-reference.md` cannot
 * approve by name.
 */

import { createId } from "@paralleldrive/cuid2";

/**
 * PTM-06: a storage move whose outcome cannot be proven (S3 `CopyObject` that failed after the
 * request may have been applied). The final key may or may not exist, so the caller keeps its
 * durable cleanup intent instead of treating the call as settled. Only the S3 adapter throws it.
 */
export class FinalizeOutcomeUnknownError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "FinalizeOutcomeUnknownError";
  }
}

export const DEFAULT_MAX_IMAGE_UPLOAD_BYTES = 10 * 1024 * 1024;
export const DEFAULT_UPLOAD_URL_TTL_SECONDS = 300;
// `attachments.md` AT-5: "presigned with a five-minute lifetime". Same value as the
// upload TTL above, named separately so the two are free to diverge later without one
// constant secretly meaning two different things.
export const DEFAULT_DOWNLOAD_URL_TTL_SECONDS = 300;

/**
 * The base media type every upload check compares: parameters stripped, trimmed, lowercased,
 * `image/jpg` spelled `image/jpeg`. Presign, finalize, the stored type and the download handler
 * all go through this, so `image/png; charset=utf-8` can never be "generic" in one place and an
 * image in another.
 */
export function normalizeMimeType(contentType: string) {
  const base = (contentType.split(";")[0] ?? "").trim().toLowerCase();
  return base === "image/jpg" ? "image/jpeg" : base;
}

export function isImageContentType(contentType: string) {
  return normalizeMimeType(contentType) in IMAGE_MIME_EXTENSION;
}

/**
 * The key extension an image upload always gets: it comes from the content type validated at
 * presign, never from the client's filename, so the key itself binds the type finalize must sniff.
 */
const IMAGE_MIME_EXTENSION: Record<string, string> = {
  "image/apng": "apng",
  "image/avif": "avif",
  "image/gif": "gif",
  "image/heic": "heic",
  "image/heif": "heif",
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
};

export type UploadSurface = "description" | "comment";

export type TaskImageUploadContext = {
  workspaceId: string;
  projectId: string;
  taskId: string;
  surface: UploadSurface;
  filename: string;
  contentType: string;
  size: number;
  /**
   * The caller's validated configured public API origin. It is not derived from the
   * internal request URL, forwarded headers, or an unvalidated Host value. NOT expected to
   * already be normalized (no guaranteed `/api` suffix, may have a trailing slash): the
   * driver that uses this value normalizes it itself.
   *
   * `storage.s3` ignores this: a presigned S3 URL points at the S3 endpoint, never at this
   * API. `storage.filesystem` needs it, because its "presigned URL" is a route on this API
   * process itself, and this module has no Hono context of its own to read the request's
   * origin from.
   */
  apiBaseUrl?: string;
};

export type TaskImageUploadUrl = {
  key: string;
  uploadUrl: string;
  headers: Record<string, string>;
};

export type AssetObject = {
  body: unknown;
  contentType: string | undefined;
  contentLength: number | undefined;
  etag: string | undefined;
  lastModified: Date | undefined;
};

export function parseBoolean(value: string | undefined, fallback: boolean) {
  if (value === undefined || value.trim() === "") return fallback;
  return value.trim().toLowerCase() === "true";
}

export function parsePositiveInt(value: string | undefined, fallback: number) {
  const parsed = Number.parseInt(value?.trim() || "", 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return parsed;
}

export function sanitizePathSegment(value: string) {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/-{2,}/g, "-")
      .replace(/^-+|-+$/g, "") || "file"
  );
}

export function getFileExtension(filename: string) {
  const normalized = filename.trim();
  const extension = normalized.includes(".")
    ? normalized.split(".").pop() || ""
    : "";

  return sanitizePathSegment(extension).slice(0, 12);
}

export function buildObjectKeyPrefix(
  context: Omit<
    TaskImageUploadContext,
    "filename" | "contentType" | "size" | "apiBaseUrl"
  >,
) {
  const surfaceFolder =
    context.surface === "comment" ? "comments" : "descriptions";

  return [
    "workspace",
    sanitizePathSegment(context.workspaceId),
    "project",
    sanitizePathSegment(context.projectId),
    "task",
    sanitizePathSegment(context.taskId),
    surfaceFolder,
  ].join("/");
}

export function buildObjectKey(context: Omit<TaskImageUploadContext, "size">) {
  // An image extension on a key means "presigned as that image type"; a non-image upload never
  // carries one, whatever its filename says.
  const filenameExtension = getFileExtension(context.filename).toLowerCase();
  const extension =
    IMAGE_MIME_EXTENSION[normalizeMimeType(context.contentType)] ??
    (filenameExtension === "jpeg" ||
    Object.values(IMAGE_MIME_EXTENSION).includes(filenameExtension)
      ? ""
      : getFileExtension(context.filename));
  const objectKeyPrefix = buildObjectKeyPrefix(context);
  const timestamp = Date.now();
  const randomId = createId();

  const baseName = sanitizePathSegment(
    context.filename.replace(/\.[^/.]+$/, "") || "image",
  ).slice(0, 64);

  const fileName = extension
    ? `${baseName}-${timestamp}-${randomId}.${extension}`
    : `${baseName}-${timestamp}-${randomId}`;

  return `${objectKeyPrefix}/${fileName}`;
}

export function applyKeyPrefix(prefix: string, key: string) {
  if (!prefix) return key;
  const trimmed = prefix.replace(/\/+$/, "");
  return `${trimmed}/${key}`;
}

/**
 * The pure core of "does this finalized key belong to this task context". Both drivers expose
 * this as `assertTaskImageKeyMatchesContext(key, context)`, supplying their own `keyPrefix`
 * (S3's `S3_KEY_PREFIX`; the filesystem driver has none today, so it always passes `""`).
 *
 * The prefix alone is not enough: a suffix like `../../../workspace/victim/secret.png` would
 * still start with the right prefix textually. The suffix after the prefix must therefore be a
 * single safe path segment — no `/`, no leading `.` — so nothing can walk back out of the
 * task's own folder.
 */
export function matchesKeyContext(
  key: string,
  context: Omit<
    TaskImageUploadContext,
    "filename" | "contentType" | "size" | "apiBaseUrl"
  >,
  keyPrefix: string,
): boolean {
  const objectPrefix = buildObjectKeyPrefix(context);
  const fullPrefix = `${applyKeyPrefix(keyPrefix, objectPrefix)}/`;

  if (!key.startsWith(fullPrefix)) {
    return false;
  }

  const suffix = key.slice(fullPrefix.length);
  return /^[A-Za-z0-9._-]+$/.test(suffix) && !suffix.startsWith(".");
}

/**
 * Issue #28 (attachments), B2 security-review fix (2026-09-27): the presigned upload URL
 * `complete` validated stays valid (same key, same token) for the rest of its TTL, so
 * without this a second PUT after `complete` could silently replace already-checked bytes.
 * The fix moves the object to a key nothing presigned ever named, once `complete` accepts
 * it -- this is the pure, driver-independent derivation of that final key from the pending
 * one, so both drivers (and `complete-attachment.ts`) agree on the same transform without
 * duplicating it. A stray second PUT to the old presigned URL after this runs just creates
 * an orphaned object at the vacated pending key -- nothing ever serves from that key again,
 * since the attachment row's own `object_key` is updated to the new one in the same
 * transaction that marks it `ready`.
 *
 * N5 security-review fix (2026-09-28): this used to be a pure, deterministic function of
 * `pendingKey` alone, so two concurrent `complete` calls on the SAME attachment (same
 * pending key -- the row's `object_key` column does not change until whichever call wins
 * the transaction in `complete-attachment.ts`) derived the IDENTICAL final key. Both
 * `finalizeStorageObject` calls (on S3, both `CopyObject`) then landed at the same
 * destination: whichever call's own size/magic-byte check failed, or whichever lost the
 * `state = 'pending'` row race, deleted "its own" final object -- but since both calls
 * shared one key, that delete removed whatever was actually AT that key, which could be
 * the OTHER call's already-validated, already-`ready` object (reproduced live on MinIO:
 * a `ready` row with its object silently gone). A fresh random token per CALL (not per
 * attachment) means concurrent attempts on the same attachment never collide on a
 * destination key -- each call only ever copies/renames/checks/deletes an object nothing
 * else ever touches.
 */
export function toFinalAttachmentObjectKey(pendingKey: string): string {
  const lastSlash = pendingKey.lastIndexOf("/");
  const dir = lastSlash === -1 ? "" : pendingKey.slice(0, lastSlash);
  const filename =
    lastSlash === -1 ? pendingKey : pendingKey.slice(lastSlash + 1);
  const uniqueToken = createId();
  return dir
    ? `${dir}/final/${uniqueToken}-${filename}`
    : `final/${uniqueToken}-${filename}`;
}

/**
 * The pure core of upload-size validation, driver-independent. Each driver resolves its own
 * `maxBytes` (S3 from `S3_MAX_IMAGE_UPLOAD_BYTES`; filesystem from its own default, see
 * `filesystem.ts`) and calls through to this.
 */
export function validateUploadInput(
  contentType: string,
  size: number,
  maxBytes: number,
): void {
  if (!contentType.trim()) {
    throw new Error("A valid content type is required.");
  }

  if (!Number.isInteger(size) || size <= 0) {
    throw new Error("Upload size must be greater than zero.");
  }

  if (size > maxBytes) {
    throw new Error(
      `Upload exceeds the maximum upload size of ${Math.floor(maxBytes / (1024 * 1024))}MB.`,
    );
  }
}
