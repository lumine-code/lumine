const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("path");
const temporaryDirectory = require("../../helpers/temp-directory");
const PackageInventory = require("../../../src/packages/inventory");
const {
  isLuminePackageDir,
  scanBundledPackageNames,
  resolveBundledPackageDir,
  clearCache,
} = require("../../../src/packages/bundled-packages");

// The scan in src/packages/bundled-packages.js is the single definition of "bundled":
// a dependency is a Lumine package iff its installed manifest declares an
// engines.lumine range. The count is a tripwire, like EXPECTED_GRAMMAR_COUNT
// in the grammar sweep: adding or dropping a bundled package means updating
// it deliberately, and a partial node_modules cannot silently shrink the set.
const EXPECTED_BUNDLED_COUNT = 53;

describe("bundled-packages", function () {
  const repoRoot = path.resolve(__dirname, "../../..");

  it("finds every bundled package and no library", function () {
    const names = scanBundledPackageNames(repoRoot);
    assert.equal(names.length, EXPECTED_BUNDLED_COUNT);
    assert.ok(names.includes("about"));
    assert.ok(names.includes("settings-view"));
    assert.ok(names.includes("launcher"));
    assert.ok(names.includes("breadcrumbs"));
    assert.ok(names.includes("metadata"));
    assert.ok(names.includes("git-chunk"));
    assert.ok(!names.includes("git-diff"));
    assert.ok(names.includes("language-c"));
    // snippets and language-source are bundled because core assumes them: core
    // seeds ~/.lumine/snippets.json and ships File > Open Your Snippets, and
    // language-source carries the base .source indent and comment settings every
    // source.* grammar without its own settings/ falls back to.
    for (const name of [
      "snippets",
      "language-source",
      "language-gfm",
      "language-git",
      "language-ipython",
      "language-log",
      "language-regex",
    ])
      assert.ok(names.includes(name));
    // Diff rendering belongs to the optional git-panel package.
    assert.ok(!names.includes("patch-view"));
    // Deliberately unbundled — in packages/index.json, installed on demand.
    assert.ok(!names.includes("autocomplete"));
    assert.ok(!names.includes("bracket-matcher"));
    assert.ok(!names.includes("fuzzy-files"));
    assert.ok(!names.includes("markdown-preview"));
    assert.ok(!names.includes("semver"));
    assert.ok(!names.includes("@lumine-code/fs-plus"));
  });

  it("rejects a directory whose manifest declares no lumine engine", function () {
    assert.equal(isLuminePackageDir(path.join(repoRoot, "node_modules", "semver")), false);
    assert.equal(isLuminePackageDir(path.join(repoRoot, "node_modules", "no-such-dir")), false);
  });

  it("resolves every scanned name to a package directory", function () {
    for (const name of scanBundledPackageNames(repoRoot)) {
      assert.notEqual(resolveBundledPackageDir(repoRoot, name), null);
    }
  });

  it("memoizes per root until the cache is cleared", function () {
    const first = scanBundledPackageNames(repoRoot);
    assert.equal(scanBundledPackageNames(repoRoot), first);
    clearCache();
    const second = scanBundledPackageNames(repoRoot);
    assert.notEqual(second, first);
    assert.deepEqual(second, first);
  });

  it("reuses the source manifest from the bundled scan until its inventory entry is refreshed", (t) => {
    const root = fs.realpathSync(temporaryDirectory(t, "lumine-bundled-manifest-"));
    const sourcePath = path.join(root, "node_modules", "source-package");
    const manifestPath = path.join(sourcePath, "package.json");
    fs.mkdirSync(sourcePath, { recursive: true });
    fs.writeFileSync(path.join(root, "package.json"), '{"dependencies":{"source-package":"*"}}');
    const writeManifest = (description) =>
      fs.writeFileSync(
        manifestPath,
        JSON.stringify({
          name: "source-package",
          version: "1.0.0",
          description,
          engines: { lumine: "^1.0.0" },
          repository: "git+https://example.test/fixture/source-package.git",
        }),
      );
    writeManifest("Initial description.");

    const readFile = t.mock.method(fs, "readFileSync");
    const countManifestReads = () =>
      readFile.mock.calls.map((call) => call.arguments).filter(([file]) => file === manifestPath)
        .length;
    const inventory = new PackageInventory({});
    inventory.initialize({ resourcePath: root, safeMode: true });

    const original = inventory.getAvailablePackage("source-package");
    assert.equal(original.metadata.description, "Initial description.");
    assert.deepEqual(original.metadata.repository, {
      type: "git",
      url: "https://example.test/fixture/source-package",
    });
    assert.equal(countManifestReads(), 1);

    writeManifest("Updated description.");
    inventory.refreshPackageIndex(sourcePath);
    assert.equal(
      inventory.getAvailablePackage("source-package").metadata.description,
      "Updated description.",
    );
    assert.equal(original.metadata.description, "Initial description.");
    assert.equal(countManifestReads(), 2);
  });
});
