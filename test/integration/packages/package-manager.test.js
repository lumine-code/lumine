const { describe, beforeEach, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const Package = require("../../../src/packages/package");
const PackageManager = require("../../../src/packages/package-manager");
const fs = require("@lumine-code/fs-plus");
const { Disposable } = require("lumine");

describe("PackageManager", () => {
  it("measures entrypoint loading separately from later initialization", (t) => {
    let now = 0;
    t.mock.method(window.performance, "now", () => now);
    const pack = {
      name: "startup-timing-spec",
      measure: Package.prototype.measure,
      requireMainModule: () => {
        now += 9;
      },
      initializeForExternalUse: () => {
        now += 23;
      },
    };
    const manager = {
      initialPackagesLoaded: true,
      getLoadedPackagesForTypes: () => [pack],
      isPackageDisabled: () => false,
      config: { transact: (callback) => callback() },
      emitter: { emit() {} },
    };
    PackageManager.prototype.initializePackages.call(manager);
    assert.equal(pack.mainModuleLoadTime, 9);
    assert.equal(now, 32);
  });

  describe("initial package failure isolation", () => {
    let directory, packs, originalFlags;
    beforeEach((t) => {
      directory = globalThis.createTempDirectory("native-bootstrap-isolation");
      assert.equal(
        fs.realpathSync(path.dirname(directory)),
        fs.realpathSync(lumine.getConfigDirPath()),
      );
      assert.ok(path.basename(directory).startsWith("native-bootstrap-isolation"));
      packs = [];
      originalFlags = {
        initialPackagesLoaded: lumine.packages.initialPackagesLoaded,
        initialPackagesInitialized: lumine.packages.initialPackagesInitialized,
      };
      lumine.packages.initialPackagesLoaded = true;
      lumine.packages.initialPackagesInitialized = false;
      t.mock.method(lumine.packages, "getLoadedPackagesForTypes", () => packs);
      t.mock.method(lumine.window, "isSpecMode", () => false);
    });
    afterEach(async () => {
      try {
        for (const pack of packs) await lumine.packages.unloadPackage(pack.name);
      } finally {
        Object.assign(lumine.packages, originalFlags);
      }
    });
    function createPackage(name, source, metadata = {}) {
      const root = path.join(directory, name);
      fs.makeTreeSync(root);
      fs.writeFileSync(
        path.join(root, "package.json"),
        JSON.stringify({
          name,
          version: "1.0.0",
          main: "main.js",
          engines: { lumine: "^1.0.0" },
          ...metadata,
        }),
      );
      fs.writeFileSync(path.join(root, "main.js"), source);
      const pack = lumine.packages.loadPackage(root);
      packs.push(pack);
      return pack;
    }
    it("withdraws early directory providers from packages that fail initialization", (t) => {
      const manager = lumine.packages;
      const service = "project.directory-provider";
      const release = t.mock.fn();
      const subscription = manager.serviceHub.consume(
        service,
        "^1.0.0",
        () => new Disposable(release),
      );
      try {
        const pack = createPackage(
          "startup-failed-directory",
          `module.exports = {
            provideDirectory() { return { directoryForURISync() { return null; } }; },
            initialize() { throw new Error("Cannot initialize directory provider"); }
          };`,
          { providedServices: { [service]: { versions: { "1.0.0": "provideDirectory" } } } },
        );
        assert.equal(manager.serviceHub.hasProvider(service, "^1.0.0"), true);
        manager.initializePackages();
        assert.equal(pack.loadError.message, "Cannot initialize directory provider");
        assert.equal(manager.serviceHub.hasProvider(service, "^1.0.0"), false);
        assert.equal(release.mock.callCount(), 1);
      } finally {
        subscription.dispose();
      }
    });

    for (const phase of ["entrypoint", "initialize", "activate"]) {
      it(`isolates an actual native binding failure during ${phase} and starts the remaining packages`, async (t) => {
        const nativeRequire = 'require("./node_modules/unused-native/build/Release/binding.node");';
        const partialCommand = "spec:native-partial-" + phase;
        const deserializerName = "StartupBadNative-" + phase;
        const addViewProvider = t.mock.method(lumine.views, "addViewProvider");
        const bad = createPackage(
          "startup-bad-native-" + phase,
          phase === "entrypoint"
            ? nativeRequire
            : `module.exports = {
            ${phase}({subscriptions}) {
              subscriptions.add(lumine.commands.add("lumine-workspace", {${JSON.stringify(partialCommand)}() {}}));
              ${nativeRequire}
            },
            deserialize() { return { restored: true }; },
            provideView() { return document.createElement("div"); },
            deactivate() { this.deactivated = true; }
          };`,
          {
            deserializers: { [deserializerName]: "deserialize" },
            viewProviders: ["provideView"],
          },
        );
        const provideView = addViewProvider.mock.calls.at(-1).arguments[0];
        const nativeRoot = path.join(bad.path, "node_modules", "unused-native");
        fs.makeTreeSync(path.join(nativeRoot, "build", "Release"));
        fs.writeFileSync(
          path.join(nativeRoot, "package.json"),
          '{"name":"unused-native","version":"1.0.0"}',
        );
        fs.writeFileSync(
          path.join(nativeRoot, "build", "Release", "binding.node"),
          "Invalid native fixture.",
        );
        const healthy = createPackage(
          "startup-healthy-" + phase,
          `module.exports = {
          initialize() { this.initialized = true; }, activate() { this.activated = true; }
        };`,
        );
        const notified = t.mock.fn();
        const subscription = lumine.notifications.onDidAddNotification(notified);
        try {
          assert.doesNotThrow(() => lumine.packages.initializePackages());
          assert.equal(Number.isFinite(bad.mainModuleLoadTime), true);
          await assert.doesNotReject(Promise.all(lumine.packages.activatePackages(packs)));
          const failure = phase === "activate" ? bad.activationError : bad.loadError;
          assert.equal(failure.code, "ERR_DLOPEN_FAILED");
          if (phase !== "activate") {
            assert.equal(
              lumine.deserializers.deserialize({ deserializer: deserializerName }),
              undefined,
            );
            assert.equal(provideView({}), undefined);
            assert.equal(bad.loadError, failure);
          }
          assert.equal(lumine.packages.isPackageActive(bad.name), false);
          assert.equal(lumine.packages.getPackageLifecycleState(bad.name), "loaded");
          assert.equal(lumine.packages.isPackageActive(healthy.name), true);
          assert.equal(healthy.mainModule.initialized, true);
          assert.equal(healthy.mainModule.activated, true);
          assert.equal(
            lumine.commands
              .findCommands({ target: lumine.workspace.getElement() })
              .some(({ name }) => name === partialCommand),
            false,
          );
          assert.equal(notified.mock.callCount(), 1);
          assert.equal(notified.mock.calls[0].arguments[0].options.packageName, bad.name);
          await assert.rejects(
            lumine.packages.activatePackage(bad.name),
            phase === "activate" ? { code: "ERR_DLOPEN_FAILED" } : (error) => error === failure,
          );
          assert.equal(lumine.packages.isPackageActive(healthy.name), true);
          assert.equal(notified.mock.callCount(), phase === "activate" ? 2 : 1);
        } finally {
          subscription.dispose();
        }
      });
    }
  });

  it("completes reset after a service cleanup error and unloads every package", async (t) => {
    const primary = new Error("Service cleanup failed during reset");
    const provider = await lumine.packages.activatePackage("package-with-provided-services");
    const consumer = lumine.packages.loadPackage("package-with-consumed-services");
    consumer.requireMainModule();
    const cleanup = t.mock.fn(() => {
      throw primary;
    });
    t.mock.method(consumer.mainModule, "consumeFirstServiceV4", () => new Disposable(cleanup));
    await lumine.packages.activatePackage(consumer.name);
    t.mock.method(provider.mainModule, "deactivate");
    t.mock.method(consumer.mainModule, "deactivate");
    const oldHook = t.mock.fn();
    lumine.packages.hooks.on("spec:after-package-reset", oldHook);

    await assert.rejects(lumine.packages.reset(), (thrown) => thrown === primary);

    assert.equal(cleanup.mock.callCount(), 1);
    assert.equal(provider.mainModule.deactivate.mock.callCount(), 1);
    assert.equal(consumer.mainModule.deactivate.mock.callCount(), 1);
    assert.deepEqual(lumine.packages.getLoadedPackages(), []);
    assert.deepEqual(lumine.packages.getActivePackages(), []);
    assert.equal(lumine.packages.serviceHub.hasProvider("service-1", "^0.4.1"), false);
    assert.equal(provider.lifecycleState, "unloaded");
    assert.equal(consumer.lifecycleState, "unloaded");
    await lumine.packages.hooks.trigger("spec:after-package-reset");
    assert.equal(oldHook.mock.callCount(), 0);
  });

  describe("initialize", () => {
    const configDirPath = path.join("~", "someConfig");
    function createManager(devMode) {
      const manager = new PackageManager({});
      manager.initialize(
        devMode
          ? { configDirPath, resourcePath: path.join("~", "lumine"), devMode }
          : { configDirPath },
      );
      return manager;
    }
    it("adds regular package path", () => {
      const manager = createManager(false);
      assert.equal(manager.packageDirPaths.length, 1);
      assert.equal(manager.packageDirPaths[0], path.join(configDirPath, "packages"));
    });

    it("adds the dev package path in dev mode; bundled packages come from node_modules", () => {
      const manager = createManager(true);
      assert.equal(manager.packageDirPaths.length, 2);
      assert.ok(manager.packageDirPaths.includes(path.join(configDirPath, "packages")));
      assert.ok(manager.packageDirPaths.includes(path.join(configDirPath, "packages-dev")));
    });

    it("orders package paths so dev packages shadow user packages", () => {
      const manager = createManager(true);
      assert.deepEqual(manager.packageDirPaths, [
        path.join(configDirPath, "packages-dev"),
        path.join(configDirPath, "packages"),
      ]);
      assert.deepEqual(
        manager.packageDirPaths.map((p) => manager.inventory.getPackageDirTier(p)),
        ["dev", "installed"],
      );
    });
  });

  describe("::loadPackages()", () => {
    beforeEach((t) => {
      return t.mock.method(lumine.packages, "loadAvailablePackage", () => {});
    });

    afterEach(async () => {
      await lumine.packages.deactivatePackages();
      await lumine.packages.unloadPackages();
    });

    it("sets hasLoadedInitialPackages", () => {
      assert.equal(lumine.packages.hasLoadedInitialPackages(), false);
      lumine.packages.loadPackages();
      assert.equal(lumine.packages.hasLoadedInitialPackages(), true);
    });

    it("shares the completed asynchronous inventory with synchronous startup lookups", async (t) => {
      const manager = lumine.packages;
      const scan = t.mock.method(manager.inventory, "scanAvailablePackages");
      manager.loadAvailablePackage.mock.mockImplementation(() => {
        assert.ok(manager.getAvailablePackage("status-bar"));
        assert.equal(manager.getAvailablePackage("no-such-theme"), undefined);
      });
      await manager.loadInitialPackages();
      assert.ok(manager.loadAvailablePackage.mock.callCount() > 0);
      assert.equal(scan.mock.callCount(), 0);
      assert.equal(manager.inventory.availablePackageIndex, null);
    });

    it("reuses its package index for lookups made while packages load", async (t) => {
      const scan = t.mock.method(lumine.packages.inventory, "scanAvailablePackages");
      lumine.packages.loadAvailablePackage.mock.mockImplementation(() => {
        assert.notEqual(lumine.packages.getAvailablePackage("status-bar"), undefined);
        assert.equal(lumine.packages.getAvailablePackage("definitely-not-a-package"), undefined);
      });

      lumine.packages.loadPackages();

      assert.equal(scan.mock.callCount(), 1);
      await Promise.resolve();
      assert.equal(lumine.packages.inventory.availablePackageIndex, null);
    });
  });

  describe("::activate()", () => {
    beforeEach((t) => {
      t.mock.method(lumine.window, "isSpecMode", () => false);
      const names = ["package-with-main", "package-with-index", "theme-with-package-file"];
      const available = names.map((name) => lumine.packages.getAvailablePackage(name));
      t.mock.method(lumine.packages, "getAvailablePackages", () => available);
      lumine.packages.loadPackages();
      assert.equal(lumine.packages.getLoadedPackages().length, names.length);
    });

    afterEach(async () => {
      await lumine.packages.deactivatePackages();
      await lumine.packages.unloadPackages();
    });

    it("sets hasActivatedInitialPackages", async (t) => {
      t.mock.method(lumine.styles, "getUserStyleSheetPath", () => null);
      t.mock.method(lumine.packages, "activatePackages", () => {});
      assert.equal(lumine.packages.hasActivatedInitialPackages(), false);

      await lumine.packages.activate();
      assert.equal(lumine.packages.hasActivatedInitialPackages(), true);
    });

    it("activates all the packages, and none of the themes", async (t) => {
      const packageActivator = t.mock.method(lumine.packages, "activatePackages", () => {});
      const themeActivator = t.mock.method(lumine.themes, "activatePackages", () => {});

      await lumine.packages.activate();

      assert.notEqual(packageActivator.mock.callCount(), 0);
      assert.notEqual(themeActivator.mock.callCount(), 0);

      const packages = packageActivator.mock.calls.at(-1).arguments[0];
      assert.equal(packages.length, 2);
      for (const pack of packages) {
        assert.equal(pack.getType(), "lumine");
      }

      const themes = themeActivator.mock.calls.at(-1).arguments[0];
      assert.equal(themes.length, 1);
      assert.equal(themes[0].getType(), "theme");
    });

    it("calls callbacks registered with ::onDidActivateInitialPackages", async (t) => {
      const notified = t.mock.fn();
      const subscription = lumine.packages.onDidActivateInitialPackages(notified);
      t.after(() => subscription.dispose());
      const package1 = lumine.packages.loadPackage("package-with-main");
      const package2 = lumine.packages.loadPackage("package-with-index");
      const package3 = lumine.packages.loadPackage("package-with-main");
      assert.equal(package3, package1);
      const packages = [package1, package2, package3];
      t.mock.method(lumine.packages, "getLoadedPackages", () => packages);
      t.mock.method(lumine.themes, "activatePackages", () => {});

      await lumine.packages.activate();

      assert.equal(notified.mock.callCount(), 1);
      lumine.packages.getLoadedPackages.mock.restore();
      const active = lumine.packages.getActivePackages();
      for (const pack of packages) assert.ok(active.includes(pack));
    });
  });

  describe("::reorderActivePackages()", () => {
    it("resolves the current lifecycle generation instead of retaining a stale object", async () => {
      const pack = await lumine.packages.activatePackage("package-with-main");
      lumine.packages.activePackages[pack.name] = { name: pack.name, stale: true };

      lumine.packages.reorderActivePackages([pack.name]);

      assert.ok(lumine.packages.getActivePackages().includes(pack));
      assert.equal(lumine.packages.activePackages[pack.name].stale, undefined);
    });
  });
});
