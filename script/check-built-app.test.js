"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createRequire } = require("node:module");
const test = require("node:test");
const asar = require("@electron/asar");
const { FileMatcher, getNodeModuleFileMatcher } = require("app-builder-lib/internal");
const { Platform } = require("electron-builder");
const { whatToBuild } = require("./electron-builder");
const {
  checkBuiltApp,
  executableForArchive,
  findArchives,
  platformForArchive,
  RUNTIME_ASSETS,
} = require("./check-built-app");

function write(root, file, value) {
  const destination = path.join(root, file);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.writeFileSync(
    destination,
    typeof value === "object" && !Buffer.isBuffer(value) ? JSON.stringify(value) : value,
  );
}

function nativeHeader(platform, arch) {
  const header = Buffer.alloc(96);
  if (platform === "win32") {
    header.write("MZ");
    header.writeUInt32LE(64, 0x3c);
    header.write("PE\0\0", 64);
    header.writeUInt16LE({ x64: 0x8664, arm64: 0xaa64, ia32: 0x014c }[arch], 68);
  } else if (platform === "linux") {
    header.writeUInt32BE(0x7f454c46);
    header[4] = arch === "ia32" ? 1 : 2;
    header[5] = 1;
    header.writeUInt16LE({ x64: 62, arm64: 183, ia32: 3 }[arch], 18);
  } else {
    header.writeUInt32LE(0xfeedfacf);
    header.writeUInt32LE({ x64: 0x01000007, arm64: 0x0100000c }[arch], 4);
  }
  return header;
}

const builderRequire = createRequire(require.resolve("app-builder-lib"));
const universalRequire = createRequire(builderRequire.resolve("@electron/universal"));
// ASAR matches the absolute filename. Match the basename so a dot-prefixed
// parent directory does not exclude native fixtures from unpacking.
const UNPACK_NATIVE = { unpack: "*.node" };

for (const [name, implementation] of [
  ["application archive", asar],
  ["builder archive", builderRequire("@electron/asar")],
  ["universal archive", universalRequire("@electron/asar")],
]) {
  test(`${name} preserves hidden contents and glob-based native unpacking`, async (t) => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "lumine-packaging-dependencies-"));
    t.after(() => {
      assert.equal(path.dirname(path.resolve(temp)), path.resolve(os.tmpdir()));
      implementation.uncacheAll();
      fs.rmSync(temp, { recursive: true, force: true });
    });
    const source = path.join(temp, "source");
    write(source, "LICENSE", "project terms");
    write(source, ".hidden", "hidden contents");
    write(source, "native/addon.node", "native contents");
    const archive = path.join(temp, "app.asar");
    await implementation.createPackageWithOptions(source, archive, UNPACK_NATIVE);
    assert.equal(implementation.extractFile(archive, "LICENSE").toString(), "project terms");
    assert.equal(implementation.extractFile(archive, ".hidden").toString(), "hidden contents");
    assert.equal(implementation.statFile(archive, "native/addon.node").unpacked, true);
    assert.equal(
      fs.readFileSync(path.join(`${archive}.unpacked`, "native", "addon.node"), "utf8"),
      "native contents",
    );
  });
}

test("packaging file filters retain braces, exclusions and directory traversal", () => {
  const directory = path.resolve("packaging-filter-fixture");
  const filter = new FileMatcher(directory, directory, (value) => value, [
    "src/**/*.{js,json}",
    "!**/*.test.js",
    "LICENSE",
  ]).createFilter();
  for (const [relative, isDirectory, expected] of [
    ["src", true, true],
    ["src/main.js", false, true],
    ["src/config.json", false, true],
    ["src/main.test.js", false, false],
    ["src/main.js.map", false, false],
    ["LICENSE", false, true],
    ["docs/readme.md", false, false],
  ]) {
    assert.equal(
      filter(path.join(directory, relative), { isDirectory: () => isDirectory }),
      expected,
    );
  }
});

