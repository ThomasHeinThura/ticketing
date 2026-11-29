import { randomUUID } from "node:crypto";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import db, { getDatabasePool, schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { collectQueuedAttachmentObjects } from "../../apps/api/src/scheduler/attachment-cleanup";
import * as storage from "../../apps/api/src/storage";
import { mockAnonymousSession, mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
  grantWorkItemProjectAccess,
  prepareAuthenticatedApiFixture,
  requireRow,
} from "./helpers/fixtures";

const originalAgentUrl = process.env.TASKDESK_AGENT_URL;
const storageDriverEnv = "TASKDESK_STORAGE_DRIVER";
const originalStorageDriver = process.env[storageDriverEnv];
const filesystemRootEnv = "TASKDESK_STORAGE_FILESYSTEM_ROOT";
const originalFilesystemRoot = process.env[filesystemRootEnv];
let filesystemRoot: string;

const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);
const PDF_SIGNATURE = Buffer.from("%PDF-1.7");

async function stageFilesystemObject(
  key: string,
  byteLength: number,
  signature: Buffer = key.endsWith(".pdf") ? PDF_SIGNATURE : PNG_SIGNATURE,
) {
  const filePath = join(filesystemRoot, key);
  await mkdir(dirname(filePath), { recursive: true });
  const bytes = Buffer.alloc(byteLength, 0x61);
  signature.copy(bytes);
  await writeFile(filePath, bytes);
}

function restoreAgentUrl() {
  if (originalAgentUrl === undefined) delete process.env.TASKDESK_AGENT_URL;
  else process.env.TASKDESK_AGENT_URL = originalAgentUrl;
}

function restoreStorageDriver() {
  if (originalStorageDriver === undefined) delete process.env[storageDriverEnv];
  else process.env[storageDriverEnv] = originalStorageDriver;
}

function restoreFilesystemRoot() {
  if (originalFilesystemRoot === undefined)
    delete process.env[filesystemRootEnv];
  else process.env[filesystemRootEnv] = originalFilesystemRoot;
}

