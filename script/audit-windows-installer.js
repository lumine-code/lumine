"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { productName, version } = require("../package.json");

const repository = "lumine-code/lumine";
const executable = `${productName}.exe`;
const uninstaller = `Uninstall ${productName}.exe`;
const archive = path.join("resources", "app.asar");
const installerArgs = ["/S", "/currentuser", "--require-closed"];

function verifyRunner(env, platform = process.platform) {
  assert.ok(
    platform === "win32" &&
      env.GITHUB_ACTIONS === "true" &&
      env.GITHUB_EVENT_NAME === "workflow_dispatch" &&
      env.GITHUB_REPOSITORY === repository &&
      env.GITHUB_REF === "refs/heads/master" &&
      env.GITHUB_WORKFLOW_REF === `${repository}/.github/workflows/release.yml@refs/heads/master` &&
      env.GITHUB_JOB === "windows-installer-audit" &&
      env.RUNNER_ENVIRONMENT === "github-hosted",
    "Installer audit requires the official manual Release workflow on a GitHub-hosted Windows runner",
  );
  assert.match(env.GITHUB_SHA ?? "", /^[a-f0-9]{40}$/, "Missing candidate commit");
  assert.ok(env.RUNNER_TEMP && path.isAbsolute(env.RUNNER_TEMP), "Missing absolute runner temp");
}

function verifyBaseline(run, id, candidateSha) {
  assert.equal(String(run.id), id, "Unexpected baseline workflow run");
  assert.equal(run.path, ".github/workflows/release.yml", "Baseline must be a Release run");
  assert.equal(run.repository?.full_name, repository, "Unexpected baseline repository");
  assert.equal(run.head_repository?.full_name, repository, "The baseline came from another repo");
  assert.equal(run.head_branch, "master", "Baseline must come from master");
  assert.equal(run.event, "workflow_dispatch", "Baseline must be a manual Release run");
  assert.equal(run.conclusion, "success", "Baseline Release run did not succeed");
  assert.match(run.head_sha ?? "", /^[a-f0-9]{40}$/, "Invalid baseline commit");
  assert.notEqual(run.head_sha, candidateSha, "Choose a baseline from a different commit");
  return run.head_sha;
}

