"use strict";

// Validate the runtime contents produced by electron-builder, before release
// artifacts are uploaded. Accept an output directory, an unpacked application
// directory, a macOS .app bundle, or an app.asar archive.
//
//   node script/check-built-app.js dist

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { isDeepStrictEqual } = require("node:util");
const asar = require("@electron/asar");
const CSON = require("@lumine-code/season");
const { scanBundledPackageNames, clearCache } = require("../src/packages/bundled-packages");
const { readNativeBinary } = require("./native-binary");

const ROOT = path.resolve(__dirname, "..");
const NATIVE_FORMATS = { darwin: "Mach-O", linux: "ELF", win32: "PE" };
const RIPGREP_PACKAGE = "node_modules/@vscode/ripgrep";
const FSWIN_MANIFEST = /(?:^|\/)node_modules\/fswin\/package\.json$/;
const FSWIN_BINDING = /(?:^|\/)node_modules\/fswin\/([^/]+)\/fswin\.node$/;
const LEGAL_FILE =
  /^(?:(?:licen[cs]e|copying|notice|copyright)(?:[._-].*)?|third[-_ ]?party[-_ ]?(?:notices|licenses)(?:[._-].*)?)$/i;
const RUNTIME_ASSETS = [
  "exports/lumine.js",
  "src/main.js",
  "src/start.js",
  "src/app/main/application-protocol.js",
  "src/app/main/lumine-protocol-handler.js",
  "src/app/media-url.js",
  "src/app/main/lumine-application.js",
  "src/app/renderer/initialize-window.js",
  "src/platform/resource-root.js",
  "src/platform/loader/compile-cache.js",
  "src/platform/file-watch/worker-bootstrap.js",
  "src/project/search/directory-process-worker.js",
  "src/project/search/file-index-worker.js",
  "src/session/snapshots/text-snapshot-writer-bootstrap.js",
  "src/git/host/bootstrap.js",
  "src/syntax/worker/bootstrap.js",
  "src/tools/fuzzy-search-worker.js",
  "src/tools/math/worker.js",
  "src/tools/math/runtime.js",
  "src/tools/math/load-modules.js",
  "src/platform/electron-rm-sync-compatibility.js",
  "src/app/cli/options.js",
  "static/index.html",
  "static/index.js",
  "static/auxiliary-window.js",
  "resources/app-icons/lumine.png",
  "resources/app-icons/lumine-safe.png",
  "resources/app-icons/lumine-dev.png",
  "resources/app-icons/lumine.svg",
  "resources/app-icons/lumine-safe.svg",
  "resources/app-icons/lumine-dev.svg",
  "resources/app-icons/lumine-raw.png",
  "resources/app-icons/lumine-raw.svg",
];