async function fixture(
  t,
  {
    platform = "linux",
    arch = "x64",
    changeManifest,
    omit = [],
    packNative = false,
    add = {},
    installed = {},
  } = {},
) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "lumine-built-app-"));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(temp)), path.resolve(os.tmpdir()));
    asar.uncacheAll();
    fs.rmSync(temp, { recursive: true, force: true });
  });
  const repoRoot = path.join(temp, "repo");
  const source = path.join(temp, "source");
  const buildDir = path.join(temp, "dist");
  const archSuffix = arch === "x64" ? "" : `-${arch}`;
  const relativeResources = {
    linux: `linux${archSuffix}-unpacked/resources`,
    win32: `win${archSuffix}-unpacked/resources`,
    darwin: `mac${archSuffix}/Lumine.app/Contents/Resources`,
  }[platform];
  const resources = path.join(buildDir, relativeResources);
  const archive = path.join(resources, "app.asar");
  const launchers = {
    "lumine.sh": "#!/bin/bash\n# POSIX application launcher\n",
    "resources/lumine.js": '"use strict";\n// Shared application launcher\n',
    "resources/win/lumine.sh": "#!/bin/bash\n# Windows application launcher\n",
  };
  for (const [entry, contents] of Object.entries(launchers)) write(repoRoot, entry, contents);
  const manifest = {
    name: "lumine",
    version: "1.0.0",
    main: "./src/main.js",
    productName: "Lumine",
    description: "A text editor.",
    engines: { node: ">=24.18.0" },
    dependencies: {
      sample: "github:lumine-code/sample#0123456789012345678901234567890123456789",
      "@lumine-code/native": "github:lumine-code/native#0123456789012345678901234567890123456789",
      "@mathjax/src": "^4.1.3",
      "@vscode/ripgrep": "1.18.0",
    },
    devDependencies: { "electron-builder": "27.0.0-alpha.14" },
    license: "MIT",
    repository: "https://github.com/lumine-code/lumine",
  };
  const packageManifest = {
    name: "sample",
    version: "1.0.0",
    engines: { lumine: "^1.0.0" },
    main: "lib/main.js",
    providedServices: {
      "background-tips.provider": { versions: { "1.0.0": "provideBackgroundTips" } },
    },
  };
  write(repoRoot, "package.json", manifest);
  write(repoRoot, "LICENSE", "MIT License\nCopyright the editor authors\n");
  write(repoRoot, "THIRD_PARTY_NOTICES", "Inherited editor license\r\n");
  write(repoRoot, "node_modules/sample/package.json", packageManifest);
  write(repoRoot, "node_modules/sample/LICENSE", "MIT License\nPackage authors\n");
  write(repoRoot, "node_modules/sample/THIRD_PARTY_NOTICES", "Parser license\r\n");
  write(repoRoot, "node_modules/sample/grammars/sample.wasm", "parser");
  write(repoRoot, "node_modules/sample/grammars/sample.scm", "(identifier) @name");
  write(repoRoot, "node_modules/sample/grammars/sample.json", { type: "tree-sitter" });
  write(repoRoot, "node_modules/sample/styles/main.css", "body {}");
  write(repoRoot, "node_modules/sample/snippets/main.json", {});
  write(repoRoot, "node_modules/sample/lib/main.js", "module.exports = {};");
  const nativeManifest = { name: "@lumine-code/native", version: "1.0.0", main: "lib/main.js" };
  write(repoRoot, "node_modules/@lumine-code/native/package.json", nativeManifest);
  write(repoRoot, "node_modules/@lumine-code/native/LICENSE.md", "Native library terms\r\n");
  for (const name of ["@mathjax/src", "@mathjax/mathjax-newcm-font"]) {
    write(repoRoot, `node_modules/${name}/package.json`, { name, version: "4.1.3" });
  }
  write(repoRoot, "node_modules/@mathjax/src/mjs/mathjax.js", "export const mathjax = {};");
  const font = "node_modules/@mathjax/mathjax-newcm-font/mjs";
  write(repoRoot, `${font}/package.json`, { type: "module" });
  write(repoRoot, `${font}/svg.js`, "export const font = {};");
  write(repoRoot, `${font}/svg/dynamic/double-struck.js`, "export {};");
  for (const file of ["engine", "shared", "fonts/double-struck"])
    write(source, `dist/mathjax/${file}.mjs`, "export {};");
  const ripgrepPackage = `@vscode/ripgrep-${platform}-${arch}`;
  const rgFile = `node_modules/${ripgrepPackage}/bin/${platform === "win32" ? "rg.exe" : "rg"}`;
  write(repoRoot, "node_modules/@vscode/ripgrep/package.json", {
    name: "@vscode/ripgrep",
    version: "1.18.0",
    optionalDependencies: { [ripgrepPackage]: "1.18.0" },
  });
  write(repoRoot, `node_modules/${ripgrepPackage}/package.json`, {
    name: ripgrepPackage,
    version: "1.18.0",
  });
  for (const targetPlatform of ["linux", "win32", "darwin"]) {
    write(repoRoot, `menus/${targetPlatform}.json`, {
      menu: [{ label: `File ${targetPlatform}` }],
    });
    write(repoRoot, `keymaps/${targetPlatform}.json`, {
      "lumine-workspace": { "cmdorctrl-p": `sample:${targetPlatform}` },
    });
  }
  write(repoRoot, "keymaps/base.json", { "lumine-workspace": { escape: "core:cancel" } });
  const packedManifest = structuredClone(manifest);
  delete packedManifest.devDependencies;
  packedManifest.lumineMetadata = {
    packages: {
      sample: {
        metadata: packageManifest,
        main: "../node_modules/sample/lib/main.js",
        grammarPaths: ["grammars/sample.json"],
        styleSheetPaths: ["styles/main.css"],
      },
    },
    menu: { menu: [{ label: `File ${platform}` }] },
    keymaps: {
      "base.json": { "lumine-workspace": { escape: "core:cancel" } },
      [`${platform}.json`]: { "lumine-workspace": { "cmdorctrl-p": `sample:${platform}` } },
    },
  };
  if (changeManifest) changeManifest(packedManifest);
  write(source, "package.json", packedManifest);
  write(source, "src/main.js", "module.exports = {};");
  for (const asset of RUNTIME_ASSETS) {
    write(source, asset, "asset");
    write(repoRoot, asset, "asset");
  }
  for (const [entry, value] of Object.entries(installed)) write(repoRoot, entry, value);
  fs.cpSync(path.join(repoRoot, "node_modules"), path.join(source, "node_modules"), {
    recursive: true,
  });
  const nativeFile = "node_modules/@lumine-code/native/build/Release/native.node";
  const header = nativeHeader(platform, arch);
  const executable = executableForArchive(archive, platform);
  write(path.dirname(executable), path.basename(executable), header);
  write(source, nativeFile, header);
  write(source, rgFile, header);
  for (const [entry, value] of Object.entries(add)) write(source, entry, value);
  for (const entry of omit) fs.unlinkSync(path.join(source, entry));
  fs.mkdirSync(resources, { recursive: true });
  for (const name of ["LICENSE", "THIRD_PARTY_NOTICES"]) {
    fs.copyFileSync(path.join(repoRoot, name), path.join(resources, name));
  }
  await asar.createPackageWithOptions(
    source,
    archive,
    packNative ? {} : { unpack: "{*.node,rg,rg.exe}" },
  );
  write(
    resources,
    "lumine.sh",
    launchers[platform === "win32" ? "resources/win/lumine.sh" : "lumine.sh"],
  );
  write(resources, "lumine.js", launchers["resources/lumine.js"]);
  if (platform === "linux") {
    await whatToBuild().afterPack({
      electronPlatformName: "linux",
      appOutDir: path.dirname(resources),
      packager: { projectDir: repoRoot, getResourcesDir: () => resources },
    });
  }
  // A sibling manifest must never stand in for the one the app actually reads.
  write(resources, "package.json", { lumineMetadata: {} });
  if (platform === "win32") {
    for (const entry of ["file.ico", "lumine.cmd", "NSIS_Licenses.txt"]) {
      write(resources, entry, "resource");
    }
    for (const entry of [
      "Lumine_wer.dll",
      "Lumine.VisualElementsManifest.xml",
      "visualElements/Square150x150Logo.png",
      "visualElements/Square70x70Logo.png",
    ]) {
      write(path.dirname(resources), entry, "resource");
    }
  }
  return { archive, repoRoot, buildDir, executable, nativeFile, rgFile };
}

