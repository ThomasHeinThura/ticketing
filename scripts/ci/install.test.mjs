import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  copyFile,
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const installer = path.join(root, "install.sh");

// The registry bytes the stub serves for `buildx imagetools inspect --raw`. The digest
// deploy.sh must derive is the sha256 of exactly these bytes, with no trailing newline.
const RAW_MANIFEST =
  '{"schemaVersion":2,"mediaType":"application/vnd.oci.image.index.v1+json","manifests":[]}';
const RAW_DIGEST = `sha256:${createHash("sha256").update(RAW_MANIFEST).digest("hex")}`;

async function fixture(
  t,
  {
    badChecksum = false,
    symlinkArchive = false,
    hardlinkArchive = false,
    unsafeMember = false,
    realDeployment = false,
    missingMember = "",
  } = {},
) {
  const temp = await mkdtemp(path.join(os.tmpdir(), "taskdesk-install-test-"));
  t.after(async () => rm(temp, { recursive: true, force: true }));
  const bin = path.join(temp, "bin");
  const content = path.join(temp, "source", "taskdesk-v1.2.3");
  const assets = path.join(temp, "assets");
  await mkdir(bin, { recursive: true });
  await mkdir(path.join(content, "scripts", "lib"), { recursive: true });
  await mkdir(path.join(content, "deploy", "traefik", "dynamic"), {
    recursive: true,
  });
  await mkdir(assets, { recursive: true });
  for (const file of [
    "compose.yml",
    "scripts/deploy.sh",
    "scripts/backup.sh",
    "scripts/backup-maintenance.sh",
    "scripts/restore.sh",
    "scripts/lib/compose-data-volume.sh",
    "scripts/lib/local-certificate.sh",
    "scripts/lib/deploy-checks.sh",
    "deploy/.env.example",
    "deploy/local-release.mjs",
    "deploy/compose.testing.yml",
    "deploy/compose.local.yml",
    "deploy/compose.prod.yml",
    "deploy/compose.sit.yml",
    "deploy/compose.uat.yml",
    "deploy/compose.restore-drill.yml",
    "deploy/compose.traefik.yml",
    "deploy/traefik/dynamic/middlewares.yml",
  ]) {
    const target = path.join(content, file);
    await mkdir(path.dirname(target), { recursive: true });
    const contents =
      realDeployment ||
      ["scripts/lib/deploy-checks.sh", "deploy/local-release.mjs"].includes(
        file,
      )
        ? await readFile(path.join(root, file))
        : file === "scripts/deploy.sh"
          ? `#!/usr/bin/env bash\nprintf "%s\\n" "$*" >> "$DEPLOY_LOG"\nif [[ "\${FAKE_VALIDATE_LOCK:-0}" == 1 ]]; then exec node --input-type=module -e 'import {acquireLocalReleaseLock} from "./deploy/local-release.mjs"; acquireLocalReleaseLock(process.env)();'; fi\nif [[ "\${FAKE_DEPLOY_FAIL:-0}" == 1 ]]; then printf 'migration complete\\napp started\\nproxy failed\\n' >> "$DEPLOY_LOG"; exit 1; fi\n`
          : `fixture ${file}\n`;
    await writeFile(target, contents);
  }
  if (missingMember) await rm(path.join(content, missingMember));
  await chmod(path.join(content, "scripts/deploy.sh"), 0o755);
  if (symlinkArchive)
    await symlink(
      "/tmp/taskdesk-install-test-outside",
      path.join(content, "deploy", "unsafe-link"),
    );
  if (hardlinkArchive) {
    await writeFile(
      path.join(content, "deploy", "hardlink-target"),
      "linked fixture\n",
    );
    await link(
      path.join(content, "deploy", "hardlink-target"),
      path.join(content, "deploy", "hardlink-copy"),
    );
  }
  const archive = path.join(assets, "taskdesk-v1.2.3.tar.gz");
  execFileSync("tar", [
    "-czf",
    archive,
    "-C",
    path.dirname(content),
    path.basename(content),
  ]);
  const digest = execFileSync("sha256sum", [archive], {
    encoding: "utf8",
  }).split(" ")[0];
  await writeFile(
    `${archive}.sha256`,
    `${badChecksum ? "0".repeat(64) : digest}  taskdesk-v1.2.3.tar.gz\n`,
  );
  await writeFile(`${archive}.sigstore.json`, "{}\n");
  await writeFile(`${archive}.sha256.sigstore.json`, "{}\n");
  await writeFile(
    path.join(bin, "curl"),
    `#!/usr/bin/env bash
set -euo pipefail
out=''
url=''
while (($#)); do if [[ "$1" == -o ]]; then out="$2"; shift 2; else url="$1"; shift; fi; done
if [[ "$url" == */releases/latest ]]; then [[ -z "\${FAKE_LATEST_FAIL:-}" ]] || exit 22; printf '{\\n  "tag_name": "v1.2.3",\\n  "prerelease": false\\n}\\n'; exit 0; fi
name="$(basename "$url")"
if [[ -n "$out" ]]; then cp "$FAKE_ASSETS/$name" "$out"; else cat "$FAKE_ASSETS/$name"; fi
`,
  );
  await writeFile(
    path.join(bin, "cosign"),
    `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$COSIGN_LOG"
[[ "$FAKE_COSIGN_FAIL" != 1 ]]
`,
  );
  await writeFile(
    path.join(bin, "docker"),
    `#!/usr/bin/env bash
[[ "\${FAKE_DOCKER_MISSING:-0}" != 1 ]] || exit 1
[[ "$1" == compose && "$2" == version ]] && { printf 'Docker Compose version test\n'; exit 0; }
[[ "$1" == info ]] && { [[ "$2" == -f ]] && printf '%s\n' "\${FAKE_DOCKER_ID:-daemon-a}"; exit 0; }
if [[ "$1" == buildx && "$2" == version ]]; then
  if [[ "\${FAKE_BUILDX_MISSING:-0}" == 1 ]]; then printf "docker: unknown command: docker buildx\\n" >&2; exit 1; fi
  printf 'github.com/docker/buildx v0.38.0 0dbe87f36ed472fe36b6796c3f70b4210a731fc5\\n'; exit 0
fi
if [[ "$1" == buildx && "$2" == imagetools && "$3" == inspect && "\${FAKE_DOCKER_FULL:-0}" != 1 ]]; then printf '%s' "\${FAKE_RAW:-}"; exit 0; fi
if [[ "\${FAKE_DOCKER_FULL:-0}" == 1 ]]; then
  printf 'env-digest=%s args=%s\\n' "\${TASKDESK_IMAGE_DIGEST:-}" "$*" >> "$FAKE_DOCKER_LOG"
  if [[ "$1" == buildx && "$2" == imagetools && "$3" == inspect ]]; then
    # Only --raw is honest: human text and --format differ between buildx versions.
    [[ "$4" == --raw ]] || exit 2
    [[ "\${FAKE_RAW_RC:-0}" == 0 ]] || { printf 'ERROR: not found\\n' >&2; exit "$FAKE_RAW_RC"; }
    printf '%s' "\${FAKE_RAW:-}"
    exit 0
  fi
  if [[ "$1" == inspect ]]; then
    # docker inspect --type container --format <template> <id>
    [[ "\${FAKE_INSPECT_RC:-0}" == 0 ]] || { printf 'Error: No such container: %s\\n' "\${@: -1}" >&2; exit "$FAKE_INSPECT_RC"; }
    if [[ "\${@: -1}" == traefikid ]]; then
      if [[ "$*" == *'"80/tcp"'* ]]; then printf '%s \\n' "\${FAKE_TRAEFIK_HP80:-80}"; else printf '%s \\n' "\${FAKE_TRAEFIK_HP443:-443}"; fi
      exit 0
    fi
    # Published until the application is really started: only a check made on the
    # created, not yet started, containers can see it.
    if [[ "\${FAKE_PUBLISHED_UNTIL_START:-0}" == 1 && ! -f "$FAKE_DOCKER_LOG.started" ]]; then
      printf 'taskdesk_default|false|5173/tcp |\\n'; exit 0
    fi
    printf '%s\\n' "\${FAKE_INSPECT_LINE-taskdesk_default|false||}"
    exit 0
  fi
  if [[ "$1" == compose ]]; then
    shift
    args=()
    while (($#)); do
      case "$1" in
        -f|--profile) shift 2 ;;
        *) args+=("$1"); shift ;;
      esac
    done
    case "\${args[0]:-}" in
      # Real Compose v5.6.0 and 2.40.3: a port that is exposed but not published
      # prints ":0" with exit 0, so an exit-code test cannot tell the two apart.
      port) printf ':0\\n'; exit 0 ;;
      ps)
        if [[ "\${args[*]}" == *traefik* ]]; then
          if [[ "\${FAKE_ASSUME_LOCAL_PROXY:-0}" == 1 ]]; then printf 'traefikid\\n'; fi
          exit 0
        fi
        [[ "\${FAKE_PS_RC:-0}" == 0 ]] || exit "$FAKE_PS_RC"
        printf '%s' "\${FAKE_TASKDESK_IDS-tdid1
}"
        exit 0
        ;;
      run)
        # Migration bookkeeping: image journal count / newer SQL (run --entrypoint sh).
        if [[ "\${args[*]}" == *"--entrypoint sh"* ]]; then
          if [[ -n "\${FAKE_IMAGE_DIR:-}" ]]; then
            # Run the real script from deploy.sh against a local migrations directory.
            for i in "\${!args[@]}"; do [[ "\${args[$i]}" == -c ]] && { cd "$FAKE_IMAGE_DIR" && sh -c "\${args[$((i+1))]}" "\${args[@]:$((i+2))}"; exit $?; }; done
          fi
          if [[ "\${args[*]}" == *"grep -o"* ]]; then printf '%s\\n' "\${FAKE_IMAGE_MIGRATIONS:-5}"; else printf '%s' "\${FAKE_IMAGE_SQL:-}"; fi
          exit 0
        fi
        [[ "\${FAKE_MIGRATE_FAIL:-0}" != 1 ]] || exit 1; exit 0 ;;
      exec)
        if [[ "\${args[*]}" == *pg_restore* ]]; then
          cat >/dev/null
          if [[ -n "\${FAKE_BACKUP_TRUNCATED:-}" ]]; then printf 'COPY drizzle.__drizzle_migrations (id, hash, created_at) FROM stdin;\\n1\\tabc\\t3\\n'; exit 1; fi
          [[ -z "\${FAKE_BACKUP_MAX-5}" ]] || printf 'COPY drizzle.__drizzle_migrations (id, hash, created_at) FROM stdin;\\n1\\tabc\\t3\\n2\\tdef\\t%s\\n\\\\.\\n' "\${FAKE_BACKUP_MAX-5}"
          exit 0
        fi
        if [[ "\${args[*]}" == *psql* ]]; then
          n="\${FAKE_APPLIED_MIGRATIONS-5}"
          [[ ! -f "$FAKE_DOCKER_LOG.restored" ]] || n="\${FAKE_APPLIED_AFTER_RESTORE:-$n}"
          printf '%s\\n' "$n"; exit 0
        fi
        [[ "\${FAKE_PROBE_FAIL:-0}" != 1 ]] || exit 1; exit 0 ;;
      up)
        if [[ "\${args[*]}" == "up -d --wait" || "\${args[*]}" == "up -d --wait taskdesk" ]]; then : > "$FAKE_DOCKER_LOG.started"; fi
        exit 0
        ;;
      config)
        # Same shape as real Compose: canonical YAML, dependencies included.
        ref="\${TASKDESK_IMAGE:-ghcr.io/thomasheinthura/taskdesk}:\${TASKDESK_IMAGE_TAG:-v2.1.0}@\${TASKDESK_IMAGE_DIGEST:-}"
        printf 'name: taskdesk\\nservices:\\n  helper:\\n    image: %s\\n  migrate:\\n    image: %s\\n  taskdesk:\\n%s    image: %s\\nnetworks:\\n  taskdesk:\\n    name: x\\n' "$ref" "\${FAKE_MIGRATE_IMAGE:-$ref}" "\${FAKE_BUILD:+    build:
      context: .
}" "\${FAKE_APP_IMAGE:-$ref}"
        exit 0
        ;;
      logs) printf 'setup url: https://ticket.example.test/setup\\n'; exit 0 ;;
      *) exit 0 ;;
    esac
  fi
fi
exit 2
`,
  );
  await writeFile(
    path.join(bin, "getent"),
    `#!/usr/bin/env bash
for missing in \${FAKE_DNS_MISSING:-}; do [[ "$2" != "$missing" ]] || exit 2; done
exit 0
`,
  );
  await writeFile(path.join(bin, "ss"), "#!/usr/bin/env bash\nexit 0\n");
  await writeFile(path.join(bin, "sleep"), "#!/usr/bin/env bash\nexit 0\n");
  await writeFile(
    path.join(bin, "uname"),
    `#!/usr/bin/env bash
case "$1" in
  -s) [[ "\${FAKE_PRODUCTION_HOST:-0}" == 1 ]] && printf 'Linux\\n' || /usr/bin/uname -s ;;
  -m) [[ "\${FAKE_PRODUCTION_HOST:-0}" == 1 ]] && printf 'x86_64\\n' || /usr/bin/uname -m ;;
  *) /usr/bin/uname "$@" ;;
esac
`,
  );
  await Promise.all(
    ["curl", "cosign", "docker", "getent", "ss", "uname", "sleep"].map((name) =>
      chmod(path.join(bin, name), 0o755),
    ),
  );
  if (unsafeMember) {
    const realTar = execFileSync("which", ["tar"], { encoding: "utf8" }).trim();
    await writeFile(
      path.join(bin, "tar"),
      `#!/usr/bin/env bash
if [[ "$1" == -tzf ]]; then printf 'taskdesk-v1.2.3/../../outside\n'; exit 0; fi
exec '${realTar}' "$@"
`,
    );
    await chmod(path.join(bin, "tar"), 0o755);
  }
  const privateDir = path.join(temp, "private");
  await mkdir(privateDir);
  await mkdir(path.join(privateDir, "proxy"));
  for (const file of ["postgres.env", "migrate.env", "app.env", "valkey.env"])
    await writeFile(path.join(privateDir, file), "EXAMPLE=value\n");
  const sitEnv = path.join(privateDir, "compose.env");
  await writeFile(
    sitEnv,
    "SIT_IMAGE=old\nTASKDESK_IMAGE_TAG=v9.8.7\nKEEP=unchanged\n",
  );
  return {
    temp,
    bin,
    assets,
    archive,
    privateDir,
    sitEnv,
    path: path.join(temp, "taskdesk"),
  };
}

