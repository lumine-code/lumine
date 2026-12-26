const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const vm = require("node:vm");
const { execFileSync } = require("node:child_process");
const { resolveCaptureDirectory, assertPublicText } = require("./demo-privacy");
const {
  inside,
  validate,
  fixtureFiles,
  pngSize,
  check,
  readmeWithImages,
  accept,
  capture,
  seedSecrets,
  sourceRevisions,
} = require("./demo");

function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lumine-demo-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const recipe = () => ({
  version: 1,
  viewport: { width: 1100, height: 730 },
  scenes: [{ id: "first", file: "demo.png", caption: "A real view.", run() {}, ready() {} }],
});
const image = { file: "demo.png", label: "A real view." };

test("source snapshots preserve order and re-read tracked and untracked changes", async (t) => {
  const root = temporary(t);
  const repositories = ["first", "second"].map((name) => {
    const directory = path.join(root, name);
    fs.mkdirSync(directory);
    const git = (...args) =>
      execFileSync("git", args, { cwd: directory, windowsHide: true, stdio: "pipe" });
    git("-c", "init.templateDir=", "init", "--initial-branch=master");
    fs.writeFileSync(path.join(directory, "source.txt"), "original");
    git("add", "source.txt");
    git(
      "-c",
      "user.name=Lumine Demo",
      "-c",
      "user.email=demo@example.invalid",
      "-c",
      "commit.gpgSign=false",
      "commit",
      "-m",
      "Prepare source fixture",
    );
    return directory;
  });
  const entries = [
    ["second", repositories[1]],
    ["first", repositories[0]],
  ];
  const before = await sourceRevisions(entries);
  assert.deepEqual(Object.keys(before), ["second", "first"]);
  assert.equal(before.first.dirty, false);
  assert.equal(before.second.dirty, false);
  fs.writeFileSync(path.join(repositories[0], "source.txt"), "tracked change");
  fs.writeFileSync(path.join(repositories[1], "new.txt"), "untracked change");
  const after = await sourceRevisions(entries);
  for (const name of ["first", "second"]) {
    assert.equal(after[name].revision, before[name].revision);
    assert.equal(after[name].dirty, true);
    assert.notEqual(after[name].workingTreeHash, before[name].workingTreeHash);
  }
  assert.deepEqual(await sourceRevisions(entries), after);
  fs.writeFileSync(path.join(repositories[1], "new.txt"), "changed untracked contents");
  const changed = await sourceRevisions(entries);
  assert.notEqual(changed.second.workingTreeHash, after.second.workingTreeHash);
  assert.deepEqual(changed.first, after.first);
});

test("source snapshots record unborn repositories and every uncommitted source state", async (t) => {
  const directory = temporary(t);
  const git = (...args) =>
    execFileSync("git", args, { cwd: directory, windowsHide: true, stdio: "pipe" });
  git("-c", "init.templateDir=", "init", "--initial-branch=master");
  const snapshot = async () => (await sourceRevisions([["package", directory]])).package;
  const empty = await snapshot();
  assert.equal(empty.revision, null);
  assert.equal(empty.dirty, false);

  fs.writeFileSync(path.join(directory, "source.txt"), "untracked source");
  const untracked = await snapshot();
  assert.equal(untracked.revision, null);
  assert.equal(untracked.dirty, true);
  assert.notEqual(untracked.workingTreeHash, empty.workingTreeHash);

  git("add", "source.txt");
  const staged = await snapshot();
  assert.equal(staged.revision, null);
  assert.equal(staged.dirty, true);
  assert.notEqual(staged.workingTreeHash, untracked.workingTreeHash);
  assert.deepEqual(await snapshot(), staged);

  fs.writeFileSync(path.join(directory, "source.txt"), "unstaged source change");
  const unstaged = await snapshot();
  assert.notEqual(unstaged.workingTreeHash, staged.workingTreeHash);
  assert.equal(unstaged.revision, null);

  fs.writeFileSync(path.join(directory, "new.txt"), "new untracked source");
  const added = await snapshot();
  assert.notEqual(added.workingTreeHash, unstaged.workingTreeHash);
  fs.writeFileSync(path.join(directory, "new.txt"), "changed untracked source");
  const changed = await snapshot();
  assert.notEqual(changed.workingTreeHash, added.workingTreeHash);

  fs.mkdirSync(path.join(directory, ".git", "info"), { recursive: true });
  fs.writeFileSync(path.join(directory, ".git", "info", "exclude"), "ignored.txt\n");
  fs.writeFileSync(path.join(directory, "ignored.txt"), "ignored output");
  assert.deepEqual(await snapshot(), changed);
});

