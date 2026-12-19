import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import db, { schema } from "../../../apps/api/src/database";
import { importMappingProfileTable } from "../../../apps/api/src/database/schema-imports";
import { unregisterImportAdapter } from "../../../apps/api/src/imports/engine/adapter";
import { clearFakeFixtures } from "../../../apps/api/src/imports/engine/test-adapter";
import { createApp } from "../../../apps/api/src/index";
import { resetTestDatabase } from "../helpers/database";
import { createWorkspaceMember, requireRow } from "../helpers/fixtures";
import {
  confirmAll,
  engineFixture,
  makeRecords,
  post,
  registerFake,
  req,
  runRow,
  runSetupStep,
  setFakeFixture,
  startRun,
} from "./engine-helpers";

beforeEach(async () => {
  await resetTestDatabase();
  clearFakeFixtures();
  registerFake(2);
});

afterEach(() => {
  unregisterImportAdapter("import.mcp");
  clearFakeFixtures();
});

type MappingReceipt = Record<string, unknown> & {
  mappingVersion: number;
  entries: Array<Record<string, unknown>>;
};

async function mappingProfileFingerprint() {
  const rows = await db
    .select({
      id: importMappingProfileTable.id,
      version: importMappingProfileTable.version,
      mapping: importMappingProfileTable.mapping,
    })
    .from(importMappingProfileTable);
  expect(rows).toHaveLength(1);
  return requireRow(rows, "mapping profile");
}

async function runAuditFingerprint(runId: string) {
  const rows = await db
    .select({ id: schema.auditLogTable.id })
    .from(schema.auditLogTable)
    .where(
      and(
        eq(schema.auditLogTable.entityType, "import_run"),
        eq(schema.auditLogTable.entityId, runId),
      ),
    );
  return rows.map(({ id }) => id).sort();
}

