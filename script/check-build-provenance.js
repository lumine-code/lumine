"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const asar = require("@electron/asar");
const { scanBundledPackageNames } = require("../src/packages/bundled-packages");
const { findArchives, platformForArchive } = require("./check-built-app");

const PIN = /^github:lumine-code\/([a-z0-9][a-z0-9-]*)#([a-f0-9]{40})$/;
const readJson = (filename) => JSON.parse(fs.readFileSync(filename, "utf8"));
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const archivePath = (entry) => entry.replaceAll("\\", "/").replace(/^\//, "");

function fileHash(filename, algorithm = "sha256", encoding = "hex") {
  const descriptor = fs.openSync(filename, "r");
  try {
    const hash = createHash(algorithm);
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    let count;
    while ((count = fs.readSync(descriptor, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, count));
    }
    return hash.digest(encoding);
  } finally {
    fs.closeSync(descriptor);
  }
}

function run(command, args, cwd) {
  try {
    return execFileSync(command, args, { cwd, encoding: "utf8", windowsHide: true });
  } catch (error) {
    throw new Error(`${path.basename(command)} failed. ${error.stderr?.trim() || error.message}`, {
      cause: error,
    });
  }
}

function verifyPin(name, repositoryName, selector, lock) {
  const [, repository, revision] = PIN.exec(selector) ?? [];
  const { resolved, integrity } = lock[`node_modules/${name}`] ?? {};
  assert.equal(repository, repositoryName, `${name} must pin its Git repository by commit`);
  assert.equal(lock[""].dependencies[name], selector, `${name} root lock selector differs`);
  assert.ok(
    [
      `git+ssh://git@github.com/lumine-code/${repository}.git#${revision}`,
      `git+https://github.com/lumine-code/${repository}.git#${revision}`,
    ].includes(resolved),
    `${name} resolved Git revision differs from its manifest pin`,
  );
  assert.match(
    integrity ?? "",
    /^sha512-[A-Za-z0-9+/]{86}==$/,
    `${name} has no SHA-512 lock integrity`,
  );
  return { name, selector, integrity };
}

function bundlePins(root) {
  const manifest = readJson(path.join(root, "package.json"));
  const lock = readJson(path.join(root, "package-lock.json")).packages;
  const installed = scanBundledPackageNames(root);
  const names = Object.keys(manifest.dependencies)
    .filter((name) => lock[`node_modules/${name}`]?.engines?.lumine != null)
    .sort();
  assert.deepEqual(installed, names, "Installed bundled package names differ from the lockfile");
  return names.map((name) => verifyPin(name, name, manifest.dependencies[name], lock));
}

function installedRuntimeLibraries(root) {
  const manifest = readJson(path.join(root, "package.json"));
  const lock = readJson(path.join(root, "package-lock.json")).packages;
  const libraries = new Map();
  for (const [name, selector] of Object.entries(manifest.dependencies)) {
    const dependency = lock[`node_modules/${name}`];
    if (dependency?.engines?.lumine != null) continue;
    if (!name.startsWith("@lumine-code/") && !selector.startsWith("github:lumine-code/")) continue;

    verifyPin(name, name.replace(/^@lumine-code\//, ""), selector, lock);
    const directory = path.join(root, "node_modules", name);
    const installed = readJson(path.join(directory, "package.json"));
    assert.equal(installed.name, name, `${name} installed manifest name differs`);
    assert.equal(installed.version, dependency.version, `${name} installed version differs`);
    libraries.set(name, directory);
  }
  return libraries;
}

// A dependency npm hoists inside the installed copy is outside its own tarball.
function ownFiles(directory, relative = "") {
  return fs
    .readdirSync(directory, { withFileTypes: true })
    .filter(({ name }) => relative || name !== "node_modules")
    .flatMap((entry) => {
      const file = relative + entry.name;
      if (entry.isDirectory()) return ownFiles(path.join(directory, entry.name), file + "/");
      assert.ok(entry.isFile(), `Unexpected entry in package payload: ${file}`);
      return [file];
    });
}

function npmPack(pins, directory) {
  const npm = process.env.npm_execpath;
  assert.ok(npm, "Run this check through npm run check:build-provenance");
  const output = run(
    process.execPath,
    [
      npm,
      "pack",
      "--json",
      "--ignore-scripts",
      "--prefer-offline",
      "--allow-git=all",
      ...pins.map(({ selector }) => selector),
    ],
    directory,
  );
  const report = JSON.parse(output);
  return new Map(
    (Array.isArray(report) ? report : Object.values(report)).map((item) => [item.name, item]),
  );
}

function verifyBundleInputs(root, scratch, pack = npmPack) {
  const pins = bundlePins(root);
  assert.ok(pins.length > 0, "No bundled Git dependencies to verify");
  const reports = pack(pins, scratch);
  return new Map(
    pins.map(({ name, integrity }) => {
      const report = reports.get(name);
      assert.ok(report, `${name} is missing from the npm pack result`);
      const { filename } = report;
      assert.ok(
        filename === path.basename(filename) && filename.endsWith(".tgz"),
        `${name} has an invalid tarball path`,
      );
      const tarball = path.join(scratch, filename);
      assert.equal(
        `sha512-${fileHash(tarball, "sha512", "base64")}`,
        integrity,
        `${name} tarball differs from the lockfile integrity`,
      );

      const extraction = path.join(scratch, name);
      fs.mkdirSync(extraction);
      run("tar", ["-xf", tarball, "-C", extraction]);
      const reference = path.join(extraction, "package");
      const installed = path.join(root, "node_modules", name);
      const files = ownFiles(reference).sort();
      assert.deepEqual(
        ownFiles(installed).sort(),
        files,
        `${name} installed files differ from the tarball`,
      );
      const hashes = new Map(
        files.map((file) => {
          const expected = fileHash(path.join(reference, file));
          assert.equal(
            fileHash(path.join(installed, file)),
            expected,
            `${name}/${file} differs from its tarball`,
          );
          return [file, expected];
        }),
      );
      return [name, hashes];
    }),
  );
}

function verifyPackagedFiles(archive, packages, libraries = new Map()) {
  asar.uncache(archive);
  const seen = new Set();
  const librarySources = new Set();
  let count = 0;
  for (const entry of asar.listPackage(archive)) {
    const file = archivePath(entry);
    const [, name, relative] = /^node_modules\/((?:@[^/]+\/)?[^/]+)\/(.+)$/.exec(file) ?? [];
    const hashes = packages.get(name);
    const library = libraries.get(name);
    // The packaged-app check verifies manifests after electron-builder processes them.
    if (
      (!hashes && !library) ||
      relative === "package.json" ||
      relative.startsWith("node_modules/")
    )
      continue;
    if (asar.statFile(archive, path.normalize(file)).files) continue;

    const actual = sha256(asar.extractFile(archive, path.normalize(file)));
    if (library) {
      // Take the installed build as the reference for generated payloads too,
      // such as Electron-native bindings rebuilt after npm ci.
      assert.equal(
        actual,
        fileHash(path.join(library, relative)),
        `Packaged library file differs from its verified installation: ${file}`,
      );
      if (/\.(?:[cm]?js|jsx|tsx?)$/.test(relative) && !relative.endsWith(".d.ts"))
        librarySources.add(name);
    } else {
      assert.equal(
        actual,
        hashes.get(relative),
        `Packaged file differs from its verified npm tarball: ${file}`,
      );
      seen.add(name);
    }
    count++;
  }
  const missing = [...packages.keys()].filter((name) => !seen.has(name));
  assert.deepEqual(missing, [], "Bundled packages lack verified payload files in app.asar");
  const missingLibraries = [...libraries.keys()].filter((name) => !librarySources.has(name));
  assert.deepEqual(
    missingLibraries,
    [],
    "Pinned runtime libraries lack verified source in app.asar",
  );
  return count;
}

function verifyCoreSources(archive, root, revision) {
  asar.uncache(archive);
  const files = asar
    .listPackage(archive)
    .map(archivePath)
    .filter((file) => /^(?:src|static|exports)\//.test(file))
    .filter((file) => !asar.statFile(archive, path.normalize(file)).files);
  assert.ok(files.length > 0, "No Core runtime files found in app.asar");

  // Read committed blobs in one Git invocation, keeping their binary contents intact.
  const blobs = execFileSync("git", ["cat-file", "--batch"], {
    cwd: root,
    input: files.map((file) => `${revision}:${file}\n`).join(""),
    maxBuffer: 128 * 1024 * 1024,
    windowsHide: true,
  });
  let offset = 0;
  for (const file of files) {
    const end = blobs.indexOf(10, offset);
    assert.ok(end >= 0, `Missing Git response for ${file}`);
    const [, type, size] = blobs.subarray(offset, end).toString().split(" ");
    assert.equal(type, "blob", `No committed source for ${file}`);
    const dataStart = end + 1;
    const dataEnd = dataStart + Number(size);
    assert.ok(
      asar.extractFile(archive, path.normalize(file)).equals(blobs.subarray(dataStart, dataEnd)),
      `Packaged Core source differs from Git: ${file}`,
    );
    offset = dataEnd + 1;
  }
  assert.equal(offset, blobs.length, "Unexpected trailing Git data");
  return files.length;
}

function windowsSevenZip() {
  const directories = [
    path.join(process.env.ProgramFiles ?? "C:\\Program Files", "7-Zip"),
    ...(process.env.PATH ?? "").split(path.delimiter),
  ];
  return directories
    .filter(Boolean)
    .map((directory) => path.join(directory, "7z.exe"))
    .find((filename) => fs.statSync(filename, { throwIfNoEntry: false })?.isFile());
}

function verifyWindowsDeliveries(archive, binaries, manifest, scratch, sevenZip) {
  const { productName, version } = manifest;
  const expected = {
    "app.asar": fileHash(archive),
    "lumine-file-walker.exe": fileHash(path.join(path.dirname(archive), "lumine-file-walker.exe")),
  };
  const members = Object.keys(expected).map((name) => `resources/${name}`);
  function verifyResources(directory, format) {
    for (const [name, hash] of Object.entries(expected)) {
      assert.equal(
        fileHash(path.join(directory, "resources", name)),
        hash,
        `${format} has different ${name} bytes`,
      );
    }
  }
  const zip = path.join(binaries, `${productName}-${version}-win.zip`);
  const installer = path.join(binaries, `${productName} Setup ${version}.exe`);
  const portable = path.join(scratch, "portable");
  fs.mkdirSync(portable);
  run("tar", ["-xf", zip, "-C", portable, ...members, ".lumine-portable"]);
  verifyResources(portable, "ZIP");
  const installerHash = fileHash(installer);
  if (sevenZip) {
    const destination = path.join(scratch, "installer");
    fs.mkdirSync(destination);
    const listing = run(sevenZip, ["l", "-ba", installer]);
    const payloads = [...listing.matchAll(/\$PLUGINSDIR[\\/]app-(?:32|64|arm64)\.7z$/gm)];
    assert.equal(payloads.length, 1, "NSIS must contain one application payload");
    const member = payloads[0][0];
    run(sevenZip, ["x", "-y", `-o${destination}`, installer, member]);
    const payload = path.join(destination, ...member.split(/[\\/]/));
    run(sevenZip, ["x", "-y", `-o${destination}`, payload, ...members]);
    assert.doesNotMatch(
      run(sevenZip, ["l", "-ba", payload, ".lumine-portable"]),
      /\.lumine-portable/,
      "NSIS contains the portable ZIP marker",
    );
    verifyResources(destination, "NSIS");
  }
  return {
    appAsar: expected["app.asar"],
    fileWalker: expected["lumine-file-walker.exe"],
    portableZip: fileHash(zip),
    installer: installerHash,
    nsisPayloadVerified: Boolean(sevenZip),
  };
}

function main() {
  const root = path.resolve(__dirname, "..");
  const dist = path.resolve(process.argv[2] ?? "dist");
  const revision = run("git", ["rev-parse", "--verify", "HEAD"], root).trim();
  for (const file of ["package.json", "package-lock.json"]) {
    assert.equal(
      fileHash(path.join(root, file)),
      sha256(run("git", ["show", `HEAD:${file}`], root)),
      `${file} differs from the selected Core commit`,
    );
  }

  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "lumine-build-provenance-"));
  try {
    const sevenZip = windowsSevenZip();
    assert.ok(sevenZip, "Full 7-Zip is required to verify the Windows installer payload");
    const packages = verifyBundleInputs(root, scratch);
    const libraries = installedRuntimeLibraries(root);
    const archives = findArchives(dist).filter((file) => platformForArchive(file) === "win32");
    assert.equal(archives.length, 1, "Expected one Windows app.asar");
    const [archive] = archives;
    const shippedFiles = verifyPackagedFiles(archive, packages, libraries);
    const coreFiles = verifyCoreSources(archive, root, revision);
    const deliveries = verifyWindowsDeliveries(
      archive,
      path.join(root, "binaries"),
      readJson(path.join(root, "package.json")),
      scratch,
      sevenZip,
    );
    console.log(
      JSON.stringify({
        revision,
        lockfile: fileHash(path.join(root, "package-lock.json")),
        packages: packages.size,
        libraries: libraries.size,
        shippedFiles,
        coreFiles,
        ...deliveries,
      }),
    );
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(`Build provenance check failed. ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = {
  verifyBundleInputs,
  installedRuntimeLibraries,
  verifyPackagedFiles,
  verifyCoreSources,
  verifyWindowsDeliveries,
};