test("rejects a Windows package with a missing crash helper", async (t) => {
  const { archive, repoRoot } = await fixture(t, { platform: "win32" });
  fs.unlinkSync(path.join(path.dirname(path.dirname(archive)), "Lumine_wer.dll"));
  assert.throws(
    () => checkBuiltApp(archive, { repoRoot }),
    /Missing Windows extra file: Lumine_wer/,
  );
});

test("packaged windows do not grant Electron's extra file protocol privileges", () => {
  assert.equal(whatToBuild().electronFuses.grantFileProtocolExtraPrivileges, false);
});

test("keeps the Linux desktop icon alongside the runtime SVG in the archive", async (t) => {
  const { archive, repoRoot } = await fixture(t, { platform: "linux" });
  const resources = path.dirname(archive);
  const desktop = path.join(resources, "lumine.svg");
  const icon = "resources/app-icons/lumine.svg";
  assert.ok(!whatToBuild().linux.fileOptions.extraResources.some(({ from }) => from === icon));
  assert.deepEqual(fs.readFileSync(desktop), asar.extractFile(archive, path.normalize(icon)));
  fs.unlinkSync(desktop);
  assert.throws(() => checkBuiltApp(archive, { repoRoot }), /Linux desktop icon/);
});

test("packages exactly one shell launcher for each target platform", () => {
  const config = whatToBuild();
  for (const [platform, source] of [
    ["linux", "lumine.sh"],
    ["mac", "lumine.sh"],
    ["win", "resources/win/lumine.sh"],
  ]) {
    const launchers = [
      ...config.fileOptions.extraResources,
      ...config[platform].fileOptions.extraResources,
    ].filter((entry) => entry.to === "lumine.sh");
    assert.deepEqual(launchers, [{ from: source, to: "lumine.sh" }]);
  }
});