test("source snapshots still reject directories that are not Git repositories", async (t) => {
  const directory = temporary(t);
  await assert.rejects(sourceRevisions([["package", directory]]), /not a git repository/i);
});

test("capture paths resolve junctions and stay outside source checkouts", (t) => {
  const root = fs.realpathSync.native(temporary(t));
  const workspace = path.join(root, "workspace");
  const source = path.join(workspace, "package");
  const output = path.join(root, "captures");
  const run = path.join(output, "run");
  fs.mkdirSync(source, { recursive: true });
  fs.mkdirSync(output);
  assert.equal(resolveCaptureDirectory(run, [source]), run);
  for (const target of [source, path.join(source, "run")]) {
    assert.throws(() => resolveCaptureDirectory(target, [source]), /source checkouts/);
  }
  assert.throws(
    () => resolveCaptureDirectory(path.join(workspace, "capture"), [workspace]),
    /source checkouts/,
  );

  const linkType = process.platform === "win32" ? "junction" : "dir";
  const alias = path.join(root, "source-alias");
  fs.symlinkSync(source, alias, linkType);
  assert.throws(
    () => resolveCaptureDirectory(path.join(alias, "run"), [source]),
    /source checkouts/,
  );
  assert.throws(
    () => resolveCaptureDirectory(path.join(source, "run"), [alias]),
    /source checkouts/,
  );
  const outputAlias = path.join(root, "output-alias");
  fs.symlinkSync(output, outputAlias, linkType);
  assert.equal(resolveCaptureDirectory(path.join(outputAlias, "run"), [source]), run);
});

test("capture refuses to reuse an output directory", async (t) => {
  const workspace = temporary(t);
  const repo = path.join(workspace, "one-theme");
  fs.mkdirSync(path.join(repo, "demo"), { recursive: true });
  fs.writeFileSync(
    path.join(repo, "package.json"),
    JSON.stringify({ name: "one-theme", engines: { lumine: "^1.0.0" } }),
  );
  fs.writeFileSync(path.join(repo, "demo.js"), `module.exports = (${recipe.toString()})();`);

  const output = path.join(workspace, "capture");
  fs.mkdirSync(output);
  fs.writeFileSync(path.join(output, "existing.txt"), "previous capture");

  await assert.rejects(capture(repo, { workspace, out: output }), { code: "EEXIST" });
  assert.deepEqual(fs.readdirSync(output), ["existing.txt"]);
  assert.equal(fs.readFileSync(path.join(output, "existing.txt"), "utf8"), "previous capture");
});

test("privacy checks recognize native, slash and escaped paths in rendered text", () => {
  const roots = ["C:\\Users\\Example", "C:\\Work\\Source", "/home/example", "/tmp/lumine-capture"];
  for (const text of [
    "PS C:\\Users\\Example> ",
    '"C:\\\\Work\\\\Source\\\\project"',
    "PS C:\\Work\\Source\\demos\\run\\project> ",
    "file:///c:/work/source/main.rs",
    "/home/example/private",
    "/tmp/lumine-capture/project/main.rs",
  ]) {
    assert.throws(() => assertPublicText(text, roots), /local workspace/);
  }
  assert.doesNotThrow(() => assertPublicText("PS terminal-sample> node signal.js", roots));
});

