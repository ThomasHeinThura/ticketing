import { Readable } from "node:stream";
import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  type S3ClientConfig,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { config } from "dotenv-mono";
import { buildContentDisposition } from "./content-disposition";
import { browserStorageOrigins } from "./csp-origins";
import { StorageProbeCollisionError } from "./probe-error";
import {
  type AssetObject,
  applyKeyPrefix,
  buildObjectKey,
  buildObjectKeyPrefix,
  DEFAULT_DOWNLOAD_URL_TTL_SECONDS,
  DEFAULT_MAX_IMAGE_UPLOAD_BYTES,
  DEFAULT_UPLOAD_URL_TTL_SECONDS,
  FinalizeOutcomeUnknownError,
  getFileExtension,
  isImageContentType,
  matchesKeyContext,
  normalizeMimeType,
  parseBoolean,
  parsePositiveInt,
  sanitizePathSegment,
  type TaskImageUploadContext,
  type TaskImageUploadUrl,
  validateUploadInput,
} from "./shared";

config();

// Re-exported verbatim so every existing caller of this module (and
// tests/api/storage/s3.test.ts, which imports these by name) keeps working unchanged. The
// implementations now live in ./shared, shared with the filesystem driver.
export {
  applyKeyPrefix,
  buildObjectKey,
  buildObjectKeyPrefix,
  getFileExtension,
  isImageContentType,
  parseBoolean,
  parsePositiveInt,
  sanitizePathSegment,
};

const DEFAULT_PRESIGN_TTL_SECONDS = DEFAULT_UPLOAD_URL_TTL_SECONDS;

type StorageConfig = {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  publicBaseUrl?: string;
  keyPrefix: string;
  forcePathStyle: boolean;
  maxImageUploadBytes: number;
  presignTtlSeconds: number;
};

let clientCache:
  | {
      cacheKey: string;
      client: S3Client;
    }
  | undefined;
// PTM-06: CopyObject alone runs on a single-attempt client (see `finalizeAttachmentObject`).
let copyClientCache:
  | {
      cacheKey: string;
      client: S3Client;
    }
  | undefined;

function env(name: string) {
  return process.env[name]?.trim() || "";
}

/**
 * Resolves static S3 credentials from the access key pair.
 *
 * Returns the explicit credentials only when BOTH the access key id and secret
 * are provided. When neither is set, returns `undefined` so the AWS SDK falls
 * back to its default credential provider chain (EC2 instance profile, ECS task
 * role, EKS IRSA, environment variables, or shared config), enabling
 * IAM-role-based access without static keys.
 *
 * Throws when exactly one of the two is set, since that is almost always a
 * misconfiguration rather than an intentional fallback.
 */
export function resolveS3Credentials(
  accessKeyId: string,
  secretAccessKey: string,
): { accessKeyId: string; secretAccessKey: string } | undefined {
  const hasAccessKeyId = Boolean(accessKeyId);
  const hasSecretAccessKey = Boolean(secretAccessKey);

  if (hasAccessKeyId !== hasSecretAccessKey) {
    throw new Error(
      "Incomplete S3 credentials. Set both S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY, or neither to use the default AWS credential provider chain (IAM role / IRSA / environment).",
    );
  }

  if (hasAccessKeyId && hasSecretAccessKey) {
    return { accessKeyId, secretAccessKey };
  }

  return undefined;
}

