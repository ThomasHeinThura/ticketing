/**
 * Storage driver selector.
 *
 * `TASKDESK_STORAGE_DRIVER` picks which backend implementation the exported functions here
 * dispatch to — `filesystem` (the default; a fresh install needs no configuration at all,
 * per `docs/01-architecture/storage-and-attachments.md`) or `s3`. The driver is read fresh on
 * every call rather than cached at import time, so a test (or, in principle, a process whose
 * environment is reloaded) can switch drivers and see the switch take effect immediately —
 * see `tests/api/storage/index.test.ts`.
 *
 * Application code (`index.ts`, `task/index.ts`, `cleanup-assets.ts`) imports from here, never
 * from `./s3` or `./filesystem` directly, so a caller never hardcodes which backend is active.
 */

import { createHash } from "node:crypto";
import { parseTaskDeskRole } from "../runtime-role";
import * as filesystemDriver from "./filesystem";
import * as s3Driver from "./s3";
import {
  type AssetObject,
  applyKeyPrefix,
  buildObjectKey,
  buildObjectKeyPrefix,
  DEFAULT_UPLOAD_URL_TTL_SECONDS,
  getFileExtension,
  isImageContentType,
  normalizeMimeType,
  parseBoolean,
  parsePositiveInt,
  sanitizePathSegment,
  type TaskImageUploadContext,
  type TaskImageUploadUrl,
  toFinalAttachmentObjectKey,
} from "./shared";

export type {
  AssetObject,
  TaskImageUploadContext,
  TaskImageUploadUrl,
  UploadSurface,
} from "./shared";
export { FinalizeOutcomeUnknownError } from "./shared";

// Driver-agnostic pure helpers — identical behaviour regardless of which backend is active, so
// there is nothing to dispatch on. Re-exported here so callers have one import surface.
export {
  applyKeyPrefix,
  buildObjectKey,
  buildObjectKeyPrefix,
  getFileExtension,
  isImageContentType,
  normalizeMimeType,
  parseBoolean,
  parsePositiveInt,
  sanitizePathSegment,
  toFinalAttachmentObjectKey,
};

export type StorageDriverName = "filesystem" | "s3";

export type StorageProbeAdapter = {
  driver: StorageDriverName;
  write(key: string, bytes: Uint8Array, signal: AbortSignal): Promise<void>;
  read(key: string, maxBytes: number, signal: AbortSignal): Promise<Buffer>;
};

export type StorageBackendStatus = {
  source: "bootstrap";
  driver: StorageDriverName | "unsupported";
  configuration: "configured" | "incomplete" | "unavailable" | "unsupported";
  connectivity: "not_checked";
  probeAvailable: boolean;
};

/** Binds all probe operations to one driver, even if process configuration changes mid-probe. */
export function getStorageProbeAdapter(): StorageProbeAdapter {
  const selected = getStorageDriver();
  if (selected === "s3") {
    return {
      driver: selected,
      write: s3Driver.writeStorageProbeObject,
      read: s3Driver.readStorageProbeObject,
    };
  }
  return {
    driver: selected,
    write: filesystemDriver.writeStorageProbeObject,
    read: filesystemDriver.readStorageProbeObject,
  };
}

/** Returns configuration-only readiness; this deliberately performs no provider network I/O. */
export async function getStorageBackendStatus(): Promise<StorageBackendStatus> {
  let selected: StorageDriverName;
  try {
    selected = getStorageDriver();
  } catch {
    return {
      source: "bootstrap",
      driver: "unsupported",
      configuration: "unsupported",
      connectivity: "not_checked",
      probeAvailable: false,
    };
  }

  if (selected === "s3") {
    try {
      s3Driver.assertStorageConfigured();
      return {
        source: "bootstrap",
        driver: selected,
        configuration: "configured",
        connectivity: "not_checked",
        probeAvailable: true,
      };
    } catch {
      return {
        source: "bootstrap",
        driver: selected,
        configuration: "incomplete",
        connectivity: "not_checked",
        probeAvailable: false,
      };
    }
  }

  const configuration = await filesystemDriver.getStorageProbeReadiness();
  return {
    source: "bootstrap",
    driver: selected,
    configuration,
    connectivity: "not_checked",
    probeAvailable: configuration === "configured",
  };
}