test("normal-mode demo processes skip every protocol-registration action without changing preferences", async () => {
  for (const flag of ["1", "0", undefined]) {
    const calls = [];
    const sandbox = {
      module: { exports: {} },
      process: {
        env: { LUMINE_DISABLE_URI_HANDLER_REGISTRATION: flag },
        platform: "win32",
        execPath: "lumine.exe",
      },
      require(name) {
        assert.equal(name, "electron", "must not load the Windows registry helper");
        return {
          ipcRenderer: {
            async invoke(...args) {
              calls.push(args);
              return false;
            },
          },
        };
      },
    };
    vm.runInNewContext(
      fs.readFileSync(
        path.join(__dirname, "../src/platform/os/protocol-handler-installer.js"),
        "utf8",
      ),
      sandbox,
    );
    const installer = new sandbox.module.exports();
    let reads = 0,
      notices = 0;
    const config = {
      get() {
        reads++;
        return "prompt";
      },
      set() {
        assert.fail("must not change preferences");
      },
    };
    const notifications = {
      addInfo() {
        notices++;
        return {};
      },
    };
    await installer.initialize(config, notifications, false);
    assert.equal(reads, flag === "1" ? 0 : 1);
    assert.equal(calls.length, flag === "1" ? 0 : 1);
    assert.equal(notices, flag === "1" ? 0 : 1);
  }
});

test("authenticated demos copy only requested ciphertext and OS crypto metadata", (t) => {
  const source = temporary(t),
    target = temporary(t);
  const store = path.join(source, "secret-store.json");
  fs.writeFileSync(
    store,
    JSON.stringify({ "github:example": "encrypted-example", unrelated: "encrypted-other" }),
  );
  fs.mkdirSync(path.join(source, "electronUserData"));
  fs.writeFileSync(
    path.join(source, "electronUserData", "Local State"),
    JSON.stringify({
      os_crypt: { encrypted_key: "os-protected-key" },
      unrelatedPreference: "private",
    }),
  );
  seedSecrets(["github:example"], store, target);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(target, "secret-store.json"))), {
    "github:example": "encrypted-example",
  });
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(target, "electronUserData", "Local State"))),
    { os_crypt: { encrypted_key: "os-protected-key" } },
  );
  assert.deepEqual(JSON.parse(fs.readFileSync(store)), {
    "github:example": "encrypted-example",
    unrelated: "encrypted-other",
  });
  assert.throws(() => seedSecrets(["missing"], store, target), /Missing requested credential/);
});

test("recipes reject traversal, duplicate scenes and missing readiness checks", () => {
  assert.equal(validate(recipe()).scenes.length, 1);
  for (const change of [
    (r) => {
      r.scenes[0].file = "../demo.png";
    },
    (r) => {
      r.scenes.push({ ...r.scenes[0] });
    },
    (r) => {
      delete r.scenes[0].ready;
    },
    (r) => {
      r.viewport.width = NaN;
    },
    (r) => {
      r.scenes[0].caption = "bad\ncaption";
    },
    (r) => {
      r.version = 2;
    },
    (r) => {
      r.before = "run a command";
    },
    (r) => {
      r.secrets = { token: "value" };
    },
    (r) => {
      r.scenes[0].drag = [0, 0, 100, 100];
    },
    (r) => {
      r.scenes[0].timeout = Infinity;
    },
    (r) => {
      r.scenes[0].allowNotifications = "false";
    },
  ]) {
    const r = recipe();
    change(r);
    assert.throws(() => validate(r));
  }
});

test("fixtures are deterministic and cannot escape through parent paths or symlinks", (t) => {
  const dir = temporary(t);
  fs.writeFileSync(path.join(dir, "b.txt"), "b");
  fs.mkdirSync(path.join(dir, "nested"));
  fs.writeFileSync(path.join(dir, "nested", "a.txt"), "a");
  assert.deepEqual(
    fixtureFiles(dir).map((i) => i.file),
    ["b.txt", "nested/a.txt"],
  );
  assert.throws(() => inside(dir, "../outside"));
  assert.throws(() => inside(dir, dir));
  fs.symlinkSync(
    path.join(dir, "nested"),
    path.join(dir, "link"),
    process.platform === "win32" ? "junction" : "dir",
  );
  assert.throws(() => fixtureFiles(dir), /Symlink/);
  assert.throws(() => inside(dir, "link/a.txt"), /Symlink/);
});