function getStorageConfig(): StorageConfig {
  const endpoint = env("S3_ENDPOINT");
  const bucket = env("S3_BUCKET");
  const accessKeyId = env("S3_ACCESS_KEY_ID");
  const secretAccessKey = env("S3_SECRET_ACCESS_KEY");

  if (!endpoint || !bucket) {
    throw new Error(
      "S3 uploads are not configured. Set S3_ENDPOINT and S3_BUCKET (and either both S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY, or neither to use the default AWS credential provider chain / IAM role).",
    );
  }

  // Validate the access key pair early so misconfiguration surfaces here rather
  // than as an opaque signing error later.
  resolveS3Credentials(accessKeyId, secretAccessKey);

  return {
    endpoint,
    region: env("S3_REGION") || "us-east-1",
    bucket,
    accessKeyId,
    secretAccessKey,
    publicBaseUrl: env("S3_PUBLIC_BASE_URL") || undefined,
    keyPrefix: env("S3_KEY_PREFIX"),
    forcePathStyle: parseBoolean(process.env.S3_FORCE_PATH_STYLE, true),
    maxImageUploadBytes: parsePositiveInt(
      process.env.S3_MAX_IMAGE_UPLOAD_BYTES,
      DEFAULT_MAX_IMAGE_UPLOAD_BYTES,
    ),
    presignTtlSeconds: parsePositiveInt(
      process.env.S3_PRESIGN_TTL_SECONDS,
      DEFAULT_PRESIGN_TTL_SECONDS,
    ),
  };
}

/** Public browser destinations derived without exposing the signing configuration. */
export function getBrowserStorageOrigins(): string[] {
  const { endpoint, bucket, forcePathStyle } = getStorageConfig();
  return browserStorageOrigins({ endpoint, bucket, forcePathStyle });
}

export function getMaxImageUploadBytes(): number {
  return parsePositiveInt(
    process.env.S3_MAX_IMAGE_UPLOAD_BYTES,
    DEFAULT_MAX_IMAGE_UPLOAD_BYTES,
  );
}

function clientCacheKey(config: StorageConfig) {
  return JSON.stringify({
    endpoint: config.endpoint,
    region: config.region,
    accessKeyId: config.accessKeyId,
    bucket: config.bucket,
    forcePathStyle: config.forcePathStyle,
  });
}

function buildClient(config: StorageConfig, extra: S3ClientConfig = {}) {
  const clientConfig: S3ClientConfig = {
    endpoint: config.endpoint,
    region: config.region,
    forcePathStyle: config.forcePathStyle,
    // Avoid auto-injecting checksum params for presigned PUT URLs. Some
    // S3-compatible providers (e.g. Garage/R2) reject mismatched hoisted CRCs.
    requestChecksumCalculation: "WHEN_REQUIRED",
    ...extra,
  };

  const credentials = resolveS3Credentials(
    config.accessKeyId,
    config.secretAccessKey,
  );

  // Only pin explicit credentials when both keys are provided. Otherwise leave
  // `credentials` unset so the AWS SDK resolves them from its default provider
  // chain (EC2 instance profile, ECS task role, EKS IRSA, env, shared config),
  // which is how IAM-role-based access works.
  if (credentials) {
    clientConfig.credentials = credentials;
  }

  return new S3Client(clientConfig);
}

function getClient(config: StorageConfig) {
  const cacheKey = clientCacheKey(config);

  if (clientCache?.cacheKey === cacheKey) {
    return clientCache.client;
  }

  const client = buildClient(config);
  clientCache = { cacheKey, client };
  return client;
}

/**
 * PTM-06: the client used only for `CopyObject` in `finalizeAttachmentObject`. The SDK default
 * retries a failed copy internally, so a returned error could hide an earlier attempt that did
 * land. One attempt means a copy that resolved is settled and any rejection is judged once.
 */
function getCopyClient(config: StorageConfig) {
  const cacheKey = clientCacheKey(config);

  if (copyClientCache?.cacheKey === cacheKey) {
    return copyClientCache.client;
  }

  const client = buildClient(config, { maxAttempts: 1 });
  copyClientCache = { cacheKey, client };
  return client;
}

/**
 * The location inputs of the backend fingerprint (`storage/index.ts`): endpoint, region, bucket
 * and path style after canonicalisation, never credentials. A change detector only.
 */