/**
 * Resolves the active storage driver from `TASKDESK_STORAGE_DRIVER`. Empty/unset defaults to
 * `filesystem` — "a fresh install runs storage.filesystem until an administrator chooses
 * otherwise" (decision log, 2026-09-05). Anything other than `filesystem`/`s3` (case-
 * insensitively) is a configuration error, not silently rounded to a default: an operator who
 * mistyped the value should find out immediately, not discover months later that their images
 * were never actually landing on the S3 bucket they thought they configured.
 */
export function getStorageDriver(): StorageDriverName {
  const raw = (process.env.TASKDESK_STORAGE_DRIVER || "").trim().toLowerCase();
  if (raw === "" || raw === "filesystem") return "filesystem";
  if (raw === "s3") return "s3";
  throw new Error(
    `Unknown TASKDESK_STORAGE_DRIVER "${raw}". Expected "filesystem" or "s3".`,
  );
}

/**
 * PTM-06: `"<driver>:<16 hex>"`, the digest of a named JSON tuple built from the resolved
 * configuration the driver itself uses (never raw env strings, never credentials). It is a
 * change detector, NOT a volume or bucket identity: the same string says nothing about which
 * physical store backs it. For the filesystem the tuple includes the configured role, so an
 * intent written by a `web` process never equals an `all` collector's fingerprint.
 */
export function getStorageBackendFingerprint(): string {
  const name = getStorageDriver();
  const tuple =
    name === "s3"
      ? { driver: "s3", ...s3Driver.getStorageLocation() }
      : {
          driver: "filesystem",
          root: filesystemDriver.getResolvedStorageRoot(),
          role: parseTaskDeskRole(),
        };
  return `${name}:${createHash("sha256").update(JSON.stringify(tuple)).digest("hex").slice(0, 16)}`;
}

function driver() {
  return getStorageDriver() === "s3" ? s3Driver : filesystemDriver;
}

export function getMaxImageUploadBytes(): number {
  return driver().getMaxImageUploadBytes();
}

export function validateTaskAssetUploadInput(
  contentType: string,
  size: number,
) {
  return driver().validateTaskAssetUploadInput(contentType, size);
}

export function assertTaskImageKeyMatchesContext(
  key: string,
  context: Omit<
    TaskImageUploadContext,
    "filename" | "contentType" | "size" | "apiBaseUrl"
  >,
) {
  return driver().assertTaskImageKeyMatchesContext(key, context);
}

export async function assertStorageConfigured() {
  return await driver().assertStorageConfigured();
}

export async function createTaskImageUploadUrl(
  context: TaskImageUploadContext,
): Promise<TaskImageUploadUrl> {
  return driver().createTaskImageUploadUrl(context);
}

export async function getPrivateObject(key: string): Promise<AssetObject> {
  return driver().getPrivateObject(key);
}

/**
 * Deletes one stored object, regardless of driver. Named without "S3" (unlike `s3.ts`'s own
 * `deleteS3Object`, kept as-is there for backward compatibility) because callers going through
 * the selector should never need to know or care which backend actually stores the bytes.
 */
export async function deleteStorageObject(key: string): Promise<void> {
  if (getStorageDriver() === "s3") {
    return s3Driver.deleteS3Object(key);
  }
  return filesystemDriver.deleteObject(key);
}

/**
 * Issue #28 (attachments) -- presigned direct-PUT for a caller-chosen key, regardless of
 * driver. `maxBytes` travels with the token on the filesystem driver (enforced at write
 * time); on S3 it is currently application-level only -- see `s3.ts`'s own comment.
 */
export async function createAttachmentUploadUrl(
  key: string,
  contentType: string,
  maxBytes: number,
  apiBaseUrl?: string,
  declaredSize?: number,
): Promise<{
  key: string;
  uploadUrl: string;
  headers: Record<string, string>;
}> {
  if (getStorageDriver() === "s3") {
    return s3Driver.createAttachmentUploadUrl(
      key,
      contentType,
      maxBytes,
      declaredSize,
    );
  }
  return filesystemDriver.createAttachmentUploadUrl(
    key,
    contentType,
    maxBytes,
    apiBaseUrl,
  );
}