function run(f, args, extraEnv = {}, input = "") {
  return spawnSync("bash", [installer, ...args], {
    cwd: root,
    encoding: "utf8",
    input,
    env: {
      ...process.env,
      PATH: `${f.bin}:${process.env.PATH}`,
      HOME: f.temp,
      FAKE_ASSETS: f.assets,
      SIT_PRIVATE_DIR: f.privateDir,
      SIT_COMPOSE_ENV: f.sitEnv,
      FAKE_RAW: RAW_MANIFEST,
      COSIGN_LOG: path.join(f.temp, "cosign.log"),
      DEPLOY_LOG: path.join(f.temp, "deploy.log"),
      ...extraEnv,
    },
  });
}

async function writeExistingEnv(
  directory,
  { tag, digest, domain = "localhost" },
) {
  let env = await readFile(path.join(root, "deploy/.env.example"), "utf8");
  env = env
    .replace(
      /^TASKDESK_ENCRYPTION_KEY=$/m,
      "TASKDESK_ENCRYPTION_KEY=test-encryption-secret",
    )
    .replace(
      /^TASKDESK_AUTH_SECRET=$/m,
      "TASKDESK_AUTH_SECRET=test-auth-secret",
    )
    .replace(/^POSTGRES_PASSWORD=$/m, "POSTGRES_PASSWORD=test-postgres-secret")
    .replace(
      /^TASKDESK_APP_DB_PASSWORD=$/m,
      "TASKDESK_APP_DB_PASSWORD=test-app-db-secret",
    )
    .replace(/^DOMAIN=.*$/m, `DOMAIN=${domain}`)
    .replace(/^TASKDESK_IMAGE_TAG=.*$/m, `TASKDESK_IMAGE_TAG=${tag}`)
    .replace(/^TASKDESK_IMAGE_DIGEST=.*$/m, `TASKDESK_IMAGE_DIGEST=${digest}`);
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, ".env"), env, { mode: 0o600 });
}

async function failFirstEnvSelectionRename(f) {
  const mvPath = path.join(f.bin, "mv");
  await writeFile(
    mvPath,
    `#!/usr/bin/env bash
set -euo pipefail
destination="\${@: -1}"
if [[ "$destination" == "$FAKE_INSTALL_DIR/.env" && ! -e "$FAKE_ENV_RENAME_FAILED" ]]; then
  cp "$1" "$FAKE_IMAGE_SELECTION_CANDIDATE"
  : > "$FAKE_ENV_RENAME_FAILED"
  exit 91
fi
exec /bin/mv "$@"
`,
  );
  await chmod(mvPath, 0o755);
}

test("local installer verifies archive signatures and selects requested digest without changing root environment", async (t) => {
  const f = await fixture(t);
  await mkdir(f.path, { recursive: true });
  const rootEnv = "TASKDESK_IMAGE_DIGEST=stale\nTASKDESK_AUTH_SECRET=keep\n";
  await writeFile(path.join(f.path, ".env"), rootEnv);
  const first = run(f, ["--version", "1.2.3", "--dir", f.path, "--yes"]);
  assert.equal(first.status, 0, first.stderr);
  const cosignArgs = await readFile(path.join(f.temp, "cosign.log"), "utf8");
  assert.equal((cosignArgs.match(/verify-blob/g) ?? []).length, 2);
  assert.match(cosignArgs, /release\.yml@refs\/heads\/main/);
  const selection = await readFile(f.sitEnv, "utf8");
  assert.match(
    selection,
    new RegExp(
      `^SIT_IMAGE=ghcr.io/thomasheinthura/taskdesk@${RAW_DIGEST}$`,
      "m",
    ),
  );
  assert.match(selection, /^TASKDESK_IMAGE_TAG=v1\.2\.3$/m);
  assert.match(selection, /^KEEP=unchanged$/m);
  assert.equal(await readFile(path.join(f.path, ".env"), "utf8"), rootEnv);
  assert.match(
    await readFile(path.join(f.temp, "deploy.log"), "utf8"),
    /^local$/m,
  );
});

