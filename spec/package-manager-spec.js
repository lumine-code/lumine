const path = require("path");
const Package = require("../src/package");
const PackageManager = require("../src/package-manager");
const temp = require("@lumine-code/fs-temp").track();
const fs = require("@lumine-code/fs-plus");
const { Disposable } = require("lumine");
const { buildKeydownEvent } = require("../src/keymap-extensions");
const { mockLocalStorage } = require("./helpers/mock-local-storage");
const ModuleCache = require("../src/module-cache");
const { PieceTree } = require("../src/text-model");
const { portableSessionSnapshot } = require("../src/serialized-text");

describe("PackageManager", () => {
  function createTestElement(className) {
    const element = document.createElement("div");
    element.className = className;
    return element;
  }

  beforeEach(() => {
    spyOn(ModuleCache, "add");
  });

  it("measures entrypoint loading separately from later initialization", () => {
    let now = 0;
    spyOn(window.performance, "now").and.callFake(() => now);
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
    expect(pack.mainModuleLoadTime).toBe(9);
    expect(now).toBe(32);
  });

  describe("initial package failure isolation", () => {
    let directory, packs, originalFlags;
    beforeEach(() => {
      directory = temp.mkdirSync("native-bootstrap-isolation");
      packs = [];
      originalFlags = {
        initialPackagesLoaded: lumine.packages.initialPackagesLoaded,
        initialPackagesInitialized: lumine.packages.initialPackagesInitialized,
      };
      lumine.packages.initialPackagesLoaded = true;
      lumine.packages.initialPackagesInitialized = false;
      spyOn(lumine.packages, "getLoadedPackagesForTypes").and.returnValue(packs);
      spyOn(lumine.window, "isSpecMode").and.returnValue(false);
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
    it("withdraws early directory providers from packages that fail initialization", () => {
      const manager = lumine.packages;
      const service = "project.directory-provider";
      const release = jasmine.createSpy("release");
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
        expect(manager.serviceHub.hasProvider(service, "^1.0.0")).toBeTrue();
        manager.initializePackages();
        expect(pack.loadError.message).toBe("Cannot initialize directory provider");
        expect(manager.serviceHub.hasProvider(service, "^1.0.0")).toBeFalse();
        expect(release).toHaveBeenCalledTimes(1);
      } finally {
        subscription.dispose();
      }
    });

    for (const phase of ["entrypoint", "initialize", "activate"]) {
      it(`isolates an actual native binding failure during ${phase} and starts the remaining packages`, async () => {
        const nativeRequire = 'require("./node_modules/unused-native/build/Release/binding.node");';
        const partialCommand = "spec:native-partial-" + phase;
        const deserializerName = "StartupBadNative-" + phase;
        const addViewProvider = spyOn(lumine.views, "addViewProvider").and.callThrough();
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
        const provideView = addViewProvider.calls.mostRecent().args[0];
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
        const notified = jasmine.createSpy("native startup notification");
        const subscription = lumine.notifications.onDidAddNotification(notified);
        try {
          expect(() => lumine.packages.initializePackages()).not.toThrow();
          expect(Number.isFinite(bad.mainModuleLoadTime)).toBeTrue();
          await expectAsync(Promise.all(lumine.packages.activatePackages(packs))).toBeResolved();
          const failure = phase === "activate" ? bad.activationError : bad.loadError;
          expect(failure.code).toBe("ERR_DLOPEN_FAILED");
          if (phase !== "activate") {
            expect(
              lumine.deserializers.deserialize({ deserializer: deserializerName }),
            ).toBeUndefined();
            expect(provideView({})).toBeUndefined();
            expect(bad.loadError).toBe(failure);
          }
          expect(lumine.packages.isPackageActive(bad.name)).toBeFalse();
          expect(lumine.packages.getPackageLifecycleState(bad.name)).toBe("loaded");
          expect(lumine.packages.isPackageActive(healthy.name)).toBeTrue();
          expect(healthy.mainModule.initialized).toBeTrue();
          expect(healthy.mainModule.activated).toBeTrue();
          expect(
            lumine.commands
              .findCommands({ target: lumine.workspace.getElement() })
              .some(({ name }) => name === partialCommand),
          ).toBeFalse();
          expect(notified.calls.count()).toBe(1);
          expect(notified.calls.first().args[0].options.packageName).toBe(bad.name);
          await expectAsync(lumine.packages.activatePackage(bad.name)).toBeRejectedWith(
            phase === "activate"
              ? jasmine.objectContaining({ code: "ERR_DLOPEN_FAILED" })
              : failure,
          );
          expect(lumine.packages.isPackageActive(healthy.name)).toBeTrue();
          expect(notified.calls.count()).toBe(phase === "activate" ? 2 : 1);
        } finally {
          subscription.dispose();
        }
      });
    }
  });

  it("completes reset after a service cleanup error and unloads every package", async () => {
    const primary = new Error("Service cleanup failed during reset");
    const provider = await lumine.packages.activatePackage("package-with-provided-services");
    const consumer = lumine.packages.loadPackage("package-with-consumed-services");
    consumer.requireMainModule();
    const cleanup = jasmine.createSpy("cleanup").and.callFake(() => {
      throw primary;
    });
    spyOn(consumer.mainModule, "consumeFirstServiceV4").and.callFake(() => new Disposable(cleanup));
    await lumine.packages.activatePackage(consumer.name);
    spyOn(provider.mainModule, "deactivate").and.callThrough();
    spyOn(consumer.mainModule, "deactivate").and.callThrough();
    const oldHook = jasmine.createSpy("oldHook");
    lumine.packages.hooks.on("spec:after-package-reset", oldHook);

    await expectAsync(lumine.packages.reset()).toBeRejectedWith(primary);

    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(provider.mainModule.deactivate).toHaveBeenCalledTimes(1);
    expect(consumer.mainModule.deactivate).toHaveBeenCalledTimes(1);
    expect(lumine.packages.getLoadedPackages()).toEqual([]);
    expect(lumine.packages.getActivePackages()).toEqual([]);
    expect(lumine.packages.serviceHub.hasProvider("service-1", "^0.4.1")).toBe(false);
    expect(provider.lifecycleState).toBe("unloaded");
    expect(consumer.lifecycleState).toBe("unloaded");
    await lumine.packages.hooks.trigger("spec:after-package-reset");
    expect(oldHook).not.toHaveBeenCalled();
  });

  describe("initialize", () => {
    it("adds regular package path", () => {
      const packageManger = new PackageManager({});
      const configDirPath = path.join("~", "someConfig");
      packageManger.initialize({ configDirPath });
      expect(packageManger.packageDirPaths.length).toBe(1);
      expect(packageManger.packageDirPaths[0]).toBe(path.join(configDirPath, "packages"));
    });

    it("adds the dev package path in dev mode; bundled packages come from node_modules", () => {
      const packageManger = new PackageManager({});
      const configDirPath = path.join("~", "someConfig");
      const resourcePath = path.join("~", "/lumine");
      packageManger.initialize({ configDirPath, resourcePath, devMode: true });
      expect(packageManger.packageDirPaths.length).toBe(2);
      expect(packageManger.packageDirPaths).toContain(path.join(configDirPath, "packages"));
      expect(packageManger.packageDirPaths).toContain(path.join(configDirPath, "packages-dev"));
    });

    it("orders package paths so dev packages shadow user packages", () => {
      const packageManger = new PackageManager({});
      const configDirPath = path.join("~", "someConfig");
      const resourcePath = path.join("~", "/lumine");
      packageManger.initialize({ configDirPath, resourcePath, devMode: true });
      expect(packageManger.packageDirPaths).toEqual([
        path.join(configDirPath, "packages-dev"),
        path.join(configDirPath, "packages"),
      ]);
      expect(
        packageManger.packageDirPaths.map((p) => packageManger.inventory.getPackageDirTier(p)),
      ).toEqual(["dev", "installed"]);
    });
  });

  describe("::loadPackages()", () => {
    beforeEach(() => spyOn(lumine.packages, "loadAvailablePackage"));

    afterEach(async () => {
      await lumine.packages.deactivatePackages();
      await lumine.packages.unloadPackages();
    });

    it("sets hasLoadedInitialPackages", () => {
      expect(lumine.packages.hasLoadedInitialPackages()).toBe(false);
      lumine.packages.loadPackages();
      expect(lumine.packages.hasLoadedInitialPackages()).toBe(true);
    });

    it("reuses its package index for lookups made while packages load", async () => {
      const scan = spyOn(lumine.packages.inventory, "scanAvailablePackages").and.callThrough();
      lumine.packages.loadAvailablePackage.and.callFake(() => {
        expect(lumine.packages.getAvailablePackage("status-bar")).toBeDefined();
        expect(lumine.packages.getAvailablePackage("definitely-not-a-package")).toBeUndefined();
      });

      lumine.packages.loadPackages();

      expect(scan.calls.count()).toBe(1);
      await Promise.resolve();
      expect(lumine.packages.inventory.availablePackageIndex).toBeNull();
    });
  });

  describe("::loadPackage(name)", () => {
    beforeEach(() => lumine.config.set("core.disabledPackages", []));

    it("returns the package", () => {
      const pack = lumine.packages.loadPackage("package-with-index");
      expect(pack instanceof Package).toBe(true);
      expect(pack.metadata.name).toBe("package-with-index");
    });

    it("returns the package if it has an invalid keymap", () => {
      spyOn(lumine.window, "isSpecMode").and.returnValue(false);
      const pack = lumine.packages.loadPackage("package-with-broken-keymap");
      expect(pack instanceof Package).toBe(true);
      expect(pack.metadata.name).toBe("package-with-broken-keymap");
    });

    it("returns the package if a stylesheet cannot be read", () => {
      spyOn(lumine.window, "isSpecMode").and.returnValue(false);
      const pack = lumine.packages.loadPackage("package-with-invalid-styles");
      expect(pack instanceof Package).toBe(true);
      expect(pack.metadata.name).toBe("package-with-invalid-styles");
      expect(pack.stylesheets.length).toBe(0);

      const addErrorHandler = jasmine.createSpy();
      lumine.notifications.onDidAddNotification(addErrorHandler);
      expect(() => pack.reloadStylesheets()).not.toThrow();
      expect(addErrorHandler.calls.count()).toBe(1);
      expect(addErrorHandler.calls.argsFor(0)[0].message).toContain(
        "Failed to reload the package-with-invalid-styles package stylesheets",
      );
      expect(addErrorHandler.calls.argsFor(0)[0].options.packageName).toEqual(
        "package-with-invalid-styles",
      );
    });

    it("returns null if the package has an invalid package.json", () => {
      spyOn(lumine.window, "isSpecMode").and.returnValue(false);
      const addErrorHandler = jasmine.createSpy();
      lumine.notifications.onDidAddNotification(addErrorHandler);
      expect(lumine.packages.loadPackage("package-with-broken-package-json")).toBeNull();
      expect(addErrorHandler.calls.count()).toBe(1);
      expect(addErrorHandler.calls.argsFor(0)[0].message).toContain(
        "Failed to load the package-with-broken-package-json package",
      );
      expect(addErrorHandler.calls.argsFor(0)[0].options.packageName).toEqual(
        "package-with-broken-package-json",
      );
    });

    it("returns null if the package name or path starts with a dot", () => {
      expect(lumine.packages.loadPackage("/Users/user/.lumine/packages/.git")).toBeNull();
    });

    it("normalizes short repository urls in package.json", () => {
      let { metadata } = lumine.packages.loadPackage("package-with-short-url-package-json");
      expect(metadata.repository.type).toBe("git");
      expect(metadata.repository.url).toBe("https://github.com/example/repo");
      ({ metadata } = lumine.packages.loadPackage("package-with-invalid-url-package-json"));
      expect(metadata.repository.type).toBe("git");
      expect(metadata.repository.url).toBe("foo");
    });

    it("trims git+ from the beginning and .git from the end of repository URLs, even if npm already normalized them ", () => {
      // The fixture lives in a directory named after what it tests; the package
      // is called what its manifest says, which is the only name that loads it.
      const { metadata } = lumine.packages.loadPackage("package-with-a-git-prefixed-git-repo-url");
      expect(metadata.repository.type).toBe("git");
      expect(metadata.repository.url).toBe("https://github.com/example/repo");
    });

    it("returns null if the package is not found in any package directory", () => {
      spyOn(console, "warn");
      expect(lumine.packages.loadPackage("this-package-cannot-be-found")).toBeNull();
      expect(console.warn.calls.count()).toBe(1);
      expect(console.warn.calls.argsFor(0)[0]).toContain("Could not resolve");
    });

    it("invokes ::onDidLoadPackage listeners with the loaded package", () => {
      let loadedPackage = null;

      lumine.packages.onDidLoadPackage((pack) => {
        loadedPackage = pack;
      });

      lumine.packages.loadPackage("package-with-main");

      expect(loadedPackage.name).toBe("package-with-main");
    });

    it("registers any deserializers specified in the package's package.json", () => {
      lumine.packages.loadPackage("package-with-deserializers");

      const state1 = { deserializer: "Deserializer1", a: "b" };
      expect(lumine.deserializers.deserialize(state1)).toEqual({
        wasDeserializedBy: "deserializeMethod1",
        state: state1,
      });

      const state2 = { deserializer: "Deserializer2", c: "d" };
      expect(lumine.deserializers.deserialize(state2)).toEqual({
        wasDeserializedBy: "deserializeMethod2",
        state: state2,
      });
    });

    it("owns early project directory providers in the package load scope", async () => {
      jasmine.useRealClock();

      const providers = [];
      const released = jasmine.createSpy("release provider");
      const subscription = lumine.packages.serviceHub.consume(
        "project.directory-provider",
        "^1.0.0",
        (provider) => {
          providers.push(provider);
          return new Disposable(() => released(provider));
        },
      );

      const pack = lumine.packages.loadPackage("package-with-directory-provider");
      expect(providers.map((p) => p.name)).toEqual([
        "directory provider from package-with-directory-provider",
      ]);
      expect(lumine.packages.serviceHub.hasProvider("project.directory-provider", "^1.0.0")).toBe(
        true,
      );

      await lumine.packages.activatePackage(pack.name);
      await lumine.packages.deactivatePackage(pack.name);
      await lumine.packages.activatePackage(pack.name);
      expect(providers).toHaveLength(1);
      expect(released).not.toHaveBeenCalled();
      await lumine.packages.unloadPackage(pack.name);
      expect(released).toHaveBeenCalledOnceWith(providers[0]);
      expect(lumine.packages.serviceHub.hasProvider("project.directory-provider", "^1.0.0")).toBe(
        false,
      );
      const replacement = await lumine.packages.activatePackage(pack.name);
      expect(replacement).not.toBe(pack);
      expect(providers).toHaveLength(2);
      expect(providers[1]).not.toBe(providers[0]);
      await lumine.packages.unloadPackage(replacement.name);
      expect(released).toHaveBeenCalledTimes(2);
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
        expect(pack.mainModule).toBeNull();
        expect(lumine.views.getViewProviderCount()).toBe(providerCount + 2);

        const element1 = lumine.views.getView(model1);
        expect(element1.dataset.createdBy).toBe("view-provider-1");
        await lumine.packages.activatePackage(pack.name);
        expect(lumine.packages.isPackageActive(pack.name)).toBe(true);
      });

      it("registers the view providers when the package is activated", async () => {
        lumine.packages.loadPackage("package-with-view-providers");

        await lumine.packages.activatePackage("package-with-view-providers");

        const element1 = lumine.views.getView(model1);
        expect(element1 instanceof HTMLDivElement).toBe(true);
        expect(element1.dataset.createdBy).toBe("view-provider-1");

        const element2 = lumine.views.getView(model2);
        expect(element2 instanceof HTMLDivElement).toBe(true);
        expect(element2.dataset.createdBy).toBe("view-provider-2");
      });

      it("shares readiness with a view-provider request that re-enters synchronous activation", async () => {
        const mainModule = require("./fixtures/packages/package-with-view-providers");
        mainModule.createViewDuringActivation = true;
        mainModule.viewCreatedDuringActivation = null;
        lumine.packages.loadPackage("package-with-view-providers");

        await lumine.packages.activatePackage("package-with-view-providers");

        expect(mainModule.viewCreatedDuringActivation.dataset.createdBy).toBe("view-provider-1");
        expect(lumine.packages.isPackageActive("package-with-view-providers")).toBe(true);
        mainModule.createViewDuringActivation = false;
      });

      it("registers the view providers when any of the package's deserializers are used", () => {
        lumine.packages.loadPackage("package-with-view-providers");

        spyOn(lumine.views, "addViewProvider").and.callThrough();
        lumine.deserializers.deserialize({
          deserializer: "DeserializerFromPackageWithViewProviders",
          a: "b",
        });
        expect(lumine.views.addViewProvider.calls.count()).toBe(0);

        lumine.deserializers.deserialize({
          deserializer: "DeserializerFromPackageWithViewProviders",
          a: "b",
        });
        expect(lumine.views.addViewProvider.calls.count()).toBe(0);

        const element1 = lumine.views.getView(model1);
        expect(element1 instanceof HTMLDivElement).toBe(true);
        expect(element1.dataset.createdBy).toBe("view-provider-1");

        const element2 = lumine.views.getView(model2);
        expect(element2 instanceof HTMLDivElement).toBe(true);
        expect(element2.dataset.createdBy).toBe("view-provider-2");
      });

      it("keeps proxies across deactivation, blocks them while disabled, and removes them on unload", async () => {
        const providerCount = lumine.views.getViewProviderCount();
        const pack = lumine.packages.loadPackage("package-with-view-providers");
        await lumine.packages.activatePackage(pack.name);
        await lumine.packages.deactivatePackage(pack.name);

        const reactivatedView = lumine.views.getView({ worksWithViewProvider2: true });
        expect(reactivatedView.dataset.createdBy).toBe("view-provider-2");
        await lumine.packages.activatePackage(pack.name);
        spyOn(pack.mainModule, "theDeserializerMethod").and.callThrough();

        await lumine.packages.disablePackage(pack.name);
        expect(() => lumine.views.getView({ worksWithViewProvider1: true })).toThrow();
        lumine.deserializers.deserialize({
          deserializer: "DeserializerFromPackageWithViewProviders",
        });
        expect(pack.mainModule.theDeserializerMethod).not.toHaveBeenCalled();
        expect(lumine.packages.getPackageLifecycleState(pack.name)).toBe("loaded");

        await lumine.packages.unloadPackage(pack.name);
        expect(lumine.views.getViewProviderCount()).toBe(providerCount);
      });
    });

    it("registers the config schema in the package's metadata, if present", async () => {
      let pack = lumine.packages.loadPackage("package-with-json-config-schema");
      expect(lumine.config.getSchema("package-with-json-config-schema")).toEqual({
        type: "object",
        properties: {
          a: { type: "number", default: 5 },
          b: { type: "string", default: "five" },
        },
      });

      expect(pack.mainModule).toBeNull();

      await lumine.packages.unloadPackage("package-with-json-config-schema");
      lumine.config.clear();

      lumine.packages.loadPackage("package-with-json-config-schema");
      expect(lumine.config.getSchema("package-with-json-config-schema")).toEqual({
        type: "object",
        properties: {
          a: { type: "number", default: 5 },
          b: { type: "string", default: "five" },
        },
      });
    });

    it("loads main-module config at explicit initialization", () => {
      mockLocalStorage();

      const pack = lumine.packages.loadPackage("package-with-config-schema");

      expect(pack.mainModule).toBeNull();
      pack.initializeForExternalUse("spec");
      expect(lumine.config.getSchema("package-with-config-schema.numbers.one")).toEqual(
        jasmine.objectContaining({ type: "integer", default: 1 }),
      );
      expect(lumine.packages.getPackageLifecycleState(pack.name)).toBe("loaded");
    });

    describe("when a package has no load-time registrations", () => {
      beforeEach(() => mockLocalStorage());

      it("keeps the main module out of the metadata load", () => {
        const pack = lumine.packages.loadPackage("package-with-main");
        expect(pack.mainModule).toBeNull();
      });

      it("requires and initializes the main module at the explicit bootstrap boundary", () => {
        const pack = lumine.packages.loadPackage("package-with-main");
        pack.initializeForExternalUse("spec");
        expect(pack.mainModule).not.toBeNull();
        expect(pack.mainInitialized).toBe(true);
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
      expect(ModuleCache.add).toHaveBeenCalledWith(availablePackage.path, metadata);
    });
  });

  describe("::unloadPackage(name)", () => {
    describe("when the package is active", () => {
      it("deactivates and unloads it atomically", async () => {
        const pack = await lumine.packages.activatePackage("package-with-main");
        expect(lumine.packages.isPackageLoaded(pack.name)).toBeTruthy();
        expect(lumine.packages.isPackageActive(pack.name)).toBeTruthy();

        await lumine.packages.unloadPackage(pack.name);
        expect(lumine.packages.isPackageLoaded(pack.name)).toBeFalsy();
        expect(lumine.packages.isPackageActive(pack.name)).toBeFalsy();
        expect(pack.lifecycleState).toBe("unloaded");
      });
    });

    describe("when the package is not loaded", () => {
      it("rejects with an error", async () => {
        expect(lumine.packages.isPackageLoaded("unloaded")).toBeFalsy();
        await expectAsync(lumine.packages.unloadPackage("unloaded")).toBeRejected();
        expect(lumine.packages.isPackageLoaded("unloaded")).toBeFalsy();
      });
    });

    describe("when the package is loaded", () => {
      it("no longer reports it as being loaded", async () => {
        const pack = lumine.packages.loadPackage("package-with-main");
        expect(lumine.packages.isPackageLoaded(pack.name)).toBeTruthy();
        await lumine.packages.unloadPackage(pack.name);
        expect(lumine.packages.isPackageLoaded(pack.name)).toBeFalsy();
      });

      it("shares concurrent unload requests", async () => {
        const pack = lumine.packages.loadPackage("package-with-main");

        const first = lumine.packages.unloadPackage(pack.name);
        const second = lumine.packages.unloadPackage(pack.name);

        expect(second).toBe(first);
        await first;
        expect(pack.lifecycleState).toBe("unloaded");
      });

      it("shares the final unload failure with a service disposer reentering teardown", async () => {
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
        const prepare = spyOn(pack, "prepareToUnload").and.callThrough();
        try {
          const unloading = manager.unloadPackage(pack.name);
          expect(nested).toBe(unloading);
          expect(prepare).toHaveBeenCalledTimes(1);
          await expectAsync(unloading).toBeRejectedWith(failure);
          await expectAsync(nested).toBeRejectedWith(failure);
          expect(manager.isPackageLoaded(pack.name)).toBeFalse();
          expect(manager.serviceHub.hasProvider("service-1", "^0.4.1")).toBeFalse();
        } finally {
          observer.dispose();
          consumer.dispose();
        }
      });

      it("finishes unloading and releases providers when resource preparation rejects", async () => {
        const manager = lumine.packages;
        const pack = await manager.activatePackage("package-with-provided-services");
        const failure = new Error("Resource preparation failed");
        spyOn(pack, "prepareToUnload").and.rejectWith(failure);
        await expectAsync(manager.unloadPackage(pack.name)).toBeRejectedWith(failure);
        expect(manager.isPackageLoaded(pack.name)).toBeFalse();
        expect(manager.serviceHub.hasProvider("service-1", "^0.4.1")).toBeFalse();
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

        expect(settingsLoad.cancelled).toBe(true);
        expect(unloaded).toBe(false);
        expect(lumine.packages.isPackageLoaded(pack.name)).toBe(true);

        finishSettingsLoad();
        await unload;
        expect(unloaded).toBe(true);
        expect(lumine.packages.isPackageLoaded(pack.name)).toBe(false);
      });

      it("removes its configuration schema", async () => {
        const pack = lumine.packages.loadPackage("package-with-json-config-schema");
        expect(lumine.config.getSchema(pack.name)).toBeDefined();

        await lumine.packages.unloadPackage(pack.name);

        expect(Object.hasOwn(lumine.config.schema.properties, pack.name)).toBe(false);
        expect(lumine.config.getSchema(pack.name)).toEqual({ type: "any" });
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
        expect(pack.mainModule.value).toBe(1);
        await lumine.packages.unloadPackage(pack.name);

        fs.writeFileSync(mainPath, "module.exports = { value: 2 }");
        pack = await lumine.packages.activatePackage(packagePath);

        expect(pack.mainModule.value).toBe(2);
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

        expect(pack.mainModule).toBe(originalMainModule);
        expect(pack.mainModule.value).toBe(1);
      });
    });

    it("invokes ::onDidUnloadPackage listeners with the unloaded package", async () => {
      lumine.packages.loadPackage("package-with-main");
      let unloadedPackage;
      lumine.packages.onDidUnloadPackage((pack) => {
        unloadedPackage = pack;
      });
      await lumine.packages.unloadPackage("package-with-main");
      expect(unloadedPackage.name).toBe("package-with-main");
    });

    it("preserves deactivation, unload and observer failures after removing all package ownership", async () => {
      const pack = await lumine.packages.activatePackage("package-with-view-providers");
      const primary = new Error("Main teardown failed");
      const proxyCleanup = new Error("View proxy cleanup failed");
      const observer = new Error("Unload observer failed");
      spyOn(pack.mainModule, "deactivate").and.callFake(() => {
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

      expect(failure.errors).toEqual([primary, proxyCleanup, observer]);
      expect(failure.cause).toBe(primary);
      expect(pack.mainModule.deactivate).toHaveBeenCalledTimes(1);
      expect(lumine.packages.isPackageLoaded(pack.name)).toBe(false);
      expect(lumine.packages.isPackageActive(pack.name)).toBe(false);
      expect(pack.lifecycleState).toBe("unloaded");
      expect(
        lumine.deserializers.deserialize({
          deserializer: "DeserializerFromPackageWithViewProviders",
        }),
      ).toBeUndefined();
      expect(() => lumine.views.getView({ worksWithViewProvider1: true })).toThrow();
      subscription.dispose();
    });
  });

  describe("::activatePackage(id)", () => {
    describe("when called multiple times", () => {
      for (const resourcesFail of [false, true]) {
        it(`shares pending resource readiness when discovery ${resourcesFail ? "rejects" : "resolves"}`, async () => {
          const pack = lumine.packages.loadPackage("package-with-main");
          await pack.settingsPromise;
          const primary = new Error("Grammar discovery failed");
          let finishResources;
          spyOn(pack, "loadGrammars").and.returnValue(
            new Promise((resolve, reject) => {
              finishResources = () => (resourcesFail ? reject(primary) : resolve());
            }),
          );
          spyOn(pack, "handleError");
          const first = lumine.packages.activatePackage(pack.name);
          const second = lumine.packages.activatePackage(pack.name);
          const third = lumine.packages.activatePackage(pack.name);
          expect(second).toBe(first);
          expect(third).toBe(first);
          let settled = false;
          second.then(
            () => (settled = true),
            () => (settled = true),
          );
          await Promise.resolve();
          expect(settled).toBe(false);

          finishResources();
          if (resourcesFail) {
            await expectAsync(first).toBeRejectedWith(primary);
            await expectAsync(second).toBeRejectedWith(primary);
            expect(lumine.packages.getPackageLifecycleState(pack.name)).toBe("loaded");
          } else {
            expect(await first).toBe(pack);
            expect(await second).toBe(pack);
          }
        });
      }

      it("it only calls activate on the package once", async () => {
        spyOn(Package.prototype, "activateMain").and.callThrough();
        await lumine.packages.activatePackage("package-with-index");
        await lumine.packages.activatePackage("package-with-index");
        await lumine.packages.activatePackage("package-with-index");

        expect(Package.prototype.activateMain.calls.count()).toBe(1);
      });
    });

    describe("when the package has a main module", () => {
      beforeEach(() => {
        spyOn(Package.prototype, "requireMainModule").and.callThrough();
      });

      describe("when the metadata specifies a main module path˜", () => {
        it("requires the module at the specified path", async () => {
          const mainModule = require("./fixtures/packages/package-with-main/main-module");
          spyOn(mainModule, "activate");

          const pack = await lumine.packages.activatePackage("package-with-main");
          expect(mainModule.activate).toHaveBeenCalled();
          expect(pack.mainModule).toBe(mainModule);
        });
      });

      describe("when the metadata does not specify a main module", () => {
        it("requires index.js", async () => {
          const indexModule = require("./fixtures/packages/package-with-index/index");
          spyOn(indexModule, "activate");

          const pack = await lumine.packages.activatePackage("package-with-index");
          expect(indexModule.activate).toHaveBeenCalled();
          expect(pack.mainModule).toBe(indexModule);
        });
      });

      it("assigns config schema, including defaults when package contains a schema", async () => {
        expect(lumine.config.get("package-with-config-schema.numbers.one")).toBeUndefined();

        await lumine.packages.activatePackage("package-with-config-schema");
        expect(lumine.config.get("package-with-config-schema.numbers.one")).toBe(1);
        expect(lumine.config.get("package-with-config-schema.numbers.two")).toBe(2);
        expect(lumine.config.set("package-with-config-schema.numbers.one", "nope")).toBe(false);
        expect(lumine.config.set("package-with-config-schema.numbers.one", "10")).toBe(true);
        expect(lumine.config.get("package-with-config-schema.numbers.one")).toBe(10);
      });

      it("keeps main-module config in load scope and removes it on unload", async () => {
        await lumine.packages.activatePackage("package-with-config-schema");
        await lumine.packages.deactivatePackage("package-with-config-schema");
        expect(lumine.config.getSchema("package-with-config-schema.numbers.one")).toEqual(
          jasmine.objectContaining({ type: "integer" }),
        );

        await lumine.packages.unloadPackage("package-with-config-schema");

        expect(Object.hasOwn(lumine.config.schema.properties, "package-with-config-schema")).toBe(
          false,
        );
      });

      describe("activation error reporting", () => {
        it("adds a notification when the context menu is invalid", async () => {
          spyOn(lumine.window, "isSpecMode").and.returnValue(false);
          const addErrorHandler = jasmine.createSpy();
          lumine.notifications.onDidAddNotification(addErrorHandler);
          await expectAsync(
            lumine.packages.activatePackage("package-with-invalid-context-menu"),
          ).toBeRejected();
          expect(addErrorHandler.calls.count()).toBe(1);
          expect(addErrorHandler.calls.argsFor(0)[0].message).toContain(
            "Failed to activate the package-with-invalid-context-menu package",
          );
          expect(addErrorHandler.calls.argsFor(0)[0].options.packageName).toEqual(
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

          expect(notificationEvent.message).toContain(
            "Failed to load a package-with-invalid-grammar package grammar",
          );
          expect(notificationEvent.options.packageName).toEqual("package-with-invalid-grammar");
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

          expect(notificationEvent.message).toContain(
            "Failed to load the package-with-invalid-settings package settings",
          );
          expect(notificationEvent.options.packageName).toEqual("package-with-invalid-settings");
        });
      });

      describe("direct lifecycle", () => {
        it("starts a package without an intermediate lifecycle state", async () => {
          const pack = await lumine.packages.startPackage("package-with-main");
          expect(lumine.packages.getPackageLifecycleState(pack.name)).toBe("active");
          expect(pack.mainInitialized).toBe(true);
          expect(pack.mainActivated).toBe(true);
        });
      });
    });
    describe("when the package has no main module", () => {
      it("does not throw an exception", async () => {
        spyOn(console, "error");
        spyOn(console, "warn").and.callThrough();
        await expectAsync(lumine.packages.activatePackage("package-without-module")).toBeResolved();
        expect(console.error).not.toHaveBeenCalled();
        expect(console.warn).not.toHaveBeenCalled();
      });
    });

    describe("when the package does not export an activate function", () => {
      it("activates the package and does not throw an exception or log a warning", async () => {
        spyOn(console, "warn");
        await lumine.packages.activatePackage("package-with-no-activate");
        expect(console.warn).not.toHaveBeenCalled();
      });
    });

    it("restores document recovery data before reactivating a package", async () => {
      const pack = await lumine.packages.activatePackage("package-with-serialization");
      expect(pack.mainModule.someNumber).not.toBe(77);
      pack.mainModule.someNumber = 77;
      lumine.packages.serializePackageSessionState(pack);
      await lumine.packages.deactivatePackage("package-with-serialization");

      spyOn(pack.mainModule, "restoreSessionState").and.callThrough();
      await lumine.packages.activatePackage("package-with-serialization");
      expect(pack.mainModule.restoreSessionState).toHaveBeenCalledOnceWith({ someNumber: 77 });
      expect(pack.mainModule.someNumber).toBe(77);
    });

    it("invokes ::onDidActivatePackage listeners with the activated package", async () => {
      let activatedPackage;
      lumine.packages.onDidActivatePackage((pack) => {
        activatedPackage = pack;
      });

      await lumine.packages.activatePackage("package-with-main");
      expect(activatedPackage.name).toBe("package-with-main");
    });

    describe("when the package's main module throws an error on load", () => {
      it("adds a notification and rejects activation", async () => {
        spyOn(lumine.window, "isSpecMode").and.returnValue(false);
        lumine.config.set("core.disabledPackages", []);
        const addErrorHandler = jasmine.createSpy();
        lumine.notifications.onDidAddNotification(addErrorHandler);
        await expectAsync(
          lumine.packages.activatePackage("package-that-throws-an-exception"),
        ).toBeRejected();
        expect(addErrorHandler.calls.count()).toBe(1);
        expect(addErrorHandler.calls.argsFor(0)[0].message).toContain(
          "Failed to activate the package-that-throws-an-exception package",
        );
        expect(addErrorHandler.calls.argsFor(0)[0].options.packageName).toEqual(
          "package-that-throws-an-exception",
        );
      });

      it("rejects with the exception in test mode", async () => {
        lumine.config.set("core.disabledPackages", []);
        await expectAsync(
          lumine.packages.activatePackage("package-that-throws-an-exception"),
        ).toBeRejectedWithError("This package throws an exception");
      });
    });

    it("rolls initialization failure back instead of publishing the package", async () => {
      spyOn(lumine.window, "isSpecMode").and.returnValue(false);
      const notifications = jasmine.createSpy("notifications");
      lumine.notifications.onDidAddNotification(notifications);

      await expectAsync(
        lumine.packages.activatePackage("package-that-throws-on-initialize"),
      ).toBeRejectedWithError("Initialization failed");

      expect(lumine.packages.getPackageLifecycleState("package-that-throws-on-initialize")).toBe(
        "loaded",
      );
      expect(lumine.packages.isPackageActive("package-that-throws-on-initialize")).toBe(false);
      expect(notifications.calls.count()).toBe(1);
    });

    it("preserves activation and cleanup failures and rejects a reentrant teardown with its cleanup error", async () => {
      const pack = lumine.packages.loadPackage("package-with-view-providers");
      pack.requireMainModule();
      const primary = Object.freeze(new Error("Activation failed"));
      const cleanup = new Error("Initialization subscription failed");
      let reentrantDeactivation;
      const laterCleanup = jasmine.createSpy("laterCleanup");
      const deactivated = jasmine.createSpy("deactivated");
      spyOn(pack.mainModule, "initialize").and.callFake((context) => {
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
      spyOn(pack.mainModule, "activate").and.callFake(() => {
        throw primary;
      });
      spyOn(pack.mainModule, "deactivate").and.callThrough();
      spyOn(pack, "handleError");
      const subscription = lumine.packages.onDidDeactivatePackage(deactivated);

      const failure = await lumine.packages.activatePackage(pack.name).catch((error) => error);
      await expectAsync(reentrantDeactivation).toBeRejectedWith(cleanup);

      expect(failure.errors).toEqual([primary, cleanup]);
      expect(failure.cause).toBe(primary);
      expect(laterCleanup).toHaveBeenCalledTimes(1);
      expect(pack.mainModule.deactivate).toHaveBeenCalledTimes(1);
      expect(deactivated).toHaveBeenCalledTimes(1);
      expect(lumine.packages.getPackageLifecycleState(pack.name)).toBe("loaded");
      expect(lumine.packages.getActivePackage(pack.name)).toBeUndefined();
      subscription.dispose();
    });

    it("retains a resource failure and its reporter failure without reporting it twice", async () => {
      const pack = lumine.packages.loadPackage("package-with-main");
      const primary = new Error("Grammar discovery failed");
      const reporting = new Error("Resource notification failed");
      spyOn(pack, "loadGrammars").and.returnValue(Promise.reject(primary));
      spyOn(pack, "handleError").and.callFake(() => {
        throw reporting;
      });

      const failure = await lumine.packages.activatePackage(pack.name).catch((error) => error);

      expect(failure.errors).toEqual([primary, reporting]);
      expect(failure.cause).toBe(primary);
      expect(pack.handleError).toHaveBeenCalledTimes(1);
      expect(lumine.packages.getPackageLifecycleState(pack.name)).toBe("loaded");
    });

    it("rolls back a registered grammar when a later grammar activation fails", async () => {
      const pack = lumine.packages.loadPackage("package-with-grammars");
      await pack.loadGrammars();
      const [firstGrammar, secondGrammar] = pack.grammars;
      const primary = new Error("Second grammar activation failed");
      spyOn(firstGrammar, "deactivate").and.callThrough();
      spyOn(secondGrammar, "activate").and.callFake(() => {
        expect(lumine.grammars.grammarForScopeName(firstGrammar.scopeName)).toBe(firstGrammar);
        throw primary;
      });
      spyOn(pack, "handleError");

      await expectAsync(lumine.packages.activatePackage(pack.name)).toBeRejectedWith(primary);

      expect(firstGrammar.deactivate).toHaveBeenCalledTimes(1);
      expect(lumine.grammars.grammarForScopeName(firstGrammar.scopeName)).toBeUndefined();
      expect(pack.grammarsActivated).toBe(false);
      expect(lumine.packages.getPackageLifecycleState(pack.name)).toBe("loaded");
    });

    it("rolls back scoped settings when a later settings activation fails", async () => {
      const pack = lumine.packages.loadPackage("package-with-settings");
      await pack.settingsPromise;
      const [firstSettings] = pack.settings;
      const secondSettings = new firstSettings.constructor(`${firstSettings.path}.second`, {
        ".source.second": { editor: { commentStart: "#" } },
      });
      pack.settings.push(secondSettings);
      const primary = new Error("Second settings activation failed");
      spyOn(firstSettings, "deactivate").and.callThrough();
      spyOn(secondSettings, "activate").and.callFake(() => {
        expect(lumine.config.get("editor.commentStart", { scope: [".source.omg"] })).toBe("//");
        throw primary;
      });
      spyOn(pack, "handleError");

      await expectAsync(lumine.packages.activatePackage(pack.name)).toBeRejectedWith(primary);

      expect(firstSettings.deactivate).toHaveBeenCalledTimes(1);
      expect(lumine.config.get("editor.commentStart", { scope: [".source.omg"] })).toBeUndefined();
      expect(pack.settingsActivated).toBe(false);
      expect(lumine.packages.getPackageLifecycleState(pack.name)).toBe("loaded");
    });

    describe("when the package is not found", () => {
      it("rejects the promise", async () => {
        spyOn(console, "warn");
        lumine.config.set("core.disabledPackages", []);

        try {
          await lumine.packages.activatePackage("this-doesnt-exist");
          expect("Error to be thrown").toBe("");
        } catch (error) {
          expect(console.warn.calls.count()).toBe(1);
          expect(error.message).toContain("Failed to load package 'this-doesnt-exist'");
        }
      });
    });

    describe("when the package is disabled", () => {
      it("rejects the promise without loading or activating the package", async () => {
        lumine.config.set("core.disabledPackages", ["package-with-main"]);
        expect(lumine.packages.isPackageDisabled("package-with-main")).toBe(true);

        let rejection;
        try {
          await lumine.packages.activatePackage("package-with-main");
          expect("Error to be thrown").toBe("");
        } catch (error) {
          rejection = error;
        }

        expect(rejection.message).toContain("Cannot activate disabled package 'package-with-main'");
        expect(lumine.packages.isPackageLoaded("package-with-main")).toBe(false);
        expect(lumine.packages.isPackageActive("package-with-main")).toBe(false);
      });

      it("still surfaces unrelated load failures when the package is not disabled", async () => {
        spyOn(console, "warn");
        lumine.config.set("core.disabledPackages", ["some-other-package"]);
        expect(lumine.packages.isPackageDisabled("this-doesnt-exist")).toBe(false);

        let rejection;
        try {
          await lumine.packages.activatePackage("this-doesnt-exist");
          expect("Error to be thrown").toBe("");
        } catch (error) {
          rejection = error;
        }

        expect(rejection.message).toContain("Failed to load package 'this-doesnt-exist'");
      });
    });

    describe("keymap loading", () => {
      describe("when the metadata does not contain a 'keymaps' manifest", () => {
        it("loads all supported object files in the keymaps directory", async () => {
          const element1 = createTestElement("test-1");
          const element2 = createTestElement("test-2");
          const element3 = createTestElement("test-3");
          expect(
            lumine.keymaps.findKeyBindings({
              keystrokes: "ctrl-z",
              target: element1,
            }),
          ).toHaveLength(0);
          expect(
            lumine.keymaps.findKeyBindings({
              keystrokes: "ctrl-z",
              target: element2,
            }),
          ).toHaveLength(0);
          expect(
            lumine.keymaps.findKeyBindings({
              keystrokes: "ctrl-z",
              target: element3,
            }),
          ).toHaveLength(0);

          await lumine.packages.activatePackage("package-with-keymaps");
          expect(
            lumine.keymaps.findKeyBindings({
              keystrokes: "ctrl-z",
              target: element1,
            })[0].command,
          ).toBe("test-1");
          expect(
            lumine.keymaps.findKeyBindings({
              keystrokes: "ctrl-z",
              target: element2,
            })[0].command,
          ).toBe("test-2");
          expect(
            lumine.keymaps.findKeyBindings({
              keystrokes: "ctrl-z",
              target: element3,
            }),
          ).toHaveLength(0);
        });
      });

      describe("when the metadata contains a 'keymaps' manifest", () => {
        it("loads only the keymaps specified by the manifest, in the specified order", async () => {
          const element1 = createTestElement("test-1");
          const element3 = createTestElement("test-3");
          expect(
            lumine.keymaps.findKeyBindings({
              keystrokes: "ctrl-z",
              target: element1,
            }),
          ).toHaveLength(0);

          await lumine.packages.activatePackage("package-with-keymaps-manifest");
          expect(
            lumine.keymaps.findKeyBindings({
              keystrokes: "ctrl-z",
              target: element1,
            })[0].command,
          ).toBe("keymap-1");
          expect(
            lumine.keymaps.findKeyBindings({
              keystrokes: "ctrl-n",
              target: element1,
            })[0].command,
          ).toBe("keymap-2");
          expect(
            lumine.keymaps.findKeyBindings({
              keystrokes: "ctrl-y",
              target: element3,
            }),
          ).toHaveLength(0);
        });
      });

      describe("when the keymap file is empty", () => {
        it("does not throw an error on activation", async () => {
          await lumine.packages.activatePackage("package-with-empty-keymap");
          expect(lumine.packages.isPackageActive("package-with-empty-keymap")).toBe(true);
        });
      });

      describe("when the package's keymaps have been disabled", () => {
        it("does not add the keymaps", async () => {
          const element1 = createTestElement("test-1");
          expect(
            lumine.keymaps.findKeyBindings({
              keystrokes: "ctrl-z",
              target: element1,
            }),
          ).toHaveLength(0);

          lumine.config.set("core.packagesWithKeymapsDisabled", ["package-with-keymaps-manifest"]);
          await lumine.packages.activatePackage("package-with-keymaps-manifest");
          expect(
            lumine.keymaps.findKeyBindings({
              keystrokes: "ctrl-z",
              target: element1,
            }),
          ).toHaveLength(0);
        });
      });

      describe("when setting core.packagesWithKeymapsDisabled", () => {
        it("ignores package names in the array that aren't loaded", () => {
          lumine.packages.observePackagesWithKeymapsDisabled();

          expect(() =>
            lumine.config.set("core.packagesWithKeymapsDisabled", ["package-does-not-exist"]),
          ).not.toThrow();
          expect(() => lumine.config.set("core.packagesWithKeymapsDisabled", [])).not.toThrow();
        });
      });

      describe("when the package's keymaps are disabled and re-enabled after it is activated", () => {
        it("removes and re-adds the keymaps", async () => {
          const element1 = createTestElement("test-1");
          lumine.config.set("core.packagesWithKeymapsDisabled", []);
          lumine.packages.observePackagesWithKeymapsDisabled();
          expect(lumine.config.transactDepth).toBe(0);

          const pack = await lumine.packages.activatePackage("package-with-keymaps-manifest");
          spyOn(pack, "deactivateKeymaps").and.callThrough();

          lumine.config.set("core.packagesWithKeymapsDisabled", ["package-with-keymaps-manifest"]);
          expect(pack.deactivateKeymaps).toHaveBeenCalled();
          expect(
            lumine.keymaps.findKeyBindings({
              keystrokes: "ctrl-z",
              target: element1,
            }),
          ).toHaveLength(0);

          lumine.config.set("core.packagesWithKeymapsDisabled", []);
          expect(
            lumine.keymaps.findKeyBindings({
              keystrokes: "ctrl-z",
              target: element1,
            })[0].command,
          ).toBe("keymap-1");
        });
      });

      describe("when the package is de-activated and re-activated", () => {
        let element, events, userKeymapPath;

        beforeEach(() => {
          userKeymapPath = path.join(temp.mkdirSync(), "user-keymaps.json");
          spyOn(lumine.keymaps, "getUserKeymapPath").and.returnValue(userKeymapPath);

          element = createTestElement("test-1");
          jasmine.attachToDOM(element);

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
          expect(events.length).toBe(1);
          expect(events[0].type).toBe("user-command");

          await lumine.packages.deactivatePackage("package-with-keymaps");
          await lumine.packages.activatePackage("package-with-keymaps");
          lumine.keymaps.handleKeyboardEvent(
            buildKeydownEvent("z", { ctrl: true, target: element }),
          );
          expect(events.length).toBe(2);
          expect(events[1].type).toBe("user-command");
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
          expect(lumine.contextMenu.templateForElement(element)).toEqual([]);

          await lumine.packages.activatePackage("package-with-menus");
          expect(lumine.menu.template.length).toBe(2);
          expect(lumine.menu.template[0].label).toBe("Second to Last");
          expect(lumine.menu.template[1].label).toBe("Last");
          expect(lumine.contextMenu.templateForElement(element)[0].label).toBe("Menu item 1");
          expect(lumine.contextMenu.templateForElement(element)[1].label).toBe("Menu item 2");
          expect(lumine.contextMenu.templateForElement(element)[2].label).toBe("Menu item 3");
        });
      });

      describe("when the metadata contains a 'menus' manifest", () => {
        it("loads only the menus specified by the manifest, in the specified order", async () => {
          const element = createTestElement("test-1");
          expect(lumine.contextMenu.templateForElement(element)).toEqual([]);

          await lumine.packages.activatePackage("package-with-menus-manifest");
          expect(lumine.menu.template[0].label).toBe("Second to Last");
          expect(lumine.menu.template[1].label).toBe("Last");
          expect(lumine.contextMenu.templateForElement(element)[0].label).toBe("Menu item 2");
          expect(lumine.contextMenu.templateForElement(element)[1].label).toBe("Menu item 1");
          expect(lumine.contextMenu.templateForElement(element)[2]).toBeUndefined();
        });
      });

      describe("when the menu file is empty", () => {
        it("does not throw an error on activation", async () => {
          await lumine.packages.activatePackage("package-with-empty-menu");
          expect(lumine.packages.isPackageActive("package-with-empty-menu")).toBe(true);
        });
      });
    });

    describe("stylesheet loading", () => {
      describe("when the metadata contains a 'styleSheets' manifest", () => {
        it("loads style sheets from the styles directory as specified by the manifest", async () => {
          const one =
            require.resolve("./fixtures/packages/package-with-style-sheets-manifest/styles/1.css");
          const two =
            require.resolve("./fixtures/packages/package-with-style-sheets-manifest/styles/2.css");
          const three =
            require.resolve("./fixtures/packages/package-with-style-sheets-manifest/styles/3.css");

          expect(lumine.themes.stylesheetElementForId(one)).toBeNull();
          expect(lumine.themes.stylesheetElementForId(two)).toBeNull();
          expect(lumine.themes.stylesheetElementForId(three)).toBeNull();

          await lumine.packages.activatePackage("package-with-style-sheets-manifest");
          expect(lumine.themes.stylesheetElementForId(one)).not.toBeNull();
          expect(lumine.themes.stylesheetElementForId(two)).not.toBeNull();
          expect(lumine.themes.stylesheetElementForId(three)).toBeNull();
          expect(getComputedStyle(document.querySelector("#jasmine-content")).fontSize).toBe("1px");
        });
      });

      describe("when the metadata does not contain a 'styleSheets' manifest", () => {
        it("loads all style sheets from the styles directory", async () => {
          const one = require.resolve("./fixtures/packages/package-with-styles/styles/1.css");
          const two = require.resolve("./fixtures/packages/package-with-styles/styles/2.css");
          const three =
            require.resolve("./fixtures/packages/package-with-styles/styles/3.test-context.css");
          const four = require.resolve("./fixtures/packages/package-with-styles/styles/4.css");

          expect(lumine.themes.stylesheetElementForId(one)).toBeNull();
          expect(lumine.themes.stylesheetElementForId(two)).toBeNull();
          expect(lumine.themes.stylesheetElementForId(three)).toBeNull();
          expect(lumine.themes.stylesheetElementForId(four)).toBeNull();

          await lumine.packages.activatePackage("package-with-styles");
          expect(lumine.themes.stylesheetElementForId(one)).not.toBeNull();
          expect(lumine.themes.stylesheetElementForId(two)).not.toBeNull();
          expect(lumine.themes.stylesheetElementForId(three)).not.toBeNull();
          expect(lumine.themes.stylesheetElementForId(four)).not.toBeNull();
          expect(getComputedStyle(document.querySelector("#jasmine-content")).fontSize).toBe("3px");
        });
      });

      it("assigns the stylesheet's context based on the filename", async () => {
        await lumine.packages.activatePackage("package-with-styles");

        let count = 0;
        for (let styleElement of lumine.styles.getStyleElements()) {
          if (styleElement.sourcePath.match(/1.css/)) {
            expect(styleElement.context).toBe(undefined);
            count++;
          }

          if (styleElement.sourcePath.match(/2.css/)) {
            expect(styleElement.context).toBe(undefined);
            count++;
          }

          if (styleElement.sourcePath.match(/3.test-context.css/)) {
            expect(styleElement.context).toBe("test-context");
            count++;
          }

          if (styleElement.sourcePath.match(/4.css/)) {
            expect(styleElement.context).toBe(undefined);
            count++;
          }
        }

        expect(count).toBe(4);
      });
    });

    describe("grammar loading", () => {
      it("loads the package's grammars", async () => {
        const pack = await lumine.packages.activatePackage("package-with-grammars");
        await pack.grammarsPromise;
        expect(lumine.grammars.selectGrammar("a.alot").name).toBe("Alot");
        expect(lumine.grammars.selectGrammar("a.alittle").name).toBe("Alittle");
      });

      it("loads any tree-sitter grammars defined in the package", async () => {
        const pack = await lumine.packages.activatePackage("package-with-tree-sitter-grammar");
        await pack.grammarsPromise;
        const grammar = lumine.grammars.selectGrammar("test.somelang");
        expect(grammar.name).toBe("Some Language");
        await grammar.getQuery("highlightsQuery");
        expect(grammar.highlightsQuery.includes("(empty)")).toBe(true);
      });
    });

    describe("scoped-property loading", () => {
      it("loads the scoped properties", async () => {
        const pack = await lumine.packages.activatePackage("package-with-settings");
        await pack.settingsPromise;
        expect(
          lumine.config.get("editor.commentStart", {
            scope: [".source.omg"],
          }),
        ).toBe("//");
        expect(
          lumine.config.get("editor.commentEnd", {
            scope: [".source.omg"],
          }),
        ).toBe("*/");
        expect(
          lumine.config.get("editor.commentStart", {
            scope: [".source.wow"],
          }),
        ).toBe("//");
      });
    });

    describe("URI handler registration", () => {
      it("registers the package's specified URI handler", async () => {
        const uri = "lumine://package-with-uri-handler/some/url?with=args";
        const mod = require("./fixtures/packages/package-with-uri-handler");
        spyOn(mod, "handleURI");
        spyOn(lumine.packages, "hasLoadedInitialPackages").and.returnValue(true);
        await lumine.packages.startPackage("package-with-uri-handler");
        await lumine.uriHandlers.handleURI(uri);
        expect(mod.handleURI).toHaveBeenCalledWith(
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
        );
      });

      it("re-registers the URI proxy after deactivate and direct reactivation", async () => {
        const uri = "lumine://package-with-uri-handler/again";
        const mod = require("./fixtures/packages/package-with-uri-handler");
        spyOn(mod, "handleURI");

        await lumine.packages.startPackage("package-with-uri-handler");
        await lumine.uriHandlers.handleURI(uri);
        await lumine.packages.deactivatePackage("package-with-uri-handler");
        expect(lumine.uriHandlers.registrations.has("package-with-uri-handler")).toBe(false);

        await lumine.packages.startPackage("package-with-uri-handler");
        expect(lumine.uriHandlers.registrations.has("package-with-uri-handler")).toBe(true);
        await lumine.uriHandlers.handleURI(uri);
        expect(mod.handleURI.calls.count()).toBe(2);
      });
    });

    describe("service registration", () => {
      it("keeps accepted dependencies and stops new delivery while preparing state", async () => {
        const manager = lumine.packages;
        const hub = manager.serviceHub;
        const dependency = hub.provide("service-1", "0.4.1", "dependency");
        const pack = manager.loadPackage("package-with-service-dependency");
        pack.requireMainModule();
        const releaseConsumed = jasmine.createSpy("releaseConsumed");
        const consumeDependency = spyOn(pack.mainModule, "consumeDependency").and.callFake(
          () => new Disposable(releaseConsumed),
        );
        spyOn(pack.mainModule, "provideDependentService").and.returnValue("facade");
        const preparing = Promise.withResolvers();
        const preparation = Promise.withResolvers();
        pack.mainModule.prepareToSerialize = () => {
          preparing.resolve();
          return preparation.promise;
        };

        const disposalError = new Error("Published service cleanup failed");
        const preparationError = new Error("Preparing package state failed");
        const releasePublished = jasmine
          .createSpy("releasePublished")
          .and.throwError(disposalError);
        const subscriber = hub.consume(
          "dependent-service",
          "^1.0.0",
          () => new Disposable(releasePublished),
        );
        await manager.activatePackage(pack.name);
        expect(await manager.requestService("dependent-service", "^1.0.0")).toBeTrue();

        const stopping = manager.deactivatePackage(pack.name).catch((error) => error);
        await preparing.promise;
        expect(manager.getPackageLifecycleState(pack.name)).toBe("deactivating");
        expect(releasePublished).toHaveBeenCalledTimes(1);
        expect(releaseConsumed).not.toHaveBeenCalled();
        expect(await manager.requestService("dependent-service", "^1.0.0")).toBeFalse();
        const lateDelivery = jasmine.createSpy("lateDelivery");
        const lateSubscriber = hub.consume("dependent-service", "^1.0.0", lateDelivery);
        expect(lateDelivery).not.toHaveBeenCalled();
        const laterDependency = hub.provide("service-1", "0.4.1", "later dependency");
        expect(consumeDependency).toHaveBeenCalledOnceWith("dependency");
        expect(releaseConsumed).not.toHaveBeenCalled();

        preparation.reject(preparationError);
        const failure = await stopping;
        expect(failure.errors).toEqual([disposalError, preparationError]);
        expect(releaseConsumed).toHaveBeenCalledTimes(1);
        expect(manager.getPackageLifecycleState(pack.name)).toBe("loaded");

        releasePublished.and.stub();
        await manager.activatePackage(pack.name);
        expect(lateDelivery).toHaveBeenCalledOnceWith("facade");
        expect(consumeDependency.calls.allArgs()).toEqual([
          ["dependency"],
          ["dependency"],
          ["later dependency"],
        ]);
        await manager.unloadPackage(pack.name, { serialize: false });
        expect(releasePublished).toHaveBeenCalledTimes(2);
        expect(releaseConsumed).toHaveBeenCalledTimes(3);
        subscriber.dispose();
        lateSubscriber.dispose();
        laterDependency.dispose();
        dependency.dispose();
      });

      it("ends consumed delivery when the first callback reentrantly stops activation", async () => {
        const manager = lumine.packages;
        const hub = manager.serviceHub;
        const pack = manager.loadPackage("package-with-consumed-services");
        pack.requireMainModule();
        const firstProvider = hub.provide("service-1", "0.4.1", "first");
        const laterProvider = hub.provide("service-1", "0.4.1", "later");
        const otherProvider = hub.provide("service-2", "0.2.1", "other");
        const releaseError = new Error("Failed late consumer cleanup");
        const release = jasmine.createSpy("release").and.throwError(releaseError);
        let stopping;
        const consume = spyOn(pack.mainModule, "consumeFirstServiceV4").and.callFake((service) => {
          if (service !== "first") return;
          stopping = manager
            .deactivatePackage(pack.name, { serialize: false })
            .catch((error) => error);
          return new Disposable(release);
        });
        const consumeOther = spyOn(pack.mainModule, "consumeSecondService");

        await expectAsync(manager.activatePackage(pack.name)).toBeRejectedWith(
          jasmine.objectContaining({ code: "PACKAGE_ACTIVATION_CANCELLED" }),
        );
        expect(await stopping).toBe(releaseError);
        expect(consume).toHaveBeenCalledOnceWith("first");
        expect(consumeOther).not.toHaveBeenCalled();
        expect(release).toHaveBeenCalledTimes(1);
        expect(manager.getPackageLifecycleState(pack.name)).toBe("loaded");

        consume.and.stub();
        consume.calls.reset();
        await manager.activatePackage(pack.name);
        expect(consume.calls.allArgs()).toEqual([["first"], ["later"]]);
        expect(consumeOther).toHaveBeenCalledOnceWith("other");
        await manager.unloadPackage(pack.name, { serialize: false });
        firstProvider.dispose();
        laterProvider.dispose();
        otherProvider.dispose();
      });

      it("stops publishing on reentrant cancellation and reports late cleanup failures during deactivation", async () => {
        const manager = lumine.packages;
        const hub = manager.serviceHub;
        const pack = manager.loadPackage("package-with-provided-services");
        pack.requireMainModule();
        const provideSecond = spyOn(pack.mainModule, "provideSecondService").and.callThrough();
        const releaseError = new Error("Failed reentrant release");
        const release = jasmine.createSpy("release").and.throwError(releaseError);
        const lateDelivery = jasmine.createSpy("lateDelivery");
        let stopping, lateSubscriber, stillPublished;
        const first = hub.consume("service-1", "^0.4.1", () => {
          stopping = manager
            .deactivatePackage(pack.name, { serialize: false })
            .catch((error) => error);
          stillPublished = hub.hasProvider("service-1", "^0.4.1");
          lateSubscriber = hub.consume("service-1", "^0.4.1", lateDelivery);
          return new Disposable(release);
        });
        const subsequentDelivery = jasmine.createSpy("subsequentDelivery");
        const subsequent = hub.consume("service-1", "^0.4.1", subsequentDelivery);

        await expectAsync(manager.activatePackage(pack.name)).toBeRejectedWith(
          jasmine.objectContaining({ code: "PACKAGE_ACTIVATION_CANCELLED" }),
        );
        expect(await stopping).toBe(releaseError);

        expect(stillPublished).toBeFalse();
        expect(lateDelivery).not.toHaveBeenCalled();
        expect(subsequentDelivery).not.toHaveBeenCalled();
        expect(provideSecond).not.toHaveBeenCalled();
        expect(release).toHaveBeenCalledTimes(1);
        expect(manager.getPackageLifecycleState(pack.name)).toBe("loaded");
        first.dispose();
        subsequent.dispose();
        lateSubscriber.dispose();
      });

      it("unpublishes its own services and finishes unload when a consumed service disposer throws", async () => {
        const dependency = lumine.packages.serviceHub.provide("service-1", "0.4.1", "dependency");
        const pack = lumine.packages.loadPackage("package-with-service-dependency");
        pack.requireMainModule();
        const primary = new Error("Consumed service cleanup failed");
        const consumerCleanup = jasmine.createSpy("consumerCleanup").and.callFake(() => {
          expect(pack.activationDisposables).toBeNull();
          throw primary;
        });
        spyOn(pack.mainModule, "consumeDependency").and.callFake(() => {
          return new Disposable(consumerCleanup);
        });
        // This fixture only needs consumption for its usual tests. Register
        // the dependent facade from the same delivered dependency here.
        spyOn(pack.mainModule, "provideDependentService").and.returnValue("dependent-service");
        pack.mainModule.deactivate = jasmine.createSpy("deactivate");
        await lumine.packages.activatePackage(pack.name);
        expect(lumine.packages.serviceHub.hasProvider("dependent-service", "^1.0.0")).toBe(true);

        await expectAsync(lumine.packages.unloadPackage(pack.name)).toBeRejectedWith(primary);

        expect(consumerCleanup).toHaveBeenCalledTimes(1);
        expect(pack.mainModule.deactivate).toHaveBeenCalledTimes(1);
        expect(lumine.packages.serviceHub.hasProvider("dependent-service", "^1.0.0")).toBe(false);
        expect(lumine.packages.isPackageLoaded(pack.name)).toBe(false);
        const currentPackage = await lumine.packages.activatePackage(pack.name);
        expect(currentPackage).not.toBe(pack);
        expect(currentPackage.mainModule).not.toBe(pack.mainModule);
        expect(lumine.packages.serviceHub.hasProvider("dependent-service", "^1.0.0")).toBe(true);
        await lumine.packages.unloadPackage(currentPackage.name);
        dependency.dispose();
      });

      it("consumes a package's dependencies before publishing its services", async () => {
        const consumeDependentService = jasmine.createSpy("consumeDependentService");
        const subscription = lumine.packages.serviceHub.consume(
          "dependent-service",
          "^1.0.0",
          consumeDependentService,
        );

        await lumine.packages.activatePackage("package-with-provided-services");
        await lumine.packages.activatePackage("package-with-service-dependency");

        expect(consumeDependentService).toHaveBeenCalledWith("first-service-v4");
        subscription.dispose();
      });

      for (const first of ["provider", "consumer"]) {
        it(`registers the highest compatible service version with the ${first} activated first`, async () => {
          const providerName = "package-with-provided-services";
          const consumerName = "package-with-consumed-services";
          const consumer = lumine.packages.loadPackage(consumerName);
          consumer.requireMainModule();
          const disposeFirst = jasmine.createSpy("disposeFirst");
          const disposeSecond = jasmine.createSpy("disposeSecond");
          const consumeV3 = spyOn(consumer.mainModule, "consumeFirstServiceV3");
          const consumeV4 = spyOn(consumer.mainModule, "consumeFirstServiceV4").and.returnValue({
            dispose: disposeFirst,
          });
          const consumeSecond = spyOn(consumer.mainModule, "consumeSecondService").and.returnValue({
            dispose: disposeSecond,
          });

          const activationOrder =
            first === "provider" ? [providerName, consumerName] : [consumerName, providerName];
          await lumine.packages.activatePackage(activationOrder[0]);
          expect(consumeV3).not.toHaveBeenCalled();
          expect(consumeV4).not.toHaveBeenCalled();
          expect(consumeSecond).not.toHaveBeenCalled();
          if (first === "consumer") {
            expect(lumine.packages.isPackageActive(providerName)).toBeFalse();
          }
          await lumine.packages.activatePackage(activationOrder[1]);
          expect(consumeV3).not.toHaveBeenCalled();
          expect(consumeV4).toHaveBeenCalledOnceWith("first-service-v4");
          expect(consumeSecond).toHaveBeenCalledOnceWith("second-service");

          await lumine.packages.deactivatePackage(providerName);
          expect(disposeFirst).toHaveBeenCalledTimes(1);
          expect(disposeSecond).toHaveBeenCalledTimes(1);

          await lumine.packages.deactivatePackage(consumerName);
          await lumine.packages.activatePackage(providerName);
          expect(consumeV3).not.toHaveBeenCalled();
          expect(consumeV4).toHaveBeenCalledTimes(1);
          expect(consumeSecond).toHaveBeenCalledTimes(1);
          expect(disposeFirst).toHaveBeenCalledTimes(1);
          expect(disposeSecond).toHaveBeenCalledTimes(1);
        });
      }

      it("tears services down again after a deactivate/reactivate cycle", async () => {
        const consumerModule = require("./fixtures/packages/package-with-consumed-services");

        // A fresh disposable per consume: the same object would dispose once
        // and silently absorb the second cycle this spec exists to pin.
        let disposalCount = 0;
        spyOn(consumerModule, "consumeFirstServiceV4").and.callFake(
          () => new Disposable(() => disposalCount++),
        );
        spyOn(consumerModule, "consumeSecondService");

        await lumine.packages.activatePackage("package-with-consumed-services");
        await lumine.packages.activatePackage("package-with-provided-services");
        await lumine.packages.deactivatePackage("package-with-provided-services");
        expect(disposalCount).toBe(1);

        // Re-activation must register the new service disposables somewhere a
        // second deactivation still reaches. A disposed CompositeDisposable
        // ignores adds, so keeping the old composite left the re-provided
        // service on the hub forever — a disabled icon package's provider
        // stayed in the chain after one off/on cycle.
        await lumine.packages.activatePackage("package-with-provided-services");
        await lumine.packages.deactivatePackage("package-with-provided-services");
        expect(disposalCount).toBe(2);
      });

      it("ignores provided and consumed services that do not exist", async () => {
        const addErrorHandler = jasmine.createSpy();
        lumine.notifications.onDidAddNotification(addErrorHandler);

        await lumine.packages.activatePackage("package-with-missing-consumed-services");
        await lumine.packages.activatePackage("package-with-missing-provided-services");
        expect(lumine.packages.isPackageActive("package-with-missing-consumed-services")).toBe(
          true,
        );
        expect(lumine.packages.isPackageActive("package-with-missing-provided-services")).toBe(
          true,
        );
        expect(addErrorHandler.calls.count()).toBe(0);
      });
    });
  });

  describe("::restoreDocumentStates", () => {
    it("hydrates initialized document owners and replaces detached inactive recovery data", async () => {
      const pack = await lumine.packages.activatePackage("package-with-serialization");
      const inactive = lumine.packages.loadPackage("package-with-deactivate");
      inactive.initializeForExternalUse("spec");
      spyOn(pack.mainModule, "restoreSessionState").and.callThrough();
      spyOn(inactive, "restoreSessionState").and.callThrough();
      const activate = spyOn(lumine.packages, "activatePackage").and.callThrough();
      const serialize = spyOn(pack, "serializeSessionState").and.callThrough();
      lumine.packages.documentStates = { absent: { value: "outgoing" } };
      const incoming = {
        [pack.name]: { someNumber: 42 },
        [inactive.name]: { someNumber: 99 },
        unloaded: { nested: ["incoming"] },
      };
      expect(lumine.packages.restoreDocumentStates(incoming)).toBeUndefined();
      expect(pack.mainModule.restoreSessionState).toHaveBeenCalledWith(incoming[pack.name]);
      expect(pack.mainModule.someNumber).toBe(42);
      expect(inactive.restoreSessionState).toHaveBeenCalledOnceWith(incoming[inactive.name]);
      expect(activate).not.toHaveBeenCalled();
      expect(serialize).not.toHaveBeenCalled();
      expect(lumine.packages.documentStates).not.toBe(incoming);
      expect(lumine.packages.getDocumentState("absent")).toBeUndefined();
      incoming.unloaded.nested.push("mutated");
      expect(lumine.packages.getDocumentState("unloaded")).toEqual({ nested: ["incoming"] });
      expect(lumine.packages.getActivePackage(pack.name)).toBe(pack);
    });

    it("resets omitted namespaces and propagates failures to the restoration caller", async () => {
      const pack = await lumine.packages.activatePackage("package-with-serialization");
      spyOn(pack.mainModule, "restoreSessionState").and.callThrough();
      lumine.packages.restoreDocumentStates({ [pack.name]: null });
      expect(pack.mainModule.restoreSessionState).toHaveBeenCalledWith({});
      pack.mainModule.restoreSessionState.and.throwError("Restore failed");
      expect(() => lumine.packages.restoreDocumentStates({})).toThrowError("Restore failed");
    });

    it("rejects asynchronous document hydration instead of allowing a partial restore", async () => {
      const pack = await lumine.packages.activatePackage("package-with-serialization");
      spyOn(pack.mainModule, "restoreSessionState").and.resolveTo();
      expect(() => lumine.packages.restoreDocumentStates({})).toThrowError(
        TypeError,
        /must be synchronous/,
      );
    });

    it("skips uninitialized packages while replacing the state they will receive", () => {
      const pack = lumine.packages.loadPackage("package-with-serialization");
      spyOn(pack, "restoreSessionState").and.callThrough();
      lumine.packages.restoreDocumentStates({ [pack.name]: { someNumber: 99 } });
      expect(pack.restoreSessionState).not.toHaveBeenCalled();
      pack.initializeForExternalUse("spec");
      expect(pack.mainModule.someNumber).toBe(99);
    });

    it("skips a package generation withdrawn by an earlier recovery hook", async () => {
      const first = await lumine.packages.activatePackage("package-with-serialization");
      const second = await lumine.packages.activatePackage("package-with-deactivate");
      let withdrawn = false;
      const getLoadedPackage = lumine.packages.getLoadedPackage.bind(lumine.packages);
      spyOn(lumine.packages, "getLoadedPackage").and.callFake((name) =>
        withdrawn && name === second.name ? undefined : getLoadedPackage(name),
      );
      spyOn(first.mainModule, "restoreSessionState").and.callFake(() => {
        withdrawn = true;
      });
      spyOn(second, "restoreSessionState").and.callThrough();
      lumine.packages.restoreDocumentStates({});
      expect(first.mainModule.restoreSessionState).toHaveBeenCalled();
      expect(second.restoreSessionState).not.toHaveBeenCalled();
      withdrawn = false;
    });
  });

  describe("::serializeSessionState", () => {
    it("does not serialize packages that threw an error during activation", async () => {
      spyOn(lumine.window, "isSpecMode").and.returnValue(false);
      spyOn(console, "warn");

      const badPack = lumine.packages.loadPackage("package-that-throws-on-activate");
      await expectAsync(
        lumine.packages.activatePackage("package-that-throws-on-activate"),
      ).toBeRejected();
      spyOn(badPack.mainModule, "serializeSessionState").and.callThrough();

      lumine.packages.serializeSessionState();
      expect(badPack.mainModule.serializeSessionState).not.toHaveBeenCalled();
    });

    it("rejects an incomplete snapshot when a package cannot serialize", async () => {
      const broken = await lumine.packages.activatePackage("package-with-serialize-error");
      await lumine.packages.activatePackage("package-with-serialization");
      expect(() => lumine.packages.serializeSessionState()).toThrow();
      expect(lumine.packages.documentStates["package-with-serialize-error"]).toBeUndefined();
      spyOn(broken.mainModule, "serializeSessionState").and.returnValue({ recovered: true });
      lumine.packages.serializeSessionState();
      expect(lumine.packages.documentStates["package-with-serialization"]).toEqual({
        someNumber: 1,
      });
    });

    it("captures initialized inactive owners and detaches earlier snapshots", () => {
      const pack = lumine.packages.loadPackage("package-with-serialization");
      pack.initializeForExternalUse("spec");
      pack.mainModule.someNumber = 7;
      lumine.packages.setDocumentState("unloaded", { nested: ["saved"] });
      const outgoing = lumine.packages.serializeSessionState();
      expect(outgoing[pack.name]).toEqual({ someNumber: 7 });
      pack.mainModule.someNumber = 9;
      lumine.packages.getDocumentState("unloaded").nested.push("later");
      const current = lumine.packages.serializeSessionState();
      expect(current[pack.name]).toEqual({ someNumber: 9 });
      expect(outgoing[pack.name]).toEqual({ someNumber: 7 });
      expect(outgoing.unloaded).toEqual({ nested: ["saved"] });
      expect(outgoing).not.toBe(lumine.packages.documentStates);
    });

    it("keeps package document text roots through capture and portable restoration", () => {
      const pack = lumine.packages.loadPackage("package-with-serialization");
      pack.initializeForExternalUse("spec");
      const content = "unsaved notebook source\r\n".repeat(2000);
      const text = new PieceTree(content);
      const state = { cells: [{ sourceSnapshot: text }] };
      spyOn(pack, "serializeSessionState").and.returnValue(state);

      const outgoing = lumine.packages.serializeSessionState();
      expect(outgoing[pack.name]).not.toBe(state);
      expect(outgoing[pack.name].cells[0].sourceSnapshot).toBe(text);

      const portable = JSON.parse(JSON.stringify(portableSessionSnapshot(outgoing)));
      expect(portable[pack.name].cells[0].sourceSnapshot.type).toBe("LumineText");
      const restore = spyOn(pack, "restoreSessionState");
      lumine.packages.restoreDocumentStates(portable);

      const [restored] = restore.calls.argsFor(0);
      const restoredText = restored.cells[0].sourceSnapshot;
      expect(restoredText instanceof PieceTree).toBe(true);
      expect(restoredText.toString()).toBe(content);
      expect(lumine.packages.getDocumentState(pack.name)).toBe(restored);
    });
  });

  describe("::deactivatePackages()", () => {
    it("publishes menu removals once after all package teardown finishes", async () => {
      const first = await lumine.packages.activatePackage("package-with-deactivate");
      const second = await lumine.packages.activatePackage("package-with-serialization");
      first.activationDisposables.add(lumine.menu.add([{ label: "Bulk teardown first" }]));
      second.activationDisposables.add(lumine.menu.add([{ label: "Bulk teardown second" }]));
      let finish, started;
      const teardownStarted = new Promise((resolve) => (started = resolve));
      spyOn(first.mainModule, "deactivate").and.callFake(() => {
        started();
        return new Promise((resolve) => (finish = resolve));
      });
      const changed = jasmine.createSpy("changed");
      const subscription = lumine.menu.onDidChange(changed);
      const deactivation = lumine.packages.deactivatePackages();
      try {
        await teardownStarted;
        expect(changed).not.toHaveBeenCalled();
        expect(
          lumine.menu.getTemplate().some((item) => item.label.startsWith("Bulk teardown")),
        ).toBe(false);
      } finally {
        finish();
        await deactivation;
        subscription.dispose();
      }
      expect(changed).toHaveBeenCalledOnceWith(lumine.menu.getTemplate());
      expect(lumine.packages.isPackageActive(first.name)).toBe(false);
      expect(lumine.packages.isPackageActive(second.name)).toBe(false);
    });

    it("deactivates all packages but does not serialize them", async () => {
      const pack1 = await lumine.packages.activatePackage("package-with-deactivate");
      const pack2 = await lumine.packages.activatePackage("package-with-serialization");

      spyOn(pack1.mainModule, "deactivate");
      spyOn(pack2.mainModule, "serializeSessionState");
      await lumine.packages.deactivatePackages();
      expect(pack1.mainModule.deactivate).toHaveBeenCalled();
      expect(pack2.mainModule.serializeSessionState).not.toHaveBeenCalled();
    });

    // The window is going away, and the main process is waiting on the reply
    // before it may reload or close it. A package that will not finish gets
    // left behind rather than holding that open for good.
    it("bounds teardown even when the hidden document's timers do not advance", async () => {
      const pack = await lumine.packages.activatePackage("package-with-deactivate");
      const other = await lumine.packages.activatePackage("package-with-serialization");
      let finishDeactivation;
      spyOn(pack.mainModule, "deactivate").and.returnValue(
        new Promise((resolve) => (finishDeactivation = resolve)),
      );
      spyOn(console, "warn");

      const deactivation = lumine.packages.deactivatePackages({ timeout: 20 });
      await deactivation;

      expect(console.warn.calls.argsFor(0)[0]).toContain("package-with-deactivate");
      // It stops being publicly active immediately even though its cleanup is
      // still running in the background.
      expect(lumine.packages.isPackageActive("package-with-deactivate")).toBe(false);
      expect(lumine.packages.getPackageLifecycleState("package-with-deactivate")).toBe(
        "deactivating",
      );
      expect(lumine.packages.isPackageActive(other.name)).toBe(false);

      finishDeactivation();
      await lumine.packages.deactivatePackage(pack.name);
      expect(lumine.packages.getPackageLifecycleState("package-with-deactivate")).toBe("loaded");
    });

    // One package refusing to deactivate must not answer for the rest: the
    // reply this feeds decides whether the window may unload at all. Spied on
    // the {Package} rather than its main module to cover rejection from any
    // stage of teardown.
    it("deactivates the rest when one rejects", async () => {
      const pack = await lumine.packages.activatePackage("package-with-deactivate");
      const other = await lumine.packages.activatePackage("package-with-serialization");
      spyOn(pack, "deactivate").and.returnValue(Promise.reject(new Error("nope")));
      spyOn(console, "error");

      await lumine.packages.deactivatePackages();

      expect(console.error).toHaveBeenCalled();
      expect(lumine.packages.isPackageActive(other.name)).toBe(false);
      expect(lumine.packages.isPackageActive(pack.name)).toBe(false);
    });
  });

  describe("::deactivatePackage() serialization", () => {
    it("honors the public serialize option", async () => {
      const pack = await lumine.packages.activatePackage("package-with-serialization");
      spyOn(pack.mainModule, "serializeSessionState").and.callThrough();

      await lumine.packages.deactivatePackage(pack.name, { serialize: false });

      expect(pack.mainModule.serializeSessionState).not.toHaveBeenCalled();
    });
  });

  describe("::deactivatePackage(id)", () => {
    afterEach(async () => lumine.packages.unloadPackages());

    it("calls `deactivate` on the package's main module if activate was successful", async () => {
      spyOn(lumine.window, "isSpecMode").and.returnValue(false);

      const pack = await lumine.packages.activatePackage("package-with-deactivate");
      expect(lumine.packages.isPackageActive("package-with-deactivate")).toBeTruthy();
      spyOn(pack.mainModule, "deactivate").and.callThrough();

      await lumine.packages.deactivatePackage("package-with-deactivate");
      expect(pack.mainModule.deactivate).toHaveBeenCalled();
      expect(lumine.packages.isPackageActive("package-with-module")).toBeFalsy();
    });

    it("rolls a failed activation back to loaded", async () => {
      const pack = lumine.packages.loadPackage("package-that-throws-on-activate");
      await expectAsync(lumine.packages.activatePackage(pack.name)).toBeRejected();
      expect(lumine.packages.getPackageLifecycleState(pack.name)).toBe("loaded");
      expect(lumine.packages.isPackageActive(pack.name)).toBe(false);
    });

    for (const listenerThrows of [false, true]) {
      it(`preserves reactivation from a deactivation listener${listenerThrows ? " that throws" : ""}`, async () => {
        const pack = await lumine.packages.activatePackage("package-with-deactivate");
        let reactivation;
        const subscription = lumine.packages.onDidDeactivatePackage((deactivatedPackage) => {
          if (deactivatedPackage !== pack) return;
          subscription.dispose();
          expect(lumine.packages.getPackageLifecycleState(pack.name)).toBe("loaded");
          expect(lumine.packages.getActivePackages()).not.toContain(pack);
          reactivation = lumine.packages.activatePackage(pack.name);
          if (listenerThrows) throw new Error("Deactivation listener failed");
        });

        const deactivation = lumine.packages.deactivatePackage(pack.name);
        if (listenerThrows) {
          await expectAsync(deactivation).toBeRejectedWithError("Deactivation listener failed");
        } else {
          await deactivation;
        }
        await reactivation;

        expect(lumine.packages.getActivePackage(pack.name)).toBe(pack);
        expect(lumine.packages.getActivePackages()).toContain(pack);
      });
    }

    it("preserves reactivation from a failed activation's rollback listener", async () => {
      const pack = lumine.packages.loadPackage("package-with-deactivate");
      const activationError = new Error("First activation failed");
      const activateMain = pack.activateMain.bind(pack);
      let firstActivation = true;
      spyOn(pack, "activateMain").and.callFake((...args) => {
        if (firstActivation) {
          firstActivation = false;
          throw activationError;
        }
        return activateMain(...args);
      });
      spyOn(pack, "handleError");
      let reactivation;
      const subscription = lumine.packages.onDidDeactivatePackage((deactivatedPackage) => {
        if (deactivatedPackage !== pack) return;
        subscription.dispose();
        expect(lumine.packages.getPackageLifecycleState(pack.name)).toBe("loaded");
        expect(lumine.packages.getActivePackages()).not.toContain(pack);
        reactivation = lumine.packages.activatePackage(pack.name);
      });

      await expectAsync(lumine.packages.activatePackage(pack.name)).toBeRejectedWith(
        activationError,
      );
      await reactivation;

      expect(lumine.packages.getActivePackage(pack.name)).toBe(pack);
      expect(lumine.packages.getActivePackages()).toContain(pack);
    });

    it("tears down a self-cancelled activation once when its bootstrap also throws", async () => {
      const pack = lumine.packages.loadPackage("package-with-deactivate");
      const activateMain = pack.activateMain.bind(pack);
      let firstActivation = true;
      let deactivation, reactivation, finishTeardown;
      let teardownCalls = 0;
      spyOn(pack, "activateMain").and.callFake((...args) => {
        if (firstActivation) {
          firstActivation = false;
          deactivation = lumine.packages.deactivatePackage(pack.name, { serialize: false });
          throw new Error("Bootstrap threw after cancelling itself");
        }
        return activateMain(...args);
      });
      spyOn(pack, "deactivate").and.callFake(() => {
        teardownCalls++;
        if (teardownCalls > 1) return Promise.resolve();
        return new Promise((resolve) => (finishTeardown = resolve));
      });
      spyOn(pack, "handleError");
      let deactivationEvents = 0;
      const subscription = lumine.packages.onDidDeactivatePackage((deactivatedPackage) => {
        if (deactivatedPackage !== pack) return;
        deactivationEvents++;
        if (deactivationEvents === 1) reactivation = lumine.packages.activatePackage(pack.name);
      });

      await expectAsync(lumine.packages.activatePackage(pack.name)).toBeRejectedWith(
        jasmine.objectContaining({ code: "PACKAGE_ACTIVATION_CANCELLED" }),
      );
      expect(teardownCalls).toBe(1);
      finishTeardown();
      await deactivation;
      await reactivation;

      expect(deactivationEvents).toBe(1);
      expect(lumine.packages.getActivePackage(pack.name)).toBe(pack);
      expect(lumine.packages.getActivePackages()).toContain(pack);
      subscription.dispose();
    });

    for (const resourcesFail of [false, true]) {
      it(`finishes deactivation after an activation observer throws and resources ${resourcesFail ? "reject" : "resolve"}`, async () => {
        const pack = lumine.packages.loadPackage("package-with-deactivate");
        let finishResources;
        const resourceError = new Error("Resource discovery failed");
        spyOn(pack, "loadGrammars").and.returnValue(
          new Promise((resolve, reject) => {
            finishResources = () => (resourcesFail ? reject(resourceError) : resolve());
          }),
        );
        spyOn(pack, "deactivate").and.callThrough();
        spyOn(pack, "handleError");
        const subscription = lumine.packages.onDidActivatePackage((activatedPackage) => {
          if (activatedPackage !== pack) return;
          subscription.dispose();
          throw new Error("Activation observer failed");
        });

        expect(() => lumine.packages.activatePackage(pack.name)).toThrowError(
          "Activation observer failed",
        );
        const deactivation = lumine.packages.deactivatePackage(pack.name, { serialize: false });
        await Promise.resolve();
        expect(pack.deactivate).not.toHaveBeenCalled();
        finishResources();
        await deactivation;

        expect(pack.deactivate).toHaveBeenCalledTimes(1);
        expect(lumine.packages.getPackageLifecycleState(pack.name)).toBe("loaded");
        expect(lumine.packages.getActivePackages()).not.toContain(pack);
        if (resourcesFail) {
          expect(pack.handleError).toHaveBeenCalledWith(
            `Failed to finish loading the ${pack.name} package resources`,
            resourceError,
          );
        }
      });
    }

    it("does not withdraw a replacement package when an old generation finishes deactivating", async () => {
      const manager = new PackageManager({});
      let finishTeardown;
      const pack = {
        name: "replaced-package",
        mainInitialized: true,
        stopAcceptingConsumedServices() {},
        disposeProvidedServices() {},
        disposeActivationEntryPoints() {},
        deactivate: () => new Promise((resolve) => (finishTeardown = resolve)),
        finishDeactivation: jasmine.createSpy("finishDeactivation"),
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

      expect(pack.finishDeactivation).toHaveBeenCalledTimes(1);
      expect(manager.getActivePackage(pack.name)).toBe(replacement);
      expect(manager.getActivePackages()).toEqual([replacement]);
    });

    it("propagates a main module's deactivate exception after finalizing the lifecycle", async () => {
      const pack = await lumine.packages.activatePackage("package-that-throws-on-deactivate");
      await expectAsync(lumine.packages.deactivatePackage(pack.name)).toBeRejectedWithError(
        "Top that",
      );
      expect(pack.mainInitialized).toBe(false);
      expect(pack.mainActivated).toBe(false);
      expect(lumine.packages.getPackageLifecycleState(pack.name)).toBe("loaded");
      expect(lumine.packages.isPackageActive(pack.name)).toBe(false);
    });

    // Nothing retries a failed teardown, so a package left listed
    // as active would stay that way for the session — refused by
    // `unloadPackage` and handed straight back by `activatePackage`.
    it("stops treating a package as active when deactivation itself fails", async () => {
      const pack = await lumine.packages.activatePackage("package-with-deactivate");
      const deactivated = [];
      const subscription = lumine.packages.onDidDeactivatePackage((p) => deactivated.push(p.name));
      spyOn(pack, "deactivate").and.throwError("nope");

      await expectAsync(lumine.packages.deactivatePackage(pack.name)).toBeRejected();

      expect(lumine.packages.isPackageActive(pack.name)).toBe(false);
      expect(deactivated).toContain(pack.name);
      subscription.dispose();
      // No longer refused, which is the state this is really about.
      await lumine.packages.unloadPackage(pack.name);
    });

    it("keeps the activation signal alive until its generation is deactivated", async () => {
      const pack = lumine.packages.loadPackage("package-with-view-providers");
      pack.requireMainModule();
      let activationSignal;
      spyOn(pack.mainModule, "activate").and.callFake(({ signal }) => {
        activationSignal = signal;
      });
      await lumine.packages.activatePackage(pack.name);
      expect(activationSignal.aborted).toBe(false);

      await lumine.packages.deactivatePackage(pack.name);

      expect(activationSignal.aborted).toBe(true);
    });

    it("shares teardown ownership before calling a reentrant serializer", async () => {
      const pack = await lumine.packages.activatePackage("package-with-serialization");
      let reentrantDeactivation;
      spyOn(pack.mainModule, "serializeSessionState").and.callFake(() => {
        reentrantDeactivation = lumine.packages.deactivatePackage(pack.name);
        return { someNumber: 77 };
      });
      spyOn(pack, "deactivate").and.callThrough();

      await lumine.packages.deactivatePackage(pack.name);
      await reentrantDeactivation;

      expect(pack.mainModule.serializeSessionState).toHaveBeenCalledTimes(1);
      expect(pack.deactivate).toHaveBeenCalledTimes(1);
      expect(lumine.packages.getPackageLifecycleState(pack.name)).toBe("loaded");
    });

    it("preserves main teardown and observer failures while withdrawing the active package", async () => {
      const pack = await lumine.packages.activatePackage("package-with-view-providers");
      const primary = new Error("Main teardown failed");
      const observer = new Error("Deactivation observer failed");
      spyOn(pack.mainModule, "deactivate").and.callFake(() => {
        throw primary;
      });
      const subscription = lumine.packages.onDidDeactivatePackage((deactivated) => {
        if (deactivated === pack) throw observer;
      });

      const failure = await lumine.packages.deactivatePackage(pack.name).catch((error) => error);

      expect(failure.errors).toEqual([primary, observer]);
      expect(failure.cause).toBe(primary);
      expect(lumine.packages.getPackageLifecycleState(pack.name)).toBe("loaded");
      expect(lumine.packages.isPackageActive(pack.name)).toBe(false);
      subscription.dispose();
    });

    it("removes the package's grammars", async () => {
      await lumine.packages.activatePackage("package-with-grammars");
      await lumine.packages.deactivatePackage("package-with-grammars");
      expect(lumine.grammars.selectGrammar("a.alot").name).toBe("None");
      expect(lumine.grammars.selectGrammar("a.alittle").name).toBe("None");
    });

    it("removes the package's keymaps", async () => {
      await lumine.packages.activatePackage("package-with-keymaps");
      await lumine.packages.deactivatePackage("package-with-keymaps");
      expect(
        lumine.keymaps.findKeyBindings({
          keystrokes: "ctrl-z",
          target: createTestElement("test-1"),
        }),
      ).toHaveLength(0);
      expect(
        lumine.keymaps.findKeyBindings({
          keystrokes: "ctrl-z",
          target: createTestElement("test-2"),
        }),
      ).toHaveLength(0);
    });

    it("removes the package's stylesheets", async () => {
      await lumine.packages.activatePackage("package-with-styles");
      await lumine.packages.deactivatePackage("package-with-styles");

      const one =
        require.resolve("./fixtures/packages/package-with-style-sheets-manifest/styles/1.css");
      const two =
        require.resolve("./fixtures/packages/package-with-style-sheets-manifest/styles/2.css");
      const three =
        require.resolve("./fixtures/packages/package-with-style-sheets-manifest/styles/3.css");
      expect(lumine.themes.stylesheetElementForId(one)).not.toExist();
      expect(lumine.themes.stylesheetElementForId(two)).not.toExist();
      expect(lumine.themes.stylesheetElementForId(three)).not.toExist();
    });

    it("removes the package's scoped-properties", async () => {
      const pack = await lumine.packages.activatePackage("package-with-settings");
      await pack.settingsPromise;
      expect(
        lumine.config.get("editor.commentStart", {
          scope: [".source.omg"],
        }),
      ).toBe("//");

      await lumine.packages.deactivatePackage("package-with-settings");
      expect(
        lumine.config.get("editor.commentStart", {
          scope: [".source.omg"],
        }),
      ).toBeUndefined();
    });

    it("invokes ::onDidDeactivatePackage listeners with the deactivated package", async () => {
      await lumine.packages.activatePackage("package-with-main");

      let deactivatedPackage;
      lumine.packages.onDidDeactivatePackage((pack) => {
        deactivatedPackage = pack;
      });

      await lumine.packages.deactivatePackage("package-with-main");
      expect(deactivatedPackage.name).toBe("package-with-main");
    });
  });

  describe("::activate()", () => {
    beforeEach(() => {
      spyOn(lumine.window, "isSpecMode").and.returnValue(false);
      jasmine.snapshotDeprecations();
      spyOn(console, "warn");
      lumine.packages.loadPackages();

      const loadedPackages = lumine.packages.getLoadedPackages();
      expect(loadedPackages.length).toBeGreaterThan(0);
    });

    afterEach(async () => {
      await lumine.packages.deactivatePackages();
      await lumine.packages.unloadPackages();
      jasmine.restoreDeprecationsSnapshot();
    });

    it("sets hasActivatedInitialPackages", async () => {
      jasmine.useRealClock();
      spyOn(lumine.styles, "getUserStyleSheetPath").and.returnValue(null);
      spyOn(lumine.packages, "activatePackages");
      expect(lumine.packages.hasActivatedInitialPackages()).toBe(false);

      await lumine.packages.activate();
      expect(lumine.packages.hasActivatedInitialPackages()).toBe(true);
    });

    it("activates all the packages, and none of the themes", () => {
      const packageActivator = spyOn(lumine.packages, "activatePackages");
      const themeActivator = spyOn(lumine.themes, "activatePackages");

      lumine.packages.activate();

      expect(packageActivator).toHaveBeenCalled();
      expect(themeActivator).toHaveBeenCalled();

      const packages = packageActivator.calls.mostRecent().args[0];
      for (let pack of packages) {
        expect(pack.getType()).toBe("lumine");
      }

      const themes = themeActivator.calls.mostRecent().args[0];
      themes.map((theme) => expect(["theme"]).toContain(theme.getType()));
    });

    it("calls callbacks registered with ::onDidActivateInitialPackages", async () => {
      jasmine.useRealClock();
      const package1 = lumine.packages.loadPackage("package-with-main");
      const package2 = lumine.packages.loadPackage("package-with-index");
      const package3 = lumine.packages.loadPackage("package-with-main");
      spyOn(lumine.packages, "getLoadedPackages").and.returnValue([package1, package2, package3]);
      spyOn(lumine.themes, "activatePackages");

      await lumine.packages.activate();

      jasmine.unspy(lumine.packages, "getLoadedPackages");
      expect(lumine.packages.getActivePackages().includes(package1)).toBe(true);
      expect(lumine.packages.getActivePackages().includes(package2)).toBe(true);
      expect(lumine.packages.getActivePackages().includes(package3)).toBe(true);
    });
  });

  describe("::reorderActivePackages()", () => {
    it("resolves the current lifecycle generation instead of retaining a stale object", async () => {
      const pack = await lumine.packages.activatePackage("package-with-main");
      lumine.packages.activePackages[pack.name] = { name: pack.name, stale: true };

      lumine.packages.reorderActivePackages([pack.name]);

      expect(lumine.packages.getActivePackages()).toContain(pack);
      expect(lumine.packages.activePackages[pack.name].stale).toBeUndefined();
    });
  });

  describe("::enablePackage(id) and ::disablePackage(id)", () => {
    describe("with packages", () => {
      it("enables a disabled package", async () => {
        const packageName = "package-with-main";
        lumine.config.pushAtKeyPath("core.disabledPackages", packageName);
        lumine.packages.observeDisabledPackages();
        expect(lumine.config.transactDepth).toBe(0);
        expect(lumine.config.get("core.disabledPackages")).toContain(packageName);

        const pack = await lumine.packages.enablePackage(packageName);

        expect(lumine.packages.getLoadedPackages()).toContain(pack);
        expect(lumine.packages.getActivePackages()).toContain(pack);
        expect(lumine.config.get("core.disabledPackages")).not.toContain(packageName);
      });

      it("disables an enabled package", async () => {
        const packageName = "package-with-main";
        const pack = await lumine.packages.activatePackage(packageName);

        lumine.packages.observeDisabledPackages();
        expect(lumine.config.get("core.disabledPackages")).not.toContain(packageName);
        await lumine.packages.disablePackage(packageName);

        expect(lumine.packages.getActivePackages()).not.toContain(pack);
        expect(lumine.config.get("core.disabledPackages")).toContain(packageName);
      });

      it("returns null if the package cannot be loaded", async () => {
        spyOn(console, "warn");
        expect(await lumine.packages.enablePackage("this-doesnt-exist")).toBeNull();
        expect(console.warn.calls.count()).toBe(1);
      });

      it("does not disable an already disabled package", async () => {
        const packageName = "package-with-main";
        lumine.config.pushAtKeyPath("core.disabledPackages", packageName);
        lumine.packages.observeDisabledPackages();
        expect(lumine.config.get("core.disabledPackages")).toContain(packageName);

        await lumine.packages.disablePackage(packageName);
        const packagesDisabled = lumine.config
          .get("core.disabledPackages")
          .filter((pack) => pack === packageName);
        expect(packagesDisabled.length).toEqual(1);
      });
    });

    describe("with themes", () => {
      beforeEach(async () => {
        jasmine.useRealClock();
        await lumine.themes.activateThemes();
      });
      afterEach(async () => {
        jasmine.useRealClock();
        await lumine.themes.deactivateThemes();
      });

      it("enables and disables a theme", async () => {
        jasmine.useRealClock();
        const packageName = "theme-with-package-file";
        expect(lumine.config.get(lumine.themes.getActiveThemesKeyPath())).not.toContain(
          packageName,
        );
        expect(lumine.config.get("core.disabledPackages")).not.toContain(packageName);

        const pack = await lumine.packages.enablePackage(packageName);
        expect(lumine.packages.isPackageActive(packageName)).toBe(true);
        expect(lumine.config.get(lumine.themes.getActiveThemesKeyPath())).toContain(packageName);
        expect(lumine.config.get("core.disabledPackages")).not.toContain(packageName);

        await lumine.packages.disablePackage(packageName);

        expect(lumine.packages.getActivePackages()).not.toContain(pack);
        expect(lumine.config.get(lumine.themes.getActiveThemesKeyPath())).not.toContain(
          packageName,
        );
        expect(lumine.config.get(lumine.themes.getActiveThemesKeyPath())).not.toContain(
          packageName,
        );
        expect(lumine.config.get("core.disabledPackages")).not.toContain(packageName);
      });
    });
  });

  describe("::getAvailablePackageNames", () => {
    it("detects a symlinked package", () => {
      const packageSymLinkedSource = path.join(
        __dirname,
        "fixtures",
        "packages",
        "folder",
        "package-symlinked",
      );
      const destination = path.join(lumine.packages.getPackageDirPaths()[0], "package-symlinked");
      // The fixture must be a real directory: a junction to a missing target is
      // not enumerated, so without this the symptom is an unexplained empty
      // result rather than the missing fixture.
      expect(fs.isDirectorySync(packageSymLinkedSource)).toBe(
        true,
        `the ${path.basename(packageSymLinkedSource)} fixture is missing from the checkout`,
      );

      removeLink(destination);
      // A junction rather than a symlink: creating a symlink on Windows needs
      // Developer Mode or elevation, a junction needs neither.
      fs.symlinkSync(packageSymLinkedSource, destination, "junction");
      try {
        const availablePackages = lumine.packages.getAvailablePackageNames();
        expect(availablePackages.includes("package-symlinked")).toBe(true);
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
        expect(lumine.packages.resolvePackagePath(relative)).toBe(directory);
        expect(lumine.packages.inventory.describePackagePath(relative).path).toBe(directory);
        const pack = await lumine.packages.activatePackage(relative);
        expect(pack.path).toBe(directory);
        expect(pack.mainModule.value).toBe(42);
      } finally {
        if (lumine.packages.getLoadedPackage(relative))
          await lumine.packages.unloadPackage(relative);
        removeFixture();
      }
    });

    it("identifies a package by its manifest name, not by its directory", async () => {
      const packagePath = writePackage("some-checkout", { name: "renamed-package" });

      expect(lumine.packages.getAvailablePackageNames()).toContain("renamed-package");
      expect(lumine.packages.getAvailablePackageNames()).not.toContain("some-checkout");
      expect(lumine.packages.resolvePackagePath("renamed-package")).toBe(packagePath);
      expect(lumine.packages.resolvePackagePath("some-checkout")).toBeNull();

      const pack = lumine.packages.loadPackage("renamed-package");
      expect(pack.name).toBe("renamed-package");
      expect(pack.path).toBe(packagePath);
      await lumine.packages.unloadPackage("renamed-package");
    });

    it("falls back to the directory name when the manifest declares none", () => {
      writePackage("nameless-package", { version: "1.0.0" });

      const available = lumine.packages.getAvailablePackage("nameless-package");
      expect(available.name).toBe("nameless-package");
      expect(available.nameSource).toBe("dirname");
    });

    it("loads only the first directory providing a name, and reports the rest", async () => {
      const winnerPath = writePackage("aaa-copy", { name: "duplicated-package" });
      const loserPath = writePackage("zzz-copy", { name: "duplicated-package" });
      const disabledName = "package-identity-disabled";
      writePackage(disabledName, { name: disabledName });
      const readRoot = spyOn(lumine.packages.inventory, "readPackageRootEntries").and.callThrough();

      const winners = lumine.packages
        .getAvailablePackages()
        .filter((pack) => pack.name === "duplicated-package");
      expect(winners.map((pack) => pack.path)).toEqual([winnerPath]);

      const everyCopy = lumine.packages
        .getAvailablePackages({ includeShadowed: true })
        .filter((pack) => pack.name === "duplicated-package");
      expect(everyCopy.map((pack) => pack.path)).toEqual([winnerPath, loserPath]);
      expect(everyCopy.map((pack) => pack.isWinner)).toEqual([true, false]);
      expect(everyCopy[1].shadowedBy.path).toBe(winnerPath);
      expect(readRoot).not.toHaveBeenCalled();

      const disabled = lumine.packages.getAvailablePackage(disabledName);
      expect(lumine.packages.loadAvailablePackage(disabled, new Set([disabledName]))).toBeNull();
      expect(readRoot).not.toHaveBeenCalled();

      expect(lumine.packages.loadPackage("duplicated-package").path).toBe(winnerPath);
      expect(readRoot.calls.allArgs()).toEqual([[winnerPath, false]]);
      expect(everyCopy[1].packageRootEntries).toEqual(new Set(["package.json"]));
      await lumine.packages.unloadPackage("duplicated-package");
    });

    it("shares discovery during a lookup batch and only invalidates the edited manifest", () => {
      const edited = writePackage("package-identity-edited", { version: "1.0.0" });
      writePackage("package-identity-stable", { version: "1.0.0" });
      const scan = spyOn(lumine.packages.inventory, "scanAvailablePackages").and.callThrough();
      const index = lumine.packages.getAvailablePackageIndex();
      const stable = lumine.packages.getAvailablePackage("package-identity-stable");
      expect(lumine.packages.getAvailablePackages()).toContain(stable);
      expect(index.get("package-identity-stable")).toBe(stable);
      expect(Object.isFrozen(stable)).toBe(true);
      expect(scan).toHaveBeenCalledTimes(1);

      fs.writeFileSync(path.join(edited, "package.json"), JSON.stringify({ version: "2.0.0" }));
      lumine.packages.refreshPackageIndex(edited);
      expect(lumine.packages.getAvailablePackage("package-identity-edited").metadata.version).toBe(
        "2.0.0",
      );
      expect(lumine.packages.getAvailablePackage("package-identity-stable").metadata).toBe(
        stable.metadata,
      );
      expect(index.get("package-identity-edited").metadata.version).toBe("1.0.0");
      expect(scan).toHaveBeenCalledTimes(2);
    });

    it("picks up external directory changes after the current lookup batch", async () => {
      const name = "package-identity-external";
      expect(lumine.packages.getAvailablePackage(name)).toBeUndefined();
      const external = path.join(packagesDirPath, name);
      fs.makeTreeSync(external);
      fs.writeFileSync(path.join(external, "package.json"), JSON.stringify({ name }));
      await Promise.resolve();
      expect(lumine.packages.getAvailablePackage(name).path).toBe(external);
    });

    it("retries background discovery when a package copy changes during the read", async () => {
      const oldPath = writePackage("package-identity-old", { name: "indexed-copy" });
      const staleEntries = fs.readdirSync(packagesDirPath, { withFileTypes: true });
      const reading = Promise.withResolvers();
      const release = Promise.withResolvers();
      const read = fs.promises.readdir.bind(fs.promises);
      let reads = 0;
      spyOn(fs.promises, "readdir").and.callFake((directory, options) => {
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
        expect(index.get("indexed-copy").path).toBe(newPath);
        expect(index.copies.some((pack) => pack.path === oldPath)).toBe(false);
        expect(reads).toBe(2);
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
        expect(winner.dirname).toBe("zzz-higher-priority");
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

        expect(lumine.packages.loadPackage("duplicated-package").path).toBe(winnerPath);

        fs.removeSync(winnerPath);
        const pack = await lumine.packages.reconcilePackage("duplicated-package");

        expect(pack.path).toBe(loserPath);
        expect(lumine.packages.getLoadedPackage("duplicated-package").path).toBe(loserPath);
        await lumine.packages.unloadPackage("duplicated-package");
      });

      it("unloads the package when nothing on disk provides its name any more", async () => {
        const packagePath = writePackage("only-copy", { name: "solo-package" });
        expect(lumine.packages.loadPackage("solo-package").path).toBe(packagePath);

        fs.removeSync(packagePath);
        expect(await lumine.packages.reconcilePackage("solo-package")).toBeNull();
        expect(lumine.packages.isPackageLoaded("solo-package")).toBe(false);
      });

      it("keeps the loaded package when it still owns the name", async () => {
        const packagePath = writePackage("only-copy", { name: "solo-package" });
        const loaded = lumine.packages.loadPackage("solo-package");

        expect(await lumine.packages.reconcilePackage("solo-package")).toBe(loaded);
        expect(lumine.packages.getLoadedPackage("solo-package").path).toBe(packagePath);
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