test("packages the same shared launcher for every target platform", () => {
  const config = whatToBuild();
  const helper = { from: "resources/lumine.js", to: "lumine.js" };
  assert.ok(config.fileOptions.extraResources.some((entry) => entry.from === helper.from));
  assert.ok(config.fileOptions.files.includes("!resources/lumine.js"));
  for (const platform of ["linux", "mac", "win"]) {
    const helpers = [
      ...config.fileOptions.extraResources,
      ...config[platform].fileOptions.extraResources,
    ].filter((entry) => entry.to === helper.to);
    assert.deepEqual(helpers, [helper]);
  }
});

test("adds the portable marker only to the Windows ZIP artifact", async () => {
  const addMarker = whatToBuild().artifactBuildCompleted;
  const file = path.join(os.tmpdir(), "Lumine windows.zip");
  const windowsZip = { file, packager: { platform: Platform.WINDOWS }, target: { name: "zip" } };
  const unexpected = () => assert.fail("only the Windows ZIP should invoke the archive tool");
  await addMarker({ ...windowsZip, target: { name: "nsis" } }, unexpected);
  await addMarker({ ...windowsZip, target: null }, unexpected);
  await addMarker({ ...windowsZip, packager: { platform: Platform.MAC } }, unexpected);

  let temporaryDirectory;
  await addMarker(windowsZip, (args, cwd) => {
    temporaryDirectory = cwd;
    assert.deepEqual(args.slice(-2), [file, ".lumine-portable"]);
    assert.deepEqual(fs.readdirSync(cwd), [".lumine-portable"]);
    assert.equal(fs.statSync(path.join(cwd, ".lumine-portable")).size, 0);
  });
  assert.ok(temporaryDirectory);
  assert.equal(fs.existsSync(temporaryDirectory), false);

  const error = new Error("archive write failed");
  await assert.rejects(
    addMarker(windowsZip, (_args, cwd) => {
      temporaryDirectory = cwd;
      throw error;
    }),
    error,
  );
  assert.equal(fs.existsSync(temporaryDirectory), false);
});

test("keeps MathJax licensing and excludes the unbundled source and alternate builds", () => {
  const root = path.resolve(__dirname, "..");
  const config = whatToBuild();
  const include = getNodeModuleFileMatcher(
    root,
    root,
    (value) => value,
    {},
    {
      config,
      debugLogger: { isEnabled: false },
    },
  ).createFilter();
  const stat = { isDirectory: () => false };
  for (const prefix of ["node_modules", "node_modules/other/node_modules"]) {
    const directory = path.join(root, prefix, "@mathjax");
    for (const file of ["mj-context-menu/dist/menu.js", "speech-rule-engine/lib/sre.js"]) {
      assert.equal(include(path.join(root, prefix, file), stat), false, file);
    }
    for (const file of [
      "src/package.json",
      "src/LICENSE",
      "mathjax-newcm-font/package.json",
      "mathjax-newcm-font/LICENSE",
    ]) {
      assert.equal(include(path.join(directory, file), stat), true, file);
    }
    for (const file of [
      "src/mjs/mathjax.js",
      "src/mjs/components/version.js",
      "src/mjs/input/tex/mhchem/MhchemConfiguration.js",
      "src/mjs/output/svg.js",
      "mathjax-newcm-font/mjs/package.json",
      "mathjax-newcm-font/mjs/svg.js",
      "mathjax-newcm-font/mjs/svg/dynamic/double-struck.js",
      "src/bundle/tex-svg.js",
      "src/cjs/mathjax.js",
      "src/components/mjs/node-main/node-main.js",
      "src/mjs/output/chtml.js",
      "src/mjs/input/asciimath/legacy.js",
      "mathjax-newcm-font/tex-mml-svg-mathjax-newcm.js",
      "mathjax-newcm-font/svg.js",
      "mathjax-newcm-font/svg/dynamic/double-struck.js",
      "mathjax-newcm-font/cjs/svg.js",
      "mathjax-newcm-font/mjs/chtml.js",
      "mathjax-newcm-font/mjs/chtml/dynamic/double-struck.js",
    ]) {
      assert.equal(include(path.join(directory, file), stat), false, file);
    }
  }
});