test("archive contains the real local helper and extracted local help works without Docker", async (t) => {
  const f = await fixture(t, { realDeployment: true });
  const extracted = path.join(f.temp, "extracted");
  await mkdir(extracted);
  execFileSync("tar", ["-xzf", f.archive, "-C", extracted]);
  const result = spawnSync("bash", ["scripts/deploy.sh", "local", "--help"], {
    cwd: path.join(extracted, "taskdesk-v1.2.3"),
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`,
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /SIT_COMPOSE_ENV/);
  const listed = execFileSync("tar", ["-tzf", f.archive], { encoding: "utf8" });
  assert.match(listed, /deploy\/local-release\.mjs/);
  assert.match(listed, /deploy\/compose\.testing\.yml/);
});

test("production repeat install resolves and verifies the selected tag, not a rollback digest", async (t) => {
  const f = await fixture(t, { realDeployment: true });
  const oldDigest = `sha256:${"b".repeat(64)}`;
  const selectedDigest = RAW_DIGEST;
  await writeExistingEnv(f.path, {
    tag: "v9.8.7",
    digest: oldDigest,
    domain: "example.test",
  });
  const result = run(
    f,
    [
      "--env",
      "production",
      "--domain",
      "example.test",
      "--version",
      "1.2.3",
      "--dir",
      f.path,
      "--yes",
    ],
    {
      FAKE_DOCKER_FULL: "1",
      FAKE_PRODUCTION_HOST: "1",
      FAKE_RAW: RAW_MANIFEST,
      FAKE_DOCKER_LOG: path.join(f.temp, "docker.log"),
    },
  );

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /signature verified/);
  assert.match(result.stdout, /no application port is published/);
  const env = await readFile(path.join(f.path, ".env"), "utf8");
  assert.match(env, /^TASKDESK_IMAGE_TAG=v1\.2\.3$/m);
  assert.match(env, /^TASKDESK_IMAGE_DIGEST=sha256:[0-9a-f]{64}$/m);
  assert.match(env, /^DOMAIN=example\.test$/m);
  const dockerLog = await readFile(path.join(f.temp, "docker.log"), "utf8");
  assert.match(
    dockerLog,
    /buildx imagetools inspect --raw ghcr\.io\/thomasheinthura\/taskdesk:v1\.2\.3/,
  );
  assert.match(dockerLog, new RegExp(`env-digest=${selectedDigest}`));
  assert.doesNotMatch(dockerLog, new RegExp(oldDigest));
  const cosignLog = await readFile(path.join(f.temp, "cosign.log"), "utf8");
  assert.match(
    cosignLog,
    new RegExp(`ghcr.io/thomasheinthura/taskdesk@${selectedDigest}`),
  );
  assert.doesNotMatch(cosignLog, new RegExp(oldDigest));
});

const PROD_ARGS = (f) => [
  "--env",
  "production",
  "--domain",
  "example.test",
  "--version",
  "1.2.3",
  "--dir",
  f.path,
  "--yes",
];

async function productionRun(t, extraEnv = {}) {
  const f = await fixture(t, { realDeployment: true });
  const result = run(f, PROD_ARGS(f), {
    FAKE_DOCKER_FULL: "1",
    FAKE_PRODUCTION_HOST: "1",
    FAKE_RAW: RAW_MANIFEST,
    FAKE_DOCKER_LOG: path.join(f.temp, "docker.log"),
    ...extraEnv,
  });
  const read = (name) =>
    readFile(path.join(f.temp, name), "utf8").catch(() => "");
  return { f, result, output: `${result.stdout}${result.stderr}`, read };
}

test("production install derives the digest from the sha256 of the raw registry bytes", async (t) => {
  const { result, read } = await productionRun(t);
  assert.equal(result.status, 0, result.stderr);
  assert.match(await read("cosign.log"), new RegExp(`taskdesk@${RAW_DIGEST}`));
  const dockerLog = await read("docker.log");
  assert.match(dockerLog, /buildx imagetools inspect --raw /);
  assert.doesNotMatch(dockerLog, /imagetools inspect[^\n]*--format/);
  assert.doesNotMatch(dockerLog, /imagetools inspect ghcr[^\n]*$/m);
});

for (const [label, env, service] of [
  [
    "a different migrate image, even when a dependency uses the verified one",
    { FAKE_MIGRATE_IMAGE: "registry.example.test/other/app:latest" },
    "migrate",
  ],
  [
    "a different application image",
    {
      FAKE_APP_IMAGE: `ghcr.io/thomasheinthura/taskdesk@sha256:${"0".repeat(64)}`,
    },
    "taskdesk",
  ],
  ["a local build of the application", { FAKE_BUILD: "1" }, "taskdesk"],
]) {
  test(`production install refuses an overlay with ${label}`, async (t) => {
    const { result, read } = await productionRun(t, env);
    assert.notEqual(result.status, 0);
    assert.match(
      result.stderr,
      new RegExp(`does not run the verified .* for ${service}`),
    );
    assert.doesNotMatch(await read("docker.log"), / (pull|up|run)( |$)/m);
  });
}

for (const [label, env, message] of [
  [
    "empty registry output",
    { FAKE_RAW: "" },
    /could not resolve .* immutable digest/,
  ],
  [
    "a failed inspect (tag not found)",
    { FAKE_RAW_RC: "1" },
    /could not resolve .* immutable digest/,
  ],
]) {
  test(`production install refuses ${label} and never verifies an image`, async (t) => {
    const { result, output, read } = await productionRun(t, env);
    assert.notEqual(result.status, 0);
    assert.match(output, message);
    assert.doesNotMatch(await read("cosign.log"), /thomasheinthura\/taskdesk@/);
    assert.doesNotMatch(await read("cosign.log"), /^verify /m);
  });
}

// Real `docker inspect` answers (template: mode|publishAll|configured ports|live ports)
// for the cases the whole-path diagnosis ran against Compose v5.6.0 and 2.40.3.
const UNPUBLISHED = "taskdesk_default|false||";
for (const [label, env] of [
  ["a created, unpublished container", { FAKE_INSPECT_LINE: UNPUBLISHED }],
  [
    "a running, exposed-but-unpublished container (compose port prints :0)",
    { FAKE_INSPECT_LINE: UNPUBLISHED },
  ],
]) {
  test(`production install accepts ${label}`, async (t) => {
    const { result, output } = await productionRun(t, env);
    assert.equal(result.status, 0, output);
    assert.match(output, /no application port is published/);
  });
}

for (const [label, env] of [
  [
    "a published port",
    { FAKE_INSPECT_LINE: "taskdesk_default|false|5173/tcp |5173/tcp " },
  ],
  [
    "a configured-only binding (created, not started)",
    { FAKE_INSPECT_LINE: "taskdesk_default|false|5173/tcp |" },
  ],
  [
    "a published other container port",
    { FAKE_INSPECT_LINE: "taskdesk_default|false|8080/tcp |8080/tcp " },
  ],
  [
    "an ephemeral host port (PublishAllPorts)",
    { FAKE_INSPECT_LINE: "taskdesk_default|true||" },
  ],
  ["host networking", { FAKE_INSPECT_LINE: "host|false||" }],
  [
    "a shared network stack (network_mode: service:<name> inspects as container:<id>)",
    { FAKE_INSPECT_LINE: "container:0123456789ab|false||" },
  ],
  [
    "a live port mapping with no configured binding",
    { FAKE_INSPECT_LINE: "taskdesk_default|false||5173/tcp " },
  ],
  ["no taskdesk container", { FAKE_TASKDESK_IDS: "" }],
  ["an inspect error", { FAKE_INSPECT_RC: "1" }],
  ["unparsable inspect output", { FAKE_INSPECT_LINE: "garbage" }],
  ["a failing container listing", { FAKE_PS_RC: "1" }],
]) {
  test(`production install fails closed on ${label}`, async (t) => {
    const { result, output } = await productionRun(t, env);
    assert.notEqual(result.status, 0);
    assert.match(
      output,
      /not proven unpublished|cannot list the taskdesk containers/,
    );
    assert.doesNotMatch(output, /the API answers/);
  });
}

test("the port check also runs on the created, not yet started, containers", async (t) => {
  const { result, read } = await productionRun(t, {
    FAKE_INSPECT_LINE: "taskdesk_default|false|5173/tcp |",
  });
  assert.notEqual(result.status, 0);
  const dockerLog = await read("docker.log");
  assert.match(dockerLog, / up --no-start$/m);
  assert.doesNotMatch(dockerLog, / up -d --wait$/m);
});

// The pre-start check must exist in every mode that starts taskdesk. The stub reports a
// published port until the application is really started, so deleting the call that
// follows `up --no-start` lets the run succeed and these tests fail.
for (const mode of ["production", "upgrade", "rollback"]) {
  test(`${mode}: a port published at creation is refused before taskdesk is started`, async (t) => {
    const installed = await productionRun(t);
    assert.equal(installed.result.status, 0, installed.output);
    const f = installed.f;
    const args =
      mode === "rollback"
        ? ["rollback", `sha256:${"d".repeat(64)}`, "v1.2.2"]
        : [mode, "--i-have-a-backup"];
    await rm(path.join(f.temp, "docker.log"), { force: true });
    await rm(path.join(f.temp, "docker.log.started"), { force: true });
    const result = spawnSync(
      "bash",
      [path.join(f.path, "scripts/deploy.sh"), ...args],
      {
        cwd: f.path,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${f.bin}:${process.env.PATH}`,
          HOME: f.temp,
          COSIGN_LOG: path.join(f.temp, "cosign.log"),
          FAKE_DOCKER_FULL: "1",
          FAKE_PRODUCTION_HOST: "1",
          FAKE_RAW: RAW_MANIFEST,
          FAKE_PUBLISHED_UNTIL_START: "1",
          FAKE_DOCKER_LOG: path.join(f.temp, "docker.log"),
        },
      },
    );
    const out = `${result.stdout}${result.stderr}`;
    assert.notEqual(result.status, 0, out);
    assert.match(out, /not proven unpublished/);
    const dockerLog = await readFile(path.join(f.temp, "docker.log"), "utf8");
    assert.match(dockerLog, / up --no-start/);
    assert.doesNotMatch(dockerLog, / up -d --wait( taskdesk)?$/m);
  });
}

test("local installer rejects profile flags before writing", async (t) => {
  const f = await fixture(t);
  const before = await readFile(f.sitEnv, "utf8");
  const result = run(f, [
    "--version",
    "1.2.3",
    "--dir",
    f.path,
    "--yes",
    "--profile",
    "s3",
  ]);
  assert.notEqual(result.status, 0);
  assert.equal(await readFile(f.sitEnv, "utf8"), before);
  assert.equal(await stat(f.path).catch(() => null), null);
});

test("local installer refuses fork settings instead of selecting the upstream image", async (t) => {
  const f = await fixture(t);
  const before = await readFile(f.sitEnv, "utf8");
  const args = ["--version", "1.2.3", "--dir", f.path, "--yes"];
  const forks = [
    {
      TASKDESK_REPOSITORY: "acme/taskdesk",
      TASKDESK_COSIGN_IDENTITY:
        "https://github.com/acme/taskdesk/.github/workflows/release.yml@refs/heads/main",
    },
    { TASKDESK_IMAGE: "ghcr.io/acme/taskdesk" },
    { TASKDESK_COSIGN_IDENTITY: "https://example.test/release.yml" },
  ];
  for (const extra of forks) {
    const result = run(f, args, extra);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /local SIT supports only the upstream release/);
    assert.equal(await readFile(f.sitEnv, "utf8"), before);
    assert.equal(await stat(f.path).catch(() => null), null);
  }
});

test("deploy.sh requires buildx up front, with a message naming the cause", async () => {
  const source = await readFile(path.join(root, "scripts/deploy.sh"), "utf8");
  assert.match(
    source,
    /docker buildx version[^\n]*\n\s*\|\| die "docker buildx is required/,
  );
});

test("installer requires buildx and installs it only on Ubuntu", async () => {
  const source = await readFile(installer, "utf8");
  assert.match(source, /docker buildx version/);
  const ubuntu = source.match(/Linux:ubuntu\)[^\n]*/)?.[0] ?? "";
  assert.match(
    ubuntu,
    /apt-get install -y docker\.io docker-compose-v2 docker-buildx/,
  );
  const others = source.match(/Linux:debian\|Linux:fedora[^\n]*/)?.[0] ?? "";
  assert.match(others, /die .*Docker's official repository/);
  assert.doesNotMatch(others, /apt-get|dnf install/);
});

test("an existing Docker and Compose without buildx stop with the buildx package names before any persistent writes", async (t) => {
  const f = await fixture(t);
  const result = run(
    f,
    ["--version", "1.2.3", "--dir", f.path],
    { FAKE_BUILDX_MISSING: "1" },
    "y\nn\n",
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /docker-buildx-plugin.*docker-buildx/);
  assert.equal(await stat(f.path).catch(() => null), null);
});

test("release workflow immutability check parses the padded Digest line, not the legacy sed", async () => {
  const workflow = await readFile(
    path.join(root, ".github/workflows/release.yml"),
    "utf8",
  );
  assert.doesNotMatch(workflow, /sed -n 's\/\^Digest: \/\/p'/);
  assert.match(
    workflow,
    /existing_digest="\$\(awk '\/\^Digest:\/ \{ if \(\$1 == "Digest:" && NF == 2\) print \$2; exit \}'/,
  );
});

