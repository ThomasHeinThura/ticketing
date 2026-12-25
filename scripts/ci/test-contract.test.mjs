import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  evaluateApprovedBreaksAgainstRelease,
  githubRepositoryFromOrigin,
  hasStableV2Release,
  isMissingBaseFileError,
  latestStableV2ReleaseTag,
  oasdiffAssetFor,
  oasdiffExitError,
  parseApprovedBreaks,
  parseApprovedRedoclyFindings,
  parseOasdiffBreakingJson,
  parseRedoclyReport,
  partitionApprovedBreaks,
  partitionApprovedRedoclyFindings,
  readBaseApprovedBreaks,
  readBaseApprovedRedoclyFindings,
  readGitFile,
  readReleaseOpenApiSpec,
  redoclyApprovedFindingIdentity,
  stableV2ReleaseExists,
  stableV2ReleaseTag,
  unapprovedProblems,
} from "./test-contract.mjs";

test("readGitFile streams a byte-faithful Git object larger than 1 MiB", async () => {
  const cwd = await fs.mkdtemp(
    path.join(os.tmpdir(), "taskdesk-git-contract-"),
  );
  try {
    const expected = Buffer.from(
      JSON.stringify({
        openapi: "3.1.0",
        padding: "π".repeat(600_000),
      }),
    );
    const blob = path.join(cwd, "contract.json");
    await fs.writeFile(blob, expected);
    for (const args of [
      ["init", "-q"],
      ["config", "user.email", "test@example.invalid"],
      ["config", "user.name", "Contract test"],
      ["add", "contract.json"],
      ["commit", "-qm", "large contract fixture"],
    ]) {
      const setup = spawnSync("git", args, { cwd, encoding: "utf8" });
      assert.equal(setup.status, 0, setup.stderr);
    }

    const result = await readGitFile("HEAD", "contract.json", cwd);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(Buffer.from(result.stdout, "utf8"), expected);
    assert.ok(expected.length > 1_048_576);
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

test("readGitFile preserves Git failures so missing paths and refs fail closed", async () => {
  const missingPath = await readGitFile(
    "HEAD",
    "scripts/ci/definitely-missing.json",
  );
  assert.notEqual(missingPath.status, 0);
  assert.match(missingPath.stderr, /does not exist|exists on disk, but not/i);

  const missingRef = await readGitFile(
    "definitely-missing-ref",
    "contract.json",
  );
  assert.notEqual(missingRef.status, 0);
  assert.match(
    missingRef.stderr,
    /unknown revision|invalid object name|ambiguous argument/i,
  );
});

const problem = (severity, ruleId, pointer) => ({
  severity,
  ruleId,
  location: [{ pointer }],
  message: "lint message",
});
const baseline = [
  problem("error", "no-identical-paths", "#/paths/~1task~1{id}"),
];

test("the Redocly baseline accepts known inherited findings", () => {
  assert.deepEqual(
    unapprovedProblems(
      [problem("error", "no-identical-paths", "#/paths/~1task~1{id}")],
      baseline,
    ),
    [],
  );
});

test("the Redocly baseline is shrink-only and rejects a new finding", () => {
  assert.deepEqual(
    unapprovedProblems(
      [
        problem("error", "no-identical-paths", "#/paths/~1task~1{id}"),
        problem("error", "no-identical-paths", "#/paths/~1new-route~1{id}"),
      ],
      baseline,
    ).map((entry) => entry.location[0].pointer),
    ["#/paths/~1new-route~1{id}"],
  );
});

test("a fixed inherited finding may be removed without rewriting the baseline", () => {
  assert.deepEqual(unapprovedProblems([], baseline), []);
});

test("diagnostics cannot be hidden by downgrading severity", () => {
  assert.equal(
    unapprovedProblems(
      [problem("warning", "no-identical-paths", "#/paths/~1task~1{id}")],
      baseline,
    ).length,
    1,
  );
});

test("a different diagnostic at the same rule and pointer is new", () => {
  const inherited = problem(
    "error",
    "no-identical-paths",
    "#/paths/~1task~1{id}",
  );
  const replacement = {
    ...inherited,
    message: "different contract problem at the same location",
  };

  assert.deepEqual(unapprovedProblems([replacement], [inherited]), [
    replacement,
  ]);
});

test("Redocly report parsing ignores status text printed after its JSON", () => {
  const report = {
    totals: { errors: 0, warnings: 0, ignored: 0 },
    problems: [],
  };
  const output = `validating spec.json...\n${JSON.stringify(report, null, 2)}\n\n✔ Validation successful.\n`;

  assert.deepEqual(parseRedoclyReport(output), report);
});

const approvedBreak = (overrides = {}) => ({
  operation: "GET /projects/{projectId}/work-items",
  rule: "response-body-type-changed",
  fingerprint: "fp-a",
  pr: 320,
  reason: "list envelope replaces bare array",
  decision: "decision-log 2026-09-25 pre-2.0 openapi allowlist",
  ...overrides,
});

const oasdiffFinding = (overrides = {}) => ({
  id: "response-body-type-changed",
  operation: "GET",
  path: "/projects/{projectId}/work-items",
  operationId: "listWorkItems",
  level: 3,
  text: "the response's body type changed",
  fingerprint: "fp-a",
  ...overrides,
});

test("oasdiff installer pins the Linux x64 archive unchanged", () => {
  assert.deepEqual(oasdiffAssetFor("linux", "x64"), {
    archiveName: "oasdiff_1.32.1_linux_amd64.tar.gz",
    archiveSha256:
      "7c8939fc49b75ee11fec66a5b83b37a2fca6aee109fed85013b1ba2ac2a1ee7f",
  });
});

test("oasdiff installer uses the pinned universal macOS archive on x64 and arm64", () => {
  const expected = {
    archiveName: "oasdiff_1.32.1_darwin_all.tar.gz",
    archiveSha256:
      "e4d74b7e2dfb9d4819e7fc720c905ec86547e4637ac270a2b0187c0f1fb7187e",
  };
  assert.deepEqual(oasdiffAssetFor("darwin", "x64"), expected);
  assert.deepEqual(oasdiffAssetFor("darwin", "arm64"), expected);
  assert.match(expected.archiveSha256, /^[a-f0-9]{64}$/);
});

test("oasdiff installer rejects unsupported platform tuples", () => {
  for (const [platform, arch] of [
    ["linux", "arm64"],
    ["win32", "x64"],
    ["freebsd", "x64"],
  ]) {
    assert.throws(() => oasdiffAssetFor(platform, arch), /does not support/);
  }
});

test("an unapproved oasdiff finding fails", () => {
  const findings = parseOasdiffBreakingJson(
    JSON.stringify([oasdiffFinding({ id: "some-other-rule" })]),
  );
  const { matched, unmatched } = partitionApprovedBreaks(findings, [
    approvedBreak(),
  ]);
  assert.equal(matched.length, 0);
  assert.equal(unmatched.length, 1);
});

test("an exact (operation, rule, fingerprint) match passes", () => {
  const findings = parseOasdiffBreakingJson(JSON.stringify([oasdiffFinding()]));
  const { matched, unmatched, unusedEntries } = partitionApprovedBreaks(
    findings,
    [approvedBreak()],
  );
  assert.equal(matched.length, 1);
  assert.equal(unmatched.length, 0);
  assert.equal(unusedEntries.length, 0);
});

test("the same operation with a different rule is not covered", () => {
  const findings = parseOasdiffBreakingJson(
    JSON.stringify([oasdiffFinding({ id: "request-body-required-added" })]),
  );
  const { matched, unmatched } = partitionApprovedBreaks(findings, [
    approvedBreak(),
  ]);
  assert.equal(matched.length, 0);
  assert.equal(unmatched.length, 1);
});

test("the same rule on a different operation is not covered", () => {
  const findings = parseOasdiffBreakingJson(
    JSON.stringify([oasdiffFinding({ path: "/projects/{projectId}/labels" })]),
  );
  const { matched, unmatched } = partitionApprovedBreaks(findings, [
    approvedBreak(),
  ]);
  assert.equal(matched.length, 0);
  assert.equal(unmatched.length, 1);
});

test("two findings with the same (operation, rule) and one entry: the unmatched one fails (F1)", () => {
  const findings = parseOasdiffBreakingJson(
    JSON.stringify([
      oasdiffFinding({ fingerprint: "fp-a" }),
      oasdiffFinding({ fingerprint: "fp-b" }),
    ]),
  );
  const { matched, unmatched, unusedEntries } = partitionApprovedBreaks(
    findings,
    [approvedBreak({ fingerprint: "fp-a" })],
  );
  assert.equal(matched.length, 1);
  assert.equal(unmatched.length, 1);
  assert.equal(unusedEntries.length, 0);
});

test("a new entry matching no finding fails, as a stale or typo'd entry (F1)", () => {
  const { matched, unmatched, unusedEntries } = partitionApprovedBreaks(
    [],
    [approvedBreak()],
  );
  assert.equal(matched.length, 0);
  assert.equal(unmatched.length, 0);
  assert.equal(unusedEntries.length, 1);
});

test("a malformed allowlist file fails closed", () => {
  assert.throws(() => parseApprovedBreaks("{ not an array }"));
  assert.throws(() =>
    parseApprovedBreaks(JSON.stringify([{ operation: "x" }])),
  );
  assert.throws(() =>
    parseApprovedBreaks(JSON.stringify([approvedBreak({ pr: "320" })])),
  );
  assert.throws(() =>
    parseApprovedBreaks(JSON.stringify([approvedBreak({ reason: "" })])),
  );
  assert.throws(() =>
    parseApprovedBreaks(JSON.stringify([approvedBreak({ fingerprint: "" })])),
  );
  assert.throws(() =>
    parseApprovedBreaks(
      JSON.stringify([{ ...approvedBreak(), extra: "not allowed" }]),
    ),
  );
});

test("a duplicate (operation, rule, fingerprint) entry fails closed", () => {
  assert.throws(() =>
    parseApprovedBreaks(
      JSON.stringify([approvedBreak(), approvedBreak({ pr: 999 })]),
    ),
  );
});

test("distinct fingerprints on the same (operation, rule) are two valid entries, not duplicates", () => {
  const parsed = parseApprovedBreaks(
    JSON.stringify([
      approvedBreak({ fingerprint: "fp-a" }),
      approvedBreak({ fingerprint: "fp-b" }),
    ]),
  );
  assert.equal(parsed.length, 2);
});

test("valid distinct entries parse fine", () => {
  const parsed = parseApprovedBreaks(
    JSON.stringify([
      approvedBreak(),
      approvedBreak({
        rule: "response-required-property-removed",
        fingerprint: "fp-c",
      }),
    ]),
  );
  assert.equal(parsed.length, 2);
});

test("unparseable oasdiff output fails closed", () => {
  assert.throws(() => parseOasdiffBreakingJson("not json"));
  assert.throws(() =>
    parseOasdiffBreakingJson(JSON.stringify({ not: "an array" })),
  );
  assert.throws(() => parseOasdiffBreakingJson(JSON.stringify([{ id: "x" }])));
  assert.throws(() =>
    parseOasdiffBreakingJson(
      JSON.stringify([{ id: "x", operation: "GET", path: "/x" }]),
    ),
  );
});

test("release classification derives only a GitHub repository from origin", () => {
  assert.equal(
    githubRepositoryFromOrigin("git@github.com:ThomasHeinThura/ticketing.git"),
    "ThomasHeinThura/ticketing",
  );
  assert.equal(
    githubRepositoryFromOrigin("https://github.com/ThomasHeinThura/ticketing"),
    "ThomasHeinThura/ticketing",
  );
  for (const remote of [
    "https://example.com/owner/repo",
    "https://github.com/owner/repo/extra",
    "file:///tmp/repo",
  ]) {
    assert.throws(() => githubRepositoryFromOrigin(remote), /github.com/);
  }
});

test("published stable v2 releases close the allowlist", () => {
  assert.equal(hasStableV2Release("v2.0.0\tfalse\tfalse\n"), true);
  assert.equal(hasStableV2Release("2.1.3\tfalse\tfalse\n"), true);
});

test("stable-shaped prereleases remain pre-stable and old releases do not count", () => {
  assert.equal(hasStableV2Release("v2.0.1\tfalse\ttrue\n"), false);
  assert.equal(hasStableV2Release("v2.0.0\ttrue\tfalse\n"), false);
  assert.equal(hasStableV2Release("v1.9.9\tfalse\tfalse\n"), false);
  assert.equal(hasStableV2Release("v2.0.0-alpha.1\tfalse\tfalse\n"), false);
});

test("empty release pages yield no stable release; malformed metadata fails closed", () => {
  assert.equal(hasStableV2Release(""), false);
  assert.throws(() => hasStableV2Release("v2.0.0\tfalse\n"), /malformed/);
  assert.throws(() => hasStableV2Release("v2.0.0\tfalse\tnull\n"), /malformed/);
  assert.throws(() => hasStableV2Release("null\tfalse\tfalse\n"), /malformed/);
  assert.throws(() => hasStableV2Release("\tfalse\tfalse\n"), /malformed/);
});

test("latestStableV2ReleaseTag picks the highest published v2+ semver tag", () => {
  assert.equal(
    latestStableV2ReleaseTag(
      [
        "v1.9.9\tfalse\tfalse",
        "v2.0.0\tfalse\tfalse",
        "v2.10.0\tfalse\ttrue",
        "v2.3.0\ttrue\tfalse",
        "v2.1.2\tfalse\tfalse",
        "v2.1.10\tfalse\tfalse",
        "v2.2.0-rc.1\tfalse\tfalse",
      ].join("\n"),
    ),
    "v2.1.10",
  );
  assert.equal(latestStableV2ReleaseTag("v1.9.9\tfalse\tfalse\n"), null);
});

test("stableV2ReleaseTag returns both the repository and selected release tag", async () => {
  const runner = (command) =>
    command === "git"
      ? { status: 0, stdout: "https://github.com/owner/repo", stderr: "" }
      : { status: 0, stdout: "v2.0.0\tfalse\tfalse\n", stderr: "" };
  assert.deepEqual(await stableV2ReleaseTag(runner), {
    repository: "owner/repo",
    tag: "v2.0.0",
  });
});

test("readReleaseOpenApiSpec verifies refs/tags/<tag> object ids, resolves GitHub tag commits, and fails closed", async () => {
  const localTagOid = "d".repeat(40);
  const seenRefs = [];
  const seenShowRef = [];
  assert.equal(
    await readReleaseOpenApiSpec("owner/repo", "v2.0.0", {
      gitRunner: (cmd, args) => {
        seenShowRef.push([cmd, args]);
        return { status: 0, stdout: `${localTagOid}\n`, stderr: "" };
      },
      gitReader: async (ref) => {
        seenRefs.push(ref);
        return {
          status: 0,
          stdout: '{"openapi":"3.1.0"}',
          stderr: "",
        };
      },
      runner: () => {
        throw new Error("gh should not run when local tag exists");
      },
    }),
    '{"openapi":"3.1.0"}',
  );
  assert.deepEqual(seenShowRef, [
    ["git", ["show-ref", "--verify", "--hash", "refs/tags/v2.0.0"]],
  ]);
  assert.deepEqual(seenRefs, [localTagOid]);

  const missingLocal = () => ({
    status: 128,
    stdout: "",
    stderr: "fatal: 'refs/tags/v2.0.0' - not a valid ref",
  });
  const commitSha = "a".repeat(40);
  const tagSha = "b".repeat(40);
  const ghLightweight = [];
  assert.equal(
    await readReleaseOpenApiSpec("owner/repo", "v2.0.0", {
      gitRunner: missingLocal,
      runner: (command, args) => {
        ghLightweight.push([command, args]);
        if (args.includes("repos/owner/repo/git/ref/tags/v2.0.0")) {
          return {
            status: 0,
            stdout: JSON.stringify({
              object: { type: "commit", sha: commitSha },
            }),
            stderr: "",
          };
        }
        return { status: 0, stdout: '{"openapi":"3.1.0"}', stderr: "" };
      },
    }),
    '{"openapi":"3.1.0"}',
  );
  assert.equal(ghLightweight.length, 2);
  assert.ok(
    ghLightweight[1][1].some((arg) =>
      arg.endsWith(`contents/tests/api-contract/openapi.json?ref=${commitSha}`),
    ),
  );

  const ghAnnotated = [];
  assert.equal(
    await readReleaseOpenApiSpec("owner/repo", "v2.0.0", {
      gitRunner: missingLocal,
      runner: (command, args) => {
        ghAnnotated.push([command, args]);
        if (args.includes("repos/owner/repo/git/ref/tags/v2.0.0")) {
          return {
            status: 0,
            stdout: JSON.stringify({
              object: { type: "tag", sha: tagSha },
            }),
            stderr: "",
          };
        }
        if (args.includes(`repos/owner/repo/git/tags/${tagSha}`)) {
          return {
            status: 0,
            stdout: JSON.stringify({
              object: { type: "commit", sha: commitSha },
            }),
            stderr: "",
          };
        }
        return { status: 0, stdout: '{"openapi":"3.1.0"}', stderr: "" };
      },
    }),
    '{"openapi":"3.1.0"}',
  );
  assert.equal(ghAnnotated.length, 3);
  assert.ok(
    ghAnnotated[2][1].some((arg) =>
      arg.endsWith(`contents/tests/api-contract/openapi.json?ref=${commitSha}`),
    ),
  );

  const makeChainRunner = (hops) => {
    const shas = Array.from({ length: hops }, (_, i) =>
      String(i + 1).repeat(40),
    );
    return (_command, args) => {
      if (args.includes("repos/owner/repo/git/ref/tags/v2.0.0")) {
        return {
          status: 0,
          stdout: JSON.stringify({ object: { type: "tag", sha: shas[0] } }),
          stderr: "",
        };
      }
      for (let i = 0; i < hops; i += 1) {
        if (args.includes(`repos/owner/repo/git/tags/${shas[i]}`)) {
          return {
            status: 0,
            stdout: JSON.stringify({
              object:
                i === hops - 1
                  ? { type: "commit", sha: commitSha }
                  : { type: "tag", sha: shas[i + 1] },
            }),
            stderr: "",
          };
        }
      }
      return { status: 0, stdout: '{"openapi":"chain-ok"}', stderr: "" };
    };
  };
  assert.equal(
    await readReleaseOpenApiSpec("owner/repo", "v2.0.0", {
      gitRunner: missingLocal,
      runner: makeChainRunner(4),
    }),
    '{"openapi":"chain-ok"}',
  );
  await assert.rejects(
    () =>
      readReleaseOpenApiSpec("owner/repo", "v2.0.0", {
        gitRunner: missingLocal,
        runner: makeChainRunner(5),
      }),
    /exceeded maximum dereference depth/,
  );

  await assert.rejects(
    () =>
      readReleaseOpenApiSpec("owner/repo", "v2.0.0", {
        gitRunner: missingLocal,
        runner: () => ({
          status: 0,
          stdout: JSON.stringify({
            object: { type: "commit", sha: "not-a-sha" },
          }),
          stderr: "",
        }),
      }),
    /malformed release tag target/,
  );
  await assert.rejects(
    () =>
      readReleaseOpenApiSpec("owner/repo", "v2.0.0", {
        gitRunner: missingLocal,
        runner: () => ({ status: 1, stdout: "", stderr: "not found" }),
      }),
    /could not resolve release tag/,
  );
  await assert.rejects(
    () =>
      readReleaseOpenApiSpec("owner/repo", "v2.0.0", {
        gitRunner: () => ({
          status: 128,
          stdout: "",
          stderr: "fatal: corrupt object database",
        }),
        runner: () => ({
          status: 0,
          stdout: '{"openapi":"3.1.0"}',
          stderr: "",
        }),
      }),
    /could not verify local release tag/,
  );
});

test("readReleaseOpenApiSpec ignores decoy branches and reads real annotated tags", async () => {
  const cwd = await fs.mkdtemp(
    path.join(os.tmpdir(), "taskdesk-tag-branch-contract-"),
  );
  try {
    const gitRun = (cmd, args) =>
      spawnSync(cmd, args, {
        cwd,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    const git = (...args) => {
      const result = gitRun("git", args);
      assert.equal(result.status, 0, result.stderr);
    };
    git("init", "-b", "v2.0.0");
    git("config", "user.email", "test@example.invalid");
    git("config", "user.name", "Test");
    await fs.mkdir(path.join(cwd, "tests/api-contract"), { recursive: true });
    await fs.writeFile(
      path.join(cwd, "tests/api-contract/openapi.json"),
      '{"openapi":"branch-fake"}',
    );
    git("add", "tests/api-contract/openapi.json");
    git("commit", "-m", "branch decoy");
    git("branch", "refs/tags/v2.0.0");

    const commitSha = "c".repeat(40);
    const ghCalls = [];
    const doc = await readReleaseOpenApiSpec("owner/repo", "v2.0.0", {
      gitRunner: gitRun,
      gitReader: (ref, file) => readGitFile(ref, file, cwd),
      runner: (_command, args) => {
        ghCalls.push(args);
        if (args.includes("repos/owner/repo/git/ref/tags/v2.0.0")) {
          return {
            status: 0,
            stdout: JSON.stringify({
              object: { type: "commit", sha: commitSha },
            }),
            stderr: "",
          };
        }
        return {
          status: 0,
          stdout: '{"openapi":"tag-real"}',
          stderr: "",
        };
      },
    });
    assert.equal(doc, '{"openapi":"tag-real"}');
    assert.equal(ghCalls.length, 2);

    await fs.writeFile(
      path.join(cwd, "tests/api-contract/openapi.json"),
      '{"openapi":"annotated-tag-real"}',
    );
    git("add", "tests/api-contract/openapi.json");
    git("commit", "-m", "release commit");
    git("tag", "-a", "v2.0.0", "-m", "release");

    const taggedDoc = await readReleaseOpenApiSpec("owner/repo", "v2.0.0", {
      gitRunner: gitRun,
      gitReader: (ref, file) => readGitFile(ref, file, cwd),
      runner: () => {
        throw new Error("gh should not run when annotated tag exists");
      },
    });
    assert.equal(taggedDoc, '{"openapi":"annotated-tag-real"}');
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

test("evaluateApprovedBreaksAgainstRelease blocks shipped breaks and allows unreleased-only entries", () => {
  assert.equal(
    evaluateApprovedBreaksAgainstRelease({
      approvedBreaksCount: 1,
      releaseTag: "v2.0.0",
      releaseFindings: [],
    }),
    null,
  );
  const blocked = evaluateApprovedBreaksAgainstRelease({
    approvedBreaksCount: 1,
    releaseTag: "v2.0.0",
    releaseFindings: [
      {
        operation: "POST /workspace/{workspaceId}/invitations",
        rule: "response-success-status-removed",
        fingerprint: "791a996efa56",
        raw: { text: "removed 201" },
      },
    ],
  });
  assert.match(blocked ?? "", /breaks published stable release v2\.0\.0/);
  assert.match(blocked ?? "", /response-success-status-removed/);
});

test("stableV2ReleaseExists uses the origin repository and paginated releases endpoint", async () => {
  const calls = [];
  const ghHostEnvironmentVariable = ["GH", "HOST"].join("_");
  const originalGhHost = process.env[ghHostEnvironmentVariable];
  process.env[ghHostEnvironmentVariable] = "redirected.example";
  const runner = (command, args) => {
    calls.push([command, args]);
    if (command === "gh")
      assert.equal(
        process.env[ghHostEnvironmentVariable],
        "redirected.example",
      );
    if (command === "git")
      return {
        status: 0,
        stdout: "git@github.com:owner/repo.git\n",
        stderr: "",
      };
    return { status: 0, stdout: "v2.0.1\tfalse\ttrue\n", stderr: "" };
  };
  try {
    assert.equal(await stableV2ReleaseExists(runner), false);
    assert.deepEqual(calls, [
      ["git", ["remote", "get-url", "origin"]],
      [
        "gh",
        [
          "api",
          "--hostname",
          "github.com",
          "--paginate",
          "--jq",
          'if type != "array" then error("expected a release array") else .[] | if ((.tag_name|type) == "string" and (.draft|type) == "boolean" and (.prerelease|type) == "boolean") then [.tag_name, (.draft|tostring), (.prerelease|tostring)] | @tsv else error("invalid release metadata") end end',
          "repos/owner/repo/releases",
        ],
      ],
    ]);
  } finally {
    if (originalGhHost === undefined)
      delete process.env[ghHostEnvironmentVariable];
    else process.env[ghHostEnvironmentVariable] = originalGhHost;
  }
});

test("stableV2ReleaseExists detects a release returned on a later paginated page", async () => {
  const runner = (command) =>
    command === "git"
      ? { status: 0, stdout: "https://github.com/owner/repo", stderr: "" }
      : {
          status: 0,
          stdout: "v1.9.9\tfalse\tfalse\nv2.0.1\tfalse\tfalse\n",
          stderr: "",
        };
  assert.equal(await stableV2ReleaseExists(runner), true);
});

test("stableV2ReleaseExists fails closed when the lookup exits non-zero", async () => {
  const runner = (command) =>
    command === "git"
      ? { status: 0, stdout: "https://github.com/owner/repo", stderr: "" }
      : { status: 1, stdout: "", stderr: "gh: API rate limit" };
  await assert.rejects(() => stableV2ReleaseExists(runner));
});

test("stableV2ReleaseExists fails closed when origin or lookup cannot be resolved", async () => {
  await assert.rejects(() =>
    stableV2ReleaseExists(() => {
      throw new Error("spawn git ENOENT");
    }),
  );
  await assert.rejects(() =>
    stableV2ReleaseExists(() => ({
      status: 0,
      stdout: "https://example.com/owner/repo",
      stderr: "",
    })),
  );
  await assert.rejects(() =>
    stableV2ReleaseExists((command) =>
      command === "git"
        ? { status: 0, stdout: "https://github.com/owner/repo", stderr: "" }
        : { status: 0, stdout: "bad output", stderr: "" },
    ),
  );
  await assert.rejects(() =>
    stableV2ReleaseExists((command) =>
      command === "git"
        ? { status: 0, stdout: "https://github.com/owner/repo", stderr: "" }
        : { status: null, stdout: "", stderr: "signal" },
    ),
  );
});

test("isMissingBaseFileError recognizes both of git show's 'missing path' messages", () => {
  assert.equal(
    isMissingBaseFileError(
      "fatal: path 'scripts/ci/openapi-approved-breaks.json' does not exist in 'origin/main'",
    ),
    true,
  );
  assert.equal(
    isMissingBaseFileError(
      "fatal: path 'scripts/ci/openapi-approved-breaks.json' exists on disk, but not in 'origin/main'",
    ),
    true,
  );
  assert.equal(isMissingBaseFileError("fatal: unable to access origin"), false);
  assert.equal(isMissingBaseFileError(""), false);
  assert.equal(isMissingBaseFileError(undefined), false);
});

test("readBaseApprovedBreaks treats a missing base file as empty (F1)", async () => {
  const runner = () => ({
    status: 128,
    stdout: "",
    stderr:
      "fatal: path 'scripts/ci/openapi-approved-breaks.json' does not exist in 'origin/main'",
  });
  assert.deepEqual(await readBaseApprovedBreaks(runner), []);
});

test("readBaseApprovedBreaks fails closed on any other read error (F1)", async () => {
  const runner = () => ({
    status: 128,
    stdout: "",
    stderr:
      "fatal: unable to access 'https://github.com/...': network unreachable",
  });
  await assert.rejects(() => readBaseApprovedBreaks(runner));
});

test("readBaseApprovedBreaks fails closed when the runner itself throws", async () => {
  const runner = () => {
    throw new Error("spawn git ENOENT");
  };
  await assert.rejects(() => readBaseApprovedBreaks(runner));
});

test("readBaseApprovedBreaks parses a present base file", async () => {
  const runner = () => ({
    status: 0,
    stdout: JSON.stringify([approvedBreak({ fingerprint: "fp-old" })]),
    stderr: "",
  });
  const base = await readBaseApprovedBreaks(runner);
  assert.equal(base.length, 1);
  assert.equal(base[0].fingerprint, "fp-old");
});

test("an entry already on base approves nothing, even against a new finding with the same (operation, rule) (F1)", () => {
  // origin/main already carries the entry for fingerprint fp-old (PR A's approved break,
  // now merged). PR B introduces a NEW finding with the same operation and rule but a
  // different fingerprint, and does not touch the allowlist file. That finding must fail —
  // the stale base entry must not cover it.
  const baseEntries = [approvedBreak({ fingerprint: "fp-old" })];
  const currentEntries = [approvedBreak({ fingerprint: "fp-old" })]; // unchanged, still on file
  const baseIdentities = new Set(
    baseEntries.map(
      (e) => `${e.operation}\u0000${e.rule}\u0000${e.fingerprint}`,
    ),
  );
  const newEntries = currentEntries.filter(
    (e) =>
      !baseIdentities.has(
        `${e.operation}\u0000${e.rule}\u0000${e.fingerprint}`,
      ),
  );
  assert.equal(newEntries.length, 0);

  const findings = parseOasdiffBreakingJson(
    JSON.stringify([oasdiffFinding({ fingerprint: "fp-new" })]),
  );
  const { matched, unmatched } = partitionApprovedBreaks(findings, newEntries);
  assert.equal(matched.length, 0);
  assert.equal(unmatched.length, 1);
});

const redoclyApprovedFinding = (overrides = {}) => ({
  operation: "GET /attachments/{id}",
  rule: "operation-2xx-response",
  pointer: "#/paths/~1attachments~1{id}/get/responses",
  reason: "redirect-only by design",
  decision: "decision-log 2026-09-28 redocly allowlist",
  pr: 450,
  ...overrides,
});

test("redoclyApprovedFindingIdentity binds on (rule, pointer) only", () => {
  assert.equal(
    redoclyApprovedFindingIdentity(redoclyApprovedFinding()),
    redoclyApprovedFindingIdentity(
      redoclyApprovedFinding({ operation: "different label", pr: 1 }),
    ),
  );
  assert.notEqual(
    redoclyApprovedFindingIdentity(redoclyApprovedFinding()),
    redoclyApprovedFindingIdentity(
      redoclyApprovedFinding({ pointer: "#/other" }),
    ),
  );
});

test("an unapproved Redocly finding fails", () => {
  const { matched, unmatched } = partitionApprovedRedoclyFindings(
    [
      problem(
        "warn",
        "operation-2xx-response",
        "#/paths/~1other~1{id}/get/responses",
      ),
    ],
    [redoclyApprovedFinding()],
  );
  assert.equal(matched.length, 0);
  assert.equal(unmatched.length, 1);
});

test("an exact (rule, pointer) match passes", () => {
  const { matched, unmatched, unusedEntries } =
    partitionApprovedRedoclyFindings(
      [
        problem(
          "warn",
          "operation-2xx-response",
          "#/paths/~1attachments~1{id}/get/responses",
        ),
      ],
      [redoclyApprovedFinding()],
    );
  assert.equal(matched.length, 1);
  assert.equal(unmatched.length, 0);
  assert.equal(unusedEntries.length, 0);
});

test("a new Redocly allowlist entry matching no finding fails, as a stale or typo'd entry", () => {
  const { matched, unmatched, unusedEntries } =
    partitionApprovedRedoclyFindings([], [redoclyApprovedFinding()]);
  assert.equal(matched.length, 0);
  assert.equal(unmatched.length, 0);
  assert.equal(unusedEntries.length, 1);
});

test("a malformed Redocly allowlist file fails closed", () => {
  assert.throws(() => parseApprovedRedoclyFindings("{ not an array }"));
  assert.throws(() =>
    parseApprovedRedoclyFindings(JSON.stringify([{ rule: "x" }])),
  );
  assert.throws(() =>
    parseApprovedRedoclyFindings(
      JSON.stringify([redoclyApprovedFinding({ pr: "450" })]),
    ),
  );
  assert.throws(() =>
    parseApprovedRedoclyFindings(
      JSON.stringify([redoclyApprovedFinding({ reason: "" })]),
    ),
  );
  assert.throws(() =>
    parseApprovedRedoclyFindings(
      JSON.stringify([redoclyApprovedFinding({ pointer: "" })]),
    ),
  );
  assert.throws(() =>
    parseApprovedRedoclyFindings(
      JSON.stringify([{ ...redoclyApprovedFinding(), extra: "not allowed" }]),
    ),
  );
});

test("a duplicate (rule, pointer) Redocly allowlist entry fails closed", () => {
  assert.throws(() =>
    parseApprovedRedoclyFindings(
      JSON.stringify([
        redoclyApprovedFinding(),
        redoclyApprovedFinding({ pr: 999 }),
      ]),
    ),
  );
});

test("distinct pointers for the same rule are two valid Redocly allowlist entries", () => {
  const parsed = parseApprovedRedoclyFindings(
    JSON.stringify([
      redoclyApprovedFinding({ pointer: "#/paths/~1a/get/responses" }),
      redoclyApprovedFinding({ pointer: "#/paths/~1b/get/responses" }),
    ]),
  );
  assert.equal(parsed.length, 2);
});

test("readBaseApprovedRedoclyFindings treats a missing base file as empty", async () => {
  const runner = () => ({
    status: 128,
    stdout: "",
    stderr:
      "fatal: path 'scripts/ci/redocly-approved-findings.json' does not exist in 'origin/main'",
  });
  assert.deepEqual(await readBaseApprovedRedoclyFindings(runner), []);
});

test("readBaseApprovedRedoclyFindings fails closed on any other read error", async () => {
  const runner = () => ({
    status: 128,
    stdout: "",
    stderr:
      "fatal: unable to access 'https://github.com/...': network unreachable",
  });
  await assert.rejects(() => readBaseApprovedRedoclyFindings(runner));
});

test("readBaseApprovedRedoclyFindings parses a present base file", async () => {
  const runner = () => ({
    status: 0,
    stdout: JSON.stringify([redoclyApprovedFinding({ pr: 1 })]),
    stderr: "",
  });
  const base = await readBaseApprovedRedoclyFindings(runner);
  assert.equal(base.length, 1);
  assert.equal(base[0].pr, 1);
});

test("an entry already on base approves nothing against a new finding at the same pointer", () => {
  // Mirrors the equivalent oasdiff-allowlist F1 test above: an entry origin/main already
  // has must not cover a finding this PR did not itself add an entry for.
  const baseEntries = [redoclyApprovedFinding({ pr: 1 })];
  const currentEntries = [redoclyApprovedFinding({ pr: 1 })]; // unchanged, still on file
  const baseIdentities = new Set(
    baseEntries.map(redoclyApprovedFindingIdentity),
  );
  const newEntries = currentEntries.filter(
    (e) => !baseIdentities.has(redoclyApprovedFindingIdentity(e)),
  );
  assert.equal(newEntries.length, 0);

  const { matched, unmatched } = partitionApprovedRedoclyFindings(
    [
      problem(
        "warn",
        "operation-2xx-response",
        "#/paths/~1attachments~1{id}/get/responses",
      ),
    ],
    newEntries,
  );
  assert.equal(matched.length, 0);
  assert.equal(unmatched.length, 1);
});

test("oasdiffExitError passes a clean exit 0", () => {
  assert.equal(oasdiffExitError(0, 0), null);
});

test("oasdiffExitError passes exit 1 with findings present", () => {
  assert.equal(oasdiffExitError(1, 2), null);
});

test("oasdiffExitError fails on an unexpected exit code", () => {
  assert.notEqual(oasdiffExitError(2, 0), null);
  assert.notEqual(oasdiffExitError(null, 0), null);
});

test("oasdiffExitError fails when exit 1 reports zero findings", () => {
  assert.notEqual(oasdiffExitError(1, 0), null);
});

test("Redocly report parsing rejects multiple report objects", () => {
  const report = {
    totals: { errors: 0, warnings: 0, ignored: 0 },
    problems: [],
  };
  const serialized = JSON.stringify(report, null, 2);
  assert.throws(
    () => parseRedoclyReport(`${serialized}\n${serialized}`),
    /multiple JSON reports/,
  );
});

test("Redocly report parsing rejects a report without a problems array", () => {
  const report = { totals: { errors: 0, warnings: 0, ignored: 0 } };
  assert.throws(
    () => parseRedoclyReport(JSON.stringify(report, null, 2)),
    /missing totals or problems/,
  );
});

test("Redocly report parsing rejects counts that do not match problems", () => {
  const report = {
    totals: { errors: 1, warnings: 0, ignored: 0 },
    problems: [],
  };
  assert.throws(
    () => parseRedoclyReport(JSON.stringify(report, null, 2)),
    /totals do not match its problems/,
  );
});