describe("API integration: task image upload finalize", () => {
  beforeEach(async () => {
    await resetTestDatabase();
    filesystemRoot = await mkdtemp(join(tmpdir(), "taskdesk-task-image-"));
    process.env[filesystemRootEnv] = filesystemRoot;
    delete process.env[storageDriverEnv];

    process.env.S3_ENDPOINT = "https://storage.example.test";
    process.env.S3_BUCKET = "test-bucket";
    process.env.S3_ACCESS_KEY_ID = "test-access-key";
    process.env.S3_SECRET_ACCESS_KEY = "test-secret-key";
    delete process.env.S3_KEY_PREFIX;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    restoreAgentUrl();
    restoreStorageDriver();
    restoreFilesystemRoot();
    await rm(filesystemRoot, { recursive: true, force: true });
  });

  it("uses the configured HTTPS origin for task image URLs behind internal HTTP", async () => {
    // Match the host captured by the integration auth setup while changing
    // only the public scheme. This models HTTPS at the proxy and internal HTTP.
    process.env.TASKDESK_AGENT_URL = "https://localhost:1337";
    process.env.TASKDESK_STORAGE_DRIVER = "filesystem";

    const member = await createWorkspaceMember();
    const { project, columns } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    await grantWorkItemProjectAccess(member.user.id, project.id);

    const task = requireRow(
      await db
        .insert(schema.taskTable)
        .values({
          projectId: project.id,
          userId: member.user.id,
          title: "URL test task",
          status: "to-do",
          columnId: columns.todo.id,
          priority: "medium",
          number: 1,
          position: 1,
        })
        .returning(),
      "task",
    );

    mockAuthenticatedSession(member.user);
    const { app } = createApp();

    const uploadResponse = await app.request(
      new Request(`http://localhost:1337/api/task/image-upload/${task.id}`, {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          host: "localhost:1337",
          "x-forwarded-host": "attacker.example",
          "x-forwarded-proto": "http",
        },
        body: JSON.stringify({
          filename: "test-image.png",
          contentType: "image/png",
          size: 12345,
          surface: "description",
        }),
      }),
    );
    expect(uploadResponse.status).toBe(200);
    const upload = (await uploadResponse.json()) as { uploadUrl: string };
    expect(upload.uploadUrl).toMatch(
      /^https:\/\/localhost:1337\/api\/storage\/filesystem-upload\?/u,
    );
    expect(upload.uploadUrl.match(/\/api\//gu)).toHaveLength(1);

    const key = `workspace/${member.workspace.id}/project/${project.id}/task/${task.id}/descriptions/test-image.png`;
    await stageFilesystemObject(key, 12345);

    const response = await app.request(
      new Request(
        `http://localhost:1337/api/task/image-upload/${task.id}/finalize`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            host: "localhost:1337",
            "x-forwarded-host": "attacker.example",
            "x-forwarded-proto": "http",
          },
          body: JSON.stringify({
            key,
            filename: "test-image.png",
            contentType: "image/png",
            size: 12345,
            surface: "description",
          }),
        },
      ),
    );

    expect(response.status).toBe(200);
    const payload = (await response.json()) as { id: string; url: string };
    expect(payload).toHaveProperty("id");
    expect(payload).toHaveProperty("url");
    expect(payload.url).toBe(`https://localhost:1337/api/asset/${payload.id}`);
    expect(payload.url.match(/\/api\//gu)).toHaveLength(1);
  });

  it("does not use a forwarded or spoofed Host value as a public origin", async () => {
    process.env.TASKDESK_AGENT_URL = "https://localhost:1337";
    const { app } = createApp();
    const response = await app.request(
      new Request(
        "http://attacker.example/api/task/image-upload/not-a-task/finalize",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            host: "attacker.example",
            "x-forwarded-host": "localhost:1337",
            "x-forwarded-proto": "https",
          },
          body: JSON.stringify({
            key: "irrelevant",
            filename: "file.png",
            contentType: "image/png",
            size: 1,
            surface: "description",
          }),
        },
      ),
    );
    expect(response.status).toBe(404);
  });

  it("uses the configured public origin when no URL override is set", async () => {
    const configuredAgentUrl = process.env.TASKDESK_AGENT_URL;
    if (!configuredAgentUrl) throw new Error("Missing configured agent URL");
    const agentOrigin = new URL(configuredAgentUrl).origin;

    const member = await createWorkspaceMember();
    const { project, columns } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    await grantWorkItemProjectAccess(member.user.id, project.id);

    const task = requireRow(
      await db
        .insert(schema.taskTable)
        .values({
          projectId: project.id,
          userId: member.user.id,
          title: "Fallback test",
          status: "to-do",
          columnId: columns.todo.id,
          priority: "medium",
          number: 1,
          position: 1,
        })
        .returning(),
      "task",
    );

    mockAuthenticatedSession(member.user);
    const { app } = createApp();

    const key = `workspace/${member.workspace.id}/project/${project.id}/task/${task.id}/descriptions/fallback-image.png`;
    await stageFilesystemObject(key, 12345);

    const response = await app.request(
      `${agentOrigin}/api/task/image-upload/${task.id}/finalize`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          key,
          filename: "fallback-image.png",
          contentType: "image/png",
          size: 12345,
          surface: "description",
        }),
      },
    );

    expect(response.status).toBe(200);
    const payload = (await response.json()) as { id: string; url: string };
    expect(payload.url).toBe(`${agentOrigin}/api/asset/${payload.id}`);
  });

  it("persists a new asset record with correct metadata", async () => {
    process.env.KANEO_API_URL = "http://localhost:1337";

    const member = await createWorkspaceMember();
    const { project, columns } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    await grantWorkItemProjectAccess(member.user.id, project.id);

    const task = requireRow(
      await db
        .insert(schema.taskTable)
        .values({
          projectId: project.id,
          userId: member.user.id,
          title: "Persist test",
          status: "to-do",
          columnId: columns.todo.id,
          priority: "medium",
          number: 1,
          position: 1,
        })
        .returning(),
      "task",
    );

    mockAuthenticatedSession(member.user);
    const { app } = createApp();

    const key = `workspace/${member.workspace.id}/project/${project.id}/task/${task.id}/descriptions/persist-asset.png`;
    await stageFilesystemObject(key, 45678);

    const response = await app.request(
      `/api/task/image-upload/${task.id}/finalize`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          key,
          filename: "persist-asset.png",
          contentType: "image/png",
          size: 45678,
          surface: "description",
        }),
      },
    );

    expect(response.status).toBe(200);
    const payload = (await response.json()) as { id: string; url: string };

    const asset = await db.query.assetTable.findFirst({
      where: (t, { eq }) => eq(t.id, payload.id),
    });

    expect(asset).toBeDefined();
    expect(asset?.id).toBe(payload.id);
    // Finalize moves the upload to a key no presigned URL names.
    expect(asset?.objectKey).not.toBe(key);
    expect(asset?.objectKey).toContain("/final/");
    await expect(stat(join(filesystemRoot, key))).rejects.toThrow();
    expect(
      (await stat(join(filesystemRoot, asset?.objectKey ?? ""))).size,
    ).toBe(45678);
    expect(asset?.filename).toBe("persist-asset.png");
    expect(asset?.mimeType).toBe("image/png");
    expect(asset?.size).toBe(45678);
    expect(asset?.kind).toBe("image");
    expect(asset?.surface).toBe("description");
    expect(asset?.workspaceId).toBe(member.workspace.id);
    expect(asset?.projectId).toBe(project.id);
    expect(asset?.taskId).toBe(task.id);
    expect(asset?.createdBy).toBe(member.user.id);
  });

  it("creates attachment records for non-image content types", async () => {
    process.env.KANEO_API_URL = "http://localhost:1337";

    const member = await createWorkspaceMember();
    const { project, columns } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    await grantWorkItemProjectAccess(member.user.id, project.id);

    const task = requireRow(
      await db
        .insert(schema.taskTable)
        .values({
          projectId: project.id,
          userId: member.user.id,
          title: "Attachment test",
          status: "to-do",
          columnId: columns.todo.id,
          priority: "medium",
          number: 1,
          position: 1,
        })
        .returning(),
      "task",
    );

    mockAuthenticatedSession(member.user);
    const { app } = createApp();

    const key = `workspace/${member.workspace.id}/project/${project.id}/task/${task.id}/descriptions/report.pdf`;
    await stageFilesystemObject(key, 102400);

    const response = await app.request(
      `/api/task/image-upload/${task.id}/finalize`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          key,
          filename: "report.pdf",
          contentType: "application/pdf",
          size: 102400,
          surface: "description",
        }),
      },
    );

    expect(response.status).toBe(200);
    const payload = (await response.json()) as { id: string; url: string };

    const asset = await db.query.assetTable.findFirst({
      where: (t, { eq }) => eq(t.id, payload.id),
    });
    expect(asset?.kind).toBe("attachment");
  });

  it("rejects an upload whose bytes do not match the declared type and deletes the object", async () => {
    const member = await createWorkspaceMember();
    const { project, columns } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    await grantWorkItemProjectAccess(member.user.id, project.id);
    const task = requireRow(
      await db
        .insert(schema.taskTable)
        .values({
          projectId: project.id,
          userId: member.user.id,
          title: "Sniff test",
          status: "to-do",
          columnId: columns.todo.id,
          priority: "medium",
          number: 1,
          position: 1,
        })
        .returning(),
      "task",
    );
    mockAuthenticatedSession(member.user);
    const { app } = createApp();

    // A shell script renamed to .png and declared image/png.
    const key = `workspace/${member.workspace.id}/project/${project.id}/task/${task.id}/descriptions/evil.png`;
    await stageFilesystemObject(key, 2048, Buffer.from("#!/bin/sh\n"));

    const response = await app.request(
      `/api/task/image-upload/${task.id}/finalize`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          key,
          filename: "evil.png",
          contentType: "image/png",
          size: 2048,
          surface: "description",
        }),
      },
    );

    expect(response.status).toBe(400);
    expect(await db.query.assetTable.findMany()).toHaveLength(0);
    await expect(stat(join(filesystemRoot, key))).rejects.toThrow();
  });

  async function finalizeFixture() {
    const member = await createWorkspaceMember();
    const { project, columns } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    await grantWorkItemProjectAccess(member.user.id, project.id);
    const task = requireRow(
      await db
        .insert(schema.taskTable)
        .values({
          projectId: project.id,
          userId: member.user.id,
          title: "Finalize fixture",
          status: "to-do",
          columnId: columns.todo.id,
          priority: "medium",
          number: 1,
          position: 1,
        })
        .returning(),
      "task",
    );
    mockAuthenticatedSession(member.user);
    const { app } = createApp();
    const prefix = `workspace/${member.workspace.id}/project/${project.id}/task/${task.id}/descriptions`;
    const finalize = (key: string, contentType: string, size: number) =>
      app.request(`/api/task/image-upload/${task.id}/finalize`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          key,
          filename: key.split("/").pop(),
          contentType,
          size,
          surface: "description",
        }),
      });
    const presign = async (
      filename: string,
      contentType: string,
      size: number,
    ) => {
      const response = await app.request(
        new Request(`http://localhost:1337/api/task/image-upload/${task.id}`, {
          method: "PUT",
          headers: {
            "content-type": "application/json",
            host: "localhost:1337",
          },
          body: JSON.stringify({
            filename,
            contentType,
            size,
            surface: "description",
          }),
        }),
      );
      expect(response.status).toBe(200);
      return ((await response.json()) as { key: string }).key;
    };
    return { prefix, finalize, presign };
  }

  const gcRowsFor = async (key: string) =>
    (
      await db.execute<{ object_key: string }>(
        sql`SELECT object_key FROM attachment_object_gc WHERE object_key LIKE ${`%/final/%${key.split("/").pop()}`}`,
      )
    ).rows;

  const finalFiles = async (prefix: string) =>
    (await readdir(join(filesystemRoot, prefix, "final")).catch(() => [])).map(
      (name) => join(prefix, "final", name),
    );

  it("serves the validated bytes even when the presigned upload URL is replayed after finalize", async () => {
    const { prefix, finalize } = await finalizeFixture();
    const key = `${prefix}/replay.png`;
    await stageFilesystemObject(key, 2048);

    const response = await finalize(key, "image/png", 2048);
    expect(response.status).toBe(200);
    const { id } = (await response.json()) as { id: string };

    // A second PUT through the still-valid URL lands on the vacated key.
    await stageFilesystemObject(key, 2048, Buffer.from("<script>x</script>"));

    const asset = await db.query.assetTable.findFirst({
      where: (t, { eq }) => eq(t.id, id),
    });
    const served = await readFile(join(filesystemRoot, asset?.objectKey ?? ""));
    expect(served.subarray(0, 8).equals(PNG_SIGNATURE)).toBe(true);
  });

  it("sniffs by the key's image extension even when finalize declares a non-image type", async () => {
    const { prefix, finalize } = await finalizeFixture();
    for (const declared of ["text/plain", "application/octet-stream"]) {
      const key = `${prefix}/${declared.replace("/", "-")}.png`;
      await stageFilesystemObject(key, 512, Buffer.from("#!/bin/sh\n"));
      expect((await finalize(key, declared, 512)).status).toBe(400);
      await expect(stat(join(filesystemRoot, key))).rejects.toThrow();
    }
    expect(await db.query.assetTable.findMany()).toHaveLength(0);
  });

  it("accepts every type the web uploader sends when the bytes match", async () => {
    const { prefix, finalize } = await finalizeFixture();
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
    const avif = Buffer.concat([Buffer.alloc(4), Buffer.from("ftypavif")]);
    const cases: [string, string, Buffer][] = [
      ["a.apng", "image/apng", PNG_SIGNATURE],
      ["b.avif", "image/avif", avif],
      ["c.jpg", "image/jpg", jpeg],
      ["d.bin", "application/octet-stream", PNG_SIGNATURE],
    ];
    for (const [name, declared, signature] of cases) {
      const key = `${prefix}/${name}`;
      await stageFilesystemObject(key, 512, signature);
      expect((await finalize(key, declared, 512)).status).toBe(200);
    }
  });

  it("binds finalize to the type validated at presign", async () => {
    process.env.TASKDESK_AGENT_URL = "https://localhost:1337";
    process.env.TASKDESK_STORAGE_DRIVER = "filesystem";
    const { finalize, presign } = await finalizeFixture();

    // Presigned as image/png under a .txt filename: the key carries the validated type.
    const key = await presign("payload.txt", "image/png", 512);
    expect(key).toMatch(/\.png$/u);
    await stageFilesystemObject(key, 512, Buffer.from("<script>x</script>"));

    // Declaring text/plain at finalize must not skip the sniff, and image/png fails it.
    expect((await finalize(key, "text/plain", 512)).status).toBe(400);
    expect((await finalize(key, "image/png", 512)).status).toBe(400);
    expect(await db.query.assetTable.findMany()).toHaveLength(0);

    // A generic upload cannot be finalized as an image either.
    const generic = await presign("notes.png", "application/octet-stream", 512);
    expect(generic).not.toMatch(/\.png$/u);
    await stageFilesystemObject(generic, 512, PNG_SIGNATURE);
    expect((await finalize(generic, "image/png", 512)).status).toBe(400);
  });

  async function failAssetInserts(enabled: boolean) {
    if (enabled) {
      await db.execute(
        sql`CREATE OR REPLACE FUNCTION fail_asset_insert() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'asset insert failed'; END $$ LANGUAGE plpgsql`,
      );
      await db.execute(
        sql`CREATE TRIGGER fail_asset_insert BEFORE INSERT ON asset FOR EACH ROW EXECUTE FUNCTION fail_asset_insert()`,
      );
    } else {
      await db.execute(sql`DROP TRIGGER IF EXISTS fail_asset_insert ON asset`);
    }
  }

  it("keeps a durable cleanup owner for the final key when the asset insert fails", async () => {
    delete process.env.TASKDESK_ROLE;
    const { prefix, finalize } = await finalizeFixture();
    const key = `${prefix}/insert-fails.png`;
    await stageFilesystemObject(key, 512);

    await failAssetInserts(true);
    let status: number;
    try {
      status = (await finalize(key, "image/png", 512)).status;
    } finally {
      await failAssetInserts(false);
    }
    expect(status).toBeGreaterThanOrEqual(500);
    expect(await db.query.assetTable.findMany()).toHaveLength(0);

    // The moved object is still there, owned by an intent row.
    expect(await finalFiles(prefix)).toHaveLength(1);
    expect(await gcRowsFor(key)).toHaveLength(1);

    await db.execute(
      sql`UPDATE attachment_object_gc SET retry_at = now() - interval '1 second' WHERE attachment_id IS NOT NULL`,
    );
    const outcome = await collectQueuedAttachmentObjects();
    expect(outcome.deleted).toBe(1);
    expect(await finalFiles(prefix)).toHaveLength(0);
  });

  it("cleans the final key when the source delete fails after the copy", async () => {
    const { prefix, finalize } = await finalizeFixture();
    const key = `${prefix}/delete-fails.png`;
    await stageFilesystemObject(key, 512);
    vi.spyOn(storage, "finalizeStorageObject").mockImplementation(
      async (from, to) => {
        await mkdir(dirname(join(filesystemRoot, to)), { recursive: true });
        await copyFile(join(filesystemRoot, from), join(filesystemRoot, to));
        throw new Error("source delete failed");
      },
    );

    expect((await finalize(key, "image/png", 512)).status).toBe(400);
    expect(await db.query.assetTable.findMany()).toHaveLength(0);
    expect(await finalFiles(prefix)).toHaveLength(0);
    expect(await gcRowsFor(key)).toHaveLength(0);
  });

  it("keeps the intent when storage cannot confirm the copy", async () => {
    delete process.env.TASKDESK_ROLE;
    const { prefix, finalize } = await finalizeFixture();
    const key = `${prefix}/unknown.png`;
    await stageFilesystemObject(key, 512);
    vi.spyOn(storage, "finalizeStorageObject").mockImplementation(
      async (from, to) => {
        await mkdir(dirname(join(filesystemRoot, to)), { recursive: true });
        await copyFile(join(filesystemRoot, from), join(filesystemRoot, to));
        throw new storage.FinalizeOutcomeUnknownError("unconfirmed");
      },
    );

    expect((await finalize(key, "image/png", 512)).status).toBe(503);
    expect(await finalFiles(prefix)).toHaveLength(1);
    expect(await gcRowsFor(key)).toHaveLength(1);
  });

  it("treats MIME parameters and case like the bare type at presign and finalize", async () => {
    process.env.TASKDESK_AGENT_URL = "https://localhost:1337";
    process.env.TASKDESK_STORAGE_DRIVER = "filesystem";
    const { prefix, finalize, presign } = await finalizeFixture();
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);

    // Parameters on the presigned type still bind the key to image/png.
    const evil = await presign("payload.txt", "image/png; charset=utf-8", 512);
    expect(evil).toMatch(/\.png$/u);
    await stageFilesystemObject(evil, 512, Buffer.from("<script>x</script>"));
    expect((await finalize(evil, "text/plain", 512)).status).toBe(400);
    await expect(stat(join(filesystemRoot, evil))).rejects.toThrow();
    expect(await finalFiles(prefix)).toHaveLength(0);

    // Upper case with valid bytes is accepted and stored as the bare type.
    const upper = await presign("shot.txt", "IMAGE/PNG", 512);
    expect(upper).toMatch(/\.png$/u);
    await stageFilesystemObject(upper, 512, PNG_SIGNATURE);
    expect((await finalize(upper, "IMAGE/PNG", 512)).status).toBe(200);

    // image/jpg with a parameter is JPEG; non-JPEG bytes are refused.
    const good = await presign("a.txt", "image/jpg; q=1", 512);
    expect(good).toMatch(/\.jpg$/u);
    await stageFilesystemObject(good, 512, jpeg);
    expect((await finalize(good, "image/jpg; q=1", 512)).status).toBe(200);
    const bad = await presign("b.txt", "image/jpg; q=1", 512);
    await stageFilesystemObject(bad, 512, PNG_SIGNATURE);
    expect((await finalize(bad, "image/jpg; q=1", 512)).status).toBe(400);

    const mimes = (await db.query.assetTable.findMany())
      .map((asset) => asset.mimeType)
      .sort();
    expect(mimes).toEqual(["image/jpeg", "image/png"]);
  });

  async function tasksFixture(count: number) {
    const member = await createWorkspaceMember();
    const { project, columns } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    await grantWorkItemProjectAccess(member.user.id, project.id);
    const tasks = await db
      .insert(schema.taskTable)
      .values(
        Array.from({ length: count }, (_, index) => ({
          projectId: project.id,
          userId: member.user.id,
          title: `Task ${index + 1}`,
          status: "to-do",
          columnId: columns.todo.id,
          priority: "medium",
          number: index + 1,
          position: index + 1,
        })),
      )
      .returning();
    mockAuthenticatedSession(member.user);
    const { app } = createApp();
    const prefixOf = (taskId: string) =>
      `workspace/${member.workspace.id}/project/${project.id}/task/${taskId}/descriptions`;
    const finalize = (taskId: string, key: string) =>
      app.request(`/api/task/image-upload/${taskId}/finalize`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          key,
          filename: "pool.png",
          contentType: "image/png",
          size: 512,
          surface: "description",
        }),
      });
    return { project, tasks, prefixOf, finalize };
  }

  /** Parks every caller until `release()`; `full` resolves once `parties` have arrived. */
  function gate(parties: number) {
    let arrived = 0;
    let release: () => void = () => {};
    let fill: () => void = () => {};
    const open = new Promise<void>((resolve) => {
      release = resolve;
    });
    const full = new Promise<void>((resolve) => {
      fill = resolve;
    });
    return {
      full,
      release,
      arrive: async () => {
        arrived += 1;
        if (arrived >= parties) fill();
        await open;
      },
    };
  }

  it("holds no database connection during storage I/O, so ten concurrent finalizes finish", async () => {
    const { tasks, prefixOf, finalize } = await tasksFixture(10);
    const pool = getDatabasePool();
    const original = storage.finalizeStorageObject;
    const parked = gate(10);
    vi.spyOn(storage, "finalizeStorageObject").mockImplementation(
      async (from, to) => {
        await parked.arrive();
        return original(from, to);
      },
    );
    const keys = tasks.map((task) => `${prefixOf(task.id)}/pool.png`);
    await Promise.all(keys.map((key) => stageFilesystemObject(key, 512)));

    const responses = tasks.map((task, index) =>
      finalize(task.id, keys[index] ?? ""),
    );
    let checkedOut = -1;
    try {
      await Promise.race([
        parked.full,
        new Promise((_, reject) =>
          setTimeout(
            () => reject(new Error("finalizes never reached storage")),
            20_000,
          ),
        ),
      ]);
      checkedOut = pool.totalCount - pool.idleCount;
    } finally {
      parked.release();
    }
    const statuses = await Promise.all(
      responses.map(async (response) => (await response).status),
    );

    // The pool has ten connections: every request was in storage at once and held none.
    expect(checkedOut).toBe(0);
    expect(statuses).toEqual(Array(10).fill(200));
    expect(await db.query.assetTable.findMany()).toHaveLength(10);
    expect(
      (
        await db.execute(
          sql`SELECT 1 FROM attachment_object_gc WHERE attachment_id IS NOT NULL`,
        )
      ).rows,
    ).toHaveLength(0);
  });

  it("refuses and discards the object when the project is soft-deleted between phases", async () => {
    const { project, tasks, prefixOf, finalize } = await tasksFixture(1);
    const task = requireRow(tasks, "task");
    const prefix = prefixOf(task.id);
    const key = `${prefix}/freeze.png`;
    await stageFilesystemObject(key, 512);
    const original = storage.finalizeStorageObject;
    vi.spyOn(storage, "finalizeStorageObject").mockImplementation(
      async (from, to) => {
        await original(from, to);
        await db
          .update(schema.projectTable)
          .set({ deletedAt: new Date(), purgeAfter: new Date() })
          .where(eq(schema.projectTable.id, project.id));
      },
    );

    expect((await finalize(task.id, key)).status).toBe(404);
    expect(await db.query.assetTable.findMany()).toHaveLength(0);
    expect(await finalFiles(prefix)).toHaveLength(0);
    expect(await gcRowsFor(key)).toHaveLength(0);
  });

  it("records one asset when the same key is finalized twice at once", async () => {
    const { tasks, prefixOf, finalize } = await tasksFixture(1);
    const task = requireRow(tasks, "task");
    const prefix = prefixOf(task.id);
    const key = `${prefix}/duplicate.png`;
    await stageFilesystemObject(key, 512);
    // Both calls copy the source before either looks at the bytes (the source is kept), so both
    // reach the final transaction; the task lock serialises them there.
    const parked = gate(2);
    vi.spyOn(storage, "finalizeStorageObject").mockImplementation(
      async (from, to) => {
        await copyFile(
          join(filesystemRoot, from),
          join(filesystemRoot, to),
        ).catch(async () => {
          await mkdir(dirname(join(filesystemRoot, to)), { recursive: true });
          await copyFile(join(filesystemRoot, from), join(filesystemRoot, to));
        });
      },
    );
    const original = storage.getObjectSizeAndHeader;
    vi.spyOn(storage, "getObjectSizeAndHeader").mockImplementation(
      async (objectKey, bytes) => {
        await parked.arrive();
        return original(objectKey, bytes);
      },
    );

    const both = Promise.all([finalize(task.id, key), finalize(task.id, key)]);
    await Promise.race([
      parked.full,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("finalizes never met")), 20_000),
      ),
    ]).finally(parked.release);
    const responses = await both;

    expect(responses.map((response) => response.status)).toEqual([200, 200]);
    const ids = await Promise.all(
      responses.map(
        async (response) => ((await response.json()) as { id: string }).id,
      ),
    );
    expect(ids[0]).toBe(ids[1]);
    const assets = await db.query.assetTable.findMany();
    expect(assets).toHaveLength(1);
    // The loser's own object is gone; the winner's stays under the asset.
    expect(await finalFiles(prefix)).toEqual([assets[0]?.objectKey]);
    expect(await gcRowsFor(key)).toHaveLength(0);

    // A later replay answers with the recorded asset and touches nothing.
    const replay = await finalize(task.id, key);
    expect(replay.status).toBe(200);
    expect(((await replay.json()) as { id: string }).id).toBe(ids[0]);
    expect(await db.query.assetTable.findMany()).toHaveLength(1);
  });

  it("rejects key that does not match the task context", async () => {
    process.env.KANEO_API_URL = "http://localhost:1337";

    const member = await createWorkspaceMember();
    const { project, columns } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    await grantWorkItemProjectAccess(member.user.id, project.id);

    const task = requireRow(
      await db
        .insert(schema.taskTable)
        .values({
          projectId: project.id,
          userId: member.user.id,
          title: "Bad key test",
          status: "to-do",
          columnId: columns.todo.id,
          priority: "medium",
          number: 1,
          position: 1,
        })
        .returning(),
      "task",
    );

    mockAuthenticatedSession(member.user);
    const { app } = createApp();

    const response = await app.request(
      `/api/task/image-upload/${task.id}/finalize`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          key: "totally/wrong/path/image.png",
          filename: "test.png",
          contentType: "image/png",
          size: 100,
          surface: "description",
        }),
      },
    );

    expect(response.status).toBe(400);
    const text = await response.text();
    expect(text).toBe("Image upload key does not match the task context.");
  });

  it("rejects unauthenticated requests", async () => {
    process.env.KANEO_API_URL = "http://localhost:1337";

    const member = await createWorkspaceMember();
    const { project, columns } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    await grantWorkItemProjectAccess(member.user.id, project.id);

    const task = requireRow(
      await db
        .insert(schema.taskTable)
        .values({
          projectId: project.id,
          userId: member.user.id,
          title: "Auth test",
          status: "to-do",
          columnId: columns.todo.id,
          priority: "medium",
          number: 1,
          position: 1,
        })
        .returning(),
      "task",
    );

    mockAnonymousSession();
    const { app } = createApp();

    const response = await app.request(
      `/api/task/image-upload/${task.id}/finalize`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          key: "some/key.png",
          filename: "test.png",
          contentType: "image/png",
          size: 100,
          surface: "description",
        }),
      },
    );

    expect(response.status).toBe(401);
  });

  it("issue #290: answers requests from users outside the workspace with the same 404 an unknown task id gets, not a distinguishing 403", async () => {
    process.env.KANEO_API_URL = "http://localhost:1337";

    const member = await createWorkspaceMember();
    const outsiderId = `user-${randomUUID()}`;

    const outsider = requireRow(
      await db
        .insert(schema.userTable)
        .values({
          id: outsiderId,
          email: `${outsiderId}@example.com`,
          emailVerified: true,
          name: "Outsider",
        })
        .returning(),
      "outsider",
    );
    await prepareAuthenticatedApiFixture(outsider.id);

    const { project, columns } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });

    await grantWorkItemProjectAccess(member.user.id, project.id);

    const task = requireRow(
      await db
        .insert(schema.taskTable)
        .values({
          projectId: project.id,
          userId: member.user.id,
          title: "RBAC test",
          status: "to-do",
          columnId: columns.todo.id,
          priority: "medium",
          number: 1,
          position: 1,
        })
        .returning(),
      "task",
    );

    mockAuthenticatedSession(outsider);
    const { app } = createApp();

    const response = await app.request(
      `/api/task/image-upload/${task.id}/finalize`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          key: `workspace/${member.workspace.id}/project/${project.id}/task/${task.id}/descriptions/rbac-test.png`,
          filename: "rbac-test.png",
          contentType: "image/png",
          size: 100,
          surface: "description",
        }),
      },
    );

    // Before #290, `workspaceAccess.fromTask()` answered 403 for a task that exists in
    // a workspace the caller can't reach, distinguishing it from a nonexistent task
    // (404). It now answers both identically -- see
    // `tests/api/utils/workspace-access-middleware.test.ts` for the helper-level proof.
    expect(response.status).toBe(404);
    await expect(response.text()).resolves.toBe("Task not found");
  });
});