test("release archive and installer both carry the deploy-checks helper", async () => {
  const workflow = await readFile(
    path.join(root, ".github/workflows/release.yml"),
    "utf8",
  );
  const source = await readFile(installer, "utf8");
  assert.match(workflow, /scripts\/lib\/deploy-checks\.sh \| gzip/);
  const lists = source.match(/^for (required|member) in [^\n]*/gm) ?? [];
  assert.equal(lists.length, 2);
  for (const list of lists)
    assert.match(list, /scripts\/lib\/deploy-checks\.sh/);
});

test("release tag and rollback digest commit atomically and retry after rename interruption", async (t) => {
  const f = await fixture(t, { realDeployment: true });
  const oldDigest = `sha256:${"b".repeat(64)}`;
  await writeExistingEnv(f.path, { tag: "v9.8.7", digest: oldDigest });
  const envPath = path.join(f.path, ".env");
  const originalEnv = await readFile(envPath, "utf8");
  await failFirstEnvSelectionRename(f);

  const installArgs = [
    "--env",
    "production",
    "--version",
    "1.2.3",
    "--dir",
    f.path,
    "--yes",
  ];
  const injected = {
    FAKE_PRODUCTION_HOST: "1",
    FAKE_DOCKER_FULL: "1",
    FAKE_ASSUME_LOCAL_PROXY: "1",
    FAKE_DOCKER_LOG: path.join(f.temp, "docker.log"),
    FAKE_INSTALL_DIR: f.path,
    FAKE_ENV_RENAME_FAILED: path.join(f.temp, "rename-failed"),
    FAKE_IMAGE_SELECTION_CANDIDATE: path.join(
      f.temp,
      "selection-candidate.env",
    ),
  };
  const interrupted = run(f, installArgs, injected);
  assert.notEqual(interrupted.status, 0);
  assert.equal(await readFile(envPath, "utf8"), originalEnv);

  const candidateEnv = await readFile(
    injected.FAKE_IMAGE_SELECTION_CANDIDATE,
    "utf8",
  );
  const expectedCandidateEnv = originalEnv
    .replace(/^TASKDESK_IMAGE_TAG=.*$/m, "TASKDESK_IMAGE_TAG=v1.2.3")
    .replace(/^TASKDESK_IMAGE_DIGEST=.*$/m, "TASKDESK_IMAGE_DIGEST=");
  assert.equal(candidateEnv, expectedCandidateEnv);
  assert.match(candidateEnv, /^TASKDESK_IMAGE_TAG=v1\.2\.3$/m);
  assert.match(candidateEnv, /^TASKDESK_IMAGE_DIGEST=$/m);
  assert.match(candidateEnv, /^TASKDESK_AUTH_SECRET=test-auth-secret$/m);

  const retried = run(f, installArgs, injected);
  assert.equal(retried.status, 0, retried.stderr);
  const envAfterRetry = await readFile(envPath, "utf8");
  assert.match(envAfterRetry, /^TASKDESK_IMAGE_TAG=v1\.2\.3$/m);
  assert.match(envAfterRetry, /^TASKDESK_IMAGE_DIGEST=sha256:[0-9a-f]{64}$/m);
  assert.match(envAfterRetry, /^TASKDESK_AUTH_SECRET=test-auth-secret$/m);
  const dockerLog = await readFile(injected.FAKE_DOCKER_LOG, "utf8");
  assert.doesNotMatch(dockerLog, new RegExp(oldDigest));
});

