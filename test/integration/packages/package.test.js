const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const fs = require("@lumine-code/fs-plus");
const { Disposable } = require("@lumine-code/event-kit");
const Package = require("../../../src/packages/package");
const ThemePackage = require("../../../src/packages/theme-package");
const { mockLocalStorage } = require("../../../spec/helpers/mock-local-storage");

describe("Package", function () {
  const build = (constructor, packagePath) =>
    new constructor({
      path: packagePath,
      packageManager: lumine.packages,
      config: lumine.config,
      styleManager: lumine.styles,
      notificationManager: lumine.notifications,
      keymapManager: lumine.keymaps,
      commandRegistry: lumine.command,
      grammarRegistry: lumine.grammars,
      themeManager: lumine.themes,
      menuManager: lumine.menu,
      contextMenuManager: lumine.contextMenu,
      deserializerManager: lumine.deserializers,
      viewRegistry: lumine.views,
    });

  const buildPackage = (packagePath) => build(Package, packagePath);

  const buildThemePackage = (themePath) => build(ThemePackage, themePath);

  const activatePackageObject = async (pack) => {
    // PackageManager loads resource metadata before invoking the direct
    // activation path. Keep this helper aligned with that lifecycle rather
    // than reaching into the removed intermediate activation phase.
    pack.load();
    if (pack instanceof ThemePackage) pack.loadStylesheets();
    await pack.activateMain({ signal: new AbortController().signal });
    return pack;
  };

  it("records synchronous timing when a callback returns or throws", (t) => {
    let now = 0;
    t.mock.method(window.performance, "now", () => now);
    const measured = { measure: Package.prototype.measure };
    const value = {};
    assert.equal(
      measured.measure("successTime", () => {
        now += 3;
        return value;
      }),
      value,
    );
    const failure = new Error("Measured failure");
    assert.throws(
      () =>
        measured.measure("failureTime", () => {
          now += 7;
          throw failure;
        }),
      (thrown) => thrown === failure,
    );
    assert.equal(measured.successTime, 3);
    assert.equal(measured.failureTime, 7);
  });

  it("returns an isolated snapshot of loaded stylesheets without resolving them again", (t) => {
    const pack = buildPackage(
      lumine.project.getDirectories()[0].resolve("packages/package-with-main"),
    );
    pack.stylesheets = [
      ["first.css", ""],
      ["second.css", ""],
    ];
    t.mock.method(pack, "getStylesheetPaths", () => assert.fail("unexpected scan"));
    pack.getLoadedStylesheetPaths().pop();
    assert.deepEqual(pack.getLoadedStylesheetPaths(), ["first.css", "second.css"]);
  });

  it("refreshes menu bindings only when package keymaps change", (t) => {
    const packagePath = lumine.project.getDirectories()[0].resolve("packages/package-with-main");
    const pack = buildPackage(packagePath);
    t.mock.method(lumine.menu, "update", () => {});
    pack.activateKeymaps();
    pack.deactivateKeymaps();
    assert.equal(lumine.menu.update.mock.callCount(), 0);

    pack.keymaps = [["startup-keymap-spec", { "lumine-workspace": { "ctrl-alt-q": "spec:noop" } }]];
    pack.activateKeymaps();
    assert.equal(lumine.menu.update.mock.callCount(), 1);
    pack.deactivateKeymaps();
    assert.equal(lumine.menu.update.mock.callCount(), 2);
  });

  describe("::getCachedResourcePaths()", function () {
    it("resolves baked resource paths for bundled packages", function () {
      const packagePath = lumine.project.getDirectories()[0].resolve("packages/package-with-index");
      const pack = buildPackage(packagePath);
      pack.bundledPackage = true;
      lumine.packages.packagesCache[pack.name] = {
        grammarPaths: [path.join("grammars", "language.json")],
        settingsPaths: [],
      };

      assert.deepEqual(pack.getCachedResourcePaths("grammarPaths"), [
        path.join(packagePath, "grammars", "language.json"),
      ]);
      assert.deepEqual(pack.getCachedResourcePaths("settingsPaths"), []);

      delete lumine.packages.packagesCache[pack.name];
    });

    it("returns null when no baked metadata exists", function () {
      const packagePath = lumine.project.getDirectories()[0].resolve("packages/package-with-index");
      const pack = buildPackage(packagePath);

      assert.equal(pack.getCachedResourcePaths("grammarPaths"), null);
      assert.equal(pack.getCachedResourcePaths("settingsPaths"), null);
    });
  });

  it("loads a bundled entry point from the same absolute path reported by the package", () => {
    const packagePath = path.resolve(
      __dirname,
      "../../../spec/fixtures/packages/package-with-index",
    );
    const entry = path.join(packagePath, "index.js");
    const pack = buildPackage(packagePath);
    pack.bundledPackage = true;
    // The builder stores main relative to static, regardless of the loader's location.
    const resourcePath = path.resolve(__dirname, "../../..");
    const main = path.relative(path.join(resourcePath, "static"), entry).replaceAll("\\", "/");
    pack.packageManager = { resourcePath, packagesCache: { [pack.name]: { main } } };

    const loaded = pack.requireMainModule();
    assert.equal(pack.getMainModulePath(), entry);
    assert.equal(loaded, require(entry));
    assert.equal(pack.requireMainModule(), loaded);
  });

  describe("a package root index", function () {
    function linkedPackage(t, main) {
      const directory = fs.realpathSync(globalThis.createTempDirectory("linked-entry-"));
      const checkout = path.join(directory, "checkout");
      const link = path.join(directory, "packages-dev", "alias");
      const linkType = process.platform === "win32" ? "junction" : "dir";
      fs.mkdirSync(checkout);
      fs.mkdirSync(path.dirname(link));
      fs.writeFileSync(
        path.join(checkout, "package.json"),
        JSON.stringify({ name: "linked-entry", version: "1.0.0", main }),
      );
      fs.symlinkSync(checkout, link, linkType);
      const pack = buildPackage(link);
      t.after(async () => {
        await pack.prepareToUnload();
        pack.unload();
      });
      return { pack, link, checkout, linkType };
    }

    it("reuses the resolved package root and follows links inside it for the entry point", (t) => {
      const { pack, link, checkout, linkType } = linkedPackage(t, "./lib/main");
      const source = path.join(checkout, "source");
      const main = path.join(source, "main.js");
      fs.mkdirSync(source);
      fs.writeFileSync(main, "module.exports = __filename;");
      fs.symlinkSync(source, path.join(checkout, "lib"), linkType);
      pack.load();
      const resolve = t.mock.method(fs, "resolveExtension");

      assert.equal(pack.path, link);
      assert.equal(pack.getMainModulePath(), main);
      assert.equal(resolve.mock.calls[0].arguments[0], path.join(checkout, "lib", "main"));
      assert.equal(pack.requireMainModule(), main);
    });

    it("resolves parent entry points from the development link's directory", (t) => {
      const { pack, link, checkout } = linkedPackage(t, "../neighbor");
      const main = path.join(path.dirname(link), "neighbor.js");
      fs.writeFileSync(main, "module.exports = 'linked';");
      fs.writeFileSync(
        path.join(path.dirname(checkout), "neighbor.js"),
        "module.exports = 'other';",
      );
      pack.load();

      assert.equal(pack.getMainModulePath(), main);
    });

    it("does not charge later synchronous activation to absent resources", async (t) => {
      const pack = buildPackage(
        lumine.project.getDirectories()[0].resolve("packages/package-with-index"),
      );
      pack.packageRootEntries = new Set();
      let now = 0;
      t.mock.method(window.performance, "now", () => now);
      const activation = activatePackageObject(pack);
      now += 200;
      await activation;
      await Promise.all([pack.settingsPromise, pack.grammarsPromise]);
      assert.equal(pack.settingsLoadTime, 0);
      assert.equal(pack.grammarLoadTime, 0);
      assert.equal(pack.grammarsLoaded, true);
    });

    it("skips resolving the implicit entrypoint when the root lists no index", function (t) {
      const packagePath = lumine.project.getDirectories()[0].resolve("packages/package-with-index");
      const pack = buildPackage(packagePath);
      pack.packageRootEntries = new Set(["README.md", "package.json"]);
      const resolve = t.mock.method(fs, "resolveExtension");

      assert.equal(pack.getMainModulePath(), undefined);
      assert.equal(resolve.mock.callCount(), 0);
    });

    it("leaves entrypoint resolution to the filesystem for a possible index or unknown root", function () {
      const packagePath = lumine.project.getDirectories()[0].resolve("packages/package-with-index");
      const expected = fs.realpathSync(path.join(packagePath, "index.js"));
      const indexed = buildPackage(packagePath);
      indexed.packageRootEntries = new Set(["INDEX.JS"]);
      const unknown = buildPackage(packagePath);

      assert.equal(indexed.getMainModulePath(), expected);
      assert.equal(unknown.getMainModulePath(), expected);
    });

    it("skips asynchronous probes for resource directories known to be absent", async function (t) {
      const packagePath = lumine.project.getDirectories()[0].resolve("packages/package-with-index");
      const pack = buildPackage(packagePath);
      pack.packageRootEntries = new Set();
      t.mock.method(fs, "exists", () => {});

      await Promise.all([pack.loadGrammars(), pack.loadSettings()]);

      assert.equal(fs.exists.mock.callCount(), 0);
    });
  });

  describe("when the package contains incompatible native modules", function () {
    beforeEach(function (t) {
      lumine.packages.inventory.devMode = false;
      mockLocalStorage(t.mock);
    });

    afterEach(() => {
      return (lumine.packages.inventory.devMode = true);
    });

    it("reports incompatible bindings when explicitly inspected", function () {
      const packagePath = lumine.project
        .getDirectories()[0]
        .resolve("packages/package-with-incompatible-native-module");
      const pack = buildPackage(packagePath);
      assert.equal(pack.isCompatible(), false);
      assert.equal(pack.incompatibleModules[0].name, "native-module");
      assert.equal(
        pack.incompatibleModules[0].path,
        path.join(packagePath, "node_modules", "native-module"),
      );
    });

    it("detects the package as incompatible even if .node file is loaded conditionally", function () {
      const packagePath = lumine.project
        .getDirectories()[0]
        .resolve("packages/package-with-incompatible-native-module-loaded-conditionally");
      const pack = buildPackage(packagePath);
      assert.equal(pack.isCompatible(), false);
      assert.equal(pack.incompatibleModules[0].name, "native-module");
      assert.equal(
        pack.incompatibleModules[0].path,
        path.join(packagePath, "node_modules", "native-module"),
      );
    });

    it("checks only the bindings named by the native dependency cache", function (t) {
      let packagePath = lumine.project
        .getDirectories()[0]
        .resolve("packages/package-with-ignored-incompatible-native-module");
      let pack = buildPackage(packagePath);
      const diagnostics = require("../../../src/packages/native-module-diagnostics");
      // This fixture contains an empty placeholder for a working binary.
      // Check the requested binding without loading a real native module.
      const load = t.mock.method(diagnostics, "loadBinding", () => {});
      const dependency = path.join(packagePath, "node_modules", "compatible-native-module");
      assert.deepEqual(pack.getNativeModuleDependencyPaths(), [dependency]);
      assert.equal(pack.isCompatible(), true);
      assert.deepEqual(globalThis.callArgs(load), [
        [path.join(dependency, "build", "Release", "native.node")],
      ]);
      load.mock.restore();

      packagePath = lumine.project
        .getDirectories()?.[0]
        ?.resolve("packages/package-with-cached-incompatible-native-module");

      pack = buildPackage(packagePath);
      assert.equal(pack.isCompatible(), false);
      assert.equal(pack.incompatibleModules[0].name, "native-module");
    });

    it("does not scan unused native bindings during JavaScript activation", async function (t) {
      const packagePath = lumine.project
        .getDirectories()[0]
        .resolve("packages/package-with-incompatible-native-module-loaded-conditionally");
      const pack = buildPackage(packagePath);
      const scan = t.mock.method(pack, "getNativeModuleDependencyPathsMap");
      await activatePackageObject(pack);
      assert.equal(pack.mainActivated, true);
      assert.equal(scan.mock.callCount(), 0);
      assert.equal(pack.isCompatible(), false);
      assert.equal(scan.mock.callCount(), 1);
    });

    it("allows JavaScript activation after an explicit diagnostic found an unused bad binding", async function (t) {
      const packagePath = lumine.project
        .getDirectories()[0]
        .resolve("packages/package-with-incompatible-native-module");

      t.mock.method(console, "warn", () => {});
      t.mock.method(lumine.notifications, "addFatalError", () => {});

      const pack = buildPackage(packagePath);
      assert.equal(pack.isCompatible(), false);
      await activatePackageObject(pack);

      assert.equal(pack.mainActivated, true);
      assert.equal(lumine.notifications.addFatalError.mock.callCount(), 0);
      assert.equal(console.warn.mock.callCount(), 0);
    });
  });

  describe("::activateMain()", function () {
    it("does not count asynchronous resource loading as activation time", async function (t) {
      const packagePath = lumine.project.getDirectories()[0].resolve("packages/package-with-main");
      const pack = buildPackage(packagePath);
      pack.load();

      const { promise: grammarLoad, resolve: resolveGrammar } = Promise.withResolvers();
      t.mock.method(pack, "loadGrammars", () => grammarLoad);

      const activation = pack.activateMain({
        generation: 1,
        signal: new AbortController().signal,
      });

      // A synchronous main module must finish its own timing before another
      // package gets a chance to run in the same initial activation batch.
      assert.equal(Number.isFinite(pack.activateTime), true);

      await Promise.resolve();
      await Promise.resolve();

      // The package activation prologue has completed while grammar discovery
      // is still pending, so its timing must already be available.
      assert.equal(Number.isFinite(pack.activateTime), true);

      resolveGrammar();
      await activation;
      await pack.deactivate();
    });

    it("activates the package's resources through the direct lifecycle", async function () {
      const packagePath = lumine.project
        .getDirectories()[0]
        .resolve("packages/package-with-provided-services");
      const pack = buildPackage(packagePath);
      pack.load();

      assert.equal(pack.activationDisposables, undefined);

      await activatePackageObject(pack);

      assert.equal(pack.mainActivated, true);
      assert.notEqual(pack.activationDisposables, undefined);

      let service;
      lumine.packages.serviceHub.consume("service-2", "^0.2.0", (value) => (service = value));
      assert.equal(service, "second-service");

      await pack.deactivate();
    });
  });

  describe("::rebuild()", function () {
    beforeEach(function (t) {
      lumine.packages.inventory.devMode = false;
      mockLocalStorage(t.mock);
    });

    afterEach(() => {
      return (lumine.packages.inventory.devMode = true);
    });

    it("returns a promise resolving to the results of `apm rebuild`", async (t) => {
      const packagePath = lumine.project
        .getDirectories()?.[0]
        ?.resolve("packages/package-with-index");

      const pack = buildPackage(packagePath);
      const rebuildCallbacks = [];
      t.mock.method(pack, "runRebuildProcess", (callback) => rebuildCallbacks.push(callback));

      const promise = pack.rebuild();
      rebuildCallbacks[0]({
        code: 0,
        stdout: "stdout output",
        stderr: "stderr output",
      });

      assert.deepEqual(await promise, {
        code: 0,
        stdout: "stdout output",
        stderr: "stderr output",
      });
    });

    it("persists build failures in local storage", function (t) {
      const packagePath = lumine.project
        .getDirectories()?.[0]
        ?.resolve("packages/package-with-index");
      const pack = buildPackage(packagePath);

      assert.equal(pack.isCompatible(), true);
      assert.equal(pack.getBuildFailureOutput(), null);

      const rebuildCallbacks = [];
      t.mock.method(pack, "runRebuildProcess", (callback) => rebuildCallbacks.push(callback));

      pack.rebuild();
      rebuildCallbacks[0]({ code: 13, stderr: "It is broken" });

      assert.equal(pack.getBuildFailureOutput(), "It is broken");
      assert.deepEqual(pack.getIncompatibleNativeModules(), []);
      assert.equal(pack.isCompatible(), false);

      // A different package instance has the same failure output (simulates reload)
      const pack2 = buildPackage(packagePath);
      assert.equal(pack2.getBuildFailureOutput(), "It is broken");

      // Clears the build failure after a successful build
      pack.rebuild();
      rebuildCallbacks[1]({ code: 0, stdout: "It worked" });

      assert.equal(pack.getBuildFailureOutput(), null);
      assert.equal(pack2.getBuildFailureOutput(), null);
    });
  });

  describe("::getNativeModuleDependencyPaths()", function () {
    const resolveFixture = () =>
      lumine.project
        .getDirectories()[0]
        .resolve("packages/package-with-native-and-plain-dependencies");

    beforeEach(function (t) {
      lumine.packages.inventory.devMode = false;
      mockLocalStorage(t.mock);
    });

    afterEach(() => {
      return (lumine.packages.inventory.devMode = true);
    });

    it("reports only the dependencies that actually ship native code", function () {
      const packagePath = resolveFixture();
      const paths = buildPackage(packagePath).getNativeModuleDependencyPaths();

      assert.ok(paths.includes(path.join(packagePath, "node_modules", "native-module")));
      assert.ok(!paths.includes(path.join(packagePath, "node_modules", "plain-module")));
    });

    it("finds native code inside a scoped dependency", function () {
      const packagePath = resolveFixture();
      const paths = buildPackage(packagePath).getNativeModuleDependencyPaths();

      assert.ok(
        paths.includes(path.join(packagePath, "node_modules", "@scope", "scoped-native-module")),
      );
    });

    it("reports every incompatible native module it finds, scoped or not", function () {
      const pack = buildPackage(resolveFixture());

      assert.equal(pack.isCompatible(), false);
      assert.deepEqual(pack.incompatibleModules.map((module) => module.name).sort(), [
        "native-module",
        "scoped-native-module",
      ]);
    });
  });

  describe("::checkCompatibility()", () => {
    const diagnostics = require("../../../src/packages/native-module-diagnostics");
    const folders = require("node:fs").promises;
    const fixture = () =>
      lumine.project
        .getDirectories()[0]
        .resolve("packages/package-with-native-and-plain-dependencies");

    beforeEach((t) => mockLocalStorage(t.mock));

    it("finds scoped and top-level bindings asynchronously and shares the result with later checks", async (t) => {
      const pack = buildPackage(fixture());
      const scan = t.mock.method(pack, "getNativeModuleDependencyPathsMap");
      const load = t.mock.method(diagnostics, "loadBinding", () => {
        throw new Error("test ABI mismatch");
      });
      assert.equal(await pack.checkCompatibility(), false);
      assert.equal(scan.mock.callCount(), 0);
      assert.equal(load.mock.callCount(), 2);
      assert.deepEqual(pack.incompatibleModules.map((m) => m.name).sort(), [
        "native-module",
        "scoped-native-module",
      ]);
      assert.equal(pack.isCompatible(), false);
      assert.equal(buildPackage(fixture()).isCompatible(), false);
      const second = buildPackage(fixture());
      assert.equal(await second.checkCompatibility(), false);
      assert.deepEqual(second.incompatibleModules, pack.incompatibleModules);
      assert.equal(load.mock.callCount(), 2);
    });

    it("invalidates a cached empty binding list when discovery is re-enabled", async (t) => {
      const pack = buildPackage(fixture());
      pack.metadata = { ...pack.metadata, _lumineModuleCache: { extensions: {} } };
      const load = t.mock.method(diagnostics, "loadBinding", () => {
        throw new Error("Missing ABI");
      });
      assert.equal(await pack.checkCompatibility(), true);
      assert.equal(load.mock.callCount(), 0);
      const fresh = buildPackage(fixture());
      assert.equal(await fresh.checkCompatibility(), false);
      assert.equal(load.mock.callCount(), 2);
    });

    it("discovers nested scoped dependencies and stops at an already visited linked tree", async (t) => {
      const directory = globalThis.createTempDirectory("nested-bindings-");
      const modules = path.join(directory, "node_modules");
      const nested = path.join(modules, "parent", "node_modules", "@scope", "child");
      const cycle = path.join(nested, "node_modules");
      const release = path.join(nested, "build", "Release");
      const binding = path.join(release, "native.node");
      fs.mkdirSync(release, { recursive: true });
      fs.mkdirSync(cycle, { recursive: true });
      fs.writeFileSync(binding, "");
      fs.writeFileSync(
        path.join(directory, "package.json"),
        '{"name":"nested","version":"1.0.0","main":"index.js"}',
      );
      fs.writeFileSync(path.join(directory, "index.js"), "");
      fs.writeFileSync(
        path.join(nested, "package.json"),
        '{"name":"@scope/child","version":"2.3.4"}',
      );
      const resolve = folders.realpath;
      t.mock.method(folders, "realpath", (location) =>
        resolve(location === cycle ? modules : location),
      );
      const list = t.mock.method(folders, "readdir");
      const load = t.mock.method(diagnostics, "loadBinding", () => {
        throw new Error("Fixture load failure");
      });
      const pack = buildPackage(directory);
      assert.equal(await pack.checkCompatibility(), false);
      assert.deepEqual(globalThis.callArgs(load), [[binding]]);
      assert.equal(pack.incompatibleModules[0].version, "2.3.4");
      assert.ok(!list.mock.calls.some((call) => call.arguments[0] === cycle));
    });

    it("does not turn a failed directory read into a clean report or a cached result", async (t) => {
      const pack = buildPackage(fixture());
      const read = folders.readdir;
      t.mock.method(folders, "readdir", (directory, options) => {
        if (directory === path.join(pack.path, "node_modules"))
          throw Object.assign(new Error("Fixture read failed"), { code: "EACCES" });
        return read(directory, options);
      });
      await assert.rejects(pack.checkCompatibility(), /Fixture read failed/);
      assert.equal(pack.compatible, undefined);
      assert.equal(
        global.localStorage.getItem(pack.getIncompatibleNativeModulesStorageKey()),
        null,
      );
    });

    it("cancels a pending directory walk before binding loads or memo writes", async (t) => {
      const pack = buildPackage(fixture());
      const started = Promise.withResolvers();
      const gate = Promise.withResolvers();
      const read = folders.readdir;
      t.mock.method(folders, "readdir", async (directory, options) => {
        if (directory === path.join(pack.path, "node_modules")) {
          started.resolve();
          await gate.promise;
        }
        return read(directory, options);
      });
      const load = t.mock.method(diagnostics, "loadBinding", () => {});
      const controller = new AbortController();
      const result = pack.checkCompatibility({ signal: controller.signal });
      await started.promise;
      controller.abort();
      gate.resolve();
      await assert.rejects(result, { name: "AbortError" });
      assert.equal(load.mock.callCount(), 0);
      assert.equal(pack.compatible, undefined);
      assert.equal(
        global.localStorage.getItem(pack.getIncompatibleNativeModulesStorageKey()),
        null,
      );
      assert.equal(await pack.checkCompatibility(), true);
      assert.equal(load.mock.callCount(), 2);
    });

    it("does not restore a stale result if a rebuild completed during inspection", async (t) => {
      const pack = buildPackage(fixture());
      const gate = Promise.withResolvers();
      const inspect = t.mock.method(diagnostics, "inspect", async () => ({
        signature: 1,
        modules: [],
      }));
      inspect.mock.mockImplementationOnce(() => gate.promise);
      const result = pack.checkCompatibility();
      t.mock.method(pack, "runRebuildProcess", (done) => done({ code: 0, stderr: "" }));
      await pack.rebuild();
      gate.resolve({ signature: 1, modules: [{ name: "outdated", error: "old binary" }] });
      assert.equal(await result, true);
      assert.equal(inspect.mock.callCount(), 2);
      assert.deepEqual(pack.incompatibleModules, []);
    });

    it("does not execute JS entry points supplied in place of a cached binary", async () => {
      const directory = globalThis.createTempDirectory("native-cache-");
      const relative = "node_modules/example/build/Release/missing.node";
      const dep = path.join(directory, "node_modules", "example");
      fs.mkdirSync(path.join(dep, "build", "Release"), { recursive: true });
      fs.writeFileSync(
        path.join(directory, "package.json"),
        JSON.stringify({
          name: "diagnostic-test",
          version: "1.0.0",
          main: "index.js",
          _lumineModuleCache: { extensions: { ".node": [relative] } },
        }),
      );
      fs.writeFileSync(path.join(directory, "index.js"), "");
      const marker = path.join(directory, "unexpected.txt");
      const source = `require("node:fs").writeFileSync(${JSON.stringify(marker)},"loaded");`;
      fs.writeFileSync(path.join(dep, "index.js"), source);
      fs.writeFileSync(path.join(directory, relative + ".js"), source);
      fs.writeFileSync(path.join(dep, "package.json.js"), source);
      const pack = buildPackage(directory);
      assert.equal(await pack.checkCompatibility(), false);
      assert.equal(pack.incompatibleModules[0].name, "example");
      assert.equal(fs.existsSync(marker), false);
      global.localStorage.removeItem(pack.getIncompatibleNativeModulesStorageKey());
      assert.equal(buildPackage(directory).isCompatible(), false);
      assert.equal(fs.existsSync(marker), false);
    });

    it("rejects cache entries outside the package before requiring anything", async (t) => {
      const pack = buildPackage(fixture());
      pack.metadata = {
        ...pack.metadata,
        _lumineModuleCache: { extensions: { ".node": ["../outside.node"] } },
      };
      const load = t.mock.method(diagnostics, "loadBinding", () => {});
      await assert.rejects(pack.checkCompatibility(), /Invalid cached native binding/);
      assert.equal(load.mock.callCount(), 0);
      assert.equal(pack.compatible, undefined);
    });
  });

  describe("::getIncompatibleNativeModules()", function () {
    const resolveFixture = () =>
      lumine.project
        .getDirectories()[0]
        .resolve("packages/package-with-native-and-plain-dependencies");

    beforeEach(function (t) {
      lumine.packages.inventory.devMode = false;
      mockLocalStorage(t.mock);
    });

    afterEach(() => {
      return (lumine.packages.inventory.devMode = true);
    });

    it("does not walk the dependency tree again for a later package instance", function (t) {
      const packagePath = resolveFixture();
      const first = buildPackage(packagePath);
      const expected = first.getIncompatibleNativeModules();
      assert.equal(expected.length, 2);

      // A fresh instance stands in for the next window opening the same package.
      const second = buildPackage(packagePath);
      t.mock.method(second, "getNativeModuleDependencyPathsMap");

      assert.deepEqual(
        second
          .getIncompatibleNativeModules()
          .map((module) => module.name)
          .sort(),
        ["native-module", "scoped-native-module"],
      );
      assert.equal(second.getNativeModuleDependencyPathsMap.mock.callCount(), 0);
    });

    it("walks the tree again when the memo was written for a different tree", function (t) {
      const packagePath = resolveFixture();
      const pack = buildPackage(packagePath);
      pack.getIncompatibleNativeModules();

      global.localStorage.setItem(
        pack.getIncompatibleNativeModulesStorageKey(),
        JSON.stringify({ signature: -1, incompatibleNativeModules: [] }),
      );

      const rescanned = buildPackage(packagePath);
      t.mock.method(rescanned, "getNativeModuleDependencyPathsMap");

      assert.equal(rescanned.getIncompatibleNativeModules().length, 2);
      assert.notEqual(rescanned.getNativeModuleDependencyPathsMap.mock.callCount(), 0);
    });

    it("walks the tree again when the memo is unreadable", function () {
      const packagePath = resolveFixture();
      const pack = buildPackage(packagePath);
      global.localStorage.setItem(pack.getIncompatibleNativeModulesStorageKey(), "not json");

      assert.equal(pack.getIncompatibleNativeModules().length, 2);
    });

    it("keys the memo on the ABI the answer was computed for", function () {
      const pack = buildPackage(resolveFixture());
      assert.ok(pack.getIncompatibleNativeModulesStorageKey().includes(process.versions.modules));
    });

    it("discards the memo when the package is rebuilt", function (t) {
      const pack = buildPackage(resolveFixture());
      pack.getIncompatibleNativeModules();
      assert.notEqual(
        global.localStorage.getItem(pack.getIncompatibleNativeModulesStorageKey()),
        null,
      );

      const rebuildCallbacks = [];
      t.mock.method(pack, "runRebuildProcess", (callback) => rebuildCallbacks.push(callback));
      pack.rebuild();
      rebuildCallbacks[0]({ code: 0, stdout: "It worked" });

      assert.equal(
        global.localStorage.getItem(pack.getIncompatibleNativeModulesStorageKey()),
        null,
      );
    });
  });

  describe("theme", function () {
    let editorElement, theme;

    beforeEach(function () {
      editorElement = document.createElement("lumine-text-editor");
      globalThis.attachToDOM(editorElement);
    });

    afterEach(async () => {
      if (theme != null) {
        await theme.deactivate();
      }
    });

    describe("when the theme contains a single style file", function () {
      it("loads and applies css", async function () {
        assert.notEqual(getComputedStyle(editorElement).paddingBottom, "1234px");
        const themePath = lumine.project
          .getDirectories()[0]
          ?.resolve("packages/theme-with-index-css");
        theme = buildThemePackage(themePath);
        await activatePackageObject(theme);
        assert.equal(getComputedStyle(editorElement).paddingTop, "1234px");
      });

      it("loads and applies a stylesheet at the theme root", async function () {
        assert.notEqual(getComputedStyle(editorElement).paddingBottom, "1234px");
        const themePath = lumine.project
          .getDirectories()[0]
          ?.resolve("packages/theme-with-index-at-root");
        theme = buildThemePackage(themePath);
        await activatePackageObject(theme);
        assert.equal(getComputedStyle(editorElement).paddingTop, "4321px");
      });
    });

    describe("when the theme contains a package.json file", () => {
      it("loads and applies stylesheets from package.json in the correct order", async function () {
        assert.notEqual(getComputedStyle(editorElement).paddingTop, "101px");
        assert.notEqual(getComputedStyle(editorElement).paddingRight, "102px");
        assert.notEqual(getComputedStyle(editorElement).paddingBottom, "103px");

        const themePath = lumine.project
          .getDirectories()[0]
          ?.resolve("packages/theme-with-package-file");
        theme = buildThemePackage(themePath);
        await activatePackageObject(theme);
        assert.equal(getComputedStyle(editorElement).paddingTop, "101px");
        assert.equal(getComputedStyle(editorElement).paddingRight, "102px");
        assert.equal(getComputedStyle(editorElement).paddingBottom, "103px");
      });
    });

    describe("when the theme does not contain a package.json file and is a directory", () => {
      it("loads all stylesheet files in the directory", async function () {
        assert.notEqual(getComputedStyle(editorElement).paddingTop, "10px");
        assert.notEqual(getComputedStyle(editorElement).paddingRight, "20px");
        assert.notEqual(getComputedStyle(editorElement).paddingBottom, "30px");

        const themePath = lumine.project
          .getDirectories()[0]
          ?.resolve("packages/theme-without-package-file");
        theme = buildThemePackage(themePath);
        await activatePackageObject(theme);
        assert.equal(getComputedStyle(editorElement).paddingTop, "10px");
        assert.equal(getComputedStyle(editorElement).paddingRight, "20px");
        assert.equal(getComputedStyle(editorElement).paddingBottom, "30px");
      });
    });

    describe("reloading a theme", function () {
      beforeEach(async function () {
        const themePath = lumine.project
          .getDirectories()[0]
          ?.resolve("packages/theme-with-package-file");
        theme = buildThemePackage(themePath);
        await activatePackageObject(theme);
      });

      it("reloads without readding to the stylesheets list", function () {
        assert.equal(theme.getStylesheetPaths().length, 3);
        theme.reloadStylesheets();
        assert.equal(theme.getStylesheetPaths().length, 3);
      });
    });

    describe("events", function () {
      beforeEach(async function () {
        const themePath = lumine.project
          .getDirectories()[0]
          ?.resolve("packages/theme-with-package-file");
        theme = buildThemePackage(themePath);
        await activatePackageObject(theme);
      });

      it("deactivated event fires on .deactivate()", async function (t) {
        let spy = t.mock.fn();
        theme.onDidDeactivate(spy);
        await theme.deactivate();
        assert.notEqual(spy.mock.callCount(), 0);
      });
    });
  });

  describe(".loadMetadata()", function () {
    let [packagePath, metadata] = [];

    beforeEach(function () {
      packagePath = lumine.project
        .getDirectories()[0]
        ?.resolve("packages/package-with-different-directory-name");
      metadata = lumine.packages.loadPackageMetadata(packagePath, true);
    });

    it("uses the package name defined in package.json", () => {
      return assert.equal(metadata.name, "package-with-a-totally-different-name");
    });
  });

  describe("teardown failures", function () {
    it("attempts main, config, initialization and event cleanup after resource cleanup fails", async function (t) {
      const packagePath = lumine.project
        .getDirectories()[0]
        .resolve("packages/package-with-view-providers");
      const pack = buildPackage(packagePath);
      pack.load();
      pack.requireMainModule();
      const resourceError = new Error("Resource cleanup failed");
      const keymapError = new Error("Keymap cleanup failed");
      const mainError = new Error("Main cleanup failed");
      const configError = new Error("Config cleanup failed");
      const initializationError = new Error("Initialization cleanup failed");
      const laterCleanup = t.mock.fn();
      const deactivated = t.mock.fn();
      t.mock.method(pack.mainModule, "initialize", (context) => {
        context.subscriptions.add(
          new Disposable(() => {
            throw initializationError;
          }),
          new Disposable(laterCleanup),
        );
      });
      t.mock.method(pack.mainModule, "deactivate", () => {
        assert.equal(pack.activationDisposables, null);
        assert.equal(pack.keymapDisposables, null);
        throw mainError;
      });
      pack.mainModule.deactivateConfig = t.mock.fn(() => Promise.reject(configError));
      pack.activateMain({ signal: new AbortController().signal });
      await pack.resourceLoadPromise;
      pack.activationDisposables.add(
        new Disposable(() => {
          throw resourceError;
        }),
      );
      pack.keymapDisposables.add(
        new Disposable(() => {
          throw keymapError;
        }),
      );
      pack.onDidDeactivate(deactivated);

      let failure;
      try {
        await pack.deactivate();
      } catch (error) {
        failure = error;
      }

      assert.deepEqual(failure.errors, [
        resourceError,
        keymapError,
        mainError,
        configError,
        initializationError,
      ]);
      assert.equal(failure.cause, resourceError);
      assert.equal(pack.mainModule.deactivate.mock.callCount(), 1);
      assert.equal(pack.mainModule.deactivateConfig.mock.callCount(), 1);
      assert.equal(laterCleanup.mock.callCount(), 1);
      assert.equal(deactivated.mock.callCount(), 1);
      assert.equal(pack.mainInitialized, false);
      assert.equal(pack.mainActivated, false);
      assert.equal(pack.initializationDisposables, null);
      pack.unload();
    });

    it("removes view proxies, schema and module cache after a deserializer disposer fails", async function (t) {
      const packagePath = lumine.project
        .getDirectories()[0]
        .resolve("packages/package-with-view-providers");
      const pack = buildPackage(packagePath);
      pack.load();
      pack.requireMainModule();
      pack.mainModule.config = { cleanupFlag: { type: "boolean", default: true } };
      pack.initializeIfNeeded();
      await pack.settingsPromise;
      const modulePath =
        require.resolve("../../../spec/fixtures/packages/package-with-view-providers");
      const primary = new Error("Deserializer cleanup failed");
      const viewCleanup = t.mock.fn();
      pack.deserializerDisposables.add(
        new Disposable(() => {
          assert.equal(pack.deserializerDisposables, null);
          assert.equal(pack.viewProviderDisposables, null);
          throw primary;
        }),
      );
      pack.viewProviderDisposables.add(new Disposable(viewCleanup));
      let failure;
      try {
        pack.unload();
      } catch (error) {
        failure = error;
      }

      assert.equal(failure, primary);
      assert.equal(viewCleanup.mock.callCount(), 1);
      assert.equal(
        lumine.deserializers.deserialize({
          deserializer: "DeserializerFromPackageWithViewProviders",
        }),
        undefined,
      );
      assert.throws(() => lumine.views.getView({ worksWithViewProvider1: true }));
      assert.equal(Object.hasOwn(lumine.config.schema.properties, pack.name), false);
      assert.equal(require.cache[modulePath], undefined);
      assert.equal(pack.moduleCacheRegistered, false);
      assert.doesNotThrow(() => pack.unload());
    });
  });

  describe("the initialize() hook", function () {
    it("shares scoped storage handles with the single activation context", async function (t) {
      const packagePath = lumine.project
        .getDirectories()[0]
        .resolve("packages/package-with-view-providers");
      const pack = buildPackage(packagePath);
      pack.load();
      pack.requireMainModule();
      const initialize = t.mock.method(pack.mainModule, "initialize");
      const activate = t.mock.method(pack.mainModule, "activate");
      try {
        pack.activateMain({ signal: new AbortController().signal });
        await pack.resourceLoadPromise;
        assert.equal(initialize.mock.calls.at(-1).arguments.length, 1);
        assert.equal(activate.mock.calls.at(-1).arguments.length, 1);
        const initialized = initialize.mock.calls.at(-1).arguments[0];
        const activated = activate.mock.calls.at(-1).arguments[0];
        assert.equal(activated, initialized);
        const storage = lumine.packages.storage.forPackage(pack.name);
        assert.equal(initialized.globalState, activated.globalState);
        assert.equal(initialized.workspaceState, activated.workspaceState);
        assert.equal(initialized.globalState, storage.globalState);
        assert.equal(initialized.workspaceState, storage.workspaceState);
        assert.equal(initialized.storage, undefined);
        assert.equal(activated.storage, undefined);
        assert.equal(initialized.subscriptions, activated.subscriptions);
        assert.equal(initialized.hooks, activated.hooks);
        assert.equal(activated.signal.aborted, false);
        assert.equal(typeof initialized.globalState.update, "function");
        assert.equal(typeof initialized.globalState.mutate, "function");
        assert.equal(typeof initialized.workspaceState.observe, "function");
      } finally {
        await pack.deactivate();
        pack.unload();
      }
    });

    for (const legacyHook of ["serialize", "restoreState"]) {
      it(`rejects the legacy ${legacyHook} hook instead of treating preferences as recovery data`, function () {
        const packagePath = lumine.project
          .getDirectories()[0]
          .resolve("packages/package-with-view-providers");
        const pack = buildPackage(packagePath);
        pack.load();
        pack.requireMainModule();
        pack.mainModule[legacyHook] = () => ({});
        try {
          assert.throws(
            () => pack.initializeIfNeeded(),
            (error) => error instanceof TypeError && /must use scoped storage/.test(error.message),
          );
          assert.equal(pack.mainInitialized, false);
        } finally {
          delete pack.mainModule[legacyHook];
          pack.unload();
        }
      });
    }

    it("requires a recovery reader whenever a package provides a recovery writer", function () {
      const packagePath = lumine.project
        .getDirectories()[0]
        .resolve("packages/package-with-view-providers");
      const pack = buildPackage(packagePath);
      pack.load();
      pack.requireMainModule();
      pack.mainModule.serializeSessionState = () => ({});
      try {
        assert.throws(
          () => pack.initializeIfNeeded(),
          (error) =>
            error instanceof TypeError && /requires restoreSessionState/.test(error.message),
        );
        assert.equal(pack.mainInitialized, false);
      } finally {
        delete pack.mainModule.serializeSessionState;
        pack.unload();
      }
    });

    it("preserves the initialize failure while finishing every subscription cleanup", async function (t) {
      const packagePath = lumine.project
        .getDirectories()[0]
        .resolve("packages/package-with-view-providers");
      const pack = buildPackage(packagePath);
      pack.load();
      pack.requireMainModule();
      const primary = Object.freeze(new Error("Initialization failed"));
      const cleanup = new Error("Initialization subscription failed");
      const lateHook = t.mock.fn();
      const laterCleanup = t.mock.fn();
      t.mock.method(pack.mainModule, "initialize", (context) => {
        context.subscriptions.add(
          new Disposable(() => {
            assert.equal(pack.initializationDisposables, null);
            assert.equal(pack.hooks, null);
            context.hooks.on("spec:after-failed-initialize", lateHook);
            throw cleanup;
          }),
          new Disposable(laterCleanup),
        );
        throw primary;
      });
      let failure;
      try {
        pack.initializeIfNeeded();
      } catch (error) {
        failure = error;
      }

      assert.deepEqual(failure.errors, [primary, cleanup]);
      assert.equal(failure.cause, primary);
      assert.equal(laterCleanup.mock.callCount(), 1);
      assert.equal(pack.mainInitialized, false);
      await lumine.packages.hooks.trigger("spec:after-failed-initialize");
      assert.equal(lateHook.mock.callCount(), 0);
      pack.unload();
    });

    it("preserves an initialize failure if the error reporter also fails", function (t) {
      const packagePath = lumine.project
        .getDirectories()[0]
        .resolve("packages/package-with-view-providers");
      const pack = buildPackage(packagePath);
      pack.load();
      pack.requireMainModule();
      const primary = Object.freeze(new Error("Initialization failed"));
      const reporting = new Error("Notification failed");
      t.mock.method(pack.mainModule, "initialize", () => {
        throw primary;
      });
      t.mock.method(pack, "handleError", () => {
        throw reporting;
      });
      let failure;
      try {
        pack.initializeForExternalUse("spec");
      } catch (error) {
        failure = error;
      }
      assert.deepEqual(failure.errors, [primary, reporting]);
      assert.equal(failure.cause, primary);
      pack.unload();
    });

    it("gets called when the package is activated", async function (t) {
      const packagePath = lumine.project
        .getDirectories()[0]
        .resolve("packages/package-with-deserializers");
      const pack = buildPackage(packagePath);
      pack.requireMainModule();
      const { mainModule } = pack;
      t.mock.method(mainModule, "initialize", () => {});
      assert.equal(mainModule.initialize.mock.callCount(), 0);
      await activatePackageObject(pack);
      assert.notEqual(mainModule.initialize.mock.callCount(), 0);
      assert.equal(mainModule.initialize.mock.callCount(), 1);
    });

    it("gets called when a deserializer is used", function (t) {
      const packagePath = lumine.project
        .getDirectories()[0]
        .resolve("packages/package-with-deserializers");
      const pack = buildPackage(packagePath);
      pack.requireMainModule();
      const { mainModule } = pack;
      t.mock.method(mainModule, "initialize", () => {});
      mainModule.config = {
        restoredFlag: { type: "boolean", default: true },
      };
      pack.load();
      assert.equal(mainModule.initialize.mock.callCount(), 0);
      lumine.deserializers.deserialize({ deserializer: "Deserializer1", a: "b" });
      assert.notEqual(mainModule.initialize.mock.callCount(), 0);
      assert.equal(lumine.config.get("package-with-deserializers.restoredFlag"), true);
      delete mainModule.config;
    });
  });
});