test("README updates stay inside Features and preserve concurrent prose", () => {
  const original =
    "# package\n\nDescription.\n\n## Features\n\n- A newly edited feature.\n\n![Old](.github/demo.png)\n\n![Old second](.github/demo-2.png)\n\n## Usage\n\nUser edits here.\n";
  const result = readmeWithImages(original, [image]);
  assert.ok(result.includes("- A newly edited feature."));
  assert.ok(result.endsWith("## Usage\n\nUser edits here.\n"));
  assert.ok(!result.includes("Old"));
  assert.equal(readmeWithImages(result, [image]), result);
  assert.throws(() => readmeWithImages("# package\n", [image]), /Features/);
});

function runFixture(t) {
  const dir = temporary(t);
  fs.mkdirSync(path.join(dir, "images"));
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j2ioAAAAASUVORK5CYII=",
    "base64",
  );
  const file = path.join(dir, "images", "demo.png");
  fs.writeFileSync(file, png);
  const run = {
    version: 1,
    status: "complete",
    package: "example",
    expectedFiles: ["demo.png"],
    images: [{ ...image, ...pngSize(file) }],
  };
  const save = () => fs.writeFileSync(path.join(dir, "run.json"), JSON.stringify(run));
  save();
  return { dir, run, save, file };
}

test("check refuses incomplete, tampered, missing and duplicate images", (t) => {
  const { dir, run, save, file } = runFixture(t);
  assert.equal(check(dir).images.length, 1);
  run.status = "failed";
  save();
  assert.throws(() => check(dir), /incomplete/);
  run.status = "complete";
  run.expectedFiles.push("demo-2.png");
  save();
  assert.throws(() => check(dir), /Missing/);
  fs.copyFileSync(file, path.join(dir, "images", "demo-2.png"));
  run.images.push({ ...run.images[0], file: "demo-2.png" });
  save();
  assert.throws(() => check(dir), /Duplicate/);
  run.images.pop();
  run.expectedFiles.pop();
  save();
  fs.appendFileSync(file, "tampered");
  assert.throws(() => check(dir), /Changed image/);
  fs.writeFileSync(file, "not png");
  assert.throws(() => check(dir), /Invalid PNG/);
});

test("accept checks the package and recipe before writing, then preserves unrelated assets", async (t) => {
  const { dir, run, save } = runFixture(t);
  const target = temporary(t);
  fs.writeFileSync(path.join(target, "package.json"), JSON.stringify({ name: "wrong" }));
  await assert.rejects(accept(dir, target), /another package/);
  assert.ok(!fs.existsSync(path.join(target, ".github")));
  fs.writeFileSync(path.join(target, "package.json"), JSON.stringify({ name: "example" }));
  fs.writeFileSync(path.join(target, "demo.js"), "module.exports = {};");
  await assert.rejects(accept(dir, target), /Recipe changed/);
  run.recipeHash = crypto.createHash("sha256").update("module.exports = {};").digest("hex");
  run.sources = { package: { revision: "test" }, "one-theme": { revision: "theme" } };
  fs.mkdirSync(path.join(target, "demo"));
  fs.writeFileSync(path.join(target, "demo", "example.txt"), "original fixture");
  run.fixtures = fixtureFiles(path.join(target, "demo"));
  save();
  fs.writeFileSync(path.join(target, "README.md"), "# example\n\n## Features\n\n- Preserved.\n");
  fs.mkdirSync(path.join(target, ".github"));
  fs.writeFileSync(path.join(target, ".github", "other.png"), "keep");
  await accept(dir, target);
  assert.equal(fs.readFileSync(path.join(target, ".github", "other.png"), "utf8"), "keep");
  assert.ok(fs.readFileSync(path.join(target, "README.md"), "utf8").includes("- Preserved."));
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(target, ".github", "demo.json"))).images.length,
    1,
  );
  fs.writeFileSync(path.join(target, "demo", "example.txt"), "changed fixture");
  await assert.rejects(accept(dir, target), /Fixtures changed/);
});
