const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const resolveSpecPackagePaths = require("../../../../spec/helpers/spec-package-paths");

describe("spec package dependencies", () => {
  let root, subject, userHome, resourcePath;

  function makePackage(directory, name, metadata = {}) {
    fs.mkdirSync(path.join(directory, "spec"), { recursive: true });
    fs.writeFileSync(
      path.join(directory, "package.json"),
      JSON.stringify({
        name,
        engines: { lumine: "^1.0.0" },
        ...metadata,
      }),
    );
    return directory;
  }

  function resolve(extraNames = []) {
    return resolveSpecPackagePaths({
      testPaths: [path.join(subject, "spec")],
      userHome,
      resourcePath,
      extraNames,
    });
  }

  beforeEach(() => {
    root = globalThis.createTempDirectory("spec-package-paths-");
    subject = makePackage(path.join(root, "subject"), "subject", { specPackages: ["peer"] });
    userHome = path.join(root, "private-home");
    resourcePath = path.join(root, "editor");
  });

  it("resolves manifest-declared peers from the source fleet without environment variables", () => {
    const peer = makePackage(path.join(root, "peer"), "peer");
    const result = resolve();
    assert.equal(result.packagePath, subject);
    assert.equal(result.packageName, "subject");
    assert.deepEqual([...result.packages], [["peer", peer]]);
  });

  it("uses explicitly provisioned private-home copies before sibling checkouts", () => {
    makePackage(path.join(root, "peer"), "peer");
    const installed = makePackage(path.join(userHome, "packages", "peer"), "peer");
    assert.equal(resolve().packages.get("peer"), installed);
  });

  it("finds peers beside a link to this checkout while preferring its own siblings", () => {
    const workspace = path.join(root, "workspace");
    resourcePath = path.join(workspace, "editor");
    const peer = makePackage(path.join(workspace, "peer"), "peer");
    const link = path.join(workspace, "subject");
    fs.symlinkSync(subject, link, process.platform === "win32" ? "junction" : "dir");
    try {
      assert.equal(resolve().packages.get("peer"), peer);
      const local = makePackage(path.join(root, "peer"), "peer");
      assert.equal(resolve().packages.get("peer"), local);
    } finally {
      fs.unlinkSync(link);
    }
  });

  it("ignores an editor workspace link to another checkout with the same name", () => {
    const workspace = path.join(root, "workspace");
    resourcePath = path.join(workspace, "editor");
    makePackage(path.join(workspace, "peer"), "peer");
    const other = makePackage(path.join(root, "other"), "subject");
    const link = path.join(workspace, "subject");
    fs.symlinkSync(other, link, process.platform === "win32" ? "junction" : "dir");
    try {
      assert.throws(() => resolve(), /Unable to resolve spec package 'peer'/);
    } finally {
      fs.unlinkSync(link);
    }
  });

  it("keeps the spec window's provisioned packages through per-spec temporary cleanup", async () => {
    const { lumineHome, specPackages } = require("../../../../spec/helpers/build-environment");
    const packageNames = [...specPackages.packages.keys()];
    assert.ok(packageNames.length > 0);

    const fixtures = require("../../../../spec/helpers/temporary-directories")(lumineHome);
    const scratch = fixtures.createTempDirectory("disposable-");
    fs.writeFileSync(path.join(scratch, "file"), "scratch");
    await fixtures.cleanup();
    assert.equal(fs.existsSync(scratch), false);

    assert.equal(fs.existsSync(lumineHome), true);
    for (const name of packageNames) {
      const manifestPath = path.join(lumineHome, "packages", name, "package.json");
      assert.equal(JSON.parse(fs.readFileSync(manifestPath, "utf8")).name, name);
      assert.ok(lumine.packages.resolvePackagePath(name));
    }
  });

  it("uses bundled dependencies when there is no provisioned or source peer", () => {
    const bundled = makePackage(path.join(resourcePath, "node_modules", "peer"), "peer");
    assert.equal(resolve().packages.get("peer"), bundled);
  });

  it("validates peer identity and package type rather than trusting directory names", () => {
    makePackage(path.join(userHome, "packages", "peer"), "unrelated");
    makePackage(path.join(root, "peer"), "peer", { engines: { node: ">=24" } });
    assert.throws(() => resolve(), { message: /Unable to resolve spec package 'peer'/ });
  });

  it("keeps the package under test on its source generation when provisioned explicitly", () => {
    makePackage(path.join(root, "peer"), "peer");
    makePackage(path.join(userHome, "packages", "subject"), "subject");
    assert.equal(resolve(["subject"]).packages.get("subject"), subject);
  });

  it("rejects malformed declarations instead of interpreting them as paths", () => {
    makePackage(subject, "subject", { specPackages: ["../peer"] });
    assert.throws(() => resolve(), { message: /Invalid spec package name/ });
  });
});
