"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const asar = require("@electron/asar");
const { clearCache, scanBundledPackageNames } = require("../src/packages/bundled-packages");
const {
  installedRuntimeLibraries,
  verifyBundleInputs,
  verifyPackagedFiles,
  verifyCoreSources,
  verifyWindowsDeliveries,
} = require("./check-build-provenance");

const NAME = "fixture-package";
const SOURCE = "module.exports = 'verified';\n";
const REVISION = "a".repeat(40);
const SELECTOR = `github:lumine-code/${NAME}#${REVISION}`;
const LOCK_ENTRY = `node_modules/${NAME}`;
const RESOLVED = `git+ssh://git@github.com/lumine-code/${NAME}.git#${REVISION}`;

function tempDirectory(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "build-provenance-spec-"));
  t.after(() => {
    clearCache();
    assert.equal(path.dirname(directory), os.tmpdir());
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return directory;
}

function write(directory, relativePath, data) {
  const filename = path.join(directory, relativePath);
  fs.mkdirSync(path.dirname(filename), { recursive: true });
  fs.writeFileSync(filename, typeof data === "object" ? JSON.stringify(data) : data);
  return filename;
}

function bundleFixture(t) {
  const directory = tempDirectory(t);
  const root = path.join(directory, "core");
  const reference = path.join(directory, "reference");
  const scratch = path.join(directory, "verification");
  fs.mkdirSync(scratch);
  const manifest = { name: NAME, version: "1.0.0", engines: { lumine: "^1.0.0" } };
  write(reference, "package/package.json", manifest);
  write(reference, "package/lib/main.js", SOURCE);
  write(root, `${LOCK_ENTRY}/package.json`, manifest);
  const source = write(root, `${LOCK_ENTRY}/lib/main.js`, SOURCE);
  write(root, `${LOCK_ENTRY}/node_modules/hoisted/package.json`, { name: "hoisted" });
  write(root, "package.json", { dependencies: { [NAME]: SELECTOR } });

  // The fixture uses a real tarball. Only the npm fetch boundary is substituted.
  const filename = `${NAME}-1.0.0.tgz`;
  const archive = path.join(scratch, filename);
  execFileSync("tar", ["-czf", archive, "-C", reference, "package"], { windowsHide: true });
  const integrity =
    "sha512-" + createHash("sha512").update(fs.readFileSync(archive)).digest("base64");
  const lock = {
    packages: {
      "": { dependencies: { [NAME]: SELECTOR } },
      [LOCK_ENTRY]: { resolved: RESOLVED, integrity, engines: manifest.engines },
    },
  };
  write(root, "package-lock.json", lock);
  const pack = (pins, destination) => {
    assert.deepEqual(pins, [{ name: NAME, selector: SELECTOR, integrity }]);
    assert.equal(destination, scratch);
    return new Map([[NAME, { filename }]]);
  };
  return { root, scratch, source, archive, lock, pack };
}

test("accepts installed files from the exact npm tarball", (t) => {
  const { root, scratch, pack } = bundleFixture(t);
  const packages = verifyBundleInputs(root, scratch, pack);
  assert.deepEqual([...packages.get(NAME).keys()], ["lib/main.js", "package.json"]);
  assert.equal(
    packages.get(NAME).get("lib/main.js"),
    createHash("sha256").update(SOURCE).digest("hex"),
  );
});

test("detects stale installed code at the recorded Git revision and integrity", (t) => {
  const { root, scratch, source, pack } = bundleFixture(t);
  fs.writeFileSync(source, "module.exports = 'stale';\n");
  assert.throws(
    () => verifyBundleInputs(root, scratch, pack),
    /fixture-package\/lib\/main\.js differs/,
  );
});

test("checks the tarball integrity before extracting files", (t) => {
  const { root, scratch, archive, pack } = bundleFixture(t);
  fs.appendFileSync(archive, "unexpected bytes");
  assert.throws(
    () => verifyBundleInputs(root, scratch, pack),
    /tarball differs from the lockfile integrity/,
  );
});

test("requires the lockfile to resolve the manifest's immutable Git revision", (t) => {
  const { root, scratch, lock } = bundleFixture(t);
  lock.packages[LOCK_ENTRY].resolved = RESOLVED.replace(REVISION, "b".repeat(40));
  write(root, "package-lock.json", lock);
  assert.throws(
    () =>
      verifyBundleInputs(root, scratch, () => assert.fail("packing began before pin validation")),
    /resolved Git revision differs/,
  );
});

test("checks the current app.asar files against verified npm payloads", async (t) => {
  const { root, scratch, pack } = bundleFixture(t);
  const packages = verifyBundleInputs(root, scratch, pack);
  const source = path.join(scratch, "app");
  const archive = path.join(scratch, "app.asar");
  write(source, `${LOCK_ENTRY}/lib/main.js`, SOURCE);
  await asar.createPackage(source, archive);
  assert.equal(verifyPackagedFiles(archive, packages), 1);

  write(source, `${LOCK_ENTRY}/lib/main.js`, "module.exports = 'different';\n");
  await asar.createPackage(source, archive);
  assert.throws(() => verifyPackagedFiles(archive, packages), /Packaged file differs/);
});

test("rejects an older same-version library hoisted to the root of app.asar", async (t) => {
  const directory = tempDirectory(t);
  const name = "@lumine-code/fixture-library";
  const entry = `node_modules/${name}`;
  const manifest = { name, version: "1.0.0", main: "lib/main.js" };
  const root = path.join(directory, "installed");
  const installation = path.join(root, entry);
  const app = path.join(directory, "app");
  const archive = path.join(directory, "app.asar");
  const selector = `github:lumine-code/fixture-library#${REVISION}`;
  const dependencies = { [name]: selector };
  const lock = {
    packages: {
      "": { dependencies },
      [entry]: {
        version: manifest.version,
        integrity: `sha512-${createHash("sha512").update(SOURCE).digest("base64")}`,
        resolved: `git+https://github.com/lumine-code/fixture-library.git#${REVISION}`,
      },
    },
  };
  const oldSource = "module.exports = 'same version, old commit';\n";
  write(root, "package.json", { dependencies });
  write(root, "package-lock.json", lock);
  write(installation, "package.json", manifest);
  write(installation, "lib/main.js", SOURCE);
  assert.deepEqual(scanBundledPackageNames(root), []);
  const libraries = installedRuntimeLibraries(root);
  assert.deepEqual(libraries, new Map([[name, installation]]));

  write(app, `${entry}/package.json`, manifest);
  write(app, `${entry}/lib/main.js`, oldSource);
  const nested = `node_modules/${NAME}/${entry}`;
  write(app, `${nested}/package.json`, manifest);
  write(app, `${nested}/lib/main.js`, oldSource);
  await asar.createPackage(app, archive);

  assert.throws(
    () => verifyPackagedFiles(archive, new Map(), libraries),
    /Packaged library file differs from its verified installation: node_modules\/@lumine-code\/fixture-library\/lib\/main\.js/,
  );

  write(app, `${entry}/lib/main.js`, SOURCE);
  write(installation, "build/Release/addon.node", "compiled for this Electron build");
  write(app, `${entry}/build/Release/addon.node`, "compiled for this Electron build");
  await asar.createPackageWithOptions(app, archive, { unpack: "**/*.node" });
  assert.equal(verifyPackagedFiles(archive, new Map(), libraries), 2);

  fs.unlinkSync(path.join(app, entry, "lib/main.js"));
  await asar.createPackageWithOptions(app, archive, { unpack: "**/*.node" });
  assert.throws(() => verifyPackagedFiles(archive, new Map(), libraries), /lack verified source/);

  lock.packages[entry].resolved = lock.packages[entry].resolved.replace(REVISION, "b".repeat(40));
  write(root, "package-lock.json", lock);
  assert.throws(() => installedRuntimeLibraries(root), /resolved Git revision differs/);
});

test("checks archived Core source against the selected Git tree", async (t) => {
  const directory = tempDirectory(t);
  const repository = path.join(directory, "git-inputs");
  fs.mkdirSync(repository);
  const git = (args, input) =>
    execFileSync("git", args, {
      cwd: repository,
      input,
      encoding: "utf8",
      windowsHide: true,
    }).trim();
  git(["init", "--quiet"]);
  const blob = git(["hash-object", "-w", "--stdin"], SOURCE);
  const src = git(["mktree"], `100644 blob ${blob}\tmain.js\n`);
  const tree = git(["mktree"], `040000 tree ${src}\tsrc\n`);

  const packaged = path.join(directory, "app");
  const archive = path.join(directory, "app.asar");
  write(packaged, "src/main.js", SOURCE);
  await asar.createPackage(packaged, archive);
  assert.equal(verifyCoreSources(archive, repository, tree), 1);

  write(packaged, "src/main.js", "module.exports = 'wrong Core source';\n");
  await asar.createPackage(packaged, archive);
  assert.throws(() => verifyCoreSources(archive, repository, tree), /Packaged Core source differs/);
});

test("checks the portable file walker against the unpacked application", (t) => {
  const root = tempDirectory(t);
  const source = path.join(root, "unpacked");
  const archive = write(source, "resources/app.asar", SOURCE);
  const walker = write(source, "resources/lumine-file-walker.exe", "built walker");
  write(source, ".lumine-portable", "");
  const manifest = { productName: "Lumine", version: "1.0.0" };
  const zip = path.join(root, "Lumine-1.0.0-win.zip");
  write(root, "Lumine Setup 1.0.0.exe", "installer");
  // Both production and test extraction go through tar. Keep the fixture
  // portable even on systems whose tar implementation cannot write ZIP.
  execFileSync("tar", ["-cf", zip, "-C", source, "resources", ".lumine-portable"]);
  const verify = () => verifyWindowsDeliveries(archive, root, manifest, tempDirectory(t));
  assert.equal(verify().fileWalker, createHash("sha256").update("built walker").digest("hex"));
  fs.writeFileSync(walker, "different walker");
  assert.throws(verify, /ZIP has different lumine-file-walker\.exe bytes/);
});
