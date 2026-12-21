import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const script = readFileSync(path.join(root, "scripts/deploy.sh"), "utf8");
const previousDigest = `sha256:${"a".repeat(64)}`;

function caseBody(name) {
  const marker = `\n  ${name})\n    # backup`;
  const start = script.indexOf(marker);
  assert.ok(start >= 0, `${name} case is missing`);
  const bodyStart = start + `\n  ${name})\n`.length;
  const end = script.indexOf("\n    ;;", bodyStart);
  assert.ok(end > bodyStart, `${name} case end is missing`);
  return script.slice(bodyStart, end);
}

function executableLines(body) {
  return body
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");
}

function runUpgradeHarness(t, options = {}) {
  const directory = mkdtempSync(path.join(os.tmpdir(), "deploy-upgrade-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const log = path.join(directory, "calls.log");
  const warnings = path.join(directory, "warnings.log");
  const state = path.join(directory, "state");
  const harness = path.join(directory, "harness.sh");
  const body = caseBody("upgrade");
  const source = `set -Eeuo pipefail
LOG=${JSON.stringify(log)}
WARNINGS=${JSON.stringify(warnings)}
STATE=${JSON.stringify(state)}
: > "$LOG"
: > "$WARNINGS"
mkdir -p "$STATE"
TARGET=production
OVERLAY_SET=${options.overlaySet ?? 0}
OVERLAY=${JSON.stringify(options.overlay ?? "")}
UPGRADE_REF=
CALLER_IMAGE_DIGEST_SET=
CALLER_IMAGE_DIGEST=
HAVE_BACKUP=1
PROBE=1
TASKDESK_IMAGE_TAG=v1.2.3
TASKDESK_IMAGE_DIGEST=
say() { printf 'say %s\\n' "$*" >> "$LOG"; }
warn() { printf '%s\\n' "$*" >> "$WARNINGS"; }
ok() { printf 'ok %s\\n' "$*" >> "$LOG"; }
die() { printf 'die %s\\n' "$*" >> "$LOG"; exit 97; }
record() { printf '%s\\n' "$*" >> "$LOG"; }
docker() {
  record "docker $*"
  if [[ "$*" == *RepoDigests* ]]; then
    printf 'ghcr.io/thomasheinthura/taskdesk@${previousDigest}\\n'
  elif [[ "$*" == *Config.Image* ]]; then
    printf 'ghcr.io/thomasheinthura/taskdesk:v1.2.2\\n'
  fi
}
dc() {
  record "dc $*"
  case "$*" in
    "images -q taskdesk") printf 'image-id\\n' ;;
    "ps -q taskdesk") printf 'container-id\\n' ;;
    "ps --status running -q taskdesk")
      if [[ "${options.wasRunning ?? true}" == true ]]; then printf 'container-id\\n'; fi
      ;;
    "run --rm migrate")
      : > "$STATE/migrate-ran"
      return ${options.migrateStatus ?? 0}
      ;;
  esac
}
applied_migrations() {
  if [[ -f "$STATE/migrate-ran" && -n "${options.afterApplied ?? ""}" ]]; then
    if [[ "${options.afterAppliedStatus ?? 0}" -ne 0 ]]; then
      printf '%s\\n' ${JSON.stringify(options.afterApplied ?? "")}
      return ${options.afterAppliedStatus ?? 0}
    fi
    printf '%s\\n' ${JSON.stringify(options.afterApplied ?? "")}
  else
    printf '%s\\n' ${JSON.stringify(options.applied ?? "100")}
    return ${options.appliedStatus ?? 0}
  fi
}
image_migrations_after() {
  record "image_migrations_after $1"
  printf '%s' ${JSON.stringify(options.pendingMigrations ?? "### 0101_test\\nALTER TABLE example ADD COLUMN safe text;\\n")}
  return ${options.pendingStatus ?? 0}
}
report_destructive_sql() { record report_destructive_sql; cat >/dev/null; }
resolve_and_verify_image() {
  record resolve_and_verify_image
  TASKDESK_IMAGE_DIGEST=sha256:${"b".repeat(64)}
  export TASKDESK_IMAGE_DIGEST
}
assert_port_unpublished() { record assert_port_unpublished; }
probe_api() { record probe_api; }
persist_image_selection() { record "persist_image_selection $*"; }
${body}
`;
  writeFileSync(harness, source);
  const result = spawnSync("bash", [harness], {
    cwd: directory,
    encoding: "utf8",
  });
  return {
    result,
    output: `${result.stdout}${result.stderr}`,
    calls: readFileSync(log, "utf8"),
    warnings: readFileSync(warnings, "utf8"),
  };
}

test("upgrade stops live application traffic before running schema migrations", () => {
  const body = executableLines(caseBody("upgrade"));
  const warning = body.indexOf(
    "stopping taskdesk briefly before schema migration",
  );
  const stop = body.indexOf("dc stop taskdesk");
  const migrate = body.indexOf("dc run --rm migrate");
  const recreate = body.indexOf("dc up --no-start taskdesk");

  assert.ok(warning >= 0, "the operator warning is missing");
  assert.ok(stop > warning, "taskdesk must stop after the warning");
  assert.ok(migrate > stop, "migrate must run after taskdesk stops");
  assert.ok(recreate > migrate, "taskdesk must be recreated after migrate");
  assert.equal(
    body.includes("dc start taskdesk"),
    false,
    "failed upgrades must never auto-restart the previous taskdesk container",
  );
});

test("normal upgrade executes stop, migrate, then application replacement in order", (t) => {
  const run = runUpgradeHarness(t);
  assert.equal(run.result.status, 0, run.output);
  const stop = run.calls.indexOf("dc stop taskdesk");
  const migrate = run.calls.indexOf("dc run --rm migrate");
  const recreate = run.calls.indexOf("dc up -d --wait taskdesk");
  assert.ok(stop >= 0, run.calls);
  assert.ok(migrate > stop, run.calls);
  assert.ok(recreate > migrate, run.calls);
  assert.equal(run.calls.includes("dc start taskdesk"), false);
  assert.equal(
    (run.calls.match(/image_migrations_after/g) ?? []).length,
    1,
    "the destructive check should read pending migrations once",
  );
});

for (const scenario of [
  {
    name: "unchanged applied count and pending SQL (untracked pre-ledger writes may exist)",
    options: {
      migrateStatus: 23,
      applied: "100",
      afterApplied: "100",
      wasRunning: true,
    },
  },
  {
    name: "changed migration count",
    options: {
      migrateStatus: 29,
      applied: "100",
      afterApplied: "101",
      wasRunning: true,
    },
  },
  {
    name: "empty pending migration evidence",
    options: {
      migrateStatus: 31,
      applied: "100",
      afterApplied: "100",
      pendingMigrations: "",
      wasRunning: true,
    },
  },
  {
    name: "failed applied_migrations read with numeric stdout",
    options: {
      migrateStatus: 37,
      applied: "100",
      appliedStatus: 1,
      afterApplied: "100",
      wasRunning: true,
    },
    expectSkipWarning: true,
    expectNoDestructiveScan: true,
  },
  {
    name: "failed image_migrations_after scan with partial stdout",
    options: {
      migrateStatus: 41,
      applied: "100",
      pendingStatus: 1,
      pendingMigrations: "### 0101_partial\n",
      wasRunning: true,
    },
    expectSkipWarning: true,
    expectNoDestructiveScan: true,
  },
  {
    name: "previously stopped service",
    options: {
      migrateStatus: 43,
      applied: "100",
      afterApplied: "100",
      wasRunning: false,
    },
  },
]) {
  test(`failed migrate fails closed and prints restore guidance (${scenario.name})`, (t) => {
    const run = runUpgradeHarness(t, scenario.options);
    assert.equal(run.result.status, scenario.options.migrateStatus, run.output);
    assert.equal(run.calls.includes("dc start taskdesk"), false);
    assert.equal(run.calls.includes("dc up -d --wait taskdesk"), false);
    assert.match(run.warnings, /cannot be proved unchanged/);
    assert.match(run.warnings, /taskdesk remains STOPPED/);
    assert.match(run.warnings, /--restore-from <backup>/);
    if (scenario.expectSkipWarning) {
      assert.match(run.warnings, /destructive-migration check skipped/);
    }
    if (scenario.expectNoDestructiveScan) {
      assert.equal(run.calls.includes("report_destructive_sql"), false);
    }
  });
}

test("failed migrate with an explicit overlay quotes paths with spaces and directs deployment-specific restore", (t) => {
  const overlayPath = "/tmp/custom overlay.yml";
  const run = runUpgradeHarness(t, {
    migrateStatus: 47,
    overlaySet: 1,
    overlay: overlayPath,
  });
  assert.equal(run.result.status, 47, run.output);
  assert.equal(run.calls.includes("dc start taskdesk"), false);
  assert.equal(run.calls.includes("dc up -d --wait taskdesk"), false);
  assert.match(run.warnings, /cannot be proved unchanged/);
  assert.match(run.warnings, /--restore-from only supports --target/);
  assert.match(
    run.warnings,
    /scripts\/restore\.sh cannot consume a custom overlay/,
  );
  assert.match(run.warnings, /Keep taskdesk stopped/);
  assert.match(run.warnings, /deployment-specific restore procedure/);
  assert.match(run.warnings, /v1\.2\.2, sha256:a{64}/);
  assert.doesNotMatch(run.warnings, /--overlay\s+\S+\s+--restore-from/);

  const cmdMatch = run.warnings.match(/(scripts\/deploy\.sh rollback .+)$/m);
  assert.ok(cmdMatch, `rollback command missing in warnings:\n${run.warnings}`);
  const parsed = spawnSync(
    "bash",
    [
      "-c",
      `eval set -- ${JSON.stringify("")}; set -- ${cmdMatch[1]}; for a in "$@"; do printf '%s\\0' "$a"; done`,
    ],
    { encoding: "utf8" },
  );
  assert.equal(parsed.status, 0, parsed.stderr);
  const argv = parsed.stdout.split("\0").filter(Boolean);
  const overlayIndex = argv.indexOf("--overlay");
  assert.ok(
    overlayIndex >= 0,
    `argv missing --overlay: ${JSON.stringify(argv)}`,
  );
  assert.equal(argv[overlayIndex + 1], overlayPath);
  assert.equal(argv.length, overlayIndex + 2);
});

for (const wasRunning of [false, true]) {
  test(`restore.sh staging failure ${wasRunning ? "restarts exact stopped container" : "keeps taskdesk stopped"}`, (t) => {
    const restoreScript = readFileSync(
      path.join(root, "scripts/restore.sh"),
      "utf8",
    );
    const startMarker = "\nSTAGING_DB=";
    const endMarker = "\n# Retain the restored copy on any promotion failure.";
    const start = restoreScript.indexOf(startMarker);
    const end = restoreScript.indexOf(endMarker);
    assert.ok(start >= 0 && end > start, "restore.sh staging block is missing");
    const block = restoreScript.slice(start + 1, end);

    const directory = mkdtempSync(path.join(os.tmpdir(), "restore-staging-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const log = path.join(directory, "calls.log");
    const dump = path.join(directory, "postgres.dump");
    const harness = path.join(directory, "restore-harness.sh");
    writeFileSync(dump, "stub");
    writeFileSync(
      harness,
      `set -Eeuo pipefail
LOG=${JSON.stringify(log)}
: > "$LOG"
POSTGRES_DB=taskdesk
POSTGRES_USER=taskdesk
DATA_VOLUME=taskdesk_data
DUMP_FILE=${JSON.stringify(dump)}
dc() {
  printf 'dc %s\\n' "$*" >> "$LOG"
  case "$*" in
    "ps --status running -q taskdesk")
      if [ "${wasRunning ? "1" : "0"}" = "1" ]; then printf 'cid-prev\\n'; fi
      ;;
    "exec -T postgres pg_restore"*)
      return 47
      ;;
  esac
}
${block}
`,
    );
    const run = spawnSync("bash", [harness], {
      cwd: directory,
      encoding: "utf8",
    });
    const calls = readFileSync(log, "utf8");
    assert.equal(run.status, 47, `${run.stdout}${run.stderr}`);
    assert.match(calls, /DROP DATABASE IF EXISTS/);
    assert.equal(
      calls.includes("dc up -d --wait taskdesk"),
      false,
      `staging failure must never run dc up:\n${calls}`,
    );
    if (wasRunning) {
      assert.equal(calls.includes("dc start taskdesk"), true, calls);
    } else {
      assert.equal(calls.includes("dc start taskdesk"), false, calls);
      assert.match(
        run.stderr,
        /taskdesk was already stopped and remains stopped/,
      );
    }
  });
}

test("image_migrations_after inner command propagates missing journal and SQL read errors", (t) => {
  const match = script.match(
    /image_migrations_after\(\)\s*\{\n\s*image_sh '(.+)' sh "\$1"\n\}/,
  );
  assert.ok(match, "image_migrations_after definition is missing");
  const innerScript = match[1].replaceAll("'\"'\"'", "'");
  const directory = mkdtempSync(path.join(os.tmpdir(), "deploy-migrations-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));

  const missingJournal = spawnSync("sh", ["-c", innerScript, "sh", "100"], {
    cwd: directory,
    encoding: "utf8",
  });
  assert.notEqual(missingJournal.status, 0, "missing journal must fail");

  const drizzleDir = path.join(directory, "apps/api/drizzle");
  const metaDir = path.join(drizzleDir, "meta");
  const mkdir = spawnSync("mkdir", ["-p", metaDir]);
  assert.equal(mkdir.status, 0);
  writeFileSync(
    path.join(metaDir, "_journal.json"),
    JSON.stringify(
      {
        entries: [{ idx: 1, version: "7", when: 200, tag: "0200_missing" }],
      },
      null,
      2,
    ),
  );
  const missingSql = spawnSync("sh", ["-c", innerScript, "sh", "100"], {
    cwd: directory,
    encoding: "utf8",
  });
  assert.notEqual(missingSql.status, 0, "missing SQL file must fail");

  writeFileSync(
    path.join(drizzleDir, "0200_missing.sql"),
    "ALTER TABLE example ADD COLUMN ok text;\n",
  );
  const valid = spawnSync("sh", ["-c", innerScript, "sh", "100"], {
    cwd: directory,
    encoding: "utf8",
  });
  assert.equal(valid.status, 0, valid.stderr);
  assert.match(valid.stdout, /### 0200_missing/);
  assert.match(valid.stdout, /ALTER TABLE example ADD COLUMN ok text;/);
});