test("preserves legal Markdown and notices in the actual dependency filter", () => {
  const root = path.resolve(__dirname, "..");
  const config = whatToBuild();
  for (const name of ["LICENSE", "THIRD_PARTY_NOTICES"]) {
    assert.ok(
      config.fileOptions.extraResources.some((entry) => entry.from === name && entry.to === name),
    );
  }
  const matcher = getNodeModuleFileMatcher(
    root,
    root,
    (value) => value,
    {},
    {
      config,
      debugLogger: { isEnabled: false },
    },
  );
  const include = matcher.createFilter();
  const stat = { isDirectory: () => false };
  for (const name of [
    "LICENSE",
    "LICENSE.md",
    "LICENCE.markdown",
    "license.md",
    "COPYING.md",
    "NOTICE.md",
    "Copyright.md",
    "ThirdPartyNotices.md",
    "THIRD_PARTY_NOTICES",
  ]) {
    assert.equal(include(path.join(root, "node_modules", "sample", name), stat), true, name);
  }
  assert.equal(include(path.join(root, "node_modules/sample/README.md"), stat), false);
});

for (const platform of ["mac", "linux", "win"]) {
  test(`${platform} dependency filter includes fswin native binaries only on Windows`, () => {
    const root = path.resolve(__dirname, "..");
    const config = whatToBuild();
    const matcher = getNodeModuleFileMatcher(root, root, (value) => value, config[platform], {
      config,
      debugLogger: { isEnabled: false },
    });
    const include = matcher.createFilter();
    const stat = { isDirectory: () => false };
    for (const packageRoot of ["node_modules/fswin", "node_modules/winattr/node_modules/fswin"]) {
      for (const arch of ["x64", "arm64", "ia32"]) {
        const entry = `${packageRoot}/${arch}/fswin.node`;
        assert.equal(include(path.join(root, entry), stat), platform === "win", entry);
      }
      for (const name of ["index.js", "package.json", "license", "LICENSE"]) {
        const entry = `${packageRoot}/${name}`;
        assert.equal(include(path.join(root, entry), stat), true, entry);
      }
    }
    for (const entry of [
      "node_modules/@lumine-code/watcher/build/Release/watcher.node",
      "node_modules/@lumine-code/keyboard-layout/build/Release/keyboard-layout-manager.node",
    ]) {
      assert.equal(include(path.join(root, entry), stat), true, entry);
    }
  });
}

test("rejects missing or altered dependency licenses and third-party notices", async (t) => {
  const app = await fixture(t, {
    omit: ["node_modules/sample/THIRD_PARTY_NOTICES"],
    add: { "node_modules/@lumine-code/native/LICENSE.md": "Replaced terms\n" },
  });
  assert.throws(
    () => checkBuiltApp(app.archive, { repoRoot: app.repoRoot }),
    (error) =>
      /Missing runtime file in app.asar: node_modules\/sample\/THIRD_PARTY_NOTICES/.test(
        error.message,
      ) &&
      /Dependency legal file differs from its source: node_modules\/@lumine-code\/native\/LICENSE.md/.test(
        error.message,
      ),
  );
});

function rehoistedDependency({ alterLicense = false, omitNotices = false } = {}) {
  const sourceRoot = "node_modules/sample/node_modules/rehoisted";
  const packagedRoot = "node_modules/rehoisted";
  const manifest = { name: "rehoisted", version: "2.0.0" };
  const license = "Production dependency license\n";
  const notices = "Inherited production notices\n";
  return {
    installed: {
      [`${packagedRoot}/package.json`]: { name: "rehoisted", version: "1.0.0" },
      [`${packagedRoot}/LICENSE`]: "Build tooling dependency license\n",
      [`${sourceRoot}/package.json`]: manifest,
      [`${sourceRoot}/LICENSE.md`]: license,
      [`${sourceRoot}/THIRD_PARTY_NOTICES`]: notices,
    },
    add: {
      [`${packagedRoot}/package.json`]: manifest,
      [`${packagedRoot}/LICENSE.md`]: alterLicense ? "Wrong license\n" : license,
      ...(!omitNotices ? { [`${packagedRoot}/THIRD_PARTY_NOTICES`]: notices } : {}),
    },
    omit: [
      `${packagedRoot}/LICENSE`,
      `${sourceRoot}/package.json`,
      `${sourceRoot}/LICENSE.md`,
      `${sourceRoot}/THIRD_PARTY_NOTICES`,
    ],
  };
}