export function getStorageLocation(): {
  endpoint: string;
  region: string;
  bucket: string;
  forcePathStyle: boolean;
} {
  const config = getStorageConfig();
  let endpoint = config.endpoint.trim();
  try {
    const url = new URL(endpoint);
    endpoint = `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    endpoint = endpoint.replace(/\/+$/, "").toLowerCase();
  }
  return {
    endpoint,
    region: config.region,
    bucket: config.bucket,
    forcePathStyle: config.forcePathStyle,
  };
}

export function validateTaskAssetUploadInput(
  contentType: string,
  size: number,
) {
  validateUploadInput(contentType, size, getMaxImageUploadBytes());
}

export async function createTaskImageUploadUrl(
  context: TaskImageUploadContext,
): Promise<TaskImageUploadUrl> {
  const config = getStorageConfig();
  const contentType = normalizeMimeType(context.contentType);
  validateUploadInput(contentType, context.size, config.maxImageUploadBytes);
  const client = getClient(config);
  const rawKey = buildObjectKey({ ...context, contentType });
  const key = applyKeyPrefix(config.keyPrefix, rawKey);

  const command = new PutObjectCommand({
    Bucket: config.bucket,
    Key: key,
    ContentType: contentType,
    ContentLength: context.size,
  });

  const uploadUrl = await getSignedUrl(client, command, {
    expiresIn: config.presignTtlSeconds,
    signableHeaders: new Set(["content-length", "content-type"]),
  });

  return {
    key,
    uploadUrl,
    headers: {
      "Content-Type": contentType,
    },
  };
}

export function assertStorageConfigured() {
  return getStorageConfig();
}

export function assertTaskImageKeyMatchesContext(
  key: string,
  context: Omit<
    TaskImageUploadContext,
    "filename" | "contentType" | "size" | "apiBaseUrl"
  >,
) {
  const config = getStorageConfig();
  return matchesKeyContext(key, context, config.keyPrefix);
}

export async function getPrivateObject(key: string): Promise<AssetObject> {
  const config = getStorageConfig();
  const client = getClient(config);
  const response = await client.send(
    new GetObjectCommand({
      Bucket: config.bucket,
      Key: key,
    }),
  );

  if (!response.Body) {
    throw new Error("Storage object body is missing.");
  }

  const body =
    "transformToWebStream" in response.Body
      ? response.Body.transformToWebStream()
      : Readable.toWeb(response.Body as Readable);

  return {
    body,
    contentType: response.ContentType,
    contentLength: response.ContentLength,
    etag: response.ETag,
    lastModified: response.LastModified,
  };
}

/** Lifetime of an attachment upload credential (the presigned PUT). */
export function getAttachmentUploadTtlSeconds(): number {
  return parsePositiveInt(
    process.env.S3_PRESIGN_TTL_SECONDS,
    DEFAULT_PRESIGN_TTL_SECONDS,
  );
}

/**
 * The one place an attachment's S3 object key is built. Every attachment key the application
 * stores (row `object_key`, GC queue, import writer) is this prefixed key, so upload,
 * complete (copy), download, size check and delete all address the same object and never apply
 * the prefix themselves. Probe keys keep their own prefixing (they never touch attachment rows).
 */
export function buildAttachmentStorageKey(rawKey: string): string {
  return applyKeyPrefix(env("S3_KEY_PREFIX"), rawKey);
}

/**
 * Issue #28 (attachments) -- the S3 equivalent of `filesystem.ts`'s
 * `createAttachmentUploadUrl`: a presigned PUT for a caller-supplied (already prefixed, see
 * `buildAttachmentStorageKey`) `key`.
 *
 * AT-2 asks for a size-bounded credential. The Content-Length header is part of the signature
 * and equals the size the caller declared at presign (itself validated against the configured
 * maximum), so the credential can only ever write exactly that many bytes to exactly this key;
 * S3 rejects any other body with a signature error. `complete` still re-reads the stored size
 * (a stricter bound than the signature alone) and deletes oversize objects. `finalize` copies
 * to a never-presigned key and removes this one, so a replay of the URL after `complete` can at
 * most re-create one orphan of the declared size at this pending key.
 *
 * P1R3-2 (AT-2 "and the declared content type"): Content-Type is signed too, so the object can
 * only be stored with the type the presign route validated against the file extension. The
 * caller must send exactly the returned `headers`.
 */
export async function createAttachmentUploadUrl(
  key: string,
  contentType: string,
  maxBytes: number,
  declaredSize?: number,
): Promise<{
  key: string;
  uploadUrl: string;
  headers: Record<string, string>;
}> {
  const config = getStorageConfig();
  const client = getClient(config);
  // Never sign an unbounded credential: the presign routes always declare a positive size
  // already checked against the configured maximum.
  if (
    declaredSize === undefined ||
    !Number.isInteger(declaredSize) ||
    declaredSize < 0 ||
    declaredSize > maxBytes
  )
    throw new Error("A size-bound upload credential needs a declared size.");
  const exactSize = declaredSize;

  const command = new PutObjectCommand({
    Bucket: config.bucket,
    Key: key,
    ContentType: contentType,
    ContentLength: exactSize,
  });

  const uploadUrl = await getSignedUrl(client, command, {
    expiresIn: config.presignTtlSeconds,
    signableHeaders: new Set(["content-length", "content-type"]),
  });

  return {
    key,
    uploadUrl,
    headers: { "Content-Type": contentType },
  };
}

/**
 * `attachments.md` AT-5: a presigned GET, five-minute lifetime, `Content-Disposition:
 * attachment` so the browser always downloads rather than navigates.
 */
export async function createAttachmentDownloadUrl(
  key: string,
  filename: string,
): Promise<string> {
  const config = getStorageConfig();
  const client = getClient(config);

  const command = new GetObjectCommand({
    Bucket: config.bucket,
    Key: key,
    ResponseContentDisposition: buildContentDisposition(filename, false),
  });

  return getSignedUrl(client, command, {
    expiresIn: DEFAULT_DOWNLOAD_URL_TTL_SECONDS,
  });
}

/**
 * Issue #28 (attachments), B3 security-review fix (2026-09-27): `HeadObjectCommand` gets
 * the real stored size with no body transfer at all; a single ranged `GetObjectCommand`
 * (`Range: bytes=0-N`) fetches only the bytes the magic-byte sniff actually needs. Neither
 * call buffers the whole object -- the previous shape (`getPrivateObject` +
 * `new Response(body).arrayBuffer()`) downloaded the entire object into memory just to
 * check its size and look at the first 512 bytes.
 */
export async function getObjectSizeAndHeader(
  key: string,
  headerBytes: number,
  signal?: AbortSignal,
): Promise<{ contentLength: number | undefined; header: Buffer }> {
  const config = getStorageConfig();
  const client = getClient(config);

  const head = await client.send(
    new HeadObjectCommand({ Bucket: config.bucket, Key: key }),
    { abortSignal: signal },
  );

  if (headerBytes <= 0 || !head.ContentLength) {
    return { contentLength: head.ContentLength, header: Buffer.alloc(0) };
  }

  const rangeEnd = Math.min(headerBytes, head.ContentLength) - 1;
  const response = await client.send(
    new GetObjectCommand({
      Bucket: config.bucket,
      Key: key,
      Range: `bytes=0-${rangeEnd}`,
    }),
    { abortSignal: signal },
  );
  if (!response.Body) {
    throw new Error("Storage object body is missing.");
  }

  const bytes =
    "transformToByteArray" in response.Body
      ? await response.Body.transformToByteArray()
      : new Uint8Array(
          await new Response(response.Body as BodyInit).arrayBuffer(),
        );

  return { contentLength: head.ContentLength, header: Buffer.from(bytes) };
}

function encodeCopySourceKey(key: string): string {
  return key.split("/").map(encodeURIComponent).join("/");
}

/**
 * Issue #28 (attachments), B2 security-review fix (2026-09-27): the S3 equivalent of
 * `filesystem.ts`'s `finalizeAttachmentObject` -- a plain presigned PUT has no way to be
 * revoked once `complete` has validated the object, so the object is copied to a key that
 * was never presigned and the original is deleted, rather than trusting the presigned PUT
 * URL to stop working on its own.
 *
 * N2 security-review fix (2026-09-27, delta 2): this was already copy-then-delete
 * internally, but `complete-attachment.ts` used to call it AFTER reading/checking the
 * object at `oldKey` -- a PUT to the still-presigned `oldKey` landing in that gap could
 * change what this then copied, so what got checked and what got served could differ.
 * `complete-attachment.ts` now calls this FIRST and reads/checks only `newKey` afterwards:
 * `CopyObjectCommand` takes an independent, immutable snapshot of whatever is at `oldKey`
 * the instant it runs, and no later write to `oldKey` can retroactively change that
 * snapshot. Deliberately not adding `CopySourceIfMatch` against a HEAD-observed ETag here
 * -- that would only help detect (never prevent) an overwrite in a gap that no longer
 * exists once the copy is the very first thing that touches the object, so it would add
 * complexity without closing anything the reorder doesn't already close.
 */
export async function finalizeAttachmentObject(
  oldKey: string,
  newKey: string,
): Promise<void> {
  const config = getStorageConfig();
  const client = getClient(config);

  // PTM-06: one attempt. A resolved copy is settled. The only rejection that proves nothing was
  // copied is a first-attempt 404 NoSuchKey (the upload never happened); every other rejection
  // (network, timeout, 5xx, an embedded error, a 4xx, odd or missing metadata) may have been
  // applied remotely, so it is an unknown outcome and the caller keeps its durable intent.
  try {
    await getCopyClient(config).send(
      new CopyObjectCommand({
        Bucket: config.bucket,
        CopySource: `${config.bucket}/${encodeCopySourceKey(oldKey)}`,
        Key: newKey,
      }),
    );
  } catch (error) {
    if (isSettledMissingSource(error)) throw error;
    throw new FinalizeOutcomeUnknownError(
      "S3 did not confirm the copy of the uploaded object.",
      { cause: error },
    );
  }
  // The copy is settled: a failed delete of the old key is an ordinary (settled) failure.
  await client.send(
    new DeleteObjectCommand({ Bucket: config.bucket, Key: oldKey }),
  );
}

function isSettledMissingSource(error: unknown): boolean {
  const failure = error as
    | {
        name?: unknown;
        $metadata?: { httpStatusCode?: unknown; attempts?: unknown };
      }
    | null
    | undefined;
  return (
    failure?.name === "NoSuchKey" &&
    failure.$metadata?.httpStatusCode === 404 &&
    failure.$metadata?.attempts === 1
  );
}

/** Server-side put of a complete attachment object (P6 import writer); `key` is a `buildAttachmentStorageKey` key. */
export async function putAttachmentObject(params: {
  key: string;
  bytes: Uint8Array;
  contentType: string;
}): Promise<void> {
  const config = getStorageConfig();
  const client = getClient(config);
  await client.send(
    new PutObjectCommand({
      Bucket: config.bucket,
      Key: params.key,
      Body: Buffer.from(params.bytes),
      ContentLength: params.bytes.byteLength,
      ContentType: params.contentType,
    }),
  );
}

export async function deleteS3Object(key: string): Promise<void> {
  const config = getStorageConfig();
  const client = getClient(config);
  await client.send(
    new DeleteObjectCommand({
      Bucket: config.bucket,
      Key: key,
    }),
  );
}

const STORAGE_PROBE_KEY = /^taskdesk-storage-probe-[0-9a-f-]{36}$/u;

function assertStorageProbeKey(key: string) {
  if (!STORAGE_PROBE_KEY.test(key))
    throw new Error("Invalid storage probe key.");
}

/** Put only the generated reserved probe key, passing cancellation to the S3 SDK request. */
export async function writeStorageProbeObject(
  key: string,
  bytes: Uint8Array,
  signal: AbortSignal,
): Promise<void> {
  assertStorageProbeKey(key);
  if (signal.aborted) throw signal.reason;
  const config = getStorageConfig();
  const client = getClient(config);
  const objectKey = applyKeyPrefix(config.keyPrefix, key);
  try {
    await client.send(
      new PutObjectCommand({
        Bucket: config.bucket,
        Key: objectKey,
        Body: Buffer.from(bytes),
        ContentLength: bytes.byteLength,
        ContentType: "application/octet-stream",
        IfNoneMatch: "*",
      }),
      { abortSignal: signal },
    );
  } catch (error) {
    const candidate = error as {
      name?: string;
      $metadata?: { httpStatusCode?: number };
    };
    if (
      candidate.name === "PreconditionFailed" ||
      candidate.$metadata?.httpStatusCode === 412
    )
      throw new StorageProbeCollisionError();
    throw error;
  }
  if (signal.aborted) throw signal.reason;
}

/** Read only a bounded probe object; the S3 response stream is capped even if Range is ignored. */
export async function readStorageProbeObject(
  key: string,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Buffer> {
  assertStorageProbeKey(key);
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || signal.aborted)
    throw signal.reason ?? new Error("Invalid storage probe read.");
  const config = getStorageConfig();
  const client = getClient(config);
  const objectKey = applyKeyPrefix(config.keyPrefix, key);
  const head = await client.send(
    new HeadObjectCommand({ Bucket: config.bucket, Key: objectKey }),
    { abortSignal: signal },
  );
  if (head.ContentLength === undefined || head.ContentLength > maxBytes)
    throw new Error("Storage probe object size is invalid.");
  if (head.ContentLength === 0) return Buffer.alloc(0);
  const response = await client.send(
    new GetObjectCommand({
      Bucket: config.bucket,
      Key: objectKey,
      Range: `bytes=0-${head.ContentLength - 1}`,
    }),
    { abortSignal: signal },
  );
  if (!response.Body) throw new Error("Storage probe object is unavailable.");

  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of response.Body as AsyncIterable<Uint8Array>) {
    if (signal.aborted) throw signal.reason;
    const part = Buffer.from(chunk);
    length += part.byteLength;
    if (length > maxBytes) {
      if (
        "destroy" in response.Body &&
        typeof response.Body.destroy === "function"
      )
        response.Body.destroy();
      throw new Error("Storage probe response exceeded its bound.");
    }
    chunks.push(part);
  }
  if (signal.aborted) throw signal.reason;
  return Buffer.concat(chunks, length);
}

/** Request and validate only the selected bytes, cancelling on disconnect or overrun. */
export async function getPortalObjectRange(
  key: string,
  start: number,
  end: number,
  signal: AbortSignal,
  totalSize: number,
): Promise<ReadableStream<Uint8Array>> {
  const config = getStorageConfig();
  const response = await getClient(config).send(
    new GetObjectCommand({
      Bucket: config.bucket,
      Key: key,
      Range: `bytes=${start}-${end}`,
    }),
    { abortSignal: signal },
  );
  if (!response.Body) throw new Error("Storage object body is missing.");
  const body = (
    "transformToWebStream" in response.Body
      ? response.Body.transformToWebStream()
      : Readable.toWeb(response.Body as Readable)
  ) as ReadableStream<Uint8Array>;
  if (
    response.ContentLength !== end - start + 1 ||
    response.ContentRange !== `bytes ${start}-${end}/${totalSize}`
  ) {
    await body.cancel().catch(() => {});
    throw new Error("Storage object range changed.");
  }
  const reader = body.getReader();
  let received = 0;
  const expected = end - start + 1;
  const abort = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        if (signal.aborted) throw new Error("Download aborted.");
        const result = await reader.read();
        if (result.done) {
          signal.removeEventListener("abort", abort);
          if (received !== expected)
            throw new Error("Storage object range truncated.");
          controller.close();
          return;
        }
        received += result.value.byteLength;
        if (received > expected) {
          await reader.cancel().catch(() => {});
          throw new Error("Storage object range exceeded.");
        }
        controller.enqueue(result.value);
      } catch (error) {
        signal.removeEventListener("abort", abort);
        controller.error(error);
      }
    },
    async cancel(reason) {
      signal.removeEventListener("abort", abort);
      await reader.cancel(reason);
    },
  });
}
