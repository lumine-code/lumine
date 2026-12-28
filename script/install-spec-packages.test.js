"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { pathToFileURL } = require("node:url");

function fixture(t, specPackages) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lumine-spec-packages-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const subject = path.join(root, "subject");
  const remotes = path.join(root, "remotes");
  const home = path.join(root, "profile");
  const envFile = path.join(root, "github-env");
  fs.mkdirSync(subject);
  fs.writeFileSync(path.join(subject, "package.json"), JSON.stringify({ specPackages }));

  const env = {
    ...process.env,
    GIT_ALLOW_PROTOCOL: "file",
    GIT_CONFIG_GLOBAL: path.join(root, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `url.${pathToFileURL(remotes + path.sep).href}.insteadOf`,
    GIT_CONFIG_VALUE_0: "https://github.com/lumine-code/",
  };
  delete env.CI;

  function git(directory, ...args) {
    const result = spawnSync("git", args, { cwd: directory, env, encoding: "utf8" });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    return result.stdout.trim();
  }

  function makeRemote(name) {
    const directory = path.join(remotes, `${name}.git`);
    fs.mkdirSync(directory, { recursive: true });
    git(directory, "init", "--quiet", "--initial-branch=master", "--object-format=sha1");
    git(directory, "config", "user.name", "Lumine Test");
    git(directory, "config", "user.email", "test@example.invalid");
    fs.writeFileSync(
      path.join(directory, "package.json"),
      JSON.stringify({ name, engines: { lumine: "^1.0.0" } }),
    );
    fs.writeFileSync(path.join(directory, ".gitignore"), "node_modules/\n");
    git(directory, "add", ".");
    git(directory, "commit", "--quiet", "-m", "Add package");
    return directory;
  }

  function provision(args = [], profile = home) {
    return spawnSync(
      process.execPath,
      [
        path.join(__dirname, "install-spec-packages.js"),
        "--package",
        subject,
        "--home",
        profile,
        "--github-env",
        envFile,
        ...args,
      ],
      { env, encoding: "utf8" },
    );
  }

  function writeLock(entries) {
    const lockFile = path.join(root, "spec package pins.json");
    fs.writeFileSync(lockFile, JSON.stringify(entries));
    return lockFile;
  }

  function refresh(lock, name, ...extra) {
    return spawnSync(
      process.execPath,
      [
        path.join(__dirname, "install-spec-packages.js"),
        "--package",
        subject,
        "--lock",
        lock,
        "--refresh",
        name,
        ...extra,
      ],
      { env, encoding: "utf8" },
    );
  }

  return { home, envFile, makeRemote, git, provision, writeLock, refresh };
}

test("refreshes only the requested published package in a shared spec lock", (t) => {
  const { home, envFile, makeRemote, git, refresh, provision, writeLock } = fixture(t, ["peer"]);
  const remote = makeRemote("peer");
  const previous = git(remote, "rev-parse", "HEAD");
  const lock = writeLock({ other: previous, peer: previous });
  git(remote, "commit", "--quiet", "--allow-empty", "-m", "New worker API");
  const published = git(remote, "rev-parse", "HEAD");
  const update = refresh(lock, "peer");
  assert.equal(update.status, 0, update.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(lock, "utf8")), { other: previous, peer: published });
  assert.equal(fs.existsSync(home), false);
  assert.equal(fs.existsSync(envFile), false);
  const installed = provision(["--lock", lock]);
  assert.equal(installed.status, 0, installed.stderr);
  assert.equal(git(path.join(home, "packages", "peer"), "rev-parse", "HEAD"), published);
});

test("rejects undeclared, ambiguous or unavailable refresh targets without rewriting the lock", (t) => {
  const { home, envFile, refresh, writeLock } = fixture(t, ["peer"]);
  const lock = writeLock({ peer: "a".repeat(40), other: "b".repeat(40) });
  const original = fs.readFileSync(lock, "utf8");
  for (const [name, ...extra] of [
    ["other"],
    ["../unknown"],
    ["peer", "--refresh", "other"],
    ["peer", "--home", home],
    ["peer", "--github-env", envFile],
    ["peer"],
  ]) {
    const result = refresh(lock, name, ...extra);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(fs.readFileSync(lock, "utf8"), original);
    assert.equal(fs.existsSync(envFile), false);
    assert.equal(fs.existsSync(home), false);
  }
});

test("exact provisioning checks out each requested commit independently of the default branch", (t) => {
  const exact = fixture(t, ["peer", "other"]);
  const remote = exact.makeRemote("peer");
  const previous = exact.git(remote, "rev-parse", "HEAD");
  exact.git(remote, "commit", "--quiet", "--allow-empty", "-m", "Advance master");
  const latest = exact.git(remote, "rev-parse", "HEAD");
  const other = exact.git(exact.makeRemote("other"), "rev-parse", "HEAD");

  const pinned = exact.provision(["--sha", `other=${other}`, "--sha", `peer=${previous}`]);
  assert.equal(pinned.status, 0, pinned.stderr);
  assert.equal(exact.git(path.join(exact.home, "packages", "peer"), "rev-parse", "HEAD"), previous);
  assert.equal(exact.git(path.join(exact.home, "packages", "other"), "rev-parse", "HEAD"), other);
  assert.equal(
    fs.readFileSync(exact.envFile, "utf8"),
    `LUMINE_HOME=${exact.home}\nLUMINE_TEST_PACKAGES=peer other\n`,
  );

  const legacyHome = `${exact.home}-legacy`;
  const legacy = exact.provision([], legacyHome);
  assert.equal(legacy.status, 0, legacy.stderr);
  assert.equal(exact.git(path.join(legacyHome, "packages", "peer"), "rev-parse", "HEAD"), latest);
});