/**
 * How long an attachment upload credential stays writable, per driver. `complete` defers the
 * removal of the vacated pending key until after this, so a replay of the credential after
 * `complete` cannot leave an orphan object behind (P1R2-6).
 */
export function attachmentUploadUrlTtlSeconds(): number {
  return getStorageDriver() === "s3"
    ? s3Driver.getAttachmentUploadTtlSeconds()
    : DEFAULT_UPLOAD_URL_TTL_SECONDS;
}

/**
 * The single attachment object-key builder: the driver's key prefix (S3 only) is applied once,
 * here, and the result is what rows, the GC queue and every later operation store and use.
 */
export function buildAttachmentStorageKey(rawKey: string): string {
  return getStorageDriver() === "s3"
    ? s3Driver.buildAttachmentStorageKey(rawKey)
    : rawKey;
}

/**
 * P6 import writer: store a complete attachment object server-side at `key`, regardless of
 * driver. The caller has already enforced the size and type limits.
 */
export async function putAttachmentObject(
  key: string,
  bytes: Uint8Array,
  contentType: string,
  maxBytes: number,
): Promise<void> {
  if (getStorageDriver() === "s3") {
    return s3Driver.putAttachmentObject({ key, bytes, contentType });
  }
  return filesystemDriver.putAttachmentObject({ key, bytes, maxBytes });
}

/** Issue #28 -- presigned download (`attachments.md` AT-5), regardless of driver. */
export async function createAttachmentDownloadUrl(
  key: string,
  filename: string,
  apiBaseUrl?: string,
): Promise<string> {
  if (getStorageDriver() === "s3") {
    return s3Driver.createAttachmentDownloadUrl(key, filename);
  }
  return filesystemDriver.createAttachmentDownloadUrl(
    key,
    filename,
    apiBaseUrl,
  );
}

/**
 * Issue #28 (attachments), B3 security-review fix (2026-09-27) -- the object's real stored
 * size (no body read) plus only its first `headerBytes` bytes (a bounded, ranged read),
 * regardless of driver. See each driver's own comment for why this replaces buffering the
 * entire object just to check a size and sniff a handful of magic bytes.
 */
export async function getObjectSizeAndHeader(
  key: string,
  headerBytes: number,
  signal?: AbortSignal,
): Promise<{ contentLength: number | undefined; header: Buffer }> {
  if (getStorageDriver() === "s3") {
    return s3Driver.getObjectSizeAndHeader(key, headerBytes, signal);
  }
  return filesystemDriver.getObjectSizeAndHeader(key, headerBytes);
}

/**
 * Issue #28 (attachments), B2 security-review fix (2026-09-27) -- moves a `complete`d
 * object from its pending (presigned-writable) key to a final key nothing was ever
 * presigned to write to, regardless of driver.
 */
export async function finalizeStorageObject(
  oldKey: string,
  newKey: string,
): Promise<void> {
  if (getStorageDriver() === "s3") {
    return s3Driver.finalizeAttachmentObject(oldKey, newKey);
  }
  return filesystemDriver.finalizeAttachmentObject(oldKey, newKey);
}

/** A misconfigured backend cannot broaden CSP beyond the application origin. */
export function getStorageBrowserOrigins(): string[] {
  try {
    return getStorageDriver() === "filesystem"
      ? []
      : s3Driver.getBrowserStorageOrigins();
  } catch {
    return [];
  }
}

export async function getPortalObjectRange(
  key: string,
  start: number,
  end: number,
  signal: AbortSignal,
  totalSize: number,
): Promise<ReadableStream<Uint8Array>> {
  return getStorageDriver() === "s3"
    ? s3Driver.getPortalObjectRange(key, start, end, signal, totalSize)
    : filesystemDriver.getPortalObjectRange(key, start, end);
}