function archivePath(value) {
  return value.replace(/\\/g, "/").replace(/^\//, "");
}

function findArchives(input) {
  const result = [];
  function visit(candidate, depth) {
    const stat = fs.statSync(candidate);
    if (stat.isFile()) {
      if (path.basename(candidate) === "app.asar") result.push(candidate);
      return;
    }
    if (depth > 6) return;
    for (const entry of fs.readdirSync(candidate, { withFileTypes: true })) {
      if (entry.name.endsWith(".asar.unpacked") || entry.name === "node_modules") continue;
      if (entry.isDirectory() || entry.name === "app.asar") {
        visit(path.join(candidate, entry.name), depth + 1);
      }
    }
  }
  visit(path.resolve(input), 0);
  assert.ok(result.length > 0, `No packaged app.asar found in ${input}`);
  return result.sort();
}

function platformForArchive(file) {
  const normalized = archivePath(file);
  if (/\.app\/Contents\/Resources\/app\.asar$/.test(normalized)) return "darwin";
  if (/(?:^|\/)win(?:-[^/]*)?-unpacked\//.test(normalized)) return "win32";
  if (/(?:^|\/)linux(?:-[^/]*)?-unpacked\//.test(normalized)) return "linux";
  const appDir = path.dirname(path.dirname(file));
  if (fs.existsSync(path.join(appDir, "Lumine.exe"))) return "win32";
  if (fs.existsSync(path.join(appDir, "lumine"))) return "linux";
  return process.platform;
}

function executableForArchive(file, platform = platformForArchive(file)) {
  const contents = path.dirname(path.dirname(file));
  if (platform === "darwin") return path.join(contents, "MacOS", "Lumine");
  return path.join(contents, platform === "win32" ? "Lumine.exe" : "lumine");
}

function architecturesForOutputLayout(file, platform) {
  const resources = path.dirname(file);
  const output = path.basename(path.resolve(resources, platform === "darwin" ? "../../.." : ".."));
  const prefix = { darwin: "mac", linux: "linux", win32: "win" }[platform];
  const suffix = platform === "darwin" ? "" : "-unpacked";
  const match = new RegExp(`^${prefix}(?:-(x64|arm64|ia32|armv7l|universal))?${suffix}$`).exec(
    output,
  );
  if (!match) return null;
  // electron-builder omits the architecture suffix for its default x64 output.
  if (match[1] === "universal") return ["arm64", "x64"];
  return [match[1] === "armv7l" ? "arm" : match[1] || "x64"];
}

function validateNativeFiles(file, entries, platform, expect) {
  const format = NATIVE_FORMATS[platform];
  let nativeBinaries = 0;
  function inspect(label, filename, architectures, exact = false) {
    try {
      const binary = readNativeBinary(filename);
      if (binary.format !== format) {
        expect(
          false,
          `Incorrect native binary format for ${label}: expected ${format}, found ${binary.format}`,
        );
        return null;
      }
      if (architectures) {
        const matches = exact
          ? isDeepStrictEqual(architectures, binary.architectures)
          : architectures.every((arch) => binary.architectures.includes(arch));
        if (!matches) {
          expect(
            false,
            `Incorrect native binary architecture for ${label}: expected ${architectures.join("+")}, found ${binary.architectures.join("+")}`,
          );
          return null;
        }
      }
      nativeBinaries++;
      return binary.architectures;
    } catch (error) {
      expect(false, `Cannot read native binary ${label}: ${error.message}`);
      return null;
    }
  }

  const executable = executableForArchive(file, platform);
  const layoutArchitectures = architecturesForOutputLayout(file, platform);
  const executableArchitectures = inspect(
    path.basename(executable),
    executable,
    layoutArchitectures,
    true,
  );
  const architectures = layoutArchitectures ?? executableArchitectures ?? [];
  const ripgrepBinaries = new Map();
  if (entries.has(`${RIPGREP_PACKAGE}/package.json`)) {
    for (const arch of architectures) {
      const name = platform === "win32" ? "rg.exe" : "rg";
      const entry = `node_modules/@vscode/ripgrep-${platform}-${arch}/bin/${name}`;
      // The loader looks beside its own package before resolving the hoisted copy.
      const nested = `${RIPGREP_PACKAGE}/${entry}`;
      ripgrepBinaries.set(entries.has(nested) ? nested : entry, [arch]);
    }
  }
  const required = new Set(ripgrepBinaries.keys());
  if (platform === "win32") {
    for (const entry of entries) {
      if (!FSWIN_MANIFEST.test(entry)) continue;
      for (const arch of architectures) {
        required.add(`${path.posix.dirname(entry)}/${arch}/fswin.node`);
      }
    }
  }

  let unpackedFiles = 0;
  for (const entry of entries) {
    const stat = asar.statFile(file, path.normalize(entry), false);
    if (stat.files || stat.link) continue;
    required.delete(entry);
    if (/\.(?:node|exe|dll|so|dylib)$/.test(entry) || /\/ripgrep[^/]*\/bin\/rg$/.test(entry)) {
      expect(
        stat.unpacked === true,
        `Native or executable runtime file is packed inside app.asar: ${entry}`,
      );
    }
    if (!stat.unpacked) continue;
    unpackedFiles++;
    const external = path.join(`${file}.unpacked`, entry);
    const size = fs.statSync(external, { throwIfNoEntry: false })?.size;
    expect(size != null, `Missing app.asar.unpacked file: ${entry}`);
    if (size == null) continue;
    expect(size === stat.size, `Incorrect app.asar.unpacked file size: ${entry}`);
    if (size !== stat.size) continue;

    const ripgrepArchitectures = ripgrepBinaries.get(entry);
    if (ripgrepArchitectures) {
      inspect(entry, external, ripgrepArchitectures);
    } else if (entry.endsWith(".node") && architectures.length > 0) {
      const fswinArchitecture = FSWIN_BINDING.exec(entry)?.[1];
      // fswin selects exactly one Windows prebuild using process.arch.
      if (
        fswinArchitecture &&
        (platform !== "win32" || !architectures.includes(fswinArchitecture))
      ) {
        continue;
      }
      inspect(entry, external, fswinArchitecture ? [fswinArchitecture] : architectures);
    }
  }
  for (const entry of required) expect(false, `Missing active native binary in app.asar: ${entry}`);
  return { architectures, unpackedFiles, nativeBinaries };
}

function readObject(file) {
  return CSON.readFileSync(file);
}

function coreKeymaps(repoRoot, platform) {
  const result = {};
  const directory = path.join(repoRoot, "keymaps");
  for (const file of fs.readdirSync(directory).sort()) {
    const extension = path.extname(file);
    if (![".json", ".jsonc"].includes(extension)) continue;
    const name = path.basename(file, extension);
    if (["darwin", "freebsd", "linux", "sunos", "win32"].includes(name) && name !== platform) {
      continue;
    }
    result[file] = readObject(path.join(directory, file));
  }
  return result;
}

function runtimeFiles(directory) {
  if (!fs.existsSync(directory)) return [];
  const result = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) result.push(...runtimeFiles(file));
    else if (/\.(?:json|jsonc|cson|scm|wasm|css|less)$/.test(entry.name)) result.push(file);
  }
  return result;
}

function packageSourceResolver(repoRoot) {
  let sources;
  const visited = new Set();
  function manifestAt(directory) {
    const file = path.join(directory, "package.json");
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
  }
  function samePackage(source, shipped) {
    return source?.name === shipped.name && source?.version === shipped.version;
  }
  function collect(directory) {
    if (!fs.existsSync(directory)) return;
    const realDirectory = fs.realpathSync(directory);
    if (visited.has(realDirectory)) return;
    visited.add(realDirectory);
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.name.startsWith(".") || (!entry.isDirectory() && !entry.isSymbolicLink())) continue;
      const packageDirectory = path.join(directory, entry.name);
      if (entry.name.startsWith("@")) {
        collect(packageDirectory);
        continue;
      }
      const manifest = manifestAt(packageDirectory);
      if (manifest) sources.push({ directory: packageDirectory, manifest });
      collect(path.join(packageDirectory, "node_modules"));
    }
  }
  return (packageRoot, shipped) => {
    const direct = path.join(repoRoot, packageRoot);
    if (samePackage(manifestAt(direct), shipped)) return direct;
    // electron-builder rehoists the production graph. A root dependency in the
    // archive can therefore come from a nested source copy while the source
    // root still contains a different version needed only by build tooling.
    if (!sources) {
      sources = [];
      collect(path.join(repoRoot, "node_modules"));
    }
    return sources.find((source) => samePackage(source.manifest, shipped))?.directory;
  };
}