test("exact provisioning rejects an incomplete request before creating the profile", (t) => {
  const { home, envFile, provision } = fixture(t, ["peer", "other"]);
  const result = provision(["--sha", `peer=${"a".repeat(40)}`]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /missing --sha for.*other/i);
  assert.equal(fs.existsSync(home), false);
  assert.equal(fs.existsSync(envFile), false);
});

test("a shared lock installs only requested peers at their exact commits", (t) => {
  const { home, envFile, makeRemote, git, provision, writeLock } = fixture(t, ["peer"]);
  const remote = makeRemote("peer");
  const revision = git(remote, "rev-parse", "HEAD");
  git(remote, "commit", "--quiet", "--allow-empty", "-m", "Advance master");
  const lock = writeLock({ peer: revision.toUpperCase(), "other-suite-peer": "f".repeat(40) });

  const installed = provision(["--lock", lock]);
  assert.equal(installed.status, 0, installed.stderr);
  assert.deepEqual(fs.readdirSync(path.join(home, "packages")), ["peer"]);
  assert.equal(git(path.join(home, "packages", "peer"), "rev-parse", "HEAD"), revision);
  assert.equal(
    fs.readFileSync(envFile, "utf8"),
    `LUMINE_HOME=${home}\nLUMINE_TEST_PACKAGES=peer\n`,
  );

  const second = provision(["--lock", lock], home);
  assert.equal(second.status, 0, second.stderr);
});

test("lock validation fails before creating a profile or exporting its environment", (t) => {
  const { home, envFile, provision, writeLock } = fixture(t, ["peer", "other"]);
  const sha = "a".repeat(40);
  for (const [pins, expected] of [
    [{ peer: sha }, /spec package lock missing other/i],
    [[], /spec package lock must be an object/i],
    [{ peer: sha, other: [sha] }, /invalid spec package lock entry for "other"/i],
    [{ peer: sha, other: sha, "../injected": sha }, /invalid spec package lock entry/i],
  ]) {
    const result = provision(["--lock", writeLock(pins)]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, expected);
    assert.equal(fs.existsSync(home), false);
    assert.equal(fs.existsSync(envFile), false);
  }

  const lock = writeLock({ peer: sha, other: sha });
  fs.unlinkSync(lock);
  const missing = provision(["--lock", lock]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /read spec package lock.*ENOENT/i);
});

test("the lock flag is singular and cannot be combined with a branch or individual pins", (t) => {
  const { provision, writeLock } = fixture(t, ["peer"]);
  const sha = "a".repeat(40);
  const lock = writeLock({ peer: sha });
  for (const [args, expected] of [
    [["--lock"], /missing value for --lock/i],
    [["--lock", lock, "--lock", lock], /duplicate --lock/i],
    [["--ref", "master", "--lock", lock], /--lock cannot be used with --ref or --sha/i],
    [["--lock", lock, "--sha", `peer=${sha}`], /--lock cannot be used with --ref or --sha/i],
  ]) {
    const result = provision(args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, expected);
  }
});

test("core CI and file-watch diagnostics use the checked-out lock for integration packages", () => {
  for (const [file, count] of [
    ["ci.yml", 2],
    ["file-watch-diagnostics.yml", 1],
  ]) {
    const workflow = fs.readFileSync(path.join(__dirname, "../.github/workflows", file), "utf8");
    const installs = workflow.match(/node script\/install-spec-packages\.js[^\r\n]*/g);
    assert.equal(installs?.length, count, file);
    for (const command of installs) {
      assert.match(command, /--lock script\/spec-packages\.lock\.json/, file);
    }
  }
});

test("exact provisioning rejects wrong or modified linked worktrees and accepts a clean match", (t) => {
  const { home, envFile, makeRemote, git, provision } = fixture(t, ["peer"]);
  const remote = makeRemote("peer");
  const revision = git(remote, "rev-parse", "HEAD");
  const target = path.join(home, "packages", "peer");
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.symlinkSync(remote, target, "junction");

  const wrongRevision = "0".repeat(40);
  const wrong = provision(["--sha", `peer=${wrongRevision}`]);
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, new RegExp(`expected ${wrongRevision}, found ${revision}`));
  assert.equal(fs.existsSync(envFile), false);

  const localFile = path.join(remote, "local.js");
  fs.writeFileSync(localFile, "// Local code\n");
  const dirty = provision(["--sha", `peer=${revision}`]);
  assert.equal(dirty.status, 1);
  assert.match(dirty.stderr, /peer.*local changes/i);
  assert.equal(fs.existsSync(envFile), false);
  assert.equal(fs.readFileSync(localFile, "utf8"), "// Local code\n");

  git(remote, "add", "local.js");
  const staged = provision(["--sha", `peer=${revision}`]);
  assert.equal(staged.status, 1);
  assert.match(staged.stderr, /peer.*local changes/i);
  assert.equal(fs.existsSync(envFile), false);

  git(remote, "restore", "--staged", "local.js");
  fs.unlinkSync(localFile);
  fs.mkdirSync(path.join(remote, "node_modules"));
  fs.writeFileSync(path.join(remote, "node_modules", "ignored.js"), "");
  const clean = provision(["--sha", `peer=${revision}`]);
  assert.equal(clean.status, 0, clean.stderr);
  assert.equal(git(remote, "rev-parse", "HEAD"), revision);
  assert.equal(fs.lstatSync(target).isSymbolicLink(), true);
});
