const { describe, beforeEach, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const { constant } = require("@lumine-code/underscore-plus");
const {
  snapshotDeprecations,
  restoreDeprecationsSnapshot,
} = require("../../spec/helpers/deprecation-snapshots");
const path = require("path");
const Package = require("../../src/package");
const PackageManager = require("../../src/package-manager");
const temp = require("@lumine-code/fs-temp").track();
const fs = require("@lumine-code/fs-plus");
const { Disposable } = require("lumine");
const { buildKeydownEvent } = require("../../src/keymap-extensions");
const { mockLocalStorage } = require("../../spec/helpers/mock-local-storage");
const ModuleCache = require("../../src/module-cache");
const { PieceTree } = require("../../src/text-model");
const { portableSessionSnapshot } = require("../../src/serialized-text");

describe("PackageManager", () => {
  function createTestElement(className) {
    const element = document.createElement("div");
    element.className = className;
    return element;
  }

  beforeEach((t) => {
    t.mock.method(ModuleCache, "add", () => {});
  });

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
      directory = temp.mkdirSync("native-bootstrap-isolation");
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
      for (const pack of packs) await lumine.packages.unloadPackage(pack.name);
      Object.assign(lumine.packages, originalFlags);
      const temporaryRoot = fs.realpathSync(require("node:os").tmpdir());
      if (
        fs.realpathSync(path.dirname(directory)) !== temporaryRoot ||
        !path.basename(directory).startsWith("native-bootstrap-isolation")
      )
        throw new Error("Unexpected native bootstrap fixture directory");
      fs.removeSync(directory);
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
    it("adds regular package path", () => {
      const packageManger = new PackageManager({});
      const configDirPath = path.join("~", "someConfig");
      packageManger.initialize({ configDirPath });
      assert.equal(packageManger.packageDirPaths.length, 1);
      assert.equal(packageManger.packageDirPaths[0], path.join(configDirPath, "packages"));
    });

    it("adds the dev package path in dev mode; bundled packages come from node_modules", () => {
      const packageManger = new PackageManager({});
      const configDirPath = path.join("~", "someConfig");
      const resourcePath = path.join("~", "/lumine");
      packageManger.initialize({ configDirPath, resourcePath, devMode: true });
      assert.equal(packageManger.packageDirPaths.length, 2);
      assert.ok(packageManger.packageDirPaths.includes(path.join(configDirPath, "packages")));
      assert.ok(packageManger.packageDirPaths.includes(path.join(configDirPath, "packages-dev")));
    });

    it("orders package paths so dev packages shadow user packages", () => {
      const packageManger = new PackageManager({});
      const configDirPath = path.join("~", "someConfig");
      const resourcePath = path.join("~", "/lumine");
      packageManger.initialize({ configDirPath, resourcePath, devMode: true });
      assert.deepEqual(packageManger.packageDirPaths, [
        path.join(configDirPath, "packages-dev"),
        path.join(configDirPath, "packages"),
      ]);
      assert.deepEqual(
        packageManger.packageDirPaths.map((p) => packageManger.inventory.getPackageDirTier(p)),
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

  describe("::loadPackage(name)", () => {
    beforeEach(() => {
      return lumine.config.set("core.disabledPackages", []);
    });

    it("returns the package", () => {
      const pack = lumine.packages.loadPackage("package-with-index");
      assert.equal(pack instanceof Package, true);
      assert.equal(pack.metadata.name, "package-with-index");
    });

    it("returns the package if it has an invalid keymap", (t) => {
      t.mock.method(lumine.window, "isSpecMode", () => false);
      const pack = lumine.packages.loadPackage("package-with-broken-keymap");
      assert.equal(pack instanceof Package, true);
      assert.equal(pack.metadata.name, "package-with-broken-keymap");
    });

    it("returns the package if a stylesheet cannot be read", (t) => {
      t.mock.method(lumine.window, "isSpecMode", () => false);
      const pack = lumine.packages.loadPackage("package-with-invalid-styles");
      assert.equal(pack instanceof Package, true);
      assert.equal(pack.metadata.name, "package-with-invalid-styles");
      assert.equal(pack.stylesheets.length, 0);

      const addErrorHandler = t.mock.fn();
      lumine.notifications.onDidAddNotification(addErrorHandler);
      assert.doesNotThrow(() => pack.reloadStylesheets());
      assert.equal(addErrorHandler.mock.callCount(), 1);
      assert.ok(
        addErrorHandler.mock.calls[0].arguments[0].message.includes(
          "Failed to reload the package-with-invalid-styles package stylesheets",
        ),
      );
      assert.deepEqual(
        addErrorHandler.mock.calls[0].arguments[0].options.packageName,
        "package-with-invalid-styles",
      );
    });

    it("returns null if the package has an invalid package.json", (t) => {
      t.mock.method(lumine.window, "isSpecMode", () => false);
      const addErrorHandler = t.mock.fn();
      lumine.notifications.onDidAddNotification(addErrorHandler);
      assert.equal(lumine.packages.loadPackage("package-with-broken-package-json"), null);
      assert.equal(addErrorHandler.mock.callCount(), 1);
      assert.ok(
        addErrorHandler.mock.calls[0].arguments[0].message.includes(
          "Failed to load the package-with-broken-package-json package",
        ),
      );
      assert.deepEqual(
        addErrorHandler.mock.calls[0].arguments[0].options.packageName,
        "package-with-broken-package-json",
      );
    });

    it("returns null if the package name or path starts with a dot", () => {
      assert.equal(lumine.packages.loadPackage("/Users/user/.lumine/packages/.git"), null);
    });

    it("normalizes short repository urls in package.json", () => {
      let { metadata } = lumine.packages.loadPackage("package-with-short-url-package-json");
      assert.equal(metadata.repository.type, "git");
      assert.equal(metadata.repository.url, "https://github.com/example/repo");
      ({ metadata } = lumine.packages.loadPackage("package-with-invalid-url-package-json"));
      assert.equal(metadata.repository.type, "git");
      assert.equal(metadata.repository.url, "foo");
    });

    it("trims git+ from the beginning and .git from the end of repository URLs, even if npm already normalized them ", () => {
      // The fixture lives in a directory named after what it tests; the package
      // is called what its manifest says, which is the only name that loads it.
      const { metadata } = lumine.packages.loadPackage("package-with-a-git-prefixed-git-repo-url");
      assert.equal(metadata.repository.type, "git");
      assert.equal(metadata.repository.url, "https://github.com/example/repo");
    });

    it("returns null if the package is not found in any package directory", (t) => {
      t.mock.method(console, "warn", () => {});
      assert.equal(lumine.packages.loadPackage("this-package-cannot-be-found"), null);
      assert.equal(console.warn.mock.callCount(), 1);
      assert.ok(console.warn.mock.calls[0].arguments[0].includes("Could not resolve"));
    });

    it("invokes ::onDidLoadPackage listeners with the loaded package", () => {
      let loadedPackage = null;

      lumine.packages.onDidLoadPackage((pack) => {
        loadedPackage = pack;
      });

      lumine.packages.loadPackage("package-with-main");

      assert.equal(loadedPackage.name, "package-with-main");
    });

    it("registers any deserializers specified in the package's package.json", () => {
      lumine.packages.loadPackage("package-with-deserializers");

      const state1 = { deserializer: "Deserializer1", a: "b" };
      assert.deepEqual(lumine.deserializers.deserialize(state1), {
        wasDeserializedBy: "deserializeMethod1",
        state: state1,
      });

      const state2 = { deserializer: "Deserializer2", c: "d" };
      assert.deepEqual(lumine.deserializers.deserialize(state2), {
        wasDeserializedBy: "deserializeMethod2",
        state: state2,
      });
    });

    it("owns early project directory providers in the package load scope", async (t) => {
      const providers = [];
      const released = t.mock.fn();
      const subscription = lumine.packages.serviceHub.consume(
        "project.directory-provider",
        "^1.0.0",
        (provider) => {
          providers.push(provider);
          return new Disposable(() => released(provider));
        },
      );

      const pack = lumine.packages.loadPackage("package-with-directory-provider");
      assert.deepEqual(
        providers.map((p) => p.name),
        ["directory provider from package-with-directory-provider"],
      );
      assert.equal(
        lumine.packages.serviceHub.hasProvider("project.directory-provider", "^1.0.0"),
        true,
      );

      await lumine.packages.activatePackage(pack.name);
      await lumine.packages.deactivatePackage(pack.name);
      await lumine.packages.activatePackage(pack.name);
      assert.equal(providers.length, 1);
      assert.equal(released.mock.callCount(), 0);
      await lumine.packages.unloadPackage(pack.name);
      assert.deepEqual(
        released.mock.calls.map((call) => call.arguments),
        [[providers[0]]],
      );
      assert.equal(
        lumine.packages.serviceHub.hasProvider("project.directory-provider", "^1.0.0"),
        false,
      );
      const replacement = await lumine.packages.activatePackage(pack.name);
      assert.notEqual(replacement, pack);
      assert.equal(providers.length, 2);
      assert.notEqual(providers[1], providers[0]);
      await lumine.packages.unloadPackage(replacement.name);
      assert.equal(released.mock.callCount(), 2);
      subscription.dispose();
    });

    describe("when there are view providers specified in the package's package.json", () => {
      const model1 = { worksWithViewProvider1: true };
      const model2 = { worksWithViewProvider2: true };

      afterEach(async () => {
        if (lumine.packages.isPackageLoaded("package-with-view-providers")) {
          await lumine.packages.deactivatePackage("package-with-view-providers");
          await lumine.packages.unloadPackage("package-with-view-providers");
        }
      });

      it("registers lazy owner-aware view-provider proxies at load", async () => {
        const providerCount = lumine.views.getViewProviderCount();
        const pack = lumine.packages.loadPackage("package-with-view-providers");
        assert.equal(pack.mainModule, null);
        assert.equal(lumine.views.getViewProviderCount(), providerCount + 2);

        const element1 = lumine.views.getView(model1);
        assert.equal(element1.dataset.createdBy, "view-provider-1");
        await lumine.packages.activatePackage(pack.name);
        assert.equal(lumine.packages.isPackageActive(pack.name), true);
      });

      it("registers the view providers when the package is activated", async () => {
        lumine.packages.loadPackage("package-with-view-providers");

        await lumine.packages.activatePackage("package-with-view-providers");

        const element1 = lumine.views.getView(model1);
        assert.equal(element1 instanceof HTMLDivElement, true);
        assert.equal(element1.dataset.createdBy, "view-provider-1");

        const element2 = lumine.views.getView(model2);
        assert.equal(element2 instanceof HTMLDivElement, true);
        assert.equal(element2.dataset.createdBy, "view-provider-2");
      });

      it("shares readiness with a view-provider request that re-enters synchronous activation", async () => {
        const mainModule = require("../../spec/fixtures/packages/package-with-view-providers");
        mainModule.createViewDuringActivation = true;
        mainModule.viewCreatedDuringActivation = null;
        lumine.packages.loadPackage("package-with-view-providers");

        await lumine.packages.activatePackage("package-with-view-providers");

        assert.equal(mainModule.viewCreatedDuringActivation.dataset.createdBy, "view-provider-1");
        assert.equal(lumine.packages.isPackageActive("package-with-view-providers"), true);
        mainModule.createViewDuringActivation = false;
      });

      it("registers the view providers when any of the package's deserializers are used", (t) => {
        lumine.packages.loadPackage("package-with-view-providers");

        t.mock.method(lumine.views, "addViewProvider");
        lumine.deserializers.deserialize({
          deserializer: "DeserializerFromPackageWithViewProviders",
          a: "b",
        });
        assert.equal(lumine.views.addViewProvider.mock.callCount(), 0);

        lumine.deserializers.deserialize({
          deserializer: "DeserializerFromPackageWithViewProviders",
          a: "b",
        });
        assert.equal(lumine.views.addViewProvider.mock.callCount(), 0);

        const element1 = lumine.views.getView(model1);
        assert.equal(element1 instanceof HTMLDivElement, true);
        assert.equal(element1.dataset.createdBy, "view-provider-1");

        const element2 = lumine.views.getView(model2);
        assert.equal(element2 instanceof HTMLDivElement, true);
        assert.equal(element2.dataset.createdBy, "view-provider-2");
      });

      it("keeps proxies across deactivation, blocks them while disabled, and removes them on unload", async (t) => {
        const providerCount = lumine.views.getViewProviderCount();
        const pack = lumine.packages.loadPackage("package-with-view-providers");
        await lumine.packages.activatePackage(pack.name);
        await lumine.packages.deactivatePackage(pack.name);

        const reactivatedView = lumine.views.getView({ worksWithViewProvider2: true });
        assert.equal(reactivatedView.dataset.createdBy, "view-provider-2");
        await lumine.packages.activatePackage(pack.name);
        t.mock.method(pack.mainModule, "theDeserializerMethod");

        await lumine.packages.disablePackage(pack.name);
        assert.throws(() => lumine.views.getView({ worksWithViewProvider1: true }));
        lumine.deserializers.deserialize({
          deserializer: "DeserializerFromPackageWithViewProviders",
        });
        assert.equal(pack.mainModule.theDeserializerMethod.mock.callCount(), 0);
        assert.equal(lumine.packages.getPackageLifecycleState(pack.name), "loaded");

        await lumine.packages.unloadPackage(pack.name);
        assert.equal(lumine.views.getViewProviderCount(), providerCount);
      });
    });

    it("registers the config schema in the package's metadata, if present", async () => {
      let pack = lumine.packages.loadPackage("package-with-json-config-schema");
      assert.deepEqual(lumine.config.getSchema("package-with-json-config-schema"), {
        type: "object",
        properties: {
          a: { type: "number", default: 5 },
          b: { type: "string", default: "five" },
        },
      });

      assert.equal(pack.mainModule, null);

      await lumine.packages.unloadPackage("package-with-json-config-schema");
      lumine.config.clear();

      lumine.packages.loadPackage("package-with-json-config-schema");
      assert.deepEqual(lumine.config.getSchema("package-with-json-config-schema"), {
        type: "object",
        properties: {
          a: { type: "number", default: 5 },
          b: { type: "string", default: "five" },
        },
      });
    });

    it("loads main-module config at explicit initialization", (t) => {
      mockLocalStorage(t.mock);

      const pack = lumine.packages.loadPackage("package-with-config-schema");

      assert.equal(pack.mainModule, null);
      pack.initializeForExternalUse("spec");
      assert.partialDeepStrictEqual(
        lumine.config.getSchema("package-with-config-schema.numbers.one"),
        { type: "integer", default: 1 },
      );
      assert.equal(lumine.packages.getPackageLifecycleState(pack.name), "loaded");
    });

    describe("when a package has no load-time registrations", () => {
      beforeEach((t) => {
        return mockLocalStorage(t.mock);
      });

      it("keeps the main module out of the metadata load", () => {
        const pack = lumine.packages.loadPackage("package-with-main");
        assert.equal(pack.mainModule, null);
      });

      it("requires and initializes the main module at the explicit bootstrap boundary", () => {
        const pack = lumine.packages.loadPackage("package-with-main");
        pack.initializeForExternalUse("spec");
        assert.notEqual(pack.mainModule, null);
        assert.equal(pack.mainInitialized, true);
      });
    });
  });

  describe("::loadAvailablePackage(availablePackage)", () => {
    it("adds the package path to the module cache", () => {
      const availablePackage = lumine.packages
        .getAvailablePackages()
        .find((p) => p.name === "status-bar");
      availablePackage.isBundled = true;
      const metadata = lumine.packages.loadPackageMetadata(availablePackage);
      lumine.packages.loadAvailablePackage(availablePackage);
      assert.ok(
        ModuleCache.add.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, [availablePackage.path, metadata]),
        ),
      );
    });
  });

  describe("::unloadPackage(name)", () => {
    describe("when the package is active", () => {
      it("deactivates and unloads it atomically", async () => {
        const pack = await lumine.packages.activatePackage("package-with-main");
        assert.ok(lumine.packages.isPackageLoaded(pack.name));
        assert.ok(lumine.packages.isPackageActive(pack.name));

        await lumine.packages.unloadPackage(pack.name);
        assert.ok(!lumine.packages.isPackageLoaded(pack.name));
        assert.ok(!lumine.packages.isPackageActive(pack.name));
        assert.equal(pack.lifecycleState, "unloaded");
      });
    });

    describe("when the package is not loaded", () => {
      it("rejects with an error", async () => {
        assert.ok(!lumine.packages.isPackageLoaded("unloaded"));
        await assert.rejects(lumine.packages.unloadPackage("unloaded"));
        assert.ok(!lumine.packages.isPackageLoaded("unloaded"));
      });
    });

    describe("when the package is loaded", () => {
      it("no longer reports it as being loaded", async () => {
        const pack = lumine.packages.loadPackage("package-with-main");
        assert.ok(lumine.packages.isPackageLoaded(pack.name));
        await lumine.packages.unloadPackage(pack.name);
        assert.ok(!lumine.packages.isPackageLoaded(pack.name));
      });

      it("shares concurrent unload requests", async () => {
        const pack = lumine.packages.loadPackage("package-with-main");

        const first = lumine.packages.unloadPackage(pack.name);
        const second = lumine.packages.unloadPackage(pack.name);

        assert.equal(second, first);
        await first;
        assert.equal(pack.lifecycleState, "unloaded");
      });

      it("shares the final unload failure with a service disposer reentering teardown", async (t) => {
        const manager = lumine.packages;
        const pack = await manager.activatePackage("package-with-provided-services");
        const failure = new Error("Unload listener failed");
        let nested;
        const consumer = manager.serviceHub.consume(
          "service-1",
          "^0.4.1",
          () =>
            new Disposable(() => {
              nested = manager.unloadPackage(pack.name);
            }),
        );
        const observer = manager.onDidUnloadPackage((unloaded) => {
          if (unloaded === pack) throw failure;
        });
        const prepare = t.mock.method(pack, "prepareToUnload");
        try {
          const unloading = manager.unloadPackage(pack.name);
          assert.equal(nested, unloading);
          assert.equal(prepare.mock.callCount(), 1);
          await assert.rejects(unloading, (thrown) => thrown === failure);
          await assert.rejects(nested, (thrown) => thrown === failure);
          assert.equal(manager.isPackageLoaded(pack.name), false);
          assert.equal(manager.serviceHub.hasProvider("service-1", "^0.4.1"), false);
        } finally {
          observer.dispose();
          consumer.dispose();
        }
      });

      it("finishes unloading and releases providers when resource preparation rejects", async (t) => {
        const manager = lumine.packages;
        const pack = await manager.activatePackage("package-with-provided-services");
        const failure = new Error("Resource preparation failed");
        t.mock.method(pack, "prepareToUnload", async () => {
          throw failure;
        });
        await assert.rejects(manager.unloadPackage(pack.name), (thrown) => thrown === failure);
        assert.equal(manager.isPackageLoaded(pack.name), false);
        assert.equal(manager.serviceHub.hasProvider("service-1", "^0.4.1"), false);
      });

      it("cancels and awaits load-scope resource work before discarding the instance", async () => {
        const pack = lumine.packages.loadPackage("package-with-main");
        const settingsLoad = { generation: 99, cancelled: false };
        let finishSettingsLoad;
        pack.settingsLoad = settingsLoad;
        pack.settingsPromise = new Promise((resolve) => (finishSettingsLoad = resolve));
        let unloaded = false;

        const unload = lumine.packages.unloadPackage(pack.name).then(() => (unloaded = true));
        await Promise.resolve();

        assert.equal(settingsLoad.cancelled, true);
        assert.equal(unloaded, false);
        assert.equal(lumine.packages.isPackageLoaded(pack.name), true);

        finishSettingsLoad();
        await unload;
        assert.equal(unloaded, true);
        assert.equal(lumine.packages.isPackageLoaded(pack.name), false);
      });

      it("removes its configuration schema", async () => {
        const pack = lumine.packages.loadPackage("package-with-json-config-schema");
        assert.notEqual(lumine.config.getSchema(pack.name), undefined);

        await lumine.packages.unloadPackage(pack.name);

        assert.equal(Object.hasOwn(lumine.config.schema.properties, pack.name), false);
        assert.deepEqual(lumine.config.getSchema(pack.name), { type: "any" });
      });

      it("reloads code swapped in place at the same path", async () => {
        const packagePath = temp.mkdirSync("in-place-package");
        fs.writeFileSync(
          path.join(packagePath, "package.json"),
          JSON.stringify({ name: "in-place-package", main: "./index.js" }),
        );
        const mainPath = path.join(packagePath, "index.js");
        fs.writeFileSync(mainPath, "module.exports = { value: 1 }");
        let pack = await lumine.packages.activatePackage(packagePath);
        assert.equal(pack.mainModule.value, 1);
        await lumine.packages.unloadPackage(pack.name);

        fs.writeFileSync(mainPath, "module.exports = { value: 2 }");
        pack = await lumine.packages.activatePackage(packagePath);

        assert.equal(pack.mainModule.value, 2);
      });

      it("can preserve module identities for a restart-required replacement rollback", async () => {
        const packagePath = temp.mkdirSync("persistent-element-package");
        fs.writeFileSync(
          path.join(packagePath, "package.json"),
          JSON.stringify({
            name: "persistent-element-package",
            main: "./index.js",
            requiresRestartOnUpdate: true,
          }),
        );
        const mainPath = path.join(packagePath, "index.js");
        fs.writeFileSync(mainPath, "module.exports = { value: 1 }");
        let pack = await lumine.packages.activatePackage(packagePath);
        const originalMainModule = pack.mainModule;
        await lumine.packages.unloadPackage(pack.name);

        fs.writeFileSync(mainPath, "module.exports = { value: 2 }");
        pack = await lumine.packages.activatePackage(packagePath);

        assert.equal(pack.mainModule, originalMainModule);
        assert.equal(pack.mainModule.value, 1);
      });
    });

    it("invokes ::onDidUnloadPackage listeners with the unloaded package", async () => {
      lumine.packages.loadPackage("package-with-main");
      let unloadedPackage;
      lumine.packages.onDidUnloadPackage((pack) => {
        unloadedPackage = pack;
      });
      await lumine.packages.unloadPackage("package-with-main");
      assert.equal(unloadedPackage.name, "package-with-main");
    });

    it("preserves deactivation, unload and observer failures after removing all package ownership", async (t) => {
      const pack = await lumine.packages.activatePackage("package-with-view-providers");
      const primary = new Error("Main teardown failed");
      const proxyCleanup = new Error("View proxy cleanup failed");
      const observer = new Error("Unload observer failed");
      t.mock.method(pack.mainModule, "deactivate", () => {
        throw primary;
      });
      pack.viewProviderDisposables.add(
        new Disposable(() => {
          throw proxyCleanup;
        }),
      );
      const subscription = lumine.packages.onDidUnloadPackage((unloaded) => {
        if (unloaded === pack) throw observer;
      });

      const failure = await lumine.packages.unloadPackage(pack.name).catch((error) => error);

      assert.deepEqual(failure.errors, [primary, proxyCleanup, observer]);
      assert.equal(failure.cause, primary);
      assert.equal(pack.mainModule.deactivate.mock.callCount(), 1);
      assert.equal(lumine.packages.isPackageLoaded(pack.name), false);
      assert.equal(lumine.packages.isPackageActive(pack.name), false);
      assert.equal(pack.lifecycleState, "unloaded");
      assert.equal(
        lumine.deserializers.deserialize({
          deserializer: "DeserializerFromPackageWithViewProviders",
        }),
        undefined,
      );
      assert.throws(() => lumine.views.getView({ worksWithViewProvider1: true }));
      subscription.dispose();
    });
  });

  describe("::activatePackage(id)", () => {
    describe("when called multiple times", () => {
      for (const resourcesFail of [false, true]) {
        it(`shares pending resource readiness when discovery ${resourcesFail ? "rejects" : "resolves"}`, async (t) => {
          const pack = lumine.packages.loadPackage("package-with-main");
          await pack.settingsPromise;
          const primary = new Error("Grammar discovery failed");
          let finishResources;
          t.mock.method(
            pack,
            "loadGrammars",
            constant(
              new Promise((resolve, reject) => {
                finishResources = () => (resourcesFail ? reject(primary) : resolve());
              }),
            ),
          );
          t.mock.method(pack, "handleError", () => {});
          const first = lumine.packages.activatePackage(pack.name);
          const second = lumine.packages.activatePackage(pack.name);
          const third = lumine.packages.activatePackage(pack.name);
          assert.equal(second, first);
          assert.equal(third, first);
          let settled = false;
          second.then(
            () => (settled = true),
            () => (settled = true),
          );
          await Promise.resolve();
          assert.equal(settled, false);

          finishResources();
          if (resourcesFail) {
            await assert.rejects(first, (thrown) => thrown === primary);
            await assert.rejects(second, (thrown) => thrown === primary);
            assert.equal(lumine.packages.getPackageLifecycleState(pack.name), "loaded");
          } else {
            assert.equal(await first, pack);
            assert.equal(await second, pack);
          }
        });
      }

      it("it only calls activate on the package once", async (t) => {
        t.mock.method(Package.prototype, "activateMain");
        await lumine.packages.activatePackage("package-with-index");
        await lumine.packages.activatePackage("package-with-index");
        await lumine.packages.activatePackage("package-with-index");

        assert.equal(Package.prototype.activateMain.mock.callCount(), 1);
      });
    });

    describe("when the package has a main module", () => {
      beforeEach((t) => {
        t.mock.method(Package.prototype, "requireMainModule");
      });

      describe("when the metadata specifies a main module path˜", () => {
        it("requires the module at the specified path", async (t) => {
          const mainModule = require("../../spec/fixtures/packages/package-with-main/main-module");
          t.mock.method(mainModule, "activate", () => {});

          const pack = await lumine.packages.activatePackage("package-with-main");
          assert.notEqual(mainModule.activate.mock.callCount(), 0);
          assert.equal(pack.mainModule, mainModule);
        });
      });

      describe("when the metadata does not specify a main module", () => {
        it("requires index.js", async (t) => {
          const indexModule = require("../../spec/fixtures/packages/package-with-index/index");
          t.mock.method(indexModule, "activate", () => {});

          const pack = await lumine.packages.activatePackage("package-with-index");
          assert.notEqual(indexModule.activate.mock.callCount(), 0);
          assert.equal(pack.mainModule, indexModule);
        });
      });

      it("assigns config schema, including defaults when package contains a schema", async () => {
        assert.equal(lumine.config.get("package-with-config-schema.numbers.one"), undefined);

        await lumine.packages.activatePackage("package-with-config-schema");
        assert.equal(lumine.config.get("package-with-config-schema.numbers.one"), 1);
        assert.equal(lumine.config.get("package-with-config-schema.numbers.two"), 2);
        assert.equal(lumine.config.set("package-with-config-schema.numbers.one", "nope"), false);
        assert.equal(lumine.config.set("package-with-config-schema.numbers.one", "10"), true);
        assert.equal(lumine.config.get("package-with-config-schema.numbers.one"), 10);
      });

      it("keeps main-module config in load scope and removes it on unload", async () => {
        await lumine.packages.activatePackage("package-with-config-schema");
        await lumine.packages.deactivatePackage("package-with-config-schema");
        assert.partialDeepStrictEqual(
          lumine.config.getSchema("package-with-config-schema.numbers.one"),
          { type: "integer" },
        );

        await lumine.packages.unloadPackage("package-with-config-schema");

        assert.equal(
          Object.hasOwn(lumine.config.schema.properties, "package-with-config-schema"),
          false,
        );
      });

      describe("activation error reporting", () => {
        it("adds a notification when the context menu is invalid", async (t) => {
          t.mock.method(lumine.window, "isSpecMode", () => false);
          const addErrorHandler = t.mock.fn();
          lumine.notifications.onDidAddNotification(addErrorHandler);
          await assert.rejects(
            lumine.packages.activatePackage("package-with-invalid-context-menu"),
          );
          assert.equal(addErrorHandler.mock.callCount(), 1);
          assert.ok(
            addErrorHandler.mock.calls[0].arguments[0].message.includes(
              "Failed to activate the package-with-invalid-context-menu package",
            ),
          );
          assert.deepEqual(
            addErrorHandler.mock.calls[0].arguments[0].options.packageName,
            "package-with-invalid-context-menu",
          );
        });

        it("adds a notification when the grammar is invalid", async () => {
          let notificationEvent;

          await new Promise((resolve) => {
            const subscription = lumine.notifications.onDidAddNotification((event) => {
              notificationEvent = event;
              subscription.dispose();
              resolve();
            });

            lumine.packages.activatePackage("package-with-invalid-grammar");
          });

          assert.ok(
            notificationEvent.message.includes(
              "Failed to load a package-with-invalid-grammar package grammar",
            ),
          );
          assert.deepEqual(notificationEvent.options.packageName, "package-with-invalid-grammar");
        });

        it("adds a notification when the settings are invalid", async () => {
          let notificationEvent;

          await new Promise((resolve) => {
            const subscription = lumine.notifications.onDidAddNotification((event) => {
              notificationEvent = event;
              subscription.dispose();
              resolve();
            });

            lumine.packages.activatePackage("package-with-invalid-settings");
          });

          assert.ok(
            notificationEvent.message.includes(
              "Failed to load the package-with-invalid-settings package settings",
            ),
          );
          assert.deepEqual(notificationEvent.options.packageName, "package-with-invalid-settings");
        });
      });

      describe("direct lifecycle", () => {
        it("starts a package without an intermediate lifecycle state", async () => {
          const pack = await lumine.packages.startPackage("package-with-main");
          assert.equal(lumine.packages.getPackageLifecycleState(pack.name), "active");
          assert.equal(pack.mainInitialized, true);
          assert.equal(pack.mainActivated, true);
        });
      });
    });
    describe("when the package has no main module", () => {
      it("does not throw an exception", async (t) => {
        t.mock.method(console, "error", () => {});
        t.mock.method(console, "warn");
        await assert.doesNotReject(lumine.packages.activatePackage("package-without-module"));
        assert.equal(console.error.mock.callCount(), 0);
        assert.equal(console.warn.mock.callCount(), 0);
      });
    });

    describe("when the package does not export an activate function", () => {
      it("activates the package and does not throw an exception or log a warning", async (t) => {
        t.mock.method(console, "warn", () => {});
        await lumine.packages.activatePackage("package-with-no-activate");
        assert.equal(console.warn.mock.callCount(), 0);
      });
    });

    it("restores document recovery data before reactivating a package", async (t) => {
      const pack = await lumine.packages.activatePackage("package-with-serialization");
      assert.notEqual(pack.mainModule.someNumber, 77);
      pack.mainModule.someNumber = 77;
      lumine.packages.serializePackageSessionState(pack);
      await lumine.packages.deactivatePackage("package-with-serialization");

      t.mock.method(pack.mainModule, "restoreSessionState");
      await lumine.packages.activatePackage("package-with-serialization");
      assert.deepEqual(
        pack.mainModule.restoreSessionState.mock.calls.map((call) => call.arguments),
        [[{ someNumber: 77 }]],
      );
      assert.equal(pack.mainModule.someNumber, 77);
    });

    it("invokes ::onDidActivatePackage listeners with the activated package", async () => {
      let activatedPackage;
      lumine.packages.onDidActivatePackage((pack) => {
        activatedPackage = pack;
      });

      await lumine.packages.activatePackage("package-with-main");
      assert.equal(activatedPackage.name, "package-with-main");
    });

    describe("when the package's main module throws an error on load", () => {
      it("adds a notification and rejects activation", async (t) => {
        t.mock.method(lumine.window, "isSpecMode", () => false);
        lumine.config.set("core.disabledPackages", []);
        const addErrorHandler = t.mock.fn();
        lumine.notifications.onDidAddNotification(addErrorHandler);
        await assert.rejects(lumine.packages.activatePackage("package-that-throws-an-exception"));
        assert.equal(addErrorHandler.mock.callCount(), 1);
        assert.ok(
          addErrorHandler.mock.calls[0].arguments[0].message.includes(
            "Failed to activate the package-that-throws-an-exception package",
          ),
        );
        assert.deepEqual(
          addErrorHandler.mock.calls[0].arguments[0].options.packageName,
          "package-that-throws-an-exception",
        );
      });

      it("rejects with the exception in test mode", async () => {
        lumine.config.set("core.disabledPackages", []);
        await assert.rejects(lumine.packages.activatePackage("package-that-throws-an-exception"), {
          message: "This package throws an exception",
        });
      });
    });

    it("rolls initialization failure back instead of publishing the package", async (t) => {
      t.mock.method(lumine.window, "isSpecMode", () => false);
      const notifications = t.mock.fn();
      lumine.notifications.onDidAddNotification(notifications);

      await assert.rejects(lumine.packages.activatePackage("package-that-throws-on-initialize"), {
        message: "Initialization failed",
      });

      assert.equal(
        lumine.packages.getPackageLifecycleState("package-that-throws-on-initialize"),
        "loaded",
      );
      assert.equal(lumine.packages.isPackageActive("package-that-throws-on-initialize"), false);
      assert.equal(notifications.mock.callCount(), 1);
    });

    it("preserves activation and cleanup failures and rejects a reentrant teardown with its cleanup error", async (t) => {
      const pack = lumine.packages.loadPackage("package-with-view-providers");
      pack.requireMainModule();
      const primary = Object.freeze(new Error("Activation failed"));
      const cleanup = new Error("Initialization subscription failed");
      let reentrantDeactivation;
      const laterCleanup = t.mock.fn();
      const deactivated = t.mock.fn();
      t.mock.method(pack.mainModule, "initialize", (context) => {
        context.subscriptions.add(
          new Disposable(() => {
            reentrantDeactivation = lumine.packages.deactivatePackage(pack.name, {
              serialize: false,
            });
            throw cleanup;
          }),
          new Disposable(laterCleanup),
        );
      });
      t.mock.method(pack.mainModule, "activate", () => {
        throw primary;
      });
      t.mock.method(pack.mainModule, "deactivate");
      t.mock.method(pack, "handleError", () => {});
      const subscription = lumine.packages.onDidDeactivatePackage(deactivated);

      const failure = await lumine.packages.activatePackage(pack.name).catch((error) => error);
      await assert.rejects(reentrantDeactivation, (thrown) => thrown === cleanup);

      assert.deepEqual(failure.errors, [primary, cleanup]);
      assert.equal(failure.cause, primary);
      assert.equal(laterCleanup.mock.callCount(), 1);
      assert.equal(pack.mainModule.deactivate.mock.callCount(), 1);
      assert.equal(deactivated.mock.callCount(), 1);
      assert.equal(lumine.packages.getPackageLifecycleState(pack.name), "loaded");
      assert.equal(lumine.packages.getActivePackage(pack.name), undefined);
      subscription.dispose();
    });

    it("retains a resource failure and its reporter failure without reporting it twice", async (t) => {
      const pack = lumine.packages.loadPackage("package-with-main");
      const primary = new Error("Grammar discovery failed");
      const reporting = new Error("Resource notification failed");
      t.mock.method(pack, "loadGrammars", constant(Promise.reject(primary)));
      t.mock.method(pack, "handleError", () => {
        throw reporting;
      });

      const failure = await lumine.packages.activatePackage(pack.name).catch((error) => error);

      assert.deepEqual(failure.errors, [primary, reporting]);
      assert.equal(failure.cause, primary);
      assert.equal(pack.handleError.mock.callCount(), 1);
      assert.equal(lumine.packages.getPackageLifecycleState(pack.name), "loaded");
    });

    it("rolls back a registered grammar when a later grammar activation fails", async (t) => {
      const pack = lumine.packages.loadPackage("package-with-grammars");
      await pack.loadGrammars();
      const [firstGrammar, secondGrammar] = pack.grammars;
      const primary = new Error("Second grammar activation failed");
      t.mock.method(firstGrammar, "deactivate");
      t.mock.method(secondGrammar, "activate", () => {
        assert.equal(lumine.grammars.grammarForScopeName(firstGrammar.scopeName), firstGrammar);
        throw primary;
      });
      t.mock.method(pack, "handleError", () => {});

      await assert.rejects(
        lumine.packages.activatePackage(pack.name),
        (thrown) => thrown === primary,
      );

      assert.equal(firstGrammar.deactivate.mock.callCount(), 1);
      assert.equal(lumine.grammars.grammarForScopeName(firstGrammar.scopeName), undefined);
      assert.equal(pack.grammarsActivated, false);
      assert.equal(lumine.packages.getPackageLifecycleState(pack.name), "loaded");
    });

    it("rolls back scoped settings when a later settings activation fails", async (t) => {
      const pack = lumine.packages.loadPackage("package-with-settings");
      await pack.settingsPromise;
      const [firstSettings] = pack.settings;
      const secondSettings = new firstSettings.constructor(`${firstSettings.path}.second`, {
        ".source.second": { editor: { commentStart: "#" } },
      });
      pack.settings.push(secondSettings);
      const primary = new Error("Second settings activation failed");
      t.mock.method(firstSettings, "deactivate");
      t.mock.method(secondSettings, "activate", () => {
        assert.equal(lumine.config.get("editor.commentStart", { scope: [".source.omg"] }), "//");
        throw primary;
      });
      t.mock.method(pack, "handleError", () => {});

      await assert.rejects(
        lumine.packages.activatePackage(pack.name),
        (thrown) => thrown === primary,
      );

      assert.equal(firstSettings.deactivate.mock.callCount(), 1);
      assert.equal(lumine.config.get("editor.commentStart", { scope: [".source.omg"] }), undefined);
      assert.equal(pack.settingsActivated, false);
      assert.equal(lumine.packages.getPackageLifecycleState(pack.name), "loaded");
    });

    describe("when the package is not found", () => {
      it("rejects the promise", async (t) => {
        t.mock.method(console, "warn", () => {});
        lumine.config.set("core.disabledPackages", []);

        try {
          await lumine.packages.activatePackage("this-doesnt-exist");
          assert.equal("Error to be thrown", "");
        } catch (error) {
          assert.equal(console.warn.mock.callCount(), 1);
          assert.ok(error.message.includes("Failed to load package 'this-doesnt-exist'"));
        }
      });
    });

    describe("when the package is disabled", () => {
      it("rejects the promise without loading or activating the package", async () => {
        lumine.config.set("core.disabledPackages", ["package-with-main"]);
        assert.equal(lumine.packages.isPackageDisabled("package-with-main"), true);

        let rejection;
        try {
          await lumine.packages.activatePackage("package-with-main");
          assert.equal("Error to be thrown", "");
        } catch (error) {
          rejection = error;
        }

        assert.ok(
          rejection.message.includes("Cannot activate disabled package 'package-with-main'"),
        );
        assert.equal(lumine.packages.isPackageLoaded("package-with-main"), false);
        assert.equal(lumine.packages.isPackageActive("package-with-main"), false);
      });

      it("still surfaces unrelated load failures when the package is not disabled", async (t) => {
        t.mock.method(console, "warn", () => {});
        lumine.config.set("core.disabledPackages", ["some-other-package"]);
        assert.equal(lumine.packages.isPackageDisabled("this-doesnt-exist"), false);

        let rejection;
        try {
          await lumine.packages.activatePackage("this-doesnt-exist");
          assert.equal("Error to be thrown", "");
        } catch (error) {
          rejection = error;
        }

        assert.ok(rejection.message.includes("Failed to load package 'this-doesnt-exist'"));
      });
    });

    describe("keymap loading", () => {
      describe("when the metadata does not contain a 'keymaps' manifest", () => {
        it("loads all supported object files in the keymaps directory", async () => {
          const element1 = createTestElement("test-1");
          const element2 = createTestElement("test-2");
          const element3 = createTestElement("test-3");
          assert.equal(
            lumine.keymaps.findKeyBindings({
              keystrokes: "ctrl-z",
              target: element1,
            }).length,
            0,
          );
          assert.equal(
            lumine.keymaps.findKeyBindings({
              keystrokes: "ctrl-z",
              target: element2,
            }).length,
            0,
          );
          assert.equal(
            lumine.keymaps.findKeyBindings({
              keystrokes: "ctrl-z",
              target: element3,
            }).length,
            0,
          );

          await lumine.packages.activatePackage("package-with-keymaps");
          assert.equal(
            lumine.keymaps.findKeyBindings({
              keystrokes: "ctrl-z",
              target: element1,
            })[0].command,
            "test-1",
          );
          assert.equal(
            lumine.keymaps.findKeyBindings({
              keystrokes: "ctrl-z",
              target: element2,
            })[0].command,
            "test-2",
          );
          assert.equal(
            lumine.keymaps.findKeyBindings({
              keystrokes: "ctrl-z",
              target: element3,
            }).length,
            0,
          );
        });
      });

      describe("when the metadata contains a 'keymaps' manifest", () => {
        it("loads only the keymaps specified by the manifest, in the specified order", async () => {
          const element1 = createTestElement("test-1");
          const element3 = createTestElement("test-3");
          assert.equal(
            lumine.keymaps.findKeyBindings({
              keystrokes: "ctrl-z",
              target: element1,
            }).length,
            0,
          );

          await lumine.packages.activatePackage("package-with-keymaps-manifest");
          assert.equal(
            lumine.keymaps.findKeyBindings({
              keystrokes: "ctrl-z",
              target: element1,
            })[0].command,
            "keymap-1",
          );
          assert.equal(
            lumine.keymaps.findKeyBindings({
              keystrokes: "ctrl-n",
              target: element1,
            })[0].command,
            "keymap-2",
          );
          assert.equal(
            lumine.keymaps.findKeyBindings({
              keystrokes: "ctrl-y",
              target: element3,
            }).length,
            0,
          );
        });
      });

      describe("when the keymap file is empty", () => {
        it("does not throw an error on activation", async () => {
          await lumine.packages.activatePackage("package-with-empty-keymap");
          assert.equal(lumine.packages.isPackageActive("package-with-empty-keymap"), true);
        });
      });

      describe("when the package's keymaps have been disabled", () => {
        it("does not add the keymaps", async () => {
          const element1 = createTestElement("test-1");
          assert.equal(
            lumine.keymaps.findKeyBindings({
              keystrokes: "ctrl-z",
              target: element1,
            }).length,
            0,
          );

          lumine.config.set("core.packagesWithKeymapsDisabled", ["package-with-keymaps-manifest"]);
          await lumine.packages.activatePackage("package-with-keymaps-manifest");
          assert.equal(
            lumine.keymaps.findKeyBindings({
              keystrokes: "ctrl-z",
              target: element1,
            }).length,
            0,
          );
        });
      });

      describe("when setting core.packagesWithKeymapsDisabled", () => {
        it("ignores package names in the array that aren't loaded", () => {
          lumine.packages.observePackagesWithKeymapsDisabled();

          assert.doesNotThrow(() =>
            lumine.config.set("core.packagesWithKeymapsDisabled", ["package-does-not-exist"]),
          );
          assert.doesNotThrow(() => lumine.config.set("core.packagesWithKeymapsDisabled", []));
        });
      });

      describe("when the package's keymaps are disabled and re-enabled after it is activated", () => {
        it("removes and re-adds the keymaps", async (t) => {
          const element1 = createTestElement("test-1");
          lumine.config.set("core.packagesWithKeymapsDisabled", []);
          lumine.packages.observePackagesWithKeymapsDisabled();
          assert.equal(lumine.config.transactDepth, 0);

          const pack = await lumine.packages.activatePackage("package-with-keymaps-manifest");
          t.mock.method(pack, "deactivateKeymaps");

          lumine.config.set("core.packagesWithKeymapsDisabled", ["package-with-keymaps-manifest"]);
          assert.notEqual(pack.deactivateKeymaps.mock.callCount(), 0);
          assert.equal(
            lumine.keymaps.findKeyBindings({
              keystrokes: "ctrl-z",
              target: element1,
            }).length,
            0,
          );

          lumine.config.set("core.packagesWithKeymapsDisabled", []);
          assert.equal(
            lumine.keymaps.findKeyBindings({
              keystrokes: "ctrl-z",
              target: element1,
            })[0].command,
            "keymap-1",
          );
        });
      });

      describe("when the package is de-activated and re-activated", () => {
        let element, events, userKeymapPath;

        beforeEach((t) => {
          userKeymapPath = path.join(temp.mkdirSync(), "user-keymaps.json");
          t.mock.method(lumine.keymaps, "getUserKeymapPath", () => userKeymapPath);

          element = createTestElement("test-1");
          globalThis.attachToDOM(element);

          events = [];
          element.addEventListener("user-command", (e) => events.push(e));
          element.addEventListener("test-1", (e) => events.push(e));
        });

        afterEach(() => {
          element.remove();

          // Avoid leaking user keymap subscription
          lumine.keymaps.watchSubscriptions[userKeymapPath].dispose();
          delete lumine.keymaps.watchSubscriptions[userKeymapPath];

          temp.cleanupSync();
        });

        it("doesn't override user-defined keymaps", async () => {
          fs.writeFileSync(userKeymapPath, `{ ".test-1": { "ctrl-z": "user-command" } }`);
          lumine.keymaps.loadUserKeymap();

          await lumine.packages.activatePackage("package-with-keymaps");
          lumine.keymaps.handleKeyboardEvent(
            buildKeydownEvent("z", { ctrl: true, target: element }),
          );
          assert.equal(events.length, 1);
          assert.equal(events[0].type, "user-command");

          await lumine.packages.deactivatePackage("package-with-keymaps");
          await lumine.packages.activatePackage("package-with-keymaps");
          lumine.keymaps.handleKeyboardEvent(
            buildKeydownEvent("z", { ctrl: true, target: element }),
          );
          assert.equal(events.length, 2);
          assert.equal(events[1].type, "user-command");
        });
      });
    });

    describe("menu loading", () => {
      beforeEach(() => {
        lumine.contextMenu.definitions = [];
        lumine.menu.template = [];
      });

      describe("when the metadata does not contain a 'menus' manifest", () => {
        it("loads all supported object files in the menus directory", async () => {
          const element = createTestElement("test-1");
          assert.deepEqual(lumine.contextMenu.templateForElement(element), []);

          await lumine.packages.activatePackage("package-with-menus");
          assert.equal(lumine.menu.template.length, 2);
          assert.equal(lumine.menu.template[0].label, "Second to Last");
          assert.equal(lumine.menu.template[1].label, "Last");
          assert.equal(lumine.contextMenu.templateForElement(element)[0].label, "Menu item 1");
          assert.equal(lumine.contextMenu.templateForElement(element)[1].label, "Menu item 2");
          assert.equal(lumine.contextMenu.templateForElement(element)[2].label, "Menu item 3");
        });
      });

      describe("when the metadata contains a 'menus' manifest", () => {
        it("loads only the menus specified by the manifest, in the specified order", async () => {
          const element = createTestElement("test-1");
          assert.deepEqual(lumine.contextMenu.templateForElement(element), []);

          await lumine.packages.activatePackage("package-with-menus-manifest");
          assert.equal(lumine.menu.template[0].label, "Second to Last");
          assert.equal(lumine.menu.template[1].label, "Last");
          assert.equal(lumine.contextMenu.templateForElement(element)[0].label, "Menu item 2");
          assert.equal(lumine.contextMenu.templateForElement(element)[1].label, "Menu item 1");
          assert.equal(lumine.contextMenu.templateForElement(element)[2], undefined);
        });
      });

      describe("when the menu file is empty", () => {
        it("does not throw an error on activation", async () => {
          await lumine.packages.activatePackage("package-with-empty-menu");
          assert.equal(lumine.packages.isPackageActive("package-with-empty-menu"), true);
        });
      });
    });

    describe("stylesheet loading", () => {
      describe("when the metadata contains a 'styleSheets' manifest", () => {
        it("loads style sheets from the styles directory as specified by the manifest", async () => {
          const one =
            require.resolve("../../spec/fixtures/packages/package-with-style-sheets-manifest/styles/1.css");
          const two =
            require.resolve("../../spec/fixtures/packages/package-with-style-sheets-manifest/styles/2.css");
          const three =
            require.resolve("../../spec/fixtures/packages/package-with-style-sheets-manifest/styles/3.css");

          assert.equal(lumine.themes.stylesheetElementForId(one), null);
          assert.equal(lumine.themes.stylesheetElementForId(two), null);
          assert.equal(lumine.themes.stylesheetElementForId(three), null);

          await lumine.packages.activatePackage("package-with-style-sheets-manifest");
          assert.notEqual(lumine.themes.stylesheetElementForId(one), null);
          assert.notEqual(lumine.themes.stylesheetElementForId(two), null);
          assert.equal(lumine.themes.stylesheetElementForId(three), null);
          assert.equal(getComputedStyle(document.querySelector("#test-content")).fontSize, "1px");
        });
      });

      describe("when the metadata does not contain a 'styleSheets' manifest", () => {
        it("loads all style sheets from the styles directory", async () => {
          const one =
            require.resolve("../../spec/fixtures/packages/package-with-styles/styles/1.css");
          const two =
            require.resolve("../../spec/fixtures/packages/package-with-styles/styles/2.css");
          const three =
            require.resolve("../../spec/fixtures/packages/package-with-styles/styles/3.test-context.css");
          const four =
            require.resolve("../../spec/fixtures/packages/package-with-styles/styles/4.css");

          assert.equal(lumine.themes.stylesheetElementForId(one), null);
          assert.equal(lumine.themes.stylesheetElementForId(two), null);
          assert.equal(lumine.themes.stylesheetElementForId(three), null);
          assert.equal(lumine.themes.stylesheetElementForId(four), null);

          await lumine.packages.activatePackage("package-with-styles");
          assert.notEqual(lumine.themes.stylesheetElementForId(one), null);
          assert.notEqual(lumine.themes.stylesheetElementForId(two), null);
          assert.notEqual(lumine.themes.stylesheetElementForId(three), null);
          assert.notEqual(lumine.themes.stylesheetElementForId(four), null);
          assert.equal(getComputedStyle(document.querySelector("#test-content")).fontSize, "3px");
        });
      });

      it("assigns the stylesheet's context based on the filename", async () => {
        await lumine.packages.activatePackage("package-with-styles");

        let count = 0;
        for (let styleElement of lumine.styles.getStyleElements()) {
          if (styleElement.sourcePath.match(/1.css/)) {
            assert.equal(styleElement.context, undefined);
            count++;
          }

          if (styleElement.sourcePath.match(/2.css/)) {
            assert.equal(styleElement.context, undefined);
            count++;
          }

          if (styleElement.sourcePath.match(/3.test-context.css/)) {
            assert.equal(styleElement.context, "test-context");
            count++;
          }

          if (styleElement.sourcePath.match(/4.css/)) {
            assert.equal(styleElement.context, undefined);
            count++;
          }
        }

        assert.equal(count, 4);
      });
    });

    describe("grammar loading", () => {
      it("loads the package's grammars", async () => {
        const pack = await lumine.packages.activatePackage("package-with-grammars");
        await pack.grammarsPromise;
        assert.equal(lumine.grammars.selectGrammar("a.alot").name, "Alot");
        assert.equal(lumine.grammars.selectGrammar("a.alittle").name, "Alittle");
      });

      it("loads any tree-sitter grammars defined in the package", async () => {
        const pack = await lumine.packages.activatePackage("package-with-tree-sitter-grammar");
        await pack.grammarsPromise;
        const grammar = lumine.grammars.selectGrammar("test.somelang");
        assert.equal(grammar.name, "Some Language");
        await grammar.getQuery("highlightsQuery");
        assert.equal(grammar.highlightsQuery.includes("(empty)"), true);
      });
    });

    describe("scoped-property loading", () => {
      it("loads the scoped properties", async () => {
        const pack = await lumine.packages.activatePackage("package-with-settings");
        await pack.settingsPromise;
        assert.equal(
          lumine.config.get("editor.commentStart", {
            scope: [".source.omg"],
          }),
          "//",
        );
        assert.equal(
          lumine.config.get("editor.commentEnd", {
            scope: [".source.omg"],
          }),
          "*/",
        );
        assert.equal(
          lumine.config.get("editor.commentStart", {
            scope: [".source.wow"],
          }),
          "//",
        );
      });
    });

    describe("URI handler registration", () => {
      it("registers the package's specified URI handler", async (t) => {
        const uri = "lumine://package-with-uri-handler/some/url?with=args";
        const mod = require("../../spec/fixtures/packages/package-with-uri-handler");
        t.mock.method(mod, "handleURI", () => {});
        t.mock.method(lumine.packages, "hasLoadedInitialPackages", () => true);
        await lumine.packages.startPackage("package-with-uri-handler");
        await lumine.uriHandlers.handleURI(uri);
        assert.ok(
          mod.handleURI.mock.calls.some((call) =>
            isDeepStrictEqual(call.arguments, [
              {
                protocol: "lumine:",
                slashes: true,
                auth: null,
                host: "package-with-uri-handler",
                port: null,
                hostname: "package-with-uri-handler",
                hash: null,
                search: "?with=args",
                // Like legacy `url.parse(uri, true)`, `query` has a null prototype.
                query: Object.assign(Object.create(null), { with: "args" }),
                pathname: "/some/url",
                path: "/some/url?with=args",
                href: uri,
              },
              uri,
            ]),
          ),
        );
      });

      it("re-registers the URI proxy after deactivate and direct reactivation", async (t) => {
        const uri = "lumine://package-with-uri-handler/again";
        const mod = require("../../spec/fixtures/packages/package-with-uri-handler");
        t.mock.method(mod, "handleURI", () => {});

        await lumine.packages.startPackage("package-with-uri-handler");
        await lumine.uriHandlers.handleURI(uri);
        await lumine.packages.deactivatePackage("package-with-uri-handler");
        assert.equal(lumine.uriHandlers.registrations.has("package-with-uri-handler"), false);

        await lumine.packages.startPackage("package-with-uri-handler");
        assert.equal(lumine.uriHandlers.registrations.has("package-with-uri-handler"), true);
        await lumine.uriHandlers.handleURI(uri);
        assert.equal(mod.handleURI.mock.callCount(), 2);
      });
    });

    describe("service registration", () => {
      it("keeps accepted dependencies and stops new delivery while preparing state", async (t) => {
        const manager = lumine.packages;
        const hub = manager.serviceHub;
        const dependency = hub.provide("service-1", "0.4.1", "dependency");
        const pack = manager.loadPackage("package-with-service-dependency");
        pack.requireMainModule();
        const releaseConsumed = t.mock.fn();
        const consumeDependency = t.mock.method(
          pack.mainModule,
          "consumeDependency",
          () => new Disposable(releaseConsumed),
        );
        t.mock.method(pack.mainModule, "provideDependentService", () => "facade");
        const preparing = Promise.withResolvers();
        const preparation = Promise.withResolvers();
        pack.mainModule.prepareToSerialize = () => {
          preparing.resolve();
          return preparation.promise;
        };

        const disposalError = new Error("Published service cleanup failed");
        const preparationError = new Error("Preparing package state failed");
        const releasePublished = t.mock.fn(() => {
          throw disposalError;
        });
        const subscriber = hub.consume(
          "dependent-service",
          "^1.0.0",
          () => new Disposable(releasePublished),
        );
        await manager.activatePackage(pack.name);
        assert.equal(await manager.requestService("dependent-service", "^1.0.0"), true);

        const stopping = manager.deactivatePackage(pack.name).catch((error) => error);
        await preparing.promise;
        assert.equal(manager.getPackageLifecycleState(pack.name), "deactivating");
        assert.equal(releasePublished.mock.callCount(), 1);
        assert.equal(releaseConsumed.mock.callCount(), 0);
        assert.equal(await manager.requestService("dependent-service", "^1.0.0"), false);
        const lateDelivery = t.mock.fn();
        const lateSubscriber = hub.consume("dependent-service", "^1.0.0", lateDelivery);
        assert.equal(lateDelivery.mock.callCount(), 0);
        const laterDependency = hub.provide("service-1", "0.4.1", "later dependency");
        assert.deepEqual(
          consumeDependency.mock.calls.map((call) => call.arguments),
          [["dependency"]],
        );
        assert.equal(releaseConsumed.mock.callCount(), 0);

        preparation.reject(preparationError);
        const failure = await stopping;
        assert.deepEqual(failure.errors, [disposalError, preparationError]);
        assert.equal(releaseConsumed.mock.callCount(), 1);
        assert.equal(manager.getPackageLifecycleState(pack.name), "loaded");

        releasePublished.mock.mockImplementation(() => {});
        await manager.activatePackage(pack.name);
        assert.deepEqual(
          lateDelivery.mock.calls.map((call) => call.arguments),
          [["facade"]],
        );
        assert.deepEqual(
          consumeDependency.mock.calls.map((call) => call.arguments),
          [["dependency"], ["dependency"], ["later dependency"]],
        );
        await manager.unloadPackage(pack.name, { serialize: false });
        assert.equal(releasePublished.mock.callCount(), 2);
        assert.equal(releaseConsumed.mock.callCount(), 3);
        subscriber.dispose();
        lateSubscriber.dispose();
        laterDependency.dispose();
        dependency.dispose();
      });

      it("ends consumed delivery when the first callback reentrantly stops activation", async (t) => {
        const manager = lumine.packages;
        const hub = manager.serviceHub;
        const pack = manager.loadPackage("package-with-consumed-services");
        pack.requireMainModule();
        const firstProvider = hub.provide("service-1", "0.4.1", "first");
        const laterProvider = hub.provide("service-1", "0.4.1", "later");
        const otherProvider = hub.provide("service-2", "0.2.1", "other");
        const releaseError = new Error("Failed late consumer cleanup");
        const release = t.mock.fn(() => {
          throw releaseError;
        });
        let stopping;
        const consume = t.mock.method(pack.mainModule, "consumeFirstServiceV4", (service) => {
          if (service !== "first") return;
          stopping = manager
            .deactivatePackage(pack.name, { serialize: false })
            .catch((error) => error);
          return new Disposable(release);
        });
        const consumeOther = t.mock.method(pack.mainModule, "consumeSecondService", () => {});

        await assert.rejects(manager.activatePackage(pack.name), {
          code: "PACKAGE_ACTIVATION_CANCELLED",
        });
        assert.equal(await stopping, releaseError);
        assert.deepEqual(
          consume.mock.calls.map((call) => call.arguments),
          [["first"]],
        );
        assert.equal(consumeOther.mock.callCount(), 0);
        assert.equal(release.mock.callCount(), 1);
        assert.equal(manager.getPackageLifecycleState(pack.name), "loaded");

        consume.mock.mockImplementation(() => {});
        consume.mock.resetCalls();
        await manager.activatePackage(pack.name);
        assert.deepEqual(
          consume.mock.calls.map((call) => call.arguments),
          [["first"], ["later"]],
        );
        assert.deepEqual(
          consumeOther.mock.calls.map((call) => call.arguments),
          [["other"]],
        );
        await manager.unloadPackage(pack.name, { serialize: false });
        firstProvider.dispose();
        laterProvider.dispose();
        otherProvider.dispose();
      });

      it("stops publishing on reentrant cancellation and reports late cleanup failures during deactivation", async (t) => {
        const manager = lumine.packages;
        const hub = manager.serviceHub;
        const pack = manager.loadPackage("package-with-provided-services");
        pack.requireMainModule();
        const provideSecond = t.mock.method(pack.mainModule, "provideSecondService");
        const releaseError = new Error("Failed reentrant release");
        const release = t.mock.fn(() => {
          throw releaseError;
        });
        const lateDelivery = t.mock.fn();
        let stopping, lateSubscriber, stillPublished;
        const first = hub.consume("service-1", "^0.4.1", () => {
          stopping = manager
            .deactivatePackage(pack.name, { serialize: false })
            .catch((error) => error);
          stillPublished = hub.hasProvider("service-1", "^0.4.1");
          lateSubscriber = hub.consume("service-1", "^0.4.1", lateDelivery);
          return new Disposable(release);
        });
        const subsequentDelivery = t.mock.fn();
        const subsequent = hub.consume("service-1", "^0.4.1", subsequentDelivery);

        await assert.rejects(manager.activatePackage(pack.name), {
          code: "PACKAGE_ACTIVATION_CANCELLED",
        });
        assert.equal(await stopping, releaseError);

        assert.equal(stillPublished, false);
        assert.equal(lateDelivery.mock.callCount(), 0);
        assert.equal(subsequentDelivery.mock.callCount(), 0);
        assert.equal(provideSecond.mock.callCount(), 0);
        assert.equal(release.mock.callCount(), 1);
        assert.equal(manager.getPackageLifecycleState(pack.name), "loaded");
        first.dispose();
        subsequent.dispose();
        lateSubscriber.dispose();
      });

      it("unpublishes its own services and finishes unload when a consumed service disposer throws", async (t) => {
        const dependency = lumine.packages.serviceHub.provide("service-1", "0.4.1", "dependency");
        const pack = lumine.packages.loadPackage("package-with-service-dependency");
        pack.requireMainModule();
        const primary = new Error("Consumed service cleanup failed");
        const consumerCleanup = t.mock.fn(() => {
          assert.equal(pack.activationDisposables, null);
          throw primary;
        });
        t.mock.method(pack.mainModule, "consumeDependency", () => {
          return new Disposable(consumerCleanup);
        });
        // This fixture only needs consumption for its usual tests. Register
        // the dependent facade from the same delivered dependency here.
        t.mock.method(pack.mainModule, "provideDependentService", () => "dependent-service");
        pack.mainModule.deactivate = t.mock.fn();
        await lumine.packages.activatePackage(pack.name);
        assert.equal(lumine.packages.serviceHub.hasProvider("dependent-service", "^1.0.0"), true);

        await assert.rejects(
          lumine.packages.unloadPackage(pack.name),
          (thrown) => thrown === primary,
        );

        assert.equal(consumerCleanup.mock.callCount(), 1);
        assert.equal(pack.mainModule.deactivate.mock.callCount(), 1);
        assert.equal(lumine.packages.serviceHub.hasProvider("dependent-service", "^1.0.0"), false);
        assert.equal(lumine.packages.isPackageLoaded(pack.name), false);
        const currentPackage = await lumine.packages.activatePackage(pack.name);
        assert.notEqual(currentPackage, pack);
        assert.notEqual(currentPackage.mainModule, pack.mainModule);
        assert.equal(lumine.packages.serviceHub.hasProvider("dependent-service", "^1.0.0"), true);
        await lumine.packages.unloadPackage(currentPackage.name);
        dependency.dispose();
      });

      it("consumes a package's dependencies before publishing its services", async (t) => {
        const consumeDependentService = t.mock.fn();
        const subscription = lumine.packages.serviceHub.consume(
          "dependent-service",
          "^1.0.0",
          consumeDependentService,
        );

        await lumine.packages.activatePackage("package-with-provided-services");
        await lumine.packages.activatePackage("package-with-service-dependency");

        assert.ok(
          consumeDependentService.mock.calls.some((call) =>
            isDeepStrictEqual(call.arguments, ["first-service-v4"]),
          ),
        );
        subscription.dispose();
      });

      for (const first of ["provider", "consumer"]) {
        it(`registers the highest compatible service version with the ${first} activated first`, async (t) => {
          const providerName = "package-with-provided-services";
          const consumerName = "package-with-consumed-services";
          const consumer = lumine.packages.loadPackage(consumerName);
          consumer.requireMainModule();
          const disposeFirst = t.mock.fn();
          const disposeSecond = t.mock.fn();
          const consumeV3 = t.mock.method(consumer.mainModule, "consumeFirstServiceV3", () => {});
          const consumeV4 = t.mock.method(
            consumer.mainModule,
            "consumeFirstServiceV4",
            constant({
              dispose: disposeFirst,
            }),
          );
          const consumeSecond = t.mock.method(
            consumer.mainModule,
            "consumeSecondService",
            constant({
              dispose: disposeSecond,
            }),
          );

          const activationOrder =
            first === "provider" ? [providerName, consumerName] : [consumerName, providerName];
          await lumine.packages.activatePackage(activationOrder[0]);
          assert.equal(consumeV3.mock.callCount(), 0);
          assert.equal(consumeV4.mock.callCount(), 0);
          assert.equal(consumeSecond.mock.callCount(), 0);
          if (first === "consumer") {
            assert.equal(lumine.packages.isPackageActive(providerName), false);
          }
          await lumine.packages.activatePackage(activationOrder[1]);
          assert.equal(consumeV3.mock.callCount(), 0);
          assert.deepEqual(
            consumeV4.mock.calls.map((call) => call.arguments),
            [["first-service-v4"]],
          );
          assert.deepEqual(
            consumeSecond.mock.calls.map((call) => call.arguments),
            [["second-service"]],
          );

          await lumine.packages.deactivatePackage(providerName);
          assert.equal(disposeFirst.mock.callCount(), 1);
          assert.equal(disposeSecond.mock.callCount(), 1);

          await lumine.packages.deactivatePackage(consumerName);
          await lumine.packages.activatePackage(providerName);
          assert.equal(consumeV3.mock.callCount(), 0);
          assert.equal(consumeV4.mock.callCount(), 1);
          assert.equal(consumeSecond.mock.callCount(), 1);
          assert.equal(disposeFirst.mock.callCount(), 1);
          assert.equal(disposeSecond.mock.callCount(), 1);
        });
      }

      it("tears services down again after a deactivate/reactivate cycle", async (t) => {
        const consumerModule = require("../../spec/fixtures/packages/package-with-consumed-services");

        // A fresh disposable per consume: the same object would dispose once
        // and silently absorb the second cycle this spec exists to pin.
        let disposalCount = 0;
        t.mock.method(
          consumerModule,
          "consumeFirstServiceV4",
          () => new Disposable(() => disposalCount++),
        );
        t.mock.method(consumerModule, "consumeSecondService", () => {});

        await lumine.packages.activatePackage("package-with-consumed-services");
        await lumine.packages.activatePackage("package-with-provided-services");
        await lumine.packages.deactivatePackage("package-with-provided-services");
        assert.equal(disposalCount, 1);

        // Re-activation must register the new service disposables somewhere a
        // second deactivation still reaches. A disposed CompositeDisposable
        // ignores adds, so keeping the old composite left the re-provided
        // service on the hub forever — a disabled icon package's provider
        // stayed in the chain after one off/on cycle.
        await lumine.packages.activatePackage("package-with-provided-services");
        await lumine.packages.deactivatePackage("package-with-provided-services");
        assert.equal(disposalCount, 2);
      });

      it("ignores provided and consumed services that do not exist", async (t) => {
        const addErrorHandler = t.mock.fn();
        lumine.notifications.onDidAddNotification(addErrorHandler);

        await lumine.packages.activatePackage("package-with-missing-consumed-services");
        await lumine.packages.activatePackage("package-with-missing-provided-services");
        assert.equal(
          lumine.packages.isPackageActive("package-with-missing-consumed-services"),
          true,
        );
        assert.equal(
          lumine.packages.isPackageActive("package-with-missing-provided-services"),
          true,
        );
        assert.equal(addErrorHandler.mock.callCount(), 0);
      });
    });
  });

  describe("::restoreDocumentStates", () => {
    it("hydrates initialized document owners and replaces detached inactive recovery data", async (t) => {
      const pack = await lumine.packages.activatePackage("package-with-serialization");
      const inactive = lumine.packages.loadPackage("package-with-deactivate");
      inactive.initializeForExternalUse("spec");
      t.mock.method(pack.mainModule, "restoreSessionState");
      t.mock.method(inactive, "restoreSessionState");
      const activate = t.mock.method(lumine.packages, "activatePackage");
      const serialize = t.mock.method(pack, "serializeSessionState");
      lumine.packages.documentStates = { absent: { value: "outgoing" } };
      const incoming = {
        [pack.name]: { someNumber: 42 },
        [inactive.name]: { someNumber: 99 },
        unloaded: { nested: ["incoming"] },
      };
      assert.equal(lumine.packages.restoreDocumentStates(incoming), undefined);
      assert.ok(
        pack.mainModule.restoreSessionState.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, [incoming[pack.name]]),
        ),
      );
      assert.equal(pack.mainModule.someNumber, 42);
      assert.deepEqual(
        inactive.restoreSessionState.mock.calls.map((call) => call.arguments),
        [[incoming[inactive.name]]],
      );
      assert.equal(activate.mock.callCount(), 0);
      assert.equal(serialize.mock.callCount(), 0);
      assert.notEqual(lumine.packages.documentStates, incoming);
      assert.equal(lumine.packages.getDocumentState("absent"), undefined);
      incoming.unloaded.nested.push("mutated");
      assert.deepEqual(lumine.packages.getDocumentState("unloaded"), { nested: ["incoming"] });
      assert.equal(lumine.packages.getActivePackage(pack.name), pack);
    });

    it("resets omitted namespaces and propagates failures to the restoration caller", async (t) => {
      const pack = await lumine.packages.activatePackage("package-with-serialization");
      t.mock.method(pack.mainModule, "restoreSessionState");
      lumine.packages.restoreDocumentStates({ [pack.name]: null });
      assert.ok(
        pack.mainModule.restoreSessionState.mock.calls.some((call) =>
          isDeepStrictEqual(call.arguments, [{}]),
        ),
      );
      pack.mainModule.restoreSessionState.mock.mockImplementation(() => {
        throw new Error("Restore failed");
      });
      assert.throws(() => lumine.packages.restoreDocumentStates({}), { message: "Restore failed" });
    });

    it("rejects asynchronous document hydration instead of allowing a partial restore", async (t) => {
      const pack = await lumine.packages.activatePackage("package-with-serialization");
      t.mock.method(pack.mainModule, "restoreSessionState", async () => undefined);
      assert.throws(
        () => lumine.packages.restoreDocumentStates({}),
        (error) => error instanceof TypeError && /must be synchronous/.test(error.message),
      );
    });

    it("skips uninitialized packages while replacing the state they will receive", (t) => {
      const pack = lumine.packages.loadPackage("package-with-serialization");
      t.mock.method(pack, "restoreSessionState");
      lumine.packages.restoreDocumentStates({ [pack.name]: { someNumber: 99 } });
      assert.equal(pack.restoreSessionState.mock.callCount(), 0);
      pack.initializeForExternalUse("spec");
      assert.equal(pack.mainModule.someNumber, 99);
    });

    it("skips a package generation withdrawn by an earlier recovery hook", async (t) => {
      const first = await lumine.packages.activatePackage("package-with-serialization");
      const second = await lumine.packages.activatePackage("package-with-deactivate");
      let withdrawn = false;
      const getLoadedPackage = lumine.packages.getLoadedPackage.bind(lumine.packages);
      t.mock.method(lumine.packages, "getLoadedPackage", (name) =>
        withdrawn && name === second.name ? undefined : getLoadedPackage(name),
      );
      t.mock.method(first.mainModule, "restoreSessionState", () => {
        withdrawn = true;
      });
      t.mock.method(second, "restoreSessionState");
      lumine.packages.restoreDocumentStates({});
      assert.notEqual(first.mainModule.restoreSessionState.mock.callCount(), 0);
      assert.equal(second.restoreSessionState.mock.callCount(), 0);
      withdrawn = false;
    });
  });

  describe("::serializeSessionState", () => {
    it("does not serialize packages that threw an error during activation", async (t) => {
      t.mock.method(lumine.window, "isSpecMode", () => false);
      t.mock.method(console, "warn", () => {});

      const badPack = lumine.packages.loadPackage("package-that-throws-on-activate");
      await assert.rejects(lumine.packages.activatePackage("package-that-throws-on-activate"));
      t.mock.method(badPack.mainModule, "serializeSessionState");

      lumine.packages.serializeSessionState();
      assert.equal(badPack.mainModule.serializeSessionState.mock.callCount(), 0);
    });

    it("rejects an incomplete snapshot when a package cannot serialize", async (t) => {
      const broken = await lumine.packages.activatePackage("package-with-serialize-error");
      await lumine.packages.activatePackage("package-with-serialization");
      assert.throws(() => lumine.packages.serializeSessionState());
      assert.equal(lumine.packages.documentStates["package-with-serialize-error"], undefined);
      t.mock.method(broken.mainModule, "serializeSessionState", constant({ recovered: true }));
      lumine.packages.serializeSessionState();
      assert.deepEqual(lumine.packages.documentStates["package-with-serialization"], {
        someNumber: 1,
      });
    });

    it("captures initialized inactive owners and detaches earlier snapshots", () => {
      const pack = lumine.packages.loadPackage("package-with-serialization");
      pack.initializeForExternalUse("spec");
      pack.mainModule.someNumber = 7;
      lumine.packages.setDocumentState("unloaded", { nested: ["saved"] });
      const outgoing = lumine.packages.serializeSessionState();
      assert.deepEqual(outgoing[pack.name], { someNumber: 7 });
      pack.mainModule.someNumber = 9;
      lumine.packages.getDocumentState("unloaded").nested.push("later");
      const current = lumine.packages.serializeSessionState();
      assert.deepEqual(current[pack.name], { someNumber: 9 });
      assert.deepEqual(outgoing[pack.name], { someNumber: 7 });
      assert.deepEqual(outgoing.unloaded, { nested: ["saved"] });
      assert.notEqual(outgoing, lumine.packages.documentStates);
    });

    it("keeps package document text roots through capture and portable restoration", (t) => {
      const pack = lumine.packages.loadPackage("package-with-serialization");
      pack.initializeForExternalUse("spec");
      const content = "unsaved notebook source\r\n".repeat(2000);
      const text = new PieceTree(content);
      const state = { cells: [{ sourceSnapshot: text }] };
      t.mock.method(pack, "serializeSessionState", () => state);

      const outgoing = lumine.packages.serializeSessionState();
      assert.notEqual(outgoing[pack.name], state);
      assert.equal(outgoing[pack.name].cells[0].sourceSnapshot, text);

      const portable = JSON.parse(JSON.stringify(portableSessionSnapshot(outgoing)));
      assert.equal(portable[pack.name].cells[0].sourceSnapshot.type, "LumineText");
      const restore = t.mock.method(pack, "restoreSessionState", () => {});
      lumine.packages.restoreDocumentStates(portable);

      const [restored] = restore.mock.calls[0].arguments;
      const restoredText = restored.cells[0].sourceSnapshot;
      assert.equal(restoredText instanceof PieceTree, true);
      assert.equal(restoredText.toString(), content);
      assert.equal(lumine.packages.getDocumentState(pack.name), restored);
    });
  });

  describe("::deactivatePackages()", () => {
    it("publishes menu removals once after all package teardown finishes", async (t) => {
      const first = await lumine.packages.activatePackage("package-with-deactivate");
      const second = await lumine.packages.activatePackage("package-with-serialization");
      first.activationDisposables.add(lumine.menu.add([{ label: "Bulk teardown first" }]));
      second.activationDisposables.add(lumine.menu.add([{ label: "Bulk teardown second" }]));
      let finish, started;
      const teardownStarted = new Promise((resolve) => (started = resolve));
      t.mock.method(first.mainModule, "deactivate", () => {
        started();
        return new Promise((resolve) => (finish = resolve));
      });
      const changed = t.mock.fn();
      const subscription = lumine.menu.onDidChange(changed);
      const deactivation = lumine.packages.deactivatePackages();
      try {
        await teardownStarted;
        assert.equal(changed.mock.callCount(), 0);
        assert.equal(
          lumine.menu.getTemplate().some((item) => item.label.startsWith("Bulk teardown")),
          false,
        );
      } finally {
        finish();
        await deactivation;
        subscription.dispose();
      }
      assert.deepEqual(
        changed.mock.calls.map((call) => call.arguments),
        [[lumine.menu.getTemplate()]],
      );
      assert.equal(lumine.packages.isPackageActive(first.name), false);
      assert.equal(lumine.packages.isPackageActive(second.name), false);
    });

    it("deactivates all packages but does not serialize them", async (t) => {
      const pack1 = await lumine.packages.activatePackage("package-with-deactivate");
      const pack2 = await lumine.packages.activatePackage("package-with-serialization");

      t.mock.method(pack1.mainModule, "deactivate", () => {});
      t.mock.method(pack2.mainModule, "serializeSessionState", () => {});
      await lumine.packages.deactivatePackages();
      assert.notEqual(pack1.mainModule.deactivate.mock.callCount(), 0);
      assert.equal(pack2.mainModule.serializeSessionState.mock.callCount(), 0);
    });

    // The window is going away, and the main process is waiting on the reply
    // before it may reload or close it. A package that will not finish gets
    // left behind rather than holding that open for good.
    it("bounds teardown even when the hidden document's timers do not advance", async (t) => {
      const pack = await lumine.packages.activatePackage("package-with-deactivate");
      const other = await lumine.packages.activatePackage("package-with-serialization");
      let finishDeactivation;
      t.mock.method(
        pack.mainModule,
        "deactivate",
        constant(new Promise((resolve) => (finishDeactivation = resolve))),
      );
      t.mock.method(console, "warn", () => {});

      const deactivation = lumine.packages.deactivatePackages({ timeout: 20 });
      await deactivation;

      assert.ok(console.warn.mock.calls[0].arguments[0].includes("package-with-deactivate"));
      // It stops being publicly active immediately even though its cleanup is
      // still running in the background.
      assert.equal(lumine.packages.isPackageActive("package-with-deactivate"), false);
      assert.equal(
        lumine.packages.getPackageLifecycleState("package-with-deactivate"),
        "deactivating",
      );
      assert.equal(lumine.packages.isPackageActive(other.name), false);

      finishDeactivation();
      await lumine.packages.deactivatePackage(pack.name);
      assert.equal(lumine.packages.getPackageLifecycleState("package-with-deactivate"), "loaded");
    });

    // One package refusing to deactivate must not answer for the rest: the
    // reply this feeds decides whether the window may unload at all. Spied on
    // the {Package} rather than its main module to cover rejection from any
    // stage of teardown.
    it("deactivates the rest when one rejects", async (t) => {
      const pack = await lumine.packages.activatePackage("package-with-deactivate");
      const other = await lumine.packages.activatePackage("package-with-serialization");
      t.mock.method(pack, "deactivate", constant(Promise.reject(new Error("nope"))));
      t.mock.method(console, "error", () => {});

      await lumine.packages.deactivatePackages();

      assert.notEqual(console.error.mock.callCount(), 0);
      assert.equal(lumine.packages.isPackageActive(other.name), false);
      assert.equal(lumine.packages.isPackageActive(pack.name), false);
    });
  });

  describe("::deactivatePackage() serialization", () => {
    it("honors the public serialize option", async (t) => {
      const pack = await lumine.packages.activatePackage("package-with-serialization");
      t.mock.method(pack.mainModule, "serializeSessionState");

      await lumine.packages.deactivatePackage(pack.name, { serialize: false });

      assert.equal(pack.mainModule.serializeSessionState.mock.callCount(), 0);
    });
  });

  describe("::deactivatePackage(id)", () => {
    afterEach(async () => {
      return lumine.packages.unloadPackages();
    });

    it("calls `deactivate` on the package's main module if activate was successful", async (t) => {
      t.mock.method(lumine.window, "isSpecMode", () => false);

      const pack = await lumine.packages.activatePackage("package-with-deactivate");
      assert.ok(lumine.packages.isPackageActive("package-with-deactivate"));
      t.mock.method(pack.mainModule, "deactivate");

      await lumine.packages.deactivatePackage("package-with-deactivate");
      assert.notEqual(pack.mainModule.deactivate.mock.callCount(), 0);
      assert.ok(!lumine.packages.isPackageActive("package-with-module"));
    });

    it("rolls a failed activation back to loaded", async () => {
      const pack = lumine.packages.loadPackage("package-that-throws-on-activate");
      await assert.rejects(lumine.packages.activatePackage(pack.name));
      assert.equal(lumine.packages.getPackageLifecycleState(pack.name), "loaded");
      assert.equal(lumine.packages.isPackageActive(pack.name), false);
    });

    for (const listenerThrows of [false, true]) {
      it(`preserves reactivation from a deactivation listener${listenerThrows ? " that throws" : ""}`, async () => {
        const pack = await lumine.packages.activatePackage("package-with-deactivate");
        let reactivation;
        const subscription = lumine.packages.onDidDeactivatePackage((deactivatedPackage) => {
          if (deactivatedPackage !== pack) return;
          subscription.dispose();
          assert.equal(lumine.packages.getPackageLifecycleState(pack.name), "loaded");
          assert.ok(!lumine.packages.getActivePackages().includes(pack));
          reactivation = lumine.packages.activatePackage(pack.name);
          if (listenerThrows) throw new Error("Deactivation listener failed");
        });

        const deactivation = lumine.packages.deactivatePackage(pack.name);
        if (listenerThrows) {
          await assert.rejects(deactivation, { message: "Deactivation listener failed" });
        } else {
          await deactivation;
        }
        await reactivation;

        assert.equal(lumine.packages.getActivePackage(pack.name), pack);
        assert.ok(lumine.packages.getActivePackages().includes(pack));
      });
    }

    it("preserves reactivation from a failed activation's rollback listener", async (t) => {
      const pack = lumine.packages.loadPackage("package-with-deactivate");
      const activationError = new Error("First activation failed");
      const activateMain = pack.activateMain.bind(pack);
      let firstActivation = true;
      t.mock.method(pack, "activateMain", (...args) => {
        if (firstActivation) {
          firstActivation = false;
          throw activationError;
        }
        return activateMain(...args);
      });
      t.mock.method(pack, "handleError", () => {});
      let reactivation;
      const subscription = lumine.packages.onDidDeactivatePackage((deactivatedPackage) => {
        if (deactivatedPackage !== pack) return;
        subscription.dispose();
        assert.equal(lumine.packages.getPackageLifecycleState(pack.name), "loaded");
        assert.ok(!lumine.packages.getActivePackages().includes(pack));
        reactivation = lumine.packages.activatePackage(pack.name);
      });

      await assert.rejects(
        lumine.packages.activatePackage(pack.name),
        (thrown) => thrown === activationError,
      );
      await reactivation;

      assert.equal(lumine.packages.getActivePackage(pack.name), pack);
      assert.ok(lumine.packages.getActivePackages().includes(pack));
    });

    it("tears down a self-cancelled activation once when its bootstrap also throws", async (t) => {
      const pack = lumine.packages.loadPackage("package-with-deactivate");
      const activateMain = pack.activateMain.bind(pack);
      let firstActivation = true;
      let deactivation, reactivation, finishTeardown;
      let teardownCalls = 0;
      t.mock.method(pack, "activateMain", (...args) => {
        if (firstActivation) {
          firstActivation = false;
          deactivation = lumine.packages.deactivatePackage(pack.name, { serialize: false });
          throw new Error("Bootstrap threw after cancelling itself");
        }
        return activateMain(...args);
      });
      t.mock.method(pack, "deactivate", () => {
        teardownCalls++;
        if (teardownCalls > 1) return Promise.resolve();
        return new Promise((resolve) => (finishTeardown = resolve));
      });
      t.mock.method(pack, "handleError", () => {});
      let deactivationEvents = 0;
      const subscription = lumine.packages.onDidDeactivatePackage((deactivatedPackage) => {
        if (deactivatedPackage !== pack) return;
        deactivationEvents++;
        if (deactivationEvents === 1) reactivation = lumine.packages.activatePackage(pack.name);
      });

      await assert.rejects(lumine.packages.activatePackage(pack.name), {
        code: "PACKAGE_ACTIVATION_CANCELLED",
      });
      assert.equal(teardownCalls, 1);
      finishTeardown();
      await deactivation;
      await reactivation;

      assert.equal(deactivationEvents, 1);
      assert.equal(lumine.packages.getActivePackage(pack.name), pack);
      assert.ok(lumine.packages.getActivePackages().includes(pack));
      subscription.dispose();
    });

    for (const resourcesFail of [false, true]) {
      it(`finishes deactivation after an activation observer throws and resources ${resourcesFail ? "reject" : "resolve"}`, async (t) => {
        const pack = lumine.packages.loadPackage("package-with-deactivate");
        let finishResources;
        const resourceError = new Error("Resource discovery failed");
        t.mock.method(
          pack,
          "loadGrammars",
          constant(
            new Promise((resolve, reject) => {
              finishResources = () => (resourcesFail ? reject(resourceError) : resolve());
            }),
          ),
        );
        t.mock.method(pack, "deactivate");
        t.mock.method(pack, "handleError", () => {});
        const subscription = lumine.packages.onDidActivatePackage((activatedPackage) => {
          if (activatedPackage !== pack) return;
          subscription.dispose();
          throw new Error("Activation observer failed");
        });

        assert.throws(() => lumine.packages.activatePackage(pack.name), {
          message: "Activation observer failed",
        });
        const deactivation = lumine.packages.deactivatePackage(pack.name, { serialize: false });
        await Promise.resolve();
        assert.equal(pack.deactivate.mock.callCount(), 0);
        finishResources();
        await deactivation;

        assert.equal(pack.deactivate.mock.callCount(), 1);
        assert.equal(lumine.packages.getPackageLifecycleState(pack.name), "loaded");
        assert.ok(!lumine.packages.getActivePackages().includes(pack));
        if (resourcesFail) {
          assert.ok(
            pack.handleError.mock.calls.some((call) =>
              isDeepStrictEqual(call.arguments, [
                `Failed to finish loading the ${pack.name} package resources`,
                resourceError,
              ]),
            ),
          );
        }
      });
    }

    it("does not withdraw a replacement package when an old generation finishes deactivating", async (t) => {
      const manager = new PackageManager({});
      let finishTeardown;
      const pack = {
        name: "replaced-package",
        mainInitialized: true,
        stopAcceptingConsumedServices() {},
        disposeProvidedServices() {},
        disposeActivationEntryPoints() {},
        deactivate: () => new Promise((resolve) => (finishTeardown = resolve)),
        finishDeactivation: t.mock.fn(),
      };
      const record = manager.registerPackageLifecycle(pack);
      manager.loadedPackages[pack.name] = pack;
      manager.activePackages[pack.name] = pack;
      manager.setPackageLifecycleState(record, "active");
      const deactivation = manager.deactivatePackage(pack.name, { serialize: false });

      const replacement = { name: pack.name };
      const replacementRecord = manager.registerPackageLifecycle(replacement);
      manager.loadedPackages[pack.name] = replacement;
      manager.activePackages[pack.name] = replacement;
      manager.setPackageLifecycleState(replacementRecord, "active");
      finishTeardown();
      await deactivation;

      assert.equal(pack.finishDeactivation.mock.callCount(), 1);
      assert.equal(manager.getActivePackage(pack.name), replacement);
      assert.deepEqual(manager.getActivePackages(), [replacement]);
    });

    it("propagates a main module's deactivate exception after finalizing the lifecycle", async () => {
      const pack = await lumine.packages.activatePackage("package-that-throws-on-deactivate");
      await assert.rejects(lumine.packages.deactivatePackage(pack.name), { message: "Top that" });
      assert.equal(pack.mainInitialized, false);
      assert.equal(pack.mainActivated, false);
      assert.equal(lumine.packages.getPackageLifecycleState(pack.name), "loaded");
      assert.equal(lumine.packages.isPackageActive(pack.name), false);
    });

    // Nothing retries a failed teardown, so a package left listed
    // as active would stay that way for the session — refused by
    // `unloadPackage` and handed straight back by `activatePackage`.
    it("stops treating a package as active when deactivation itself fails", async (t) => {
      const pack = await lumine.packages.activatePackage("package-with-deactivate");
      const deactivated = [];
      const subscription = lumine.packages.onDidDeactivatePackage((p) => deactivated.push(p.name));
      t.mock.method(pack, "deactivate", () => {
        throw new Error("nope");
      });

      await assert.rejects(lumine.packages.deactivatePackage(pack.name));

      assert.equal(lumine.packages.isPackageActive(pack.name), false);
      assert.ok(deactivated.includes(pack.name));
      subscription.dispose();
      // No longer refused, which is the state this is really about.
      await lumine.packages.unloadPackage(pack.name);
    });

    it("keeps the activation signal alive until its generation is deactivated", async (t) => {
      const pack = lumine.packages.loadPackage("package-with-view-providers");
      pack.requireMainModule();
      let activationSignal;
      t.mock.method(pack.mainModule, "activate", ({ signal }) => {
        activationSignal = signal;
      });
      await lumine.packages.activatePackage(pack.name);
      assert.equal(activationSignal.aborted, false);

      await lumine.packages.deactivatePackage(pack.name);

      assert.equal(activationSignal.aborted, true);
    });

    it("shares teardown ownership before calling a reentrant serializer", async (t) => {
      const pack = await lumine.packages.activatePackage("package-with-serialization");
      let reentrantDeactivation;
      t.mock.method(pack.mainModule, "serializeSessionState", () => {
        reentrantDeactivation = lumine.packages.deactivatePackage(pack.name);
        return { someNumber: 77 };
      });
      t.mock.method(pack, "deactivate");

      await lumine.packages.deactivatePackage(pack.name);
      await reentrantDeactivation;

      assert.equal(pack.mainModule.serializeSessionState.mock.callCount(), 1);
      assert.equal(pack.deactivate.mock.callCount(), 1);
      assert.equal(lumine.packages.getPackageLifecycleState(pack.name), "loaded");
    });

    it("preserves main teardown and observer failures while withdrawing the active package", async (t) => {
      const pack = await lumine.packages.activatePackage("package-with-view-providers");
      const primary = new Error("Main teardown failed");
      const observer = new Error("Deactivation observer failed");
      t.mock.method(pack.mainModule, "deactivate", () => {
        throw primary;
      });
      const subscription = lumine.packages.onDidDeactivatePackage((deactivated) => {
        if (deactivated === pack) throw observer;
      });

      const failure = await lumine.packages.deactivatePackage(pack.name).catch((error) => error);

      assert.deepEqual(failure.errors, [primary, observer]);
      assert.equal(failure.cause, primary);
      assert.equal(lumine.packages.getPackageLifecycleState(pack.name), "loaded");
      assert.equal(lumine.packages.isPackageActive(pack.name), false);
      subscription.dispose();
    });

    it("removes the package's grammars", async () => {
      await lumine.packages.activatePackage("package-with-grammars");
      await lumine.packages.deactivatePackage("package-with-grammars");
      assert.equal(lumine.grammars.selectGrammar("a.alot").name, "None");
      assert.equal(lumine.grammars.selectGrammar("a.alittle").name, "None");
    });

    it("removes the package's keymaps", async () => {
      await lumine.packages.activatePackage("package-with-keymaps");
      await lumine.packages.deactivatePackage("package-with-keymaps");
      assert.equal(
        lumine.keymaps.findKeyBindings({
          keystrokes: "ctrl-z",
          target: createTestElement("test-1"),
        }).length,
        0,
      );
      assert.equal(
        lumine.keymaps.findKeyBindings({
          keystrokes: "ctrl-z",
          target: createTestElement("test-2"),
        }).length,
        0,
      );
    });

    it("removes the package's stylesheets", async () => {
      await lumine.packages.activatePackage("package-with-styles");
      await lumine.packages.deactivatePackage("package-with-styles");

      const one =
        require.resolve("../../spec/fixtures/packages/package-with-style-sheets-manifest/styles/1.css");
      const two =
        require.resolve("../../spec/fixtures/packages/package-with-style-sheets-manifest/styles/2.css");
      const three =
        require.resolve("../../spec/fixtures/packages/package-with-style-sheets-manifest/styles/3.css");
      assert.ok(!lumine.themes.stylesheetElementForId(one));
      assert.ok(!lumine.themes.stylesheetElementForId(two));
      assert.ok(!lumine.themes.stylesheetElementForId(three));
    });

    it("removes the package's scoped-properties", async () => {
      const pack = await lumine.packages.activatePackage("package-with-settings");
      await pack.settingsPromise;
      assert.equal(
        lumine.config.get("editor.commentStart", {
          scope: [".source.omg"],
        }),
        "//",
      );

      await lumine.packages.deactivatePackage("package-with-settings");
      assert.equal(
        lumine.config.get("editor.commentStart", {
          scope: [".source.omg"],
        }),
        undefined,
      );
    });

    it("invokes ::onDidDeactivatePackage listeners with the deactivated package", async () => {
      await lumine.packages.activatePackage("package-with-main");

      let deactivatedPackage;
      lumine.packages.onDidDeactivatePackage((pack) => {
        deactivatedPackage = pack;
      });

      await lumine.packages.deactivatePackage("package-with-main");
      assert.equal(deactivatedPackage.name, "package-with-main");
    });
  });

  describe("::activate()", () => {
    beforeEach((t) => {
      t.mock.method(lumine.window, "isSpecMode", () => false);
      snapshotDeprecations();
      t.mock.method(console, "warn", () => {});
      lumine.packages.loadPackages();

      const loadedPackages = lumine.packages.getLoadedPackages();
      assert.ok(loadedPackages.length > 0);
    });

    afterEach(async () => {
      await lumine.packages.deactivatePackages();
      await lumine.packages.unloadPackages();
      restoreDeprecationsSnapshot();
    });

    it("sets hasActivatedInitialPackages", async (t) => {
      t.mock.method(lumine.styles, "getUserStyleSheetPath", () => null);
      t.mock.method(lumine.packages, "activatePackages", () => {});
      assert.equal(lumine.packages.hasActivatedInitialPackages(), false);

      await lumine.packages.activate();
      assert.equal(lumine.packages.hasActivatedInitialPackages(), true);
    });

    it("activates all the packages, and none of the themes", (t) => {
      const packageActivator = t.mock.method(lumine.packages, "activatePackages", () => {});
      const themeActivator = t.mock.method(lumine.themes, "activatePackages", () => {});

      lumine.packages.activate();

      assert.notEqual(packageActivator.mock.callCount(), 0);
      assert.notEqual(themeActivator.mock.callCount(), 0);

      const packages = packageActivator.mock.calls.at(-1).arguments[0];
      for (let pack of packages) {
        assert.equal(pack.getType(), "lumine");
      }

      const themes = themeActivator.mock.calls.at(-1).arguments[0];
      themes.map((theme) => assert.ok(["theme"].includes(theme.getType())));
    });

    it("calls callbacks registered with ::onDidActivateInitialPackages", async (t) => {
      const package1 = lumine.packages.loadPackage("package-with-main");
      const package2 = lumine.packages.loadPackage("package-with-index");
      const package3 = lumine.packages.loadPackage("package-with-main");
      t.mock.method(lumine.packages, "getLoadedPackages", constant([package1, package2, package3]));
      t.mock.method(lumine.themes, "activatePackages", () => {});

      await lumine.packages.activate();

      lumine.packages.getLoadedPackages.mock.restore();
      assert.equal(lumine.packages.getActivePackages().includes(package1), true);
      assert.equal(lumine.packages.getActivePackages().includes(package2), true);
      assert.equal(lumine.packages.getActivePackages().includes(package3), true);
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

  describe("::enablePackage(id) and ::disablePackage(id)", () => {
    describe("with packages", () => {
      it("enables a disabled package", async () => {
        const packageName = "package-with-main";
        lumine.config.pushAtKeyPath("core.disabledPackages", packageName);
        lumine.packages.observeDisabledPackages();
        assert.equal(lumine.config.transactDepth, 0);
        assert.ok(lumine.config.get("core.disabledPackages").includes(packageName));

        const pack = await lumine.packages.enablePackage(packageName);

        assert.ok(lumine.packages.getLoadedPackages().includes(pack));
        assert.ok(lumine.packages.getActivePackages().includes(pack));
        assert.ok(!lumine.config.get("core.disabledPackages").includes(packageName));
      });

      it("disables an enabled package", async () => {
        const packageName = "package-with-main";
        const pack = await lumine.packages.activatePackage(packageName);

        lumine.packages.observeDisabledPackages();
        assert.ok(!lumine.config.get("core.disabledPackages").includes(packageName));
        await lumine.packages.disablePackage(packageName);

        assert.ok(!lumine.packages.getActivePackages().includes(pack));
        assert.ok(lumine.config.get("core.disabledPackages").includes(packageName));
      });

      it("returns null if the package cannot be loaded", async (t) => {
        t.mock.method(console, "warn", () => {});
        assert.equal(await lumine.packages.enablePackage("this-doesnt-exist"), null);
        assert.equal(console.warn.mock.callCount(), 1);
      });

      it("does not disable an already disabled package", async () => {
        const packageName = "package-with-main";
        lumine.config.pushAtKeyPath("core.disabledPackages", packageName);
        lumine.packages.observeDisabledPackages();
        assert.ok(lumine.config.get("core.disabledPackages").includes(packageName));

        await lumine.packages.disablePackage(packageName);
        const packagesDisabled = lumine.config
          .get("core.disabledPackages")
          .filter((pack) => pack === packageName);
        assert.deepEqual(packagesDisabled.length, 1);
      });
    });

    describe("with themes", () => {
      beforeEach(async () => {
        await lumine.themes.activateThemes();
      });
      afterEach(async () => {
        await lumine.themes.deactivateThemes();
      });

      it("enables and disables a theme", async () => {
        const packageName = "theme-with-package-file";
        assert.ok(!lumine.config.get(lumine.themes.getActiveThemesKeyPath()).includes(packageName));
        assert.ok(!lumine.config.get("core.disabledPackages").includes(packageName));

        const pack = await lumine.packages.enablePackage(packageName);
        assert.equal(lumine.packages.isPackageActive(packageName), true);
        assert.ok(lumine.config.get(lumine.themes.getActiveThemesKeyPath()).includes(packageName));
        assert.ok(!lumine.config.get("core.disabledPackages").includes(packageName));

        await lumine.packages.disablePackage(packageName);

        assert.ok(!lumine.packages.getActivePackages().includes(pack));
        assert.ok(!lumine.config.get(lumine.themes.getActiveThemesKeyPath()).includes(packageName));
        assert.ok(!lumine.config.get(lumine.themes.getActiveThemesKeyPath()).includes(packageName));
        assert.ok(!lumine.config.get("core.disabledPackages").includes(packageName));
      });
    });
  });

  describe("::getAvailablePackageNames", () => {
    it("detects a symlinked package", () => {
      const packageSymLinkedSource = path.join(
        require("node:path").resolve(__dirname, "../../spec"),
        "fixtures",
        "packages",
        "folder",
        "package-symlinked",
      );
      const destination = path.join(lumine.packages.getPackageDirPaths()[0], "package-symlinked");
      // The fixture must be a real directory: a junction to a missing target is
      // not enumerated, so without this the symptom is an unexplained empty
      // result rather than the missing fixture.
      assert.equal(
        fs.isDirectorySync(packageSymLinkedSource),
        true,
        `the ${path.basename(packageSymLinkedSource)} fixture is missing from the checkout`,
      );

      removeLink(destination);
      // A junction rather than a symlink: creating a symlink on Windows needs
      // Developer Mode or elevation, a junction needs neither.
      fs.symlinkSync(packageSymLinkedSource, destination, "junction");
      try {
        const availablePackages = lumine.packages.getAvailablePackageNames();
        assert.equal(availablePackages.includes("package-symlinked"), true);
      } finally {
        removeLink(destination);
      }
    });
  });

  describe("package identity and shadowing", () => {
    let packagesDirPath;

    beforeEach(() => {
      packagesDirPath = fs.realpathSync(temp.mkdirSync("lumine-package-identity-"));
      // Ahead of every other directory, so these fixtures decide the outcome.
      lumine.packages.packageDirPaths.unshift(packagesDirPath);
      lumine.packages.refreshPackageIndex();
    });

    afterEach(() => {
      const index = lumine.packages.packageDirPaths.indexOf(packagesDirPath);
      if (index > -1) lumine.packages.packageDirPaths.splice(index, 1);
      lumine.packages.refreshPackageIndex();
      fs.removeSync(packagesDirPath);
    });

    function writePackage(dirname, metadata, directory = packagesDirPath) {
      const packagePath = path.join(directory, dirname);
      fs.makeTreeSync(packagePath);
      fs.writeFileSync(
        path.join(packagePath, "package.json"),
        `${JSON.stringify(metadata, null, 2)}\n`,
      );
      lumine.packages.refreshPackageIndex();
      return packagePath;
    }

    it("resolves an explicit cwd-relative package directory to an absolute loadable path", async () => {
      const cwd = fs.realpathSync(process.cwd());
      const directory = fs.mkdtempSync(path.join(cwd, "cwd-relative-package-"));
      const relative = path.basename(directory);
      fs.writeFileSync(
        path.join(directory, "package.json"),
        JSON.stringify({
          name: relative,
          version: "1.0.0",
          main: "main.js",
          engines: { lumine: "^1.0.0" },
        }),
      );
      fs.writeFileSync(path.join(directory, "main.js"), "module.exports = { value: 42 };");
      const removeFixture = () => {
        if (
          path.dirname(directory) !== cwd ||
          !path.basename(directory).startsWith("cwd-relative-package-")
        )
          throw new Error("Unexpected cwd-relative package fixture path");
        fs.removeSync(directory);
      };
      try {
        assert.equal(lumine.packages.resolvePackagePath(relative), directory);
        assert.equal(lumine.packages.inventory.describePackagePath(relative).path, directory);
        const pack = await lumine.packages.activatePackage(relative);
        assert.equal(pack.path, directory);
        assert.equal(pack.mainModule.value, 42);
      } finally {
        if (lumine.packages.getLoadedPackage(relative))
          await lumine.packages.unloadPackage(relative);
        removeFixture();
      }
    });

    it("identifies a package by its manifest name, not by its directory", async () => {
      const packagePath = writePackage("some-checkout", { name: "renamed-package" });

      assert.ok(lumine.packages.getAvailablePackageNames().includes("renamed-package"));
      assert.ok(!lumine.packages.getAvailablePackageNames().includes("some-checkout"));
      assert.equal(lumine.packages.resolvePackagePath("renamed-package"), packagePath);
      assert.equal(lumine.packages.resolvePackagePath("some-checkout"), null);

      const pack = lumine.packages.loadPackage("renamed-package");
      assert.equal(pack.name, "renamed-package");
      assert.equal(pack.path, packagePath);
      await lumine.packages.unloadPackage("renamed-package");
    });

    it("falls back to the directory name when the manifest declares none", () => {
      writePackage("nameless-package", { version: "1.0.0" });

      const available = lumine.packages.getAvailablePackage("nameless-package");
      assert.equal(available.name, "nameless-package");
      assert.equal(available.nameSource, "dirname");
    });

    it("loads only the first directory providing a name, and reports the rest", async (t) => {
      const winnerPath = writePackage("aaa-copy", { name: "duplicated-package" });
      const loserPath = writePackage("zzz-copy", { name: "duplicated-package" });
      const disabledName = "package-identity-disabled";
      writePackage(disabledName, { name: disabledName });
      const readRoot = t.mock.method(lumine.packages.inventory, "readPackageRootEntries");

      const winners = lumine.packages
        .getAvailablePackages()
        .filter((pack) => pack.name === "duplicated-package");
      assert.deepEqual(
        winners.map((pack) => pack.path),
        [winnerPath],
      );

      const everyCopy = lumine.packages
        .getAvailablePackages({ includeShadowed: true })
        .filter((pack) => pack.name === "duplicated-package");
      assert.deepEqual(
        everyCopy.map((pack) => pack.path),
        [winnerPath, loserPath],
      );
      assert.deepEqual(
        everyCopy.map((pack) => pack.isWinner),
        [true, false],
      );
      assert.equal(everyCopy[1].shadowedBy.path, winnerPath);
      assert.equal(readRoot.mock.callCount(), 0);

      const disabled = lumine.packages.getAvailablePackage(disabledName);
      assert.equal(lumine.packages.loadAvailablePackage(disabled, new Set([disabledName])), null);
      assert.equal(readRoot.mock.callCount(), 0);

      assert.equal(lumine.packages.loadPackage("duplicated-package").path, winnerPath);
      assert.deepEqual(
        readRoot.mock.calls.map((call) => call.arguments),
        [[winnerPath, false]],
      );
      assert.deepEqual(everyCopy[1].packageRootEntries, new Set(["package.json"]));
      await lumine.packages.unloadPackage("duplicated-package");
    });

    it("shares discovery during a lookup batch and only invalidates the edited manifest", (t) => {
      const edited = writePackage("package-identity-edited", { version: "1.0.0" });
      writePackage("package-identity-stable", { version: "1.0.0" });
      const scan = t.mock.method(lumine.packages.inventory, "scanAvailablePackages");
      const index = lumine.packages.getAvailablePackageIndex();
      const stable = lumine.packages.getAvailablePackage("package-identity-stable");
      assert.ok(lumine.packages.getAvailablePackages().includes(stable));
      assert.equal(index.get("package-identity-stable"), stable);
      assert.equal(Object.isFrozen(stable), true);
      assert.equal(scan.mock.callCount(), 1);

      fs.writeFileSync(path.join(edited, "package.json"), JSON.stringify({ version: "2.0.0" }));
      lumine.packages.refreshPackageIndex(edited);
      assert.equal(
        lumine.packages.getAvailablePackage("package-identity-edited").metadata.version,
        "2.0.0",
      );
      assert.equal(
        lumine.packages.getAvailablePackage("package-identity-stable").metadata,
        stable.metadata,
      );
      assert.equal(index.get("package-identity-edited").metadata.version, "1.0.0");
      assert.equal(scan.mock.callCount(), 2);
    });

    it("picks up external directory changes after the current lookup batch", async () => {
      const name = "package-identity-external";
      assert.equal(lumine.packages.getAvailablePackage(name), undefined);
      const external = path.join(packagesDirPath, name);
      fs.makeTreeSync(external);
      fs.writeFileSync(path.join(external, "package.json"), JSON.stringify({ name }));
      await Promise.resolve();
      assert.equal(lumine.packages.getAvailablePackage(name).path, external);
    });

    it("retries background discovery when a package copy changes during the read", async (t) => {
      const oldPath = writePackage("package-identity-old", { name: "indexed-copy" });
      const staleEntries = fs.readdirSync(packagesDirPath, { withFileTypes: true });
      const reading = Promise.withResolvers();
      const release = Promise.withResolvers();
      const read = fs.promises.readdir.bind(fs.promises);
      let reads = 0;
      t.mock.method(fs.promises, "readdir", (directory, options) => {
        if (directory === packagesDirPath && ++reads === 1) {
          reading.resolve();
          return release.promise;
        }
        return read(directory, options);
      });
      const loading = lumine.packages.loadAvailablePackageIndex();
      try {
        await reading.promise;
        const newPath = path.join(packagesDirPath, "package-identity-new");
        fs.renameSync(oldPath, newPath);
        lumine.packages.refreshPackageIndex(oldPath);
        release.resolve(staleEntries);
        const index = await loading;
        assert.equal(index.get("indexed-copy").path, newPath);
        assert.equal(
          index.copies.some((pack) => pack.path === oldPath),
          false,
        );
        assert.equal(reads, 2);
      } finally {
        release.resolve(staleEntries);
        await loading;
      }
    });

    it("prefers a package directory that comes earlier in the search path", () => {
      const otherDirPath = fs.realpathSync(temp.mkdirSync("lumine-package-identity-lower-"));
      lumine.packages.packageDirPaths.push(otherDirPath);
      try {
        writePackage("zzz-higher-priority", { name: "tiered-package" });
        writePackage("aaa-lower-priority", { name: "tiered-package" }, otherDirPath);

        const winner = lumine.packages.getAvailablePackage("tiered-package");
        assert.equal(winner.dirname, "zzz-higher-priority");
      } finally {
        const index = lumine.packages.packageDirPaths.indexOf(otherDirPath);
        if (index > -1) lumine.packages.packageDirPaths.splice(index, 1);
        lumine.packages.refreshPackageIndex();
        fs.removeSync(otherDirPath);
      }
    });

    describe("::reconcilePackage(name)", () => {
      it("loads the copy that takes over when the loaded one is removed", async () => {
        const winnerPath = writePackage("aaa-copy", { name: "duplicated-package" });
        const loserPath = writePackage("zzz-copy", { name: "duplicated-package" });

        assert.equal(lumine.packages.loadPackage("duplicated-package").path, winnerPath);

        fs.removeSync(winnerPath);
        const pack = await lumine.packages.reconcilePackage("duplicated-package");

        assert.equal(pack.path, loserPath);
        assert.equal(lumine.packages.getLoadedPackage("duplicated-package").path, loserPath);
        await lumine.packages.unloadPackage("duplicated-package");
      });

      it("unloads the package when nothing on disk provides its name any more", async () => {
        const packagePath = writePackage("only-copy", { name: "solo-package" });
        assert.equal(lumine.packages.loadPackage("solo-package").path, packagePath);

        fs.removeSync(packagePath);
        assert.equal(await lumine.packages.reconcilePackage("solo-package"), null);
        assert.equal(lumine.packages.isPackageLoaded("solo-package"), false);
      });

      it("keeps the loaded package when it still owns the name", async () => {
        const packagePath = writePackage("only-copy", { name: "solo-package" });
        const loaded = lumine.packages.loadPackage("solo-package");

        assert.equal(await lumine.packages.reconcilePackage("solo-package"), loaded);
        assert.equal(lumine.packages.getLoadedPackage("solo-package").path, packagePath);
        await lumine.packages.unloadPackage("solo-package");
      });
    });
  });
});

// Deletes a link to a directory without following it. `fs.removeSync` recurses
// through a junction and empties the directory it points at, which is how this
// fixture has twice been deleted by a spec run and then committed as gone.
// `unlink` covers the POSIX symlink; Windows rejects it for a junction, where
// `rmdir` removes the reparse point and leaves the target alone.
function removeLink(linkPath) {
  let stats;
  try {
    stats = fs.lstatSync(linkPath);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }

  if (!stats.isSymbolicLink() && !stats.isDirectory()) {
    throw new Error(`Refusing to remove ${linkPath}: it is neither a link nor a directory`);
  }

  try {
    fs.unlinkSync(linkPath);
  } catch (error) {
    if (error.code !== "EPERM" && error.code !== "EISDIR") throw error;
    fs.rmdirSync(linkPath);
  }
}