async function baselineCommit(env) {
  const id = env.BASELINE_RUN_ID;
  assert.match(id ?? "", /^[1-9][0-9]*$/, "Provide the numeric ID of a previous Release run");
  assert.ok(env.GH_TOKEN && env.GITHUB_OUTPUT, "Missing workflow credentials or outputs");
  const response = await fetch(`https://api.github.com/repos/${repository}/actions/runs/${id}`, {
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${env.GH_TOKEN}`,
    },
    redirect: "error",
    signal: AbortSignal.timeout(20000),
  });
  assert.ok(response.ok, `Unable to read baseline Release run (${response.status})`);
  const sha = verifyBaseline(await response.json(), id, env.GITHUB_SHA);
  fs.appendFileSync(env.GITHUB_OUTPUT, `sha=${sha}\n`);
  console.log(`Baseline Release run ${id} built Core ${sha}`);
}

function run(file, args, options = {}) {
  const result = spawnSync(file, args, {
    encoding: "utf8",
    windowsHide: true,
    timeout: 240000,
    ...options,
  });
  if (result.error)
    throw new Error(`${path.basename(file)} could not run`, { cause: result.error });
  assert.equal(
    result.status,
    0,
    `${path.basename(file)} exited with ${result.status}\n${result.stderr ?? ""}`,
  );
  return result.stdout;
}

// Read the per-user and machine registrations, including their 32-bit views.
// The only registry changes in this audit come from the installer itself.
const inspectInstallation = String.raw`
$ErrorActionPreference = 'Stop'
$suffixes = @('SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall', 'SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall')
$registrations = foreach ($scope in @('HKCU', 'HKLM')) {
  foreach ($suffix in $suffixes) {
    $root = '{0}:\{1}' -f $scope, $suffix
    if (!(Test-Path -LiteralPath $root)) { continue }
    Get-ChildItem -LiteralPath $root | ForEach-Object {
      $entry = Get-ItemProperty -LiteralPath $_.PSPath
      if ($entry.DisplayName -eq $env:LUMINE_INSTALLER_DISPLAY_NAME) {
        [pscustomobject]@{
          scope = $scope
          key = $_.PSPath
          directory = $entry.InstallLocation
          version = $entry.DisplayVersion
          uninstall = $entry.QuietUninstallString
        }
      }
    }
  }
}
[pscustomobject]@{
  registrations = @($registrations)
  running = [bool](Get-Process -Name $env:LUMINE_INSTALLER_DISPLAY_NAME -ErrorAction SilentlyContinue)
} | ConvertTo-Json -Compress -Depth 4
`;

function containedFile(root, relative) {
  const file = path.join(root, relative);
  const info = fs.lstatSync(file);
  assert.ok(info.isFile() && !info.isSymbolicLink(), `Expected a regular file ${relative}`);
  assert.equal(
    path.relative(root, fs.realpathSync.native(file)),
    relative,
    `Unexpected location of ${relative}`,
  );
  return file;
}

async function hashFile(file) {
  const hash = createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

async function readBuild(runnerTemp, scratch, name, sha) {
  const directory = path.join(runnerTemp, `lumine-installer-${name}`);
  const file = containedFile(directory, `${productName} Setup ${version}.exe`);
  const zip = containedFile(directory, `${productName}-${version}-win.zip`);
  const extraction = path.join(scratch, name);
  fs.mkdirSync(extraction);
  run("tar.exe", ["-xf", zip, "-C", extraction, "resources/app.asar"]);
  return {
    sha,
    file,
    installer: await hashFile(file),
    portableZip: await hashFile(zip),
    appAsar: await hashFile(containedFile(extraction, archive)),
  };
}

function windowsHost(scratch, env, execute = run) {
  assert.ok(env.SystemRoot && path.isAbsolute(env.SystemRoot), "Missing Windows system root");
  const powershell = path.join(
    env.SystemRoot,
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  const childEnv = Object.fromEntries(
    Object.entries(env).filter(
      ([key]) =>
        !/^(?:ELECTRON_|LUMINE_|NODE_OPTIONS$|NODE_PATH$|GH_TOKEN$|GITHUB_TOKEN$)/i.test(key),
    ),
  );
  childEnv.LUMINE_HOME = path.join(scratch, "profile");
  childEnv.LUMINE_DISABLE_URI_HANDLER_REGISTRATION = "1";
  const command = (file, args, options) =>
    execute(file, args, { cwd: scratch, env: childEnv, ...options });

  return {
    inspect() {
      const output = command(
        powershell,
        ["-NoProfile", "-NonInteractive", "-Command", inspectInstallation],
        {
          env: { ...childEnv, LUMINE_INSTALLER_DISPLAY_NAME: productName },
          timeout: 30000,
        },
      );
      return JSON.parse(output);
    },
    install(file, directory) {
      if (directory) {
        // NSIS expects the final /D argument verbatim, even when it contains spaces.
        command(file, [...installerArgs, `/D=${directory}`], {
          argv0: `"${file}"`,
          windowsVerbatimArguments: true,
          stdio: "ignore",
        });
      } else command(file, installerArgs, { stdio: "ignore" });
    },
    async installed(directory) {
      const file = containedFile(directory, executable);
      containedFile(directory, uninstaller);
      containedFile(directory, path.join("resources", "lumine.cmd"));
      const launcher = containedFile(directory, path.join("resources", "lumine.js"));
      const output = command(file, [launcher, executable, "--version"], {
        env: { ...childEnv, ELECTRON_RUN_AS_NODE: "1" },
        timeout: 30000,
      });
      return {
        version: /^Lumine\s*:\s*(\S+)/m.exec(output)?.[1],
        appAsar: await hashFile(containedFile(directory, archive)),
      };
    },
    uninstall(directory) {
      command(containedFile(directory, uninstaller), ["/S", "/currentuser"], { stdio: "ignore" });
    },
    installationExists(directory) {
      return fs.existsSync(directory);
    },
  };
}

async function auditLifecycle({ baseline, candidate, directory, host, pause = delay }) {
  assert.notEqual(
    candidate.installer,
    baseline.installer,
    "Baseline and candidate installer bytes match",
  );
  assert.notEqual(
    candidate.appAsar,
    baseline.appAsar,
    "Upgrade must change the application payload",
  );

  function inspectClosed() {
    const state = host.inspect();
    assert.equal(state.running, false, "Close Lumine before auditing the installer");
    return state.registrations;
  }
  async function checkInstalled(build) {
    const registrations = inspectClosed();
    assert.equal(registrations.length, 1, "Expected one installation registration");
    const [entry] = registrations;
    assert.equal(entry.scope, "HKCU", "Expected a per-user installation");
    assert.equal(
      path.relative(directory, entry.directory),
      "",
      "Unexpected registered installation path",
    );
    assert.equal(entry.version, version, "Unexpected registered version");
    assert.equal(
      entry.uninstall,
      `"${path.join(directory, uninstaller)}" /currentuser /S`,
      "Unexpected uninstall command",
    );
    const installed = await host.installed(directory);
    assert.equal(installed.version, version, "The installed launcher reported another version");
    assert.equal(
      installed.appAsar,
      build.appAsar,
      "Installed payload differs from the selected build",
    );
    return entry.key;
  }

  assert.equal(inspectClosed().length, 0, "The runner already has a Lumine registration");
  assert.equal(host.installationExists(directory), false, "Installation directory already exists");
  host.install(baseline.file, directory);
  const key = await checkInstalled(baseline);
  console.log(`Installed baseline ${version} in the test directory`);

  host.install(candidate.file);
  assert.equal(await checkInstalled(candidate), key, "Upgrade created a different registration");
  console.log(`Upgraded the same installation to candidate ${version}`);

  assert.equal(inspectClosed().length, 1, "Expected one installed application before uninstall");
  host.uninstall(directory);
  // NSIS can delegate the removal to a temporary copy and return first.
  for (let attempt = 0; attempt < 30; attempt++) {
    if (!host.installationExists(directory) && inspectClosed().length === 0) {
      console.log("Uninstalled the candidate and removed its registration");
      return;
    }
    await pause(1000);
  }
  throw new Error("Uninstall left the Lumine payload or registration behind");
}

async function main(mode, env) {
  verifyRunner(env);
  if (mode === "baseline") return baselineCommit(env);
  assert.equal(mode, "lifecycle", "Expected baseline or lifecycle mode");
  assert.match(env.BASELINE_SHA ?? "", /^[a-f0-9]{40}$/, "Missing baseline commit");
  const runnerTemp = fs.realpathSync.native(env.RUNNER_TEMP);
  const scratch = fs.mkdtempSync(path.join(runnerTemp, "lumine-installer-audit-"));
  const baseline = await readBuild(runnerTemp, scratch, "baseline", env.BASELINE_SHA);
  const candidate = await readBuild(runnerTemp, scratch, "candidate", env.GITHUB_SHA);
  const describe = (build, runId) => ({
    runId,
    coreSha: build.sha,
    installer: { name: path.basename(build.file), sha256: build.installer },
    windowsZip: { name: `${productName}-${version}-win.zip`, sha256: build.portableZip },
    appAsarSha256: build.appAsar,
  });
  const builds = JSON.stringify(
    {
      version,
      baseline: describe(baseline, env.BASELINE_RUN_ID),
      candidate: describe(candidate, env.GITHUB_RUN_ID),
    },
    null,
    2,
  );
  console.log(builds);
  const summary = env.GITHUB_STEP_SUMMARY;
  if (summary)
    fs.appendFileSync(summary, `## Windows installer audit\n\n\`\`\`json\n${builds}\n\`\`\`\n`);
  const directory = path.join(scratch, "Installed Lumine");
  await auditLifecycle({ baseline, candidate, directory, host: windowsHost(scratch, env) });
  if (summary)
    fs.appendFileSync(summary, "\nInstall, same-version upgrade and uninstall passed.\n");
}

if (require.main === module) {
  main(process.argv[2], process.env).catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}

module.exports = { auditLifecycle, verifyBaseline, verifyRunner, windowsHost };