test("latest release is read from the GitHub API and normalized to a validated versioned asset path", async (t) => {
  const f = await fixture(t);
  const result = run(f, ["--dir", f.path, "--yes"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /resolving the latest GitHub release/);
  assert.ok(
    (await readFile(path.join(f.temp, "cosign.log"), "utf8")).includes(
      "taskdesk-v1.2.3.tar.gz",
    ),
  );
});

test("a missing GitHub release tells the user to pass --version", async (t) => {
  const f = await fixture(t);
  const result = run(f, ["--dir", f.path, "--yes"], { FAKE_LATEST_FAIL: "1" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /pass --version TAG/);
});

test("dry-run prints the selected release plan without downloading or writing", async (t) => {
  const f = await fixture(t);
  const result = run(f, ["--version", "1.2.3", "--dir", f.path, "--dry-run"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /releases\/download\/v1\.2\.3/);
  assert.match(result.stdout, /cosign verify-blob/);
  assert.equal(await stat(f.path).catch(() => null), null);
  assert.equal(
    await stat(path.join(f.temp, "cosign.log")).catch(() => null),
    null,
  );
  assert.equal(
    await stat(path.join(f.temp, "deploy.log")).catch(() => null),
    null,
  );
});

test("cosign rejection stops before creating or changing the install directory", async (t) => {
  const f = await fixture(t);
  const result = run(f, ["--version", "1.2.3", "--dir", f.path, "--yes"], {
    FAKE_COSIGN_FAIL: "1",
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /cosign verification failed/);
  assert.equal(await stat(f.path).catch(() => null), null);
});

test("checksum mismatch is rejected even with a valid signature", async (t) => {
  const f = await fixture(t, { badChecksum: true });
  const result = run(
    f,
    [
      "--version",
      "1.2.3",
      "--dir",
      f.path,
      "--yes",
      "--env",
      "production",
      "--domain",
      "example.test",
    ],
    { FAKE_PRODUCTION_HOST: "1" },
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /SHA-256 does not match/);
  assert.equal(await stat(f.path).catch(() => null), null);
});

test("symbolic links in a signed archive are rejected before persistent writes", async (t) => {
  const f = await fixture(t, { symlinkArchive: true });
  const result = run(f, ["--version", "1.2.3", "--dir", f.path, "--yes"]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /symbolic link/);
  assert.equal(await stat(f.path).catch(() => null), null);
});

test("hardlinks in a signed archive are rejected before extraction or persistent writes", async (t) => {
  const f = await fixture(t, { hardlinkArchive: true });
  const result = run(f, ["--version", "1.2.3", "--dir", f.path, "--yes"]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /hardlink|special file/);
  assert.equal(await stat(f.path).catch(() => null), null);
});

test("unsupported release tags and host injection fail before downloads", async (t) => {
  const f = await fixture(t);
  const badTag = run(f, ["--version", "../main", "--dir", f.path, "--yes"]);
  assert.notEqual(badTag.status, 0);
  assert.match(badTag.stderr, /SemVer/);
  const badHost = run(f, [
    "--version",
    "1.2.3",
    "--dir",
    f.path,
    "--yes",
    "--env",
    "production",
    "--domain",
    "good.test;touch-pwned",
  ]);
  assert.notEqual(badHost.status, 0);
  assert.match(badHost.stderr, /valid DNS name/);
  assert.equal(await stat(f.path).catch(() => null), null);
});

test("declining the install prompt leaves no target files", async (t) => {
  const f = await fixture(t);
  const result = run(f, ["--version", "1.2.3", "--dir", f.path], {}, "n\n");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /installation declined/);
  assert.equal(await stat(f.path).catch(() => null), null);
});

test("archive parent traversal is rejected before extraction or target creation", async (t) => {
  const f = await fixture(t, { unsafeMember: true });
  const result = run(f, ["--version", "1.2.3", "--dir", f.path, "--yes"]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /unsafe path/);
  assert.equal(await stat(f.path).catch(() => null), null);
});

test("missing Docker requires separate consent before any persistent writes", async (t) => {
  const f = await fixture(t);
  const result = run(
    f,
    ["--version", "1.2.3", "--dir", f.path],
    { FAKE_DOCKER_MISSING: "1" },
    "y\nn\n",
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Docker installation declined/);
  assert.equal(await stat(f.path).catch(() => null), null);
});

test("production requires a valid domain before resolving or downloading assets", async (t) => {
  const f = await fixture(t);
  const result = run(f, [
    "--env",
    "production",
    "--version",
    "1.2.3",
    "--dir",
    f.path,
    "--yes",
  ]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /production requires --domain/);
  assert.equal(
    await stat(path.join(f.temp, "cosign.log")).catch(() => null),
    null,
  );
});

test("a symbolic-link .env is rejected without replacing it or copying deployment files", async (t) => {
  const f = await fixture(t);
  await mkdir(f.path);
  const outside = path.join(f.temp, "outside-env");
  await writeFile(outside, "TASKDESK_AUTH_SECRET=do-not-touch\n");
  await symlink(outside, path.join(f.path, ".env"));
  const result = run(
    f,
    [
      "--env",
      "production",
      "--domain",
      "example.test",
      "--version",
      "1.2.3",
      "--dir",
      f.path,
      "--yes",
    ],
    { FAKE_PRODUCTION_HOST: "1" },
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /symbolic links/);
  assert.equal(
    await readFile(outside, "utf8"),
    "TASKDESK_AUTH_SECRET=do-not-touch\n",
  );
  assert.equal(
    await stat(path.join(f.path, "compose.yml")).catch(() => null),
    null,
  );
});

test("local installer rejects custom hosts without changing private configuration", async (t) => {
  for (const args of [
    ["--domain", "dev.example.test"],
    ["--agent-host", "agent.example.test"],
    ["--portal-host", "portal.example.test"],
    ["--files-host", "files.example.test"],
  ]) {
    const f = await fixture(t);
    const before = await readFile(f.sitEnv, "utf8");
    const result = run(f, [
      "--version",
      "1.2.3",
      "--dir",
      f.path,
      "--yes",
      ...args,
    ]);
    assert.notEqual(result.status, 0);
    assert.equal(await readFile(f.sitEnv, "utf8"), before);
    assert.equal(await stat(f.path).catch(() => null), null);
  }
});

for (const target of ["sit", "production"]) {
  test(`installer rejects --skip-verify for ${target} before persistent effects`, async (t) => {
    const f = await fixture(t);
    const before = await readFile(f.sitEnv, "utf8");
    const targetArgs =
      target === "production"
        ? ["--env", "production", "--domain", "example.test"]
        : [];
    const result = run(
      f,
      [
        ...targetArgs,
        "--version",
        "1.2.3",
        "--dir",
        f.path,
        "--yes",
        "--skip-verify",
      ],
      target === "production" ? { FAKE_PRODUCTION_HOST: "1" } : {},
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /--skip-verify was removed/);
    assert.equal(await readFile(f.sitEnv, "utf8"), before);
    assert.equal(await stat(f.path).catch(() => null), null);
    assert.equal(
      await stat(path.join(f.temp, "cosign.log")).catch(() => null),
      null,
    );
    assert.equal(
      await stat(path.join(f.temp, "deploy.log")).catch(() => null),
      null,
    );
  });
}

test("release workflow packages only versioned releases and signs checksum plus archive", async () => {
  const workflow = await readFile(
    path.join(root, ".github/workflows/release.yml"),
    "utf8",
  );
  const rootPrefix = `${String.fromCharCode(36)}{root}/`;
  const archiveSha = `${String.fromCharCode(36)}{archive}.sha256`;
  assert.ok(
    workflow.includes(`git archive --format=tar --prefix="${rootPrefix}"`),
  );
  for (const member of [
    "scripts/backup.sh",
    "scripts/backup-maintenance.sh",
    "scripts/restore.sh",
    "scripts/lib/compose-data-volume.sh",
  ]) {
    assert.ok(workflow.includes(member));
    assert.ok((await readFile(installer, "utf8")).includes(member));
  }
  for (const member of [
    "deploy/compose.sit.yml",
    "deploy/compose.uat.yml",
    "deploy/compose.restore-drill.yml",
  ]) {
    assert.ok((await readFile(installer, "utf8")).includes(member));
  }
  assert.ok(workflow.includes(`sha256sum "$archive" > "${archiveSha}"`));
  assert.match(workflow, /cosign sign-blob --yes --bundle/);
  assert.match(workflow, /cosign verify-blob --bundle/);
  assert.match(workflow, /taskdesk-\$\{tag\}\.tar\.gz\.sha256\.sigstore\.json/);
  const archiveStep = workflow.slice(
    workflow.indexOf("name: Build the versioned deployment archive"),
    workflow.indexOf("name: Sign and verify release archive"),
  );
  assert.match(
    archiveStep,
    /if: needs\.build-scan\.outputs\.is_release == 'true'/,
  );
});

test("Arch Docker bootstrap fails closed without a partial system upgrade", async () => {
  const source = await readFile(installer, "utf8");
  const archCase = source.match(/Linux:arch\)[^\n]*/)?.[0];
  assert.ok(archCase, "Arch must have an explicit installer path");
  assert.match(archCase, /die .*Arch Linux.*synchronized full-system update/);
  assert.doesNotMatch(archCase, /pacman\s+-Sy\b/);
});

test("production first install and re-run without a files DNS record or S3 profile both succeed", async (t) => {
  const f = await fixture(t, { realDeployment: true });
  const env = {
    FAKE_DOCKER_FULL: "1",
    FAKE_PRODUCTION_HOST: "1",
    FAKE_RAW: RAW_MANIFEST,
    FAKE_DOCKER_LOG: path.join(f.temp, "docker.log"),
    FAKE_DNS_MISSING: "files.example.test",
  };
  const first = run(f, PROD_ARGS(f), env);
  assert.equal(first.status, 0, first.stderr);
  const second = run(f, PROD_ARGS(f), env);
  assert.equal(second.status, 0, second.stderr);
  const rerun = run(
    f,
    ["--env", "production", "--version", "1.2.3", "--dir", f.path, "--yes"],
    env,
  );
  assert.equal(rerun.status, 0, rerun.stderr);
  assert.doesNotMatch(`${rerun.stdout}${rerun.stderr}`, /files\.example\.test/);
});

test("production S3 profile and an explicit --files-host still require the files DNS record", async (t) => {
  const f = await fixture(t, { realDeployment: true });
  const env = {
    FAKE_DOCKER_FULL: "1",
    FAKE_PRODUCTION_HOST: "1",
    FAKE_RAW: RAW_MANIFEST,
    FAKE_DOCKER_LOG: path.join(f.temp, "docker.log"),
    FAKE_DNS_MISSING: "files.example.test files.custom.test",
  };
  const s3 = run(f, [...PROD_ARGS(f), "--profile", "s3"], env);
  assert.notEqual(s3.status, 0);
  assert.match(
    `${s3.stdout}${s3.stderr}`,
    /DNS name files\.example\.test does not resolve/,
  );
  const explicit = run(
    f,
    [...PROD_ARGS(f), "--files-host", "files.custom.test"],
    env,
  );
  assert.notEqual(explicit.status, 0);
  assert.match(
    `${explicit.stdout}${explicit.stderr}`,
    /DNS name files\.custom\.test does not resolve/,
  );
});

test("maintained source installer hash matches install.sh byte-for-byte", async () => {
  const source = await readFile(installer);
  const digest = createHash("sha256").update(source).digest("hex");
  const guide = await readFile(
    path.join(root, "docs/technical/configuration.md"),
    "utf8",
  );
  assert.ok(
    guide.includes(digest),
    "installer source hash must be refreshed when install.sh changes",
  );
});

test("local private preconditions fail without persistent writes", async (t) => {
  for (const missing of ["SIT_COMPOSE_ENV", "SIT_PRIVATE_DIR"]) {
    const f = await fixture(t);
    const before = await readFile(f.sitEnv, "utf8");
    const result = run(f, ["--version", "1.2.3", "--dir", f.path, "--yes"], {
      [missing]: "",
    });
    assert.notEqual(result.status, 0);
    assert.equal(await readFile(f.sitEnv, "utf8"), before);
    assert.equal(await stat(f.path).catch(() => null), null);
  }
});

test("late local deployment failure keeps selected image and recoverable previous selection", async (t) => {
  const f = await fixture(t);
  const before = await readFile(f.sitEnv, "utf8");
  const args = ["--version", "1.2.3", "--dir", f.path, "--yes"];
  const failed = run(f, args, { FAKE_DEPLOY_FAIL: "1" });
  assert.notEqual(failed.status, 0, failed.stderr);
  assert.match(failed.stderr, /runtime and database state are uncertain/i);
  assert.match(failed.stderr, /manually reconciling/i);
  assert.match(await readFile(f.sitEnv, "utf8"), new RegExp(RAW_DIGEST));
  assert.match(
    await readFile(path.join(f.temp, "deploy.log"), "utf8"),
    /migration complete\napp started\nproxy failed/,
  );
  const backups = (await readdir(f.privateDir)).filter((name) =>
    name.startsWith(".sit-selection-backup."),
  );
  assert.equal(backups.length, 1);
  const backup = path.join(f.privateDir, backups[0]);
  assert.equal(await readFile(backup, "utf8"), before);
  assert.equal((await stat(backup)).mode & 0o777, 0o600);
  const priorLog = await readFile(path.join(f.temp, "deploy.log"), "utf8");
  const retry = run(f, args);
  assert.notEqual(retry.status, 0);
  assert.match(retry.stderr, /unresolved private selection backup/i);
  assert.equal(await readFile(backup, "utf8"), before);
  assert.equal(
    await readFile(path.join(f.temp, "deploy.log"), "utf8"),
    priorLog,
  );
});

test("local image selection rename failure preserves prior bytes and retry succeeds", async (t) => {
  const f = await fixture(t);
  const before = await readFile(f.sitEnv, "utf8");
  const mvPath = path.join(f.bin, "mv");
  await writeFile(
    mvPath,
    `#!/usr/bin/env bash
if [[ "\${@: -1}" == "$SIT_COMPOSE_ENV" && ! -e "$FAIL_ONCE" ]]; then touch "$FAIL_ONCE"; exit 1; fi
exec /bin/mv "$@"
`,
  );
  await chmod(mvPath, 0o755);
  const args = ["--version", "1.2.3", "--dir", f.path, "--yes"];
  const env = { FAIL_ONCE: path.join(f.temp, "failed-once") };
  const failed = run(f, args, env);
  assert.notEqual(failed.status, 0);
  assert.equal(await readFile(f.sitEnv, "utf8"), before);
  const retried = run(f, args, env);
  assert.equal(retried.status, 0, retried.stderr);
  assert.match(await readFile(f.sitEnv, "utf8"), new RegExp(RAW_DIGEST));
});

test("installer refuses an existing shared release lock without changing selection", async (t) => {
  const f = await fixture(t);
  const before = await readFile(f.sitEnv, "utf8");
  await mkdir(`${f.sitEnv}.lock`);
  const result = run(f, ["--version", "1.2.3", "--dir", f.path, "--yes"]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /release lock exists/);
  assert.equal(await readFile(f.sitEnv, "utf8"), before);
  assert.equal(await stat(f.path).catch(() => null), null);
});

test("installer securely hands its live lock to its direct release child", async (t) => {
  const f = await fixture(t);
  const result = run(f, ["--version", "1.2.3", "--dir", f.path, "--yes"], {
    FAKE_VALIDATE_LOCK: "1",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(await stat(`${f.sitEnv}.lock`).catch(() => null), null);
});

for (const target of ["production", "sit"]) {
  for (const mode of ["upgrade", "rollback"]) {
    for (const failure of [
      "none",
      "signature",
      "migration",
      "port",
      "readiness",
    ]) {
      test(`${mode} ${target} ${failure} uses selected overlay and fails closed`, async (t) => {
        const { f } = await productionRun(t);
        await copyFile(
          path.join(
            f.temp,
            "source",
            "taskdesk-v1.2.3",
            "deploy",
            "compose.sit.yml",
          ),
          path.join(f.path, "deploy", "compose.sit.yml"),
        );
        await rm(path.join(f.temp, "docker.log"), { force: true });
        await rm(path.join(f.temp, "docker.log.started"), { force: true });
        const before = await readFile(path.join(f.path, ".env"), "utf8");
        const args =
          mode === "rollback"
            ? [mode, `sha256:${"d".repeat(64)}`, "v1.2.2"]
            : [mode, "--i-have-a-backup"];
        const result = spawnSync(
          "bash",
          [path.join(f.path, "scripts/deploy.sh"), ...args, "--target", target],
          {
            cwd: f.path,
            encoding: "utf8",
            env: {
              ...process.env,
              PATH: `${f.bin}:${process.env.PATH}`,
              HOME: f.temp,
              COSIGN_LOG: path.join(f.temp, "cosign.log"),
              FAKE_DOCKER_FULL: "1",
              FAKE_RAW: RAW_MANIFEST,
              FAKE_DOCKER_LOG: path.join(f.temp, "docker.log"),
              FAKE_COSIGN_FAIL: failure === "signature" ? "1" : "0",
              FAKE_MIGRATE_FAIL: failure === "migration" ? "1" : "0",
              FAKE_PROBE_FAIL: failure === "readiness" ? "1" : "0",
              FAKE_PUBLISHED_UNTIL_START: failure === "port" ? "1" : "0",
            },
          },
        );
        const output = `${result.stdout}${result.stderr}`;
        assert.equal(result.status === 0, failure === "none", output);
        if (mode === "upgrade" && failure === "readiness")
          assert.equal(
            await readFile(path.join(f.path, ".env"), "utf8"),
            before,
          );
        if (mode === "upgrade" && failure === "none")
          assert.match(
            await readFile(path.join(f.path, ".env"), "utf8"),
            new RegExp(`^TASKDESK_IMAGE_DIGEST=${RAW_DIGEST}$`, "m"),
          );
        const log = await readFile(
          path.join(f.temp, "docker.log"),
          "utf8",
        ).catch((error) => {
          if (error.code === "ENOENT") return "";
          throw error;
        });
        const compose = log
          .split("\n")
          .filter((line) => line.includes("args=compose -f"));
        if (!(mode === "rollback" && failure === "signature"))
          assert.ok(compose.length);
        for (const line of compose)
          assert.match(
            line,
            new RegExp(
              `deploy/compose\\.${target === "sit" ? "sit" : "prod"}\\.yml`,
            ),
          );
        if (failure === "signature") assert.doesNotMatch(log, / pull /);
        if (failure === "migration" || failure === "port")
          assert.doesNotMatch(log, / up -d --wait taskdesk/);
      });
    }
  }
}

for (const mode of ["upgrade", "rollback"]) {
  for (const target of ["sit", "production"]) {
    test(`${mode} rejects --no-verify for ${target} before persistent effects`, async (t) => {
      const f = await fixture(t, { realDeployment: true });
      f.path = path.join(f.temp, "source", "taskdesk-v1.2.3");
      const args =
        mode === "rollback"
          ? [mode, `sha256:${"d".repeat(64)}`, "v1.2.2"]
          : [mode, "--i-have-a-backup"];
      const result = spawnSync(
        "bash",
        [
          path.join(f.path, "scripts/deploy.sh"),
          ...args,
          `--target=${target}`,
          "--no-verify",
        ],
        {
          cwd: f.path,
          encoding: "utf8",
          env: { ...process.env, PATH: `${f.bin}:${process.env.PATH}` },
        },
      );
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /--no-verify was removed/);
      assert.equal(
        await stat(path.join(f.path, ".env")).catch(() => null),
        null,
      );
      assert.equal(
        await stat(path.join(f.temp, "docker.log")).catch(() => null),
        null,
      );
    });
  }

  test(`${mode} SIT rejects --no-probe before persistent effects`, async (t) => {
    const f = await fixture(t, { realDeployment: true });
    f.path = path.join(f.temp, "source", "taskdesk-v1.2.3");
    const args =
      mode === "rollback"
        ? [mode, `sha256:${"d".repeat(64)}`, "v1.2.2"]
        : [mode, "--i-have-a-backup"];
    const result = spawnSync(
      "bash",
      [
        path.join(f.path, "scripts/deploy.sh"),
        ...args,
        "--target=sit",
        "--no-probe",
      ],
      {
        cwd: f.path,
        encoding: "utf8",
        env: { ...process.env, PATH: `${f.bin}:${process.env.PATH}` },
      },
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /not allowed for signed SIT releases/);
    assert.equal(await stat(path.join(f.path, ".env")).catch(() => null), null);
  });
}

test("release target parsing rejects invalid values and non-release modes", async (t) => {
  const f = await fixture(t, { realDeployment: true });
  f.path = path.join(f.temp, "source", "taskdesk-v1.2.3");
  for (const args of [
    ["upgrade", "--target"],
    ["upgrade", "--target=bad"],
    ["sit", "--target", "sit"],
    ["production", "--target=production"],
  ]) {
    const result = spawnSync(
      "bash",
      [path.join(f.path, "scripts/deploy.sh"), ...args],
      { cwd: f.path, encoding: "utf8" },
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /--target/);
    assert.equal(await stat(path.join(f.path, ".env")).catch(() => null), null);
  }
});

test("real Compose merges the SIT overlay into the release configuration", async (t) => {
  const { f, result } = await productionRun(t);
  assert.equal(result.status, 0, result.stderr);
  const docker = execFileSync("which", ["docker"], { encoding: "utf8" }).trim();
  const config = spawnSync(
    docker,
    [
      "compose",
      "--env-file",
      path.join(f.path, ".env"),
      "-f",
      "compose.yml",
      "-f",
      "deploy/compose.sit.yml",
      "config",
      "--format",
      "json",
    ],
    { cwd: path.join(f.temp, "source", "taskdesk-v1.2.3"), encoding: "utf8" },
  );
  assert.equal(config.status, 0, config.stderr);
  const merged = JSON.parse(config.stdout);
  assert.equal(merged.services.taskdesk.environment.TASKDESK_TRUST_PROXY, "2");
  assert.ok(Object.hasOwn(merged.services.taskdesk.networks, "web"));
  assert.equal(merged.networks.web.external, true);
  assert.match(
    merged.services.taskdesk.labels[
      "traefik.http.routers.taskdesk-sit-agent.rule"
    ],
    /Host\(`ticket\.example\.test`\)/,
  );
  assert.match(
    merged.services.taskdesk.labels[
      "traefik.http.routers.taskdesk-sit-portal.rule"
    ],
    /Host\(`portal\.example\.test`\)/,
  );
  assert.ok(!merged.services.taskdesk.ports?.length);
});

test("SIT release requires its overlay before persistent effects", async (t) => {
  const f = await fixture(t, { realDeployment: true });
  f.path = path.join(f.temp, "source", "taskdesk-v1.2.3");
  await rm(path.join(f.path, "deploy", "compose.sit.yml"));
  const result = spawnSync(
    "bash",
    [path.join(f.path, "scripts/deploy.sh"), "upgrade", "--target", "sit"],
    { cwd: f.path, encoding: "utf8" },
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /SIT overlay .* is required/);
  assert.equal(await stat(path.join(f.path, ".env")).catch(() => null), null);
});

test("--overlay and --target=uat select UAT overlay across upgrade and rollback (DO-3)", async (t) => {
  const { f } = await productionRun(t);
  await copyFile(
    path.join(root, "deploy", "compose.uat.yml"),
    path.join(f.path, "deploy", "compose.uat.yml"),
  );
  for (const [modeArgs, overlayArgs] of [
    [
      ["upgrade", "--i-have-a-backup"],
      ["--overlay", "deploy/compose.uat.yml"],
    ],
    [
      ["rollback", `sha256:${"d".repeat(64)}`, "v1.2.2"],
      ["--overlay=deploy/compose.uat.yml"],
    ],
    [
      ["upgrade", "--i-have-a-backup"],
      ["--target", "uat"],
    ],
  ]) {
    await rm(path.join(f.temp, "docker.log"), { force: true });
    await rm(path.join(f.temp, "docker.log.started"), { force: true });
    const result = spawnSync(
      "bash",
      [path.join(f.path, "scripts/deploy.sh"), ...modeArgs, ...overlayArgs],
      {
        cwd: f.path,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${f.bin}:${process.env.PATH}`,
          HOME: f.temp,
          COSIGN_LOG: path.join(f.temp, "cosign.log"),
          FAKE_DOCKER_FULL: "1",
          FAKE_RAW: RAW_MANIFEST,
          FAKE_DOCKER_LOG: path.join(f.temp, "docker.log"),
        },
      },
    );
    assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
    const log = await readFile(path.join(f.temp, "docker.log"), "utf8");
    const compose = log
      .split("\n")
      .filter((line) => line.includes("args=compose -f"));
    assert.ok(compose.length > 0);
    for (const line of compose) {
      assert.match(line, /deploy\/compose\.uat\.yml/);
    }
  }

  // Missing --overlay fails closed before creating .env
  const fresh = await fixture(t, { realDeployment: true });
  fresh.path = path.join(fresh.temp, "source", "taskdesk-v1.2.3");
  const missing = spawnSync(
    "bash",
    [
      path.join(fresh.path, "scripts/deploy.sh"),
      "upgrade",
      "--overlay",
      "deploy/does-not-exist.yml",
    ],
    { cwd: fresh.path, encoding: "utf8" },
  );
  assert.notEqual(missing.status, 0);
  assert.equal(
    await stat(path.join(fresh.path, ".env")).catch(() => null),
    null,
  );
});

test("upgrade clears TASKDESK_IMAGE_DIGEST pinned by a prior rollback (DO-4)", async (t) => {
  const { f } = await productionRun(t);
  const rolledBackDigest = `sha256:${"d".repeat(64)}`;
  const env = {
    ...process.env,
    PATH: `${f.bin}:${process.env.PATH}`,
    HOME: f.temp,
    COSIGN_LOG: path.join(f.temp, "cosign.log"),
    FAKE_DOCKER_FULL: "1",
    FAKE_RAW: RAW_MANIFEST,
    FAKE_DOCKER_LOG: path.join(f.temp, "docker.log"),
  };

  const rb = spawnSync(
    "bash",
    [
      path.join(f.path, "scripts/deploy.sh"),
      "rollback",
      rolledBackDigest,
      "v1.2.2",
    ],
    { cwd: f.path, encoding: "utf8", env },
  );
  assert.equal(rb.status, 0, `${rb.stdout}${rb.stderr}`);
  assert.match(
    await readFile(path.join(f.path, ".env"), "utf8"),
    new RegExp(`^TASKDESK_IMAGE_DIGEST=${rolledBackDigest}$`, "m"),
  );

  await rm(path.join(f.temp, "cosign.log"), { force: true });
  await rm(path.join(f.temp, "docker.log"), { force: true });
  await rm(path.join(f.temp, "docker.log.started"), { force: true });

  const up = spawnSync(
    "bash",
    [
      path.join(f.path, "scripts/deploy.sh"),
      "upgrade",
      "v1.2.3",
      "--i-have-a-backup",
    ],
    { cwd: f.path, encoding: "utf8", env },
  );
  assert.equal(up.status, 0, `${up.stdout}${up.stderr}`);
  const updatedEnv = await readFile(path.join(f.path, ".env"), "utf8");
  assert.match(updatedEnv, /^TASKDESK_IMAGE_TAG=v1\.2\.3$/m);
  assert.match(
    updatedEnv,
    new RegExp(`^TASKDESK_IMAGE_DIGEST=${RAW_DIGEST}$`, "m"),
  );
  assert.doesNotMatch(updatedEnv, new RegExp(rolledBackDigest));
});

// Rollback guard (#1320): an older image must not start on a newer schema.
async function rollbackGuardRun(
  t,
  extraEnv,
  extraArgs = [],
  { stub = false, cwd } = {},
) {
  const { f } = await productionRun(t);
  const envBefore = await readFile(path.join(f.path, ".env"), "utf8");
  await rm(path.join(f.temp, "docker.log"), { force: true });
  const restoreLog = path.join(f.temp, "restore.log");
  if (stub)
    await writeFile(
      path.join(f.path, "scripts/restore.sh"),
      `#!/usr/bin/env bash\nprintf '%s | %s\\n' "$*" "$(grep '^TASKDESK_IMAGE_TAG=' "$(dirname "$0")/../.env")" >> "${restoreLog}"\n: > "$FAKE_DOCKER_LOG.restored"\n`,
    );
  if (stub) await chmod(path.join(f.path, "scripts/restore.sh"), 0o755);
  const result = spawnSync(
    "bash",
    [
      path.join(f.path, "scripts/deploy.sh"),
      "rollback",
      `sha256:${"d".repeat(64)}`,
      "v1.2.2",
      ...extraArgs,
    ],
    {
      cwd: cwd ?? f.path,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${f.bin}:${process.env.PATH}`,
        HOME: f.temp,
        COSIGN_LOG: path.join(f.temp, "cosign.log"),
        FAKE_DOCKER_FULL: "1",
        FAKE_RAW: RAW_MANIFEST,
        FAKE_DOCKER_LOG: path.join(f.temp, "docker.log"),
        ...extraEnv,
      },
    },
  );
  return {
    f,
    result,
    output: `${result.stdout}${result.stderr}`,
    envBefore,
    restoreLog: await readFile(restoreLog, "utf8").catch(() => ""),
    dockerLog: await readFile(path.join(f.temp, "docker.log"), "utf8").catch(
      () => "",
    ),
  };
}

test("rollback refuses an image older than the applied migrations and changes nothing", async (t) => {
  const r = await rollbackGuardRun(t, {
    FAKE_APPLIED_MIGRATIONS: "7",
    FAKE_IMAGE_MIGRATIONS: "5",
  });
  assert.notEqual(r.result.status, 0, r.output);
  assert.match(
    r.output,
    /refusing rollback: .*newest migration is 7 but .* newest is 5/,
  );
  assert.match(r.output, /--restore-from <backup>/);
  assert.equal(
    await readFile(path.join(r.f.path, ".env"), "utf8"),
    r.envBefore,
  );
  assert.doesNotMatch(r.dockerLog, / up -d /);
});

test("rollback refuses when the migration timestamps cannot be read", async (t) => {
  const r = await rollbackGuardRun(t, { FAKE_APPLIED_MIGRATIONS: "" });
  assert.notEqual(r.result.status, 0, r.output);
  assert.match(r.output, /refusing rollback: .*unknown/);
});

test("rollback proceeds when the image carries every applied migration", async (t) => {
  const r = await rollbackGuardRun(t, {
    FAKE_APPLIED_MIGRATIONS: "5",
    FAKE_IMAGE_MIGRATIONS: "5",
  });
  assert.equal(r.result.status, 0, r.output);
});

async function backupDir(t, name = "backup") {
  const f = await mkdtemp(path.join(os.tmpdir(), "taskdesk-rb-backup-"));
  t.after(() => rm(f, { recursive: true, force: true }));
  const dir = path.join(f, name);
  await mkdir(dir);
  await writeFile(path.join(dir, "postgres.dump"), "dump");
  return { root: await realpath(f), dir: path.join(await realpath(f), name) };
}

test("rollback --restore-from checks the backup, restores it with the rollback image, then persists it", async (t) => {
  const b = await backupDir(t);
  const r = await rollbackGuardRun(
    t,
    {
      FAKE_APPLIED_MIGRATIONS: "7",
      FAKE_IMAGE_MIGRATIONS: "5",
      FAKE_BACKUP_MAX: "5",
      FAKE_APPLIED_AFTER_RESTORE: "5",
    },
    ["--restore-from", b.dir, "--target", "production"],
    { stub: true },
  );
  assert.equal(r.result.status, 0, r.output);
  assert.match(
    r.restoreLog,
    new RegExp(
      `--backup ${b.dir} --confirm --mode production --image-tag v1\\.2\\.2 --image-digest sha256:${"d".repeat(64)} \\| TASKDESK_IMAGE_TAG=(?!v1\\.2\\.2)`,
    ),
  );
  assert.match(
    await readFile(path.join(r.f.path, ".env"), "utf8"),
    /^TASKDESK_IMAGE_TAG=v1\.2\.2$/m,
  );
});

test("rollback --restore-from restores even when the schema is not newer", async (t) => {
  const b = await backupDir(t);
  const r = await rollbackGuardRun(
    t,
    {
      FAKE_APPLIED_MIGRATIONS: "5",
      FAKE_IMAGE_MIGRATIONS: "5",
      FAKE_BACKUP_MAX: "5",
    },
    ["--restore-from", b.dir, "--target", "production"],
    { stub: true },
  );
  assert.equal(r.result.status, 0, r.output);
  assert.match(r.restoreLog, new RegExp(`--backup ${b.dir} --confirm`));
});

test("rollback --restore-from refuses a mismatched backup even when the schema is not newer", async (t) => {
  const b = await backupDir(t);
  const r = await rollbackGuardRun(
    t,
    {
      FAKE_APPLIED_MIGRATIONS: "5",
      FAKE_IMAGE_MIGRATIONS: "5",
      FAKE_BACKUP_MAX: "7",
    },
    ["--restore-from", b.dir],
    { stub: true },
  );
  assert.notEqual(r.result.status, 0, r.output);
  assert.match(r.output, /backup does not match this release/);
  assert.equal(r.restoreLog, "");
});

for (const [label, backupMax, extra] of [
  ["is still newer than the image", "7", {}],
  ["has no readable migration ledger", "", {}],
  [
    "is a truncated dump that fails mid-stream",
    "5",
    { FAKE_BACKUP_TRUNCATED: "1" },
  ],
]) {
  test(`rollback --restore-from refuses before restoring when the backup ${label}`, async (t) => {
    const b = await backupDir(t);
    const r = await rollbackGuardRun(
      t,
      {
        FAKE_APPLIED_MIGRATIONS: "7",
        FAKE_IMAGE_MIGRATIONS: "5",
        FAKE_BACKUP_MAX: backupMax,
        ...extra,
      },
      ["--restore-from", b.dir],
      { stub: true },
    );
    assert.notEqual(r.result.status, 0, r.output);
    assert.match(r.output, /backup does not match this release/);
    assert.match(r.output, /Nothing was changed/);
    assert.equal(r.restoreLog, "");
    assert.doesNotMatch(r.dockerLog, /run --rm migrate| up /);
    assert.equal(
      await readFile(path.join(r.f.path, ".env"), "utf8"),
      r.envBefore,
    );
  });
}

test("rollback --restore-from resolves a relative directory against the caller's directory", async (t) => {
  const b = await backupDir(t, "x");
  const r = await rollbackGuardRun(
    t,
    {
      FAKE_APPLIED_MIGRATIONS: "7",
      FAKE_IMAGE_MIGRATIONS: "5",
      FAKE_BACKUP_MAX: "5",
      FAKE_APPLIED_AFTER_RESTORE: "5",
    },
    ["--restore-from", "./x", "--target", "production"],
    { stub: true, cwd: b.root },
  );
  assert.equal(r.result.status, 0, r.output);
  assert.match(r.restoreLog, new RegExp(`--backup ${b.dir} `));
});

test("--restore-from is rollback only and needs an existing backup", async (t) => {
  const bad = await rollbackGuardRun(t, {}, [
    "--restore-from",
    "no-such-backup-id",
  ]);
  assert.notEqual(bad.result.status, 0);
  assert.match(bad.output, /backup 'no-such-backup-id' not found/);
  const up = spawnSync(
    "bash",
    [path.join(root, "scripts/deploy.sh"), "upgrade", "--restore-from", "x"],
    { cwd: root, encoding: "utf8" },
  );
  assert.notEqual(up.status, 0);
  assert.match(`${up.stdout}${up.stderr}`, /only valid for rollback/);
});

test("image migration helpers follow drizzle's timestamp rule, not row counts", async (t) => {
  // Run the exact sh the script sends into the image, against a journal with an out-of-order entry.
  const src = await readFile(path.join(root, "scripts/deploy.sh"), "utf8");
  const scripts = [
    ...src.matchAll(/^\s+image_sh '(.*)'(?: sh "\$1"| \| tr .*)$/gm),
  ].map((m) => m[1].replace(/'"'"'/g, "'"));
  assert.equal(scripts.length, 2);
  const dir = await mkdtemp(path.join(os.tmpdir(), "taskdesk-journal-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(path.join(dir, "apps/api/drizzle/meta"), { recursive: true });
  const entries = [
    ["0000_a", 100],
    ["0001_late", 300],
    ["0002_old", 200], // out of order: drizzle skips it once 300 is applied
    ["0003_new", 400],
  ];
  await writeFile(
    path.join(dir, "apps/api/drizzle/meta/_journal.json"),
    `{\n\t"entries": [\n${entries
      .map(
        ([tag, when], i) =>
          `\t\t{\n\t\t\t"idx": ${i},\n\t\t\t"when": ${when},\n\t\t\t"tag": "${tag}",\n\t\t\t"breakpoints": true\n\t\t}`,
      )
      .join(",\n")}\n\t]\n}\n`,
  );
  for (const [tag] of entries)
    await writeFile(
      path.join(dir, `apps/api/drizzle/${tag}.sql`),
      `-- ${tag}\n`,
    );
  const [newest, after] = scripts.map(
    (script) => (arg) =>
      spawnSync("sh", ["-c", script, "sh", arg ?? ""], {
        cwd: dir,
        encoding: "utf8",
      }),
  );
  // The newest `when` is 400 whatever the entry order or count.
  assert.equal(newest().stdout.trim(), "400");
  // With 300 applied only the entry above it is new; the skipped 200 is not listed.
  assert.deepEqual(
    after("300")
      .stdout.split("\n")
      .filter((l) => l.startsWith("###")),
    ["### 0003_new"],
  );
});

test("upgrade warns about destructive statements in migrations newer than the running image", async (t) => {
  const { f } = await productionRun(t);
  const result = spawnSync(
    "bash",
    [
      path.join(f.path, "scripts/deploy.sh"),
      "upgrade",
      "v1.2.3",
      "--i-have-a-backup",
    ],
    {
      cwd: f.path,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${f.bin}:${process.env.PATH}`,
        HOME: f.temp,
        COSIGN_LOG: path.join(f.temp, "cosign.log"),
        FAKE_DOCKER_FULL: "1",
        FAKE_RAW: RAW_MANIFEST,
        FAKE_DOCKER_LOG: path.join(f.temp, "docker2.log"),
        FAKE_IMAGE_SQL:
          '### 0006_drop_old\nALTER TABLE "a" DROP COLUMN "b";\n### 0007_safe\nALTER TABLE "a" ADD COLUMN "type" text;\n',
      },
    },
  );
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  assert.match(result.stderr, /look destructive/);
  assert.match(result.stderr, /0006_drop_old: ALTER TABLE "a" DROP COLUMN "b"/);
  assert.doesNotMatch(result.stderr, /0007_safe/);
});

test("upgrade attributes destructive SQL to the right migration when files lack a trailing newline", async (t) => {
  const { f } = await productionRun(t);
  const dir = path.join(f.temp, "image");
  await mkdir(path.join(dir, "apps/api/drizzle/meta"), { recursive: true });
  await writeFile(
    path.join(dir, "apps/api/drizzle/meta/_journal.json"),
    '{"entries":[\n{"when": 100,\n"tag": "0001_old",\n"b": 1},\n{"when": 200,\n"tag": "0002_a",\n"b": 1},\n{"when": 300,\n"tag": "0003_b",\n"b": 1}]}',
  );
  await writeFile(
    path.join(dir, "apps/api/drizzle/0002_a.sql"),
    'ALTER TABLE "a" ADD COLUMN "c" text;',
  );
  await writeFile(
    path.join(dir, "apps/api/drizzle/0003_b.sql"),
    'DROP TABLE "z";',
  );
  const result = spawnSync(
    "bash",
    [
      path.join(f.path, "scripts/deploy.sh"),
      "upgrade",
      "v1.2.3",
      "--i-have-a-backup",
    ],
    {
      cwd: f.path,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${f.bin}:${process.env.PATH}`,
        HOME: f.temp,
        COSIGN_LOG: path.join(f.temp, "cosign.log"),
        FAKE_DOCKER_FULL: "1",
        FAKE_RAW: RAW_MANIFEST,
        FAKE_DOCKER_LOG: path.join(f.temp, "docker3.log"),
        FAKE_APPLIED_MIGRATIONS: "100",
        FAKE_IMAGE_DIR: dir,
      },
    },
  );
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  assert.match(result.stderr, /0003_b: DROP TABLE "z"/);
  assert.doesNotMatch(result.stderr, /###|0002_a:/);
});

test("report_destructive_sql flags drops, type changes, truncate and unfiltered deletes only", () => {
  const sql = [
    "### 0001_a",
    'DROP TABLE "x";--> statement-breakpoint',
    'ALTER TABLE "x" ALTER COLUMN "n" SET DATA TYPE integer;',
    "-- DELETE FROM commented;",
    "### 0002_b",
    "TRUNCATE sessions;",
    "DELETE FROM tmp",
    ";",
    "DELETE FROM tmp\nWHERE id = 1;",
    'ALTER TABLE "x" ADD COLUMN "type" text;',
    'ALTER TABLE "x" DROP CONSTRAINT "c";',
    'CREATE INDEX "i" ON "x" ("n");',
    "### 0003_c",
    "WITH d AS (DELETE FROM t RETURNING *) SELECT 1;",
  ].join("\n");
  const out = spawnSync(
    "bash",
    [
      "-c",
      `. "${path.join(root, "scripts/lib/deploy-checks.sh")}"; report_destructive_sql`,
    ],
    { input: sql, encoding: "utf8" },
  );
  assert.equal(out.status, 0, out.stderr);
  const lines = out.stdout.trim().split("\n");
  assert.deepEqual(
    lines.map((l) => l.trim().split(":")[0]),
    ["0001_a", "0001_a", "0002_b", "0002_b", "0003_c"],
  );
  assert.match(out.stdout, /DROP TABLE/);
  assert.match(out.stdout, /SET DATA TYPE/);
  assert.match(out.stdout, /TRUNCATE/);
  assert.match(out.stdout, /DELETE FROM tmp/);
});

test("deploy.sh removes unreachable dead local mode branches after exec delegation (DO-10)", async () => {
  const source = await readFile(path.join(root, "scripts/deploy.sh"), "utf8");
  assert.doesNotMatch(source, /assert_local_ports_free/);
  assert.doesNotMatch(source, /^\s*local\)\s*$/m);
});

test("failed upgrade migration retains previous image selection", async (t) => {
  const f = await fixture(t, { realDeployment: true });
  const oldDigest = `sha256:${"b".repeat(64)}`;
  await writeExistingEnv(f.path, { tag: "v9.8.7", digest: oldDigest });
  await mkdir(path.join(f.path, "scripts", "lib"), { recursive: true });
  for (const file of [
    "scripts/deploy.sh",
    "scripts/lib/deploy-checks.sh",
    "compose.yml",
    "deploy/compose.prod.yml",
  ]) {
    await mkdir(path.dirname(path.join(f.path, file)), { recursive: true });
    await copyFile(path.join(root, file), path.join(f.path, file));
  }
  const before = await readFile(path.join(f.path, ".env"), "utf8");
  const result = spawnSync(
    "bash",
    [
      path.join(f.path, "scripts/deploy.sh"),
      "upgrade",
      "v1.2.3",
      "--i-have-a-backup",
    ],
    {
      cwd: f.path,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${f.bin}:${process.env.PATH}`,
        FAKE_DOCKER_FULL: "1",
        FAKE_MIGRATE_FAIL: "1",
        FAKE_DOCKER_LOG: path.join(f.temp, "docker.log"),
        FAKE_RAW: RAW_MANIFEST,
        COSIGN_LOG: path.join(f.temp, "cosign.log"),
      },
    },
  );
  assert.notEqual(result.status, 0);
  assert.equal(await readFile(path.join(f.path, ".env"), "utf8"), before);
  assert.match(
    result.stderr,
    /rollback command:|previous digest or signed tag unavailable/,
  );
});

test("installer rejects a missing recovery archive member before writes", async (t) => {
  const f = await fixture(t, { missingMember: "scripts/restore.sh" });
  const result = run(
    f,
    [
      "--env",
      "production",
      "--domain",
      "example.test",
      "--version",
      "1.2.3",
      "--dir",
      f.path,
      "--yes",
    ],
    { FAKE_PRODUCTION_HOST: "1" },
  );
  assert.notEqual(result.status, 0);
  assert.match(
    result.stderr,
    /missing a required regular file: scripts\/restore.sh/,
  );
  await assert.rejects(stat(f.path), { code: "ENOENT" });
});

function deployEnv(f, extra = {}) {
  return {
    ...process.env,
    PATH: `${f.bin}:${process.env.PATH}`,
    HOME: f.temp,
    COSIGN_LOG: path.join(f.temp, "cosign.log"),
    FAKE_DOCKER_FULL: "1",
    FAKE_RAW: RAW_MANIFEST,
    FAKE_DOCKER_LOG: path.join(f.temp, "docker.log"),
    TASKDESK_BACKUP_ROOT: path.join(f.temp, "no-backups"),
    ...extra,
  };
}

test("upgrade is refused without a fresh backup or --i-have-a-backup", async (t) => {
  const { f } = await productionRun(t);
  const env = deployEnv(f);
  const deploy = path.join(f.path, "scripts/deploy.sh");
  const refused = spawnSync("bash", [deploy, "upgrade", "v1.2.3"], {
    cwd: f.path,
    encoding: "utf8",
    env,
  });
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /no verified backup newer than 24 hours/);

  const fresh = path.join(f.temp, "no-backups", "20990101T000000Z");
  await mkdir(fresh, { recursive: true });
  await writeFile(path.join(fresh, "SHA256SUMS"), "");
  const empty = spawnSync("bash", [deploy, "upgrade", "v1.2.3"], {
    cwd: f.path,
    encoding: "utf8",
    env,
  });
  assert.notEqual(empty.status, 0);
  assert.match(empty.stderr, /no verified backup/);

  const names = [
    "postgres.dump",
    "attachments.tar",
    "attachment-mount.txt",
    "project.txt",
  ];
  const seal = async (dir, project, daemon = "daemon-a") => {
    for (const name of names) await writeFile(path.join(dir, name), name);
    await writeFile(path.join(dir, "project.txt"), `${project}\n${daemon}\n`);
    const sums = spawnSync("sha256sum", names, { cwd: dir, encoding: "utf8" });
    await writeFile(
      path.join(dir, "SHA256SUMS"),
      sums.status === 0
        ? sums.stdout
        : spawnSync("shasum", ["-a", "256", ...names], {
            cwd: dir,
            encoding: "utf8",
          }).stdout,
    );
  };
  // A complete, checksummed backup of another Compose project must not count.
  await seal(fresh, "drill");
  const foreign = spawnSync("bash", [deploy, "upgrade", "v1.2.3"], {
    cwd: f.path,
    encoding: "utf8",
    env,
  });
  assert.notEqual(foreign.status, 0);
  assert.match(foreign.stderr, /no verified backup/);
  // The same project name on another Docker daemon (a drill context) must not count either.
  await seal(fresh, "taskdesk", "daemon-b");
  const otherDaemon = spawnSync("bash", [deploy, "upgrade", "v1.2.3"], {
    cwd: f.path,
    encoding: "utf8",
    env,
  });
  assert.notEqual(otherDaemon.status, 0);
  assert.match(otherDaemon.stderr, /no verified backup/);
  await seal(fresh, "taskdesk");
  await writeFile(path.join(fresh, "postgres.dump"), "damaged");
  const damaged = spawnSync("bash", [deploy, "upgrade", "v1.2.3"], {
    cwd: f.path,
    encoding: "utf8",
    env,
  });
  assert.notEqual(damaged.status, 0);
  assert.match(damaged.stderr, /no verified backup/);
  await seal(fresh, "taskdesk");
  const ok = spawnSync("bash", [deploy, "upgrade", "v1.2.3"], {
    cwd: f.path,
    encoding: "utf8",
    env,
  });
  assert.equal(ok.status, 0, `${ok.stdout}${ok.stderr}`);
});

test("an overridden image needs its own cosign identity", async (t) => {
  const { f } = await productionRun(t);
  const deploy = path.join(f.path, "scripts/deploy.sh");
  const upgrade = (extra) =>
    spawnSync("bash", [deploy, "upgrade", "v1.2.3", "--i-have-a-backup"], {
      cwd: f.path,
      encoding: "utf8",
      env: deployEnv(f, extra),
    });
  const refused = upgrade({ TASKDESK_IMAGE: "ghcr.io/acme/taskdesk" });
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /TASKDESK_COSIGN_IDENTITY/);
  const ok = upgrade({
    TASKDESK_IMAGE: "ghcr.io/acme/taskdesk",
    TASKDESK_COSIGN_IDENTITY:
      "https://github.com/acme/taskdesk/.github/workflows/release.yml@refs/heads/main",
  });
  assert.equal(ok.status, 0, `${ok.stdout}${ok.stderr}`);
  assert.match(
    await readFile(path.join(f.temp, "cosign.log"), "utf8"),
    /acme\/taskdesk@/,
  );
});
