"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const createBenchmarkHome = require("./benchmark-display-home");
const resolveSpecPackagePaths = require("../spec/helpers/spec-package-paths");

function setup(t) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(parent, "display-profile-"));
  t.after(() => {
    assert.equal(path.dirname(fs.realpathSync.native(root)), parent);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
  });
  const make = (base, name, specPackages = [], actualName = name) => {
    const folder = path.join(base, name);
    fs.mkdirSync(folder, { recursive: true });
    const manifest = { name: actualName, specPackages, engines: { lumine: "^1.0.0" } };
    fs.writeFileSync(path.join(folder, "package.json"), JSON.stringify(manifest));
    return folder;
  };
  const directory = path.join(root, "results");
  const workspace = path.join(root, "live");
  const frozen = path.join(directory, "baseline");
  return { make, directory, workspace, frozen };
}

test("a frozen display benchmark and its candidate share the requested peers in distinct profiles", (t) => {
  const { make, directory, workspace, frozen } = setup(t);
  const first = make(frozen, "lumine", ["autocomplete", "legacy"]);
  const second = make(workspace, "lumine", ["autocomplete", "new-peer"]);
  const expected = make(workspace, "autocomplete");
  make(frozen, "autocomplete");
  make(workspace, "new-peer");
  make(workspace, "legacy");
  make(workspace, "language-python");
  const launch = (source) =>
    createBenchmarkHome({ directory, source, workspace, extraNames: ["language-python"] });
  const homes = [launch(first), launch(second), launch(first)];
  assert.equal(new Set(homes).size, 3);
  for (const [i, home] of homes.entries()) {
    const source = i === 1 ? second : first;
    const { packages } = resolveSpecPackagePaths({
      testPaths: [path.join(source, "benchmark", "display-legacy.test.js")],
      userHome: home,
      resourcePath: source,
      extraNames: ["language-python"],
    });
    assert.deepEqual(
      [...packages.keys()],
      ["autocomplete", i === 1 ? "new-peer" : "legacy", "language-python"],
    );
    for (const [name, folder] of packages) {
      assert.equal(path.dirname(folder), path.join(home, "packages"));
      assert.equal(fs.realpathSync(folder), fs.realpathSync(path.join(workspace, name)));
    }
  }
  assert.equal(fs.existsSync(path.join(first, "node_modules")), false);
  assert.equal(fs.existsSync(path.join(expected, "node_modules")), false);
});
test("display profiles preserve bundled resolution and fail on missing or malformed names", (t) => {
  const { make, directory, workspace, frozen } = setup(t);
  const source = make(frozen, "lumine", ["installed"]);
  const installed = make(path.join(source, "node_modules"), "installed");
  make(workspace, "installed", [], "wrong-package");
  const home = createBenchmarkHome({ directory, source, workspace });
  assert.equal(
    fs.realpathSync(path.join(home, "packages", "installed")),
    fs.realpathSync(installed),
  );
  assert.throws(
    () => createBenchmarkHome({ directory, source, workspace, extraNames: ["missing"] }),
    /Unable to resolve/,
  );
  assert.throws(
    () => createBenchmarkHome({ directory, source, workspace, extraNames: ["../outside"] }),
    /Invalid spec package name/,
  );
});