function checkBuiltApp(file, { repoRoot = ROOT, platform = platformForArchive(file) } = {}) {
  assert.ok(Object.hasOwn(NATIVE_FORMATS, platform), `Unsupported packaged platform: ${platform}`);
  // ASAR caches headers by filename; revalidation after a rebuild must read the
  // archive currently on disk, rather than a previous generation.
  asar.uncache(file);
  const errors = [];
  const entries = asar.listPackage(file).map(archivePath);
  const sourceManifest = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  const resolvePackageSource = packageSourceResolver(repoRoot);
  const readManifest = (entry) =>
    JSON.parse(asar.extractFile(file, path.normalize(entry)).toString("utf8"));
  const manifest = readManifest("package.json");
  function expect(condition, message) {
    if (!condition) errors.push(message);
  }
  function requireFile(entry) {
    const normalized = archivePath(entry);
    try {
      const stat = asar.statFile(file, path.normalize(normalized));
      expect(!stat.files, `Expected a file in app.asar: ${normalized}`);
    } catch {
      errors.push(`Missing runtime file in app.asar: ${normalized}`);
    }
  }
  for (const field of [
    "name",
    "version",
    "main",
    "productName",
    "description",
    "engines",
    "dependencies",
    "license",
    "repository",
  ]) {
    expect(
      isDeepStrictEqual(manifest[field], sourceManifest[field]),
      `Packaged package.json changed ${field}`,
    );
  }
  expect(
    !Object.hasOwn(manifest, "devDependencies"),
    "Packaged package.json retains devDependencies",
  );
  requireFile(path.posix.normalize(manifest.main || "src/main.js"));
  for (const asset of RUNTIME_ASSETS) {
    requireFile(asset);
    const source = path.join(repoRoot, asset);
    expect(fs.existsSync(source), `Missing source runtime asset: ${asset}`);
    if (entries.includes(asset) && fs.existsSync(source)) {
      expect(
        asar.extractFile(file, path.normalize(asset)).equals(fs.readFileSync(source)),
        `Runtime asset differs from its source: ${asset}`,
      );
    }
  }
  for (const name of Object.keys(sourceManifest.dependencies || {})) {
    requireFile(`node_modules/${name}/package.json`);
  }
  if (sourceManifest.dependencies?.["@mathjax/src"]) {
    const math = "node_modules/@mathjax/src";
    requireFile("dist/mathjax/engine.mjs");
    requireFile("dist/mathjax/shared.mjs");
    const font = "node_modules/@mathjax/mathjax-newcm-font";
    const root = entries.includes(`${math}/${font}/package.json`) ? `${math}/${font}` : font;
    requireFile(`${root}/package.json`);
    // The engine alone can typeset ASCII even if a filter drops the glyphs.
    const installed = fs.existsSync(path.join(repoRoot, math, font)) ? path.join(math, font) : font;
    for (const name of fs.readdirSync(path.join(repoRoot, installed, "mjs/svg/dynamic"))) {
      if (name.endsWith(".js")) requireFile("dist/mathjax/fonts/" + name.slice(0, -3) + ".mjs");
    }
  }
  // Validate legal files for every shipped dependency, including libraries and
  // nested dependencies rather than only packages bundled with the editor.
  for (const entry of entries) {
    if (!/(?:^|\/)node_modules\/(?:@[^/]+\/)?[^/]+\/package\.json$/.test(entry)) continue;
    const packageRoot = path.posix.dirname(entry);
    const shipped = readManifest(entry);
    const sourceDirectory = resolvePackageSource(packageRoot, shipped);
    expect(
      sourceDirectory != null,
      `No installed source for packaged dependency: ${packageRoot} (${shipped.name}@${shipped.version})`,
    );
    if (!sourceDirectory) continue;
    for (const legal of fs.readdirSync(sourceDirectory, { withFileTypes: true })) {
      if (!legal.isFile() || !LEGAL_FILE.test(legal.name)) continue;
      const legalEntry = `${packageRoot}/${legal.name}`;
      requireFile(legalEntry);
      if (!entries.includes(legalEntry)) continue;
      expect(
        asar
          .extractFile(file, path.normalize(legalEntry))
          .equals(fs.readFileSync(path.join(sourceDirectory, legal.name))),
        `Dependency legal file differs from its source: ${legalEntry}`,
      );
    }
  }
  for (const name of ["LICENSE", "THIRD_PARTY_NOTICES"]) {
    const resource = path.join(path.dirname(file), name);
    expect(fs.existsSync(resource), `Missing legal resource: ${name}`);
    if (fs.existsSync(resource)) {
      expect(
        fs.readFileSync(resource).equals(fs.readFileSync(path.join(repoRoot, name))),
        `Legal resource differs from its source: ${name}`,
      );
    }
  }

  const metadata = manifest.lumineMetadata ?? {};
  expect(
    manifest.lumineMetadata &&
      typeof manifest.lumineMetadata === "object" &&
      !Array.isArray(manifest.lumineMetadata),
    "Packaged package.json lacks lumineMetadata",
  );
  for (const field of ["packages", "menu", "keymaps"]) {
    expect(
      metadata[field] && typeof metadata[field] === "object" && !Array.isArray(metadata[field]),
      `Packaged package.json lacks lumineMetadata.${field}`,
    );
  }
  const menuFile = ["json", "jsonc"]
    .map((extension) => path.join(repoRoot, "menus", `${platform}.${extension}`))
    .find((candidate) => fs.existsSync(candidate));
  expect(menuFile != null, `No source core menu found for ${platform}`);
  if (menuFile) {
    expect(
      isDeepStrictEqual(metadata.menu, readObject(menuFile)),
      `Baked core menu differs for ${platform}`,
    );
  }
  expect(
    isDeepStrictEqual(metadata.keymaps, coreKeymaps(repoRoot, platform)),
    `Baked core keymaps differ for ${platform}`,
  );
  clearCache();
  const names = scanBundledPackageNames(repoRoot);
  expect(names.length > 0, "No source bundled packages found; install pinned dependencies first");
  expect(
    isDeepStrictEqual(Object.keys(metadata.packages || {}).sort(), names),
    "Baked bundled package names differ from the installed pinned dependencies",
  );
  for (const name of names) {
    const packageRoot = `node_modules/${name}`;
    const baked = metadata.packages?.[name];
    expect(baked?.metadata?.name === name, `${name}: missing or mismatched baked package manifest`);
    if (!baked) continue;
    const sourcePackageDir = path.join(repoRoot, "node_modules", name);
    const sourcePackage = JSON.parse(
      fs.readFileSync(path.join(sourcePackageDir, "package.json"), "utf8"),
    );
    let shippedPackage;
    try {
      shippedPackage = readManifest(`${packageRoot}/package.json`);
    } catch (error) {
      errors.push(`${name}: cannot read shipped package.json (${error.message})`);
    }
    for (const field of [
      "name",
      "version",
      "main",
      "engines",
      "dependencies",
      "providedServices",
    ]) {
      expect(
        isDeepStrictEqual(baked.metadata?.[field], sourcePackage[field]),
        `${name}: baked manifest changed ${field}`,
      );
      if (shippedPackage) {
        expect(
          isDeepStrictEqual(shippedPackage[field], sourcePackage[field]),
          `${name}: shipped manifest changed ${field}`,
        );
      }
    }
    if (sourcePackage.main) {
      expect(typeof baked.main === "string", `${name}: missing baked main module path`);
      if (typeof baked.main === "string") {
        const entry = path.posix.normalize(path.posix.join("static", archivePath(baked.main)));
        expect(
          entry.startsWith(`${packageRoot}/`),
          `${name}: baked main module points outside its package`,
        );
        requireFile(entry);
      }
    }
    for (const key of ["grammarPaths", "settingsPaths", "styleSheetPaths"]) {
      for (const entry of baked[key] || []) requireFile(`${packageRoot}/${archivePath(entry)}`);
    }
    // Include the grammar's WASM and query files, and assets a manifest's
    // cached paths do not enumerate, such as snippets and theme styles.
    for (const directory of ["grammars", "settings", "snippets", "styles"]) {
      for (const entry of runtimeFiles(path.join(sourcePackageDir, directory))) {
        requireFile(`${packageRoot}/${archivePath(path.relative(sourcePackageDir, entry))}`);
      }
    }
  }

  const nativeFiles = validateNativeFiles(file, new Set(entries), platform, expect);
  for (const name of [
    "electron",
    "electron-builder",
    "esbuild",
    "app-builder-lib",
    "@lumine-code/superstring",
  ]) {
    expect(
      !entries.includes(`node_modules/${name}/package.json`),
      `Build dependency shipped in app.asar: ${name}`,
    );
  }
  expect(
    !entries.includes("resources/lumine.js"),
    "Shared command-line launcher must ship outside app.asar: resources/lumine.js",
  );
  const shellLauncher = path.join(path.dirname(file), "lumine.sh");
  const sourceLauncher = path.join(
    repoRoot,
    platform === "win32" ? "resources/win/lumine.sh" : "lumine.sh",
  );
  expect(fs.existsSync(shellLauncher), `Missing ${platform} shell launcher: lumine.sh`);
  if (fs.existsSync(shellLauncher) && fs.existsSync(sourceLauncher)) {
    expect(
      fs.readFileSync(shellLauncher).equals(fs.readFileSync(sourceLauncher)),
      `Incorrect ${platform} shell launcher: lumine.sh differs from its platform source`,
    );
  }
  const sharedLauncher = path.join(path.dirname(file), "lumine.js");
  if (platform === "linux") {
    const icon = path.join(path.dirname(file), "lumine.svg");
    const source = path.join(repoRoot, "resources/app-icons/lumine.svg");
    expect(
      fs.existsSync(icon) &&
        fs.existsSync(source) &&
        fs.readFileSync(icon).equals(fs.readFileSync(source)),
      "Missing or incorrect Linux desktop icon: lumine.svg",
    );
  }
  const sourceSharedLauncher = path.join(repoRoot, "resources", "lumine.js");
  expect(fs.existsSync(sharedLauncher), "Missing shared command-line launcher: lumine.js");
  if (fs.existsSync(sharedLauncher) && fs.existsSync(sourceSharedLauncher)) {
    expect(
      fs.readFileSync(sharedLauncher).equals(fs.readFileSync(sourceSharedLauncher)),
      "Incorrect shared command-line launcher: lumine.js differs from its source",
    );
  }
  if (platform === "win32") {
    const resources = path.dirname(file);
    for (const entry of ["file.ico", "lumine.cmd", "NSIS_Licenses.txt"]) {
      expect(
        fs.existsSync(path.join(resources, entry)),
        `Missing Windows extra resource: ${entry}`,
      );
    }
    const appDir = path.dirname(resources);
    for (const entry of [
      "Lumine_wer.dll",
      "Lumine.VisualElementsManifest.xml",
      "visualElements/Square150x150Logo.png",
      "visualElements/Square70x70Logo.png",
    ]) {
      expect(fs.existsSync(path.join(appDir, entry)), `Missing Windows extra file: ${entry}`);
    }
    expect(
      !fs.existsSync(path.join(appDir, "electron_wer.dll")),
      "Windows crash helper must use the packaged executable name: Lumine_wer.dll",
    );
  }
  if (errors.length > 0)
    throw new Error(`${file}:\n${errors.map((error) => `  - ${error}`).join("\n")}`);
  return {
    file,
    platform,
    bundledPackages: Object.keys(metadata.packages || {}).length,
    ...nativeFiles,
  };
}

function main() {
  try {
    const input = process.argv[2] || path.join(ROOT, "dist");
    for (const file of findArchives(input)) {
      const result = checkBuiltApp(file);
      console.log(
        `built app: ${result.platform}/${result.architectures.join("+")}, ${result.bundledPackages} bundled packages, ` +
          `${result.unpackedFiles} unpacked files and ${result.nativeBinaries} native binaries verified (${file})`,
      );
    }
  } catch (error) {
    console.error(`Built app validation failed: ${error.message}`);
    process.exitCode = 1;
  }
}

if (require.main === module) main();

module.exports = {
  checkBuiltApp,
  executableForArchive,
  findArchives,
  platformForArchive,
  RUNTIME_ASSETS,
};