test("validates legal files from the production source after dependency rehoisting", async (t) => {
  const app = await fixture(t, rehoistedDependency());
  assert.doesNotThrow(() => checkBuiltApp(app.archive, { repoRoot: app.repoRoot }));
});

test("rejects missing or altered legal files after dependency rehoisting", async (t) => {
  const app = await fixture(t, rehoistedDependency({ alterLicense: true, omitNotices: true }));
  assert.throws(
    () => checkBuiltApp(app.archive, { repoRoot: app.repoRoot }),
    (error) =>
      /Dependency legal file differs from its source: node_modules\/rehoisted\/LICENSE.md/.test(
        error.message,
      ) &&
      /Missing runtime file in app.asar: node_modules\/rehoisted\/THIRD_PARTY_NOTICES/.test(
        error.message,
      ),
  );
});

test("rejects a packaged dependency whose installed source version is unavailable", async (t) => {
  const app = await fixture(t, {
    add: { "node_modules/unknown/package.json": { name: "unknown", version: "1.0.0" } },
  });
  assert.throws(
    () => checkBuiltApp(app.archive, { repoRoot: app.repoRoot }),
    /No installed source for packaged dependency: node_modules\/unknown \(unknown@1.0.0\)/,
  );
});

test("rejects missing or altered editor legal resources", async (t) => {
  const app = await fixture(t);
  const resources = path.dirname(app.archive);
  fs.unlinkSync(path.join(resources, "LICENSE"));
  fs.writeFileSync(path.join(resources, "THIRD_PARTY_NOTICES"), "Incomplete notices\n");
  assert.throws(
    () => checkBuiltApp(app.archive, { repoRoot: app.repoRoot }),
    (error) =>
      /Missing legal resource: LICENSE/.test(error.message) &&
      /Legal resource differs from its source: THIRD_PARTY_NOTICES/.test(error.message),
  );
});

for (const platform of ["linux", "win32", "darwin"]) {
  test(`validates a real ${platform} ASAR and detects its output layout`, async (t) => {
    const app = await fixture(t, { platform });
    assert.deepEqual(findArchives(app.buildDir), [app.archive]);
    assert.equal(platformForArchive(app.archive), platform);
    const result = checkBuiltApp(app.archive, { repoRoot: app.repoRoot });
    assert.equal(result.bundledPackages, 1);
    assert.equal(result.unpackedFiles, 2);
    assert.equal(result.nativeBinaries, 3);
    assert.deepEqual(result.architectures, ["x64"]);
  });

  test(`rejects a ${platform} build missing its shared launcher`, async (t) => {
    const app = await fixture(t, { platform });
    fs.unlinkSync(path.join(path.dirname(app.archive), "lumine.js"));

    assert.throws(
      () => checkBuiltApp(app.archive, { repoRoot: app.repoRoot }),
      /Missing shared command-line launcher: lumine.js/,
    );
  });

  test(`rejects a ${platform} build with a stale shared launcher`, async (t) => {
    const app = await fixture(t, { platform });
    fs.writeFileSync(path.join(path.dirname(app.archive), "lumine.js"), "// stale launcher\n");

    assert.throws(
      () => checkBuiltApp(app.archive, { repoRoot: app.repoRoot }),
      /Incorrect shared command-line launcher: lumine.js/,
    );
  });
}

test("reports mismatched launcher, native binding, and ripgrep headers on the target architecture", async (t) => {
  const app = await fixture(t, { platform: "linux", arch: "arm64" });
  for (const [file, header] of [
    [app.executable, nativeHeader("linux", "x64")],
    [path.join(`${app.archive}.unpacked`, app.nativeFile), nativeHeader("linux", "x64")],
    [path.join(`${app.archive}.unpacked`, app.rgFile), nativeHeader("win32", "arm64")],
  ]) {
    fs.writeFileSync(file, header);
  }
  assert.throws(
    () => checkBuiltApp(app.archive, { repoRoot: app.repoRoot }),
    (error) =>
      error.message.includes("architecture for lumine: expected arm64, found x64") &&
      error.message.includes(`architecture for ${app.nativeFile}: expected arm64, found x64`) &&
      error.message.includes(`format for ${app.rgFile}: expected ELF, found PE`),
  );
});

test("requires the target ripgrep binary even when its package is installed", async (t) => {
  const rgFile = "node_modules/@vscode/ripgrep-linux-x64/bin/rg";
  const app = await fixture(t, { omit: [rgFile] });
  assert.throws(
    () => checkBuiltApp(app.archive, { repoRoot: app.repoRoot }),
    (error) => error.message.includes(`Missing active native binary in app.asar: ${rgFile}`),
  );
});

