"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const test = require("node:test");
const {
  auditLifecycle,
  verifyBaseline,
  verifyRunner,
  windowsHost,
} = require("./audit-windows-installer");
const { version } = require("../package.json");

const repository = "lumine-code/lumine";
const baselineSha = "a".repeat(40);
const candidateSha = "b".repeat(40);

test("the installer can only run on a hosted Windows manual audit of master", () => {
  const runner = {
    GITHUB_ACTIONS: "true",
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_REPOSITORY: repository,
    GITHUB_REF: "refs/heads/master",
    GITHUB_WORKFLOW_REF: `${repository}/.github/workflows/release.yml@refs/heads/master`,
    GITHUB_JOB: "windows-installer-audit",
    GITHUB_SHA: candidateSha,
    RUNNER_ENVIRONMENT: "github-hosted",
    RUNNER_TEMP: path.resolve("audit-fixture"),
  };
  assert.doesNotThrow(() => verifyRunner(runner, "win32"));
  for (const [platform, overrides] of [
    ["linux", {}],
    ["win32", { GITHUB_ACTIONS: undefined }],
    ["win32", { GITHUB_EVENT_NAME: "push" }],
    ["win32", { GITHUB_REF: "refs/tags/v1.0.0" }],
    ["win32", { GITHUB_JOB: "build" }],
    ["win32", { RUNNER_ENVIRONMENT: "self-hosted" }],
  ]) {
    assert.throws(
      () => verifyRunner({ ...runner, ...overrides }, platform),
      /GitHub-hosted Windows/,
    );
  }
});

test("the baseline must be a successful official Release run at a different commit", () => {
  const baseline = {
    id: 501,
    path: ".github/workflows/release.yml",
    head_branch: "master",
    event: "workflow_dispatch",
    head_sha: baselineSha,
    repository: { full_name: repository },
    head_repository: { full_name: repository },
    conclusion: "success",
  };
  assert.equal(verifyBaseline(baseline, "501", candidateSha), baselineSha);
  for (const [overrides, error] of [
    [{ id: 502 }, /workflow run/],
    [{ path: ".github/workflows/ci.yml" }, /Release run/],
    [{ head_repository: { full_name: "somebody/lumine" } }, /another repo/],
    [{ head_branch: "next" }, /master/],
    [{ conclusion: "failure" }, /did not succeed/],
    [{ head_sha: candidateSha }, /different commit/],
  ]) {
    assert.throws(() => verifyBaseline({ ...baseline, ...overrides }, "501", candidateSha), error);
  }
});

test("only the initial installer receives the final NSIS directory argument", () => {
  const scratch = path.resolve("audit-fixture");
  const directory = path.join(scratch, "Installed Lumine");
  const baseline = path.join(scratch, "baseline", "Lumine Setup 1.0.0.exe");
  const candidate = path.join(scratch, "candidate", "Lumine Setup 1.0.0.exe");
  const calls = [];
  const host = windowsHost(
    scratch,
    { SystemRoot: path.resolve("Windows"), GH_TOKEN: "fixture" },
    (...args) => calls.push(args),
  );
  host.install(baseline, directory);
  host.install(candidate);
  assert.deepEqual(
    calls.map(([file, args]) => [file, args]),
    [
      [baseline, ["/S", "/currentuser", "--require-closed", `/D=${directory}`]],
      [candidate, ["/S", "/currentuser", "--require-closed"]],
    ],
  );
  assert.equal(calls[0][2].argv0, `"${baseline}"`);
  assert.equal(calls[0][2].windowsVerbatimArguments, true);
  assert.equal(calls[1][2].windowsVerbatimArguments, undefined);
  assert.equal(calls[0][2].env.GH_TOKEN, undefined);
});

function fixture({
  preexisting = false,
  keepPayload = false,
  keepRegistration = false,
  staleUpgrade = false,
} = {}) {
  const directory = path.resolve("fixtures", "Installed Lumine");
  const baseline = { file: "baseline", installer: "base installer", appAsar: "base app" };
  const candidate = { file: "candidate", installer: "new installer", appAsar: "new app" };
  const calls = [];
  const entry = {
    key: "Lumine installer GUID",
    scope: "HKCU",
    directory,
    version,
    uninstall: `"${path.join(directory, "Uninstall Lumine.exe")}" /currentuser /S`,
  };
  let payload = preexisting ? baseline : null;
  let registered = preexisting;
  let removing = false;
  const host = {
    inspect: () => ({ registrations: registered ? [entry] : [], running: false }),
    installationExists: () => Boolean(payload),
    install(file, destination) {
      calls.push(["install", file, destination]);
      registered = true;
      if (file === baseline.file) payload = baseline;
      else if (!staleUpgrade) payload = candidate;
    },
    installed: () => ({ appAsar: payload.appAsar, version }),
    uninstall(destination) {
      calls.push(["uninstall", destination]);
      removing = true;
    },
  };
  const pause = async () => {
    assert.equal(removing, true);
    if (!keepPayload) payload = null;
    if (!keepRegistration) registered = false;
  };
  return { settings: { baseline, candidate, directory, host, pause }, calls };
}

test("verifies a replacement payload at the same path and version before waiting for uninstall", async () => {
  const { settings, calls } = fixture();
  await auditLifecycle(settings);
  assert.deepEqual(calls, [
    ["install", "baseline", settings.directory],
    ["install", "candidate", undefined],
    ["uninstall", settings.directory],
  ]);
});

test("refuses an existing installation and a same-payload reinstall before running either installer", async () => {
  const existing = fixture({ preexisting: true });
  await assert.rejects(auditLifecycle(existing.settings), /already has a Lumine registration/);
  assert.deepEqual(existing.calls, []);
  const identical = fixture();
  identical.settings.candidate.appAsar = identical.settings.baseline.appAsar;
  await assert.rejects(auditLifecycle(identical.settings), /Upgrade must change/);
  assert.deepEqual(identical.calls, []);
});

test("fails if a same-version upgrade leaves the old payload in place", async () => {
  const { settings, calls } = fixture({ staleUpgrade: true });
  await assert.rejects(auditLifecycle(settings), /Installed payload differs/);
  assert.deepEqual(
    calls.map(([operation]) => operation),
    ["install", "install"],
  );
});

test("requires both uninstall effects after its launcher has exited", async () => {
  for (const options of [{ keepPayload: true }, { keepRegistration: true }]) {
    const { settings } = fixture(options);
    await assert.rejects(auditLifecycle(settings), /payload or registration behind/);
  }
});