describe("engine mapping replay authority", () => {
  it("replays a changed receipt without duplicate effects, preserves it after legitimate progress, and refuses lost scope authority", async () => {
    const f = await engineFixture();
    setFakeFixture("mapping-replay-changed", {
      records: makeRecords(f.type.key, 3, {
        state: (index) => (index === 2 ? "Weird" : "Backlog"),
      }),
    });
    const { app } = createApp();
    const { run, mapping } = await startRun(app, f, "mapping-replay-changed");
    const confirmed = await confirmAll(
      app,
      f.key,
      run.id,
      mapping.mappingVersion,
    );
    const body = {
      expectedMappingVersion: confirmed.mappingVersion,
      entries: [
        {
          domain: "state",
          value: "Weird",
          target: { kind: "group", group: "started" },
        },
      ],
    };
    const init = post(body, "mapping-changed-replay");
    const path = `/api/imports/${run.id}/mapping`;

    const first = await req(app, f.key, path, init);
    expect(first.status, await first.clone().text()).toBe(200);
    const receipt = (await first.json()) as MappingReceipt;
    expect(receipt.mappingVersion).toBe(confirmed.mappingVersion + 1);
    expect(receipt.completeness).toMatchObject({ complete: true });
    const profileAfterWrite = await mappingProfileFingerprint();
    const runAfterWrite = await runRow(run.id);
    const auditsAfterWrite = await runAuditFingerprint(run.id);

    const replay = await req(app, f.key, path, init);
    expect(replay.status, await replay.clone().text()).toBe(200);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(await replay.json()).toEqual(receipt);
    expect(await mappingProfileFingerprint()).toEqual(profileAfterWrite);
    expect(await runRow(run.id)).toMatchObject({
      version: runAfterWrite.version,
      engineDryRunDigest: runAfterWrite.engineDryRunDigest,
      approvedDigest: runAfterWrite.approvedDigest,
    });
    expect(await runAuditFingerprint(run.id)).toEqual(auditsAfterWrite);

    await runSetupStep(app, f.key, run.id, "dry-run-all");
    const progressedRun = await runRow(run.id);
    expect(progressedRun.engineDryRunDigest).toMatch(/^[a-f0-9]{64}$/u);
    const auditsAfterProgress = await runAuditFingerprint(run.id);
    expect(auditsAfterProgress.length).toBeGreaterThan(auditsAfterWrite.length);

    const historical = await req(app, f.key, path, init);
    expect(historical.status, await historical.clone().text()).toBe(200);
    expect(historical.headers.get("idempotent-replayed")).toBe("true");
    expect(await historical.json()).toEqual(receipt);
    expect(await runRow(run.id)).toMatchObject({
      version: progressedRun.version,
      engineDryRunDigest: progressedRun.engineDryRunDigest,
      approvedDigest: progressedRun.approvedDigest,
    });
    expect(await mappingProfileFingerprint()).toEqual(profileAfterWrite);
    expect(await runAuditFingerprint(run.id)).toEqual(auditsAfterProgress);

    await db
      .update(schema.userTable)
      .set({ role: "user" })
      .where(eq(schema.userTable.id, f.user.id));
    const adminDenied = await req(app, f.key, path, init);
    expect(adminDenied.status).toBe(403);
    expect(adminDenied.headers.get("idempotent-replayed")).toBeNull();

    await db
      .update(schema.userTable)
      .set({ role: "admin" })
      .where(eq(schema.userTable.id, f.user.id));
    await db
      .update(schema.projectTable)
      .set({ archivedAt: new Date() })
      .where(eq(schema.projectTable.id, f.project.id));
    const projectDenied = await req(app, f.key, path, init);
    expect(projectDenied.status).toBe(404);
    expect(projectDenied.headers.get("idempotent-replayed")).toBeNull();
    expect(await runRow(run.id)).toMatchObject({
      version: progressedRun.version,
      engineDryRunDigest: progressedRun.engineDryRunDigest,
    });
    expect(await mappingProfileFingerprint()).toEqual(profileAfterWrite);
    expect(await runAuditFingerprint(run.id)).toEqual(auditsAfterProgress);
  });

  it("replays the original receipt after count-only rediscovery at the same version", async () => {
    const f = await engineFixture();
    setFakeFixture("mapping-replay-count-only", {
      records: makeRecords(f.type.key, 3, {
        state: (index) => (index === 2 ? "Weird" : "Backlog"),
      }),
    });
    const { app } = createApp();
    const { run, mapping } = await startRun(
      app,
      f,
      "mapping-replay-count-only",
    );
    const confirmed = await confirmAll(
      app,
      f.key,
      run.id,
      mapping.mappingVersion,
    );
    const body = {
      expectedMappingVersion: confirmed.mappingVersion,
      entries: [
        {
          domain: "state",
          value: "Weird",
          target: { kind: "group", group: "started" },
        },
      ],
    };
    const init = post(body, "mapping-count-only-replay");
    const path = `/api/imports/${run.id}/mapping`;

    const first = await req(app, f.key, path, init);
    expect(first.status, await first.clone().text()).toBe(200);
    const receipt = (await first.json()) as MappingReceipt;
    expect(receipt.mappingVersion).toBe(confirmed.mappingVersion + 1);
    expect(
      receipt.entries.find(
        (entry) => entry.domain === "state" && entry.value === "Backlog",
      ),
    ).toMatchObject({ affected: 2 });

    setFakeFixture("mapping-replay-count-only", {
      records: makeRecords(f.type.key, 5, {
        state: (index) => (index === 2 ? "Weird" : "Backlog"),
      }),
    });
    await runSetupStep(app, f.key, run.id, "discover");
    const profileAfterRediscovery = await mappingProfileFingerprint();
    expect(profileAfterRediscovery.version).toBe(receipt.mappingVersion);
    const rediscoveredEntries = (
      profileAfterRediscovery.mapping as {
        entries: MappingReceipt["entries"];
      }
    ).entries;
    expect(
      rediscoveredEntries.find(
        (entry) => entry.domain === "state" && entry.value === "Backlog",
      ),
    ).toMatchObject({ affected: 4 });
    expect(
      rediscoveredEntries.find((entry) => entry.domain === "type"),
    ).toMatchObject({ affected: 5 });
    const runAfterRediscovery = await runRow(run.id);
    const auditsAfterRediscovery = await runAuditFingerprint(run.id);

    const replay = await req(app, f.key, path, init);
    expect(replay.status, await replay.clone().text()).toBe(200);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(await replay.json()).toEqual(receipt);
    expect(await mappingProfileFingerprint()).toEqual(profileAfterRediscovery);
    expect(await runRow(run.id)).toMatchObject({
      version: runAfterRediscovery.version,
      engineDryRunDigest: runAfterRediscovery.engineDryRunDigest,
      approvedDigest: runAfterRediscovery.approvedDigest,
    });
    expect(await runAuditFingerprint(run.id)).toEqual(auditsAfterRediscovery);
  });

  it("replays a no-op receipt without a version bump, audit or invalidation on either call", async () => {
    const f = await engineFixture();
    setFakeFixture("mapping-replay-noop", {
      records: makeRecords(f.type.key, 2),
    });
    const { app } = createApp();
    const { run, mapping } = await startRun(app, f, "mapping-replay-noop");
    const confirmed = await confirmAll(
      app,
      f.key,
      run.id,
      mapping.mappingVersion,
    );
    const body = {
      expectedMappingVersion: confirmed.mappingVersion,
      entries: [
        {
          domain: "state",
          value: "Backlog",
          target: { kind: "group", group: "backlog" },
        },
      ],
    };
    const init = post(body, "mapping-noop-replay");
    const path = `/api/imports/${run.id}/mapping`;
    const auditsBefore = await runAuditFingerprint(run.id);
    const runBefore = await runRow(run.id);
    const profileBefore = await mappingProfileFingerprint();

    const first = await req(app, f.key, path, init);
    expect(first.status, await first.clone().text()).toBe(200);
    const receipt = (await first.json()) as MappingReceipt;
    expect(receipt.mappingVersion).toBe(confirmed.mappingVersion);
    expect(await runAuditFingerprint(run.id)).toEqual(auditsBefore);
    expect(await runRow(run.id)).toMatchObject({
      version: runBefore.version,
      engineDryRunDigest: runBefore.engineDryRunDigest,
    });
    expect(await mappingProfileFingerprint()).toEqual(profileBefore);

    const replay = await req(app, f.key, path, init);
    expect(replay.status, await replay.clone().text()).toBe(200);
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(await replay.json()).toEqual(receipt);
    expect(await runAuditFingerprint(run.id)).toEqual(auditsBefore);
    expect(await runRow(run.id)).toMatchObject({
      version: runBefore.version,
      engineDryRunDigest: runBefore.engineDryRunDigest,
    });
    expect(await mappingProfileFingerprint()).toEqual(profileBefore);
  });

  it("rechecks a person target before serving a historical receipt", async () => {
    const f = await engineFixture();
    const targetMember = await createWorkspaceMember({
      userName: "Imported Target",
    });
    setFakeFixture("mapping-replay-person", {
      records: makeRecords(f.type.key, 1).map((record) => ({
        ...record,
        assigneeEmail: targetMember.user.email,
      })),
    });
    const { app } = createApp();
    const { run, mapping } = await startRun(app, f, "mapping-replay-person");
    const personEntry = mapping.entries.find(
      (entry: Record<string, unknown>) => entry.domain === "person",
    );
    expect(personEntry).toMatchObject({
      target: { kind: "target" },
      status: "proposed",
    });
    const targetPerson = requireRow(
      await db
        .select()
        .from(schema.personTable)
        .where(eq(schema.personTable.userId, targetMember.user.id)),
      "target person",
    );
    expect(personEntry?.target).toMatchObject({ id: targetPerson.id });
    const body = {
      expectedMappingVersion: mapping.mappingVersion,
      entries: [
        {
          domain: "person",
          value: personEntry?.value,
          target: { kind: "target", id: targetPerson.id },
        },
      ],
    };
    const init = post(body, "mapping-person-replay");
    const path = `/api/imports/${run.id}/mapping`;

    const first = await req(app, f.key, path, init);
    expect(first.status, await first.clone().text()).toBe(200);
    const receipt = (await first.json()) as MappingReceipt;
    const replay = await req(app, f.key, path, init);
    expect(replay.status, await replay.clone().text()).toBe(200);
    expect(await replay.json()).toEqual(receipt);

    await db
      .update(schema.personTable)
      .set({ side: "customer" })
      .where(eq(schema.personTable.id, targetPerson.id));
    const denied = await req(app, f.key, path, init);
    expect(denied.status, await denied.clone().text()).toBe(422);
    expect(await denied.text()).toBe("mapping_person_not_in_organisation");
    expect(denied.headers.get("idempotent-replayed")).toBeNull();
  });
});