test("checks only the fswin prebuild selected by the packaged Windows executable", async (t) => {
  const bindingDir = "node_modules/winattr/node_modules/fswin";
  const selected = `${bindingDir}/arm64/fswin.node`;
  const inactive = `${bindingDir}/x64/fswin.node`;
  const app = await fixture(t, {
    platform: "win32",
    arch: "arm64",
    installed: { [`${bindingDir}/package.json`]: { name: "fswin", version: "1.0.0" } },
    add: {
      [selected]: nativeHeader("win32", "arm64"),
      [inactive]: nativeHeader("win32", "x64"),
    },
  });
  const result = checkBuiltApp(app.archive, { repoRoot: app.repoRoot });
  assert.equal(result.nativeBinaries, 4);
  fs.writeFileSync(path.join(`${app.archive}.unpacked`, selected), nativeHeader("win32", "x64"));
  assert.throws(
    () => checkBuiltApp(app.archive, { repoRoot: app.repoRoot }),
    (error) => error.message.includes(`architecture for ${selected}: expected arm64, found x64`),
  );
});

test("validates the Mach-O headers inside a fat binary", async (t) => {
  const arm64 = nativeHeader("darwin", "arm64");
  const x64 = nativeHeader("darwin", "x64");
  const table = Buffer.alloc(48);
  table.writeUInt32BE(0xcafebabe);
  table.writeUInt32BE(2, 4);
  for (const [index, header] of [arm64, x64].entries()) {
    const entry = 8 + index * 20;
    table.writeUInt32BE(header.readUInt32LE(4), entry);
    table.writeUInt32BE(table.length + index * header.length, entry + 8);
    table.writeUInt32BE(header.length, entry + 12);
  }
  const fat = Buffer.concat([table, arm64, x64]);
  const entry = "node_modules/@lumine-code/native/build/Release/native.node";
  const app = await fixture(t, { platform: "darwin", arch: "arm64", add: { [entry]: fat } });
  assert.equal(checkBuiltApp(app.archive, { repoRoot: app.repoRoot }).nativeBinaries, 3);
  x64.copy(fat, table.length);
  fs.writeFileSync(path.join(`${app.archive}.unpacked`, entry), fat);
  assert.throws(
    () => checkBuiltApp(app.archive, { repoRoot: app.repoRoot }),
    /Mach-O slice disagrees with architecture table/,
  );
});

test("rejects metadata and runtime dependency pins removed by manifest cleanup", async (t) => {
  const app = await fixture(t, {
    changeManifest(manifest) {
      delete manifest.lumineMetadata;
      delete manifest.dependencies;
    },
  });
  assert.throws(
    () => checkBuiltApp(app.archive, { repoRoot: app.repoRoot }),
    (error) =>
      /lacks lumineMetadata/.test(error.message) && /changed dependencies/.test(error.message),
  );
});

test("rejects development dependencies retained in the packaged manifest", async (t) => {
  const app = await fixture(t, {
    changeManifest(manifest) {
      manifest.devDependencies = { "electron-builder": "27.0.0-alpha.14" };
    },
  });
  assert.throws(
    () => checkBuiltApp(app.archive, { repoRoot: app.repoRoot }),
    /Packaged package.json retains devDependencies/,
  );
});

test("rejects runtime bytes corrupted by a source change during packaging", async (t) => {
  const app = await fixture(t, { add: { "src/main.js": "// wrong archive offset\nasset" } });
  assert.throws(
    () => checkBuiltApp(app.archive, { repoRoot: app.repoRoot }),
    /Runtime asset differs from its source: src\/main.js/,
  );
});

test("rejects wrong platform menus, incomplete bundled metadata, and changed pins", async (t) => {
  const app = await fixture(t, {
    changeManifest(manifest) {
      manifest.lumineMetadata.menu = { menu: [{ label: "File darwin" }] };
      manifest.lumineMetadata.keymaps = {};
      manifest.lumineMetadata.packages.extra = { metadata: { name: "extra" } };
      manifest.dependencies.sample = "1.0.0";
    },
  });
  assert.throws(
    () => checkBuiltApp(app.archive, { repoRoot: app.repoRoot }),
    (error) =>
      /changed dependencies/.test(error.message) &&
      /core menu differs/.test(error.message) &&
      /core keymaps differ/.test(error.message) &&
      /bundled package names differ/.test(error.message),
  );
});

test("rejects missing parser, query, snippets, and package main files", async (t) => {
  const omitted = [
    "src/app/main/application-protocol.js",
    "src/app/main/lumine-protocol-handler.js",
    "src/app/media-url.js",
    "resources/app-icons/lumine.svg",
    "resources/app-icons/lumine-raw.png",
    "resources/app-icons/lumine-raw.svg",
    "src/app/renderer/initialize-window.js",
    "src/syntax/worker/bootstrap.js",
    "src/project/search/directory-process-worker.js",
    "src/project/search/file-index-worker.js",
    "src/session/snapshots/text-snapshot-writer-bootstrap.js",
    "src/tools/math/worker.js",
    "dist/mathjax/engine.mjs",
    "dist/mathjax/shared.mjs",
    "dist/mathjax/fonts/double-struck.mjs",
    "src/app/cli/options.js",
    "src/platform/electron-rm-sync-compatibility.js",
    "node_modules/sample/grammars/sample.wasm",
    "node_modules/sample/grammars/sample.scm",
    "node_modules/sample/snippets/main.json",
    "node_modules/sample/lib/main.js",
  ];
  const app = await fixture(t, { omit: omitted });
  assert.throws(
    () => checkBuiltApp(app.archive, { repoRoot: app.repoRoot }),
    (error) =>
      omitted.every((entry) =>
        error.message.includes(`Missing runtime file in app.asar: ${entry}`),
      ),
  );
});

test("rejects a main module cached outside its package even if that file exists", async (t) => {
  const app = await fixture(t, {
    changeManifest(manifest) {
      manifest.lumineMetadata.packages.sample.main = "../src/main.js";
    },
  });
  assert.throws(
    () => checkBuiltApp(app.archive, { repoRoot: app.repoRoot }),
    /baked main module points outside its package/,
  );
});

test("rejects a native binding packed inside ASAR", async (t) => {
  const app = await fixture(t, { packNative: true });
  assert.throws(
    () => checkBuiltApp(app.archive, { repoRoot: app.repoRoot }),
    /Native or executable runtime file is packed inside app.asar/,
  );
});

test("rejects build tools copied into the runtime node_modules", async (t) => {
  const app = await fixture(t, {
    add: {
      "node_modules/electron-builder/package.json": {
        name: "electron-builder",
        version: "27.0.0-alpha.14",
      },
    },
  });
  assert.throws(
    () => checkBuiltApp(app.archive, { repoRoot: app.repoRoot }),
    /Build dependency shipped in app.asar: electron-builder/,
  );
});

test("rejects a shared launcher copied inside ASAR", async (t) => {
  const app = await fixture(t, {
    add: { "resources/lumine.js": "// redundant launcher\n" },
  });

  assert.throws(
    () => checkBuiltApp(app.archive, { repoRoot: app.repoRoot }),
    /Shared command-line launcher must ship outside app.asar/,
  );
});

test("rejects a stale shipped package even when its baked metadata is current", async (t) => {
  const app = await fixture(t, {
    add: { "node_modules/sample/package.json": { name: "sample", version: "0.9.0" } },
  });
  assert.throws(
    () => checkBuiltApp(app.archive, { repoRoot: app.repoRoot }),
    /sample: shipped manifest changed version/,
  );
});

test("rejects missing unpacked native files and Windows shell resources", async (t) => {
  const app = await fixture(t, { platform: "win32" });
  fs.unlinkSync(path.join(`${app.archive}.unpacked`, app.nativeFile));
  fs.unlinkSync(path.join(path.dirname(app.archive), "file.ico"));
  assert.throws(
    () => checkBuiltApp(app.archive, { repoRoot: app.repoRoot }),
    (error) =>
      /Missing app.asar.unpacked file/.test(error.message) &&
      /Missing Windows extra resource: file.ico/.test(error.message),
  );
});

test("rejects a Windows build shipping the POSIX shell launcher", async (t) => {
  const app = await fixture(t, { platform: "win32" });
  const launcher = path.join(path.dirname(app.archive), "lumine.sh");
  fs.copyFileSync(path.join(app.repoRoot, "lumine.sh"), launcher);

  assert.throws(
    () => checkBuiltApp(app.archive, { repoRoot: app.repoRoot }),
    /Incorrect win32 shell launcher/,
  );
});

test("rejects a build missing its shell launcher", async (t) => {
  const app = await fixture(t);
  fs.unlinkSync(path.join(path.dirname(app.archive), "lumine.sh"));

  assert.throws(
    () => checkBuiltApp(app.archive, { repoRoot: app.repoRoot }),
    /Missing linux shell launcher/,
  );
});

test("reports output directories without a packaged application", (t) => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "lumine-built-app-empty-"));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(temp)), path.resolve(os.tmpdir()));
    fs.rmSync(temp, { recursive: true, force: true });
  });
  assert.throws(() => findArchives(temp), /No packaged app.asar found/);
});
