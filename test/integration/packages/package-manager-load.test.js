const { describe, beforeEach, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const Package = require("../../../src/packages/package");
const { Disposable } = require("lumine");
const { mockLocalStorage } = require("../../../spec/helpers/mock-local-storage");
const ModuleCache = require("../../../src/platform/loader/module-cache");

describe("PackageManager", () => {
  describe("initial resource publication", () => {
    function setup(t) {
      const manager = lumine.packages;
      const original = manager.resourceProtocol;
      const calls = [];
      manager.resourceProtocol = (request) => calls.push(request);
      t.after(() => {
        manager.resourceProtocol = original;
      });
      const winners = ["package-with-main", "package-with-index", "package-with-config-schema"].map(
        (name) => manager.getAvailablePackage(name),
      );
      lumine.config.set("core.disabledPackages", [winners[2].name]);
      return { manager, calls, options: { index: { winners }, initialResources: new Map() } };
    }

    it("publishes enabled winners before loading and keeps each token for unload", async (t) => {
      const { manager, calls, options } = setup(t);
      const load = Package.prototype.load;
      t.mock.method(Package.prototype, "load", function (...args) {
        assert.equal(calls.length, 1);
        assert.equal(calls[0].action, "add-batch");
        const entry = calls[0].entries.find((entry) => entry.name === this.name);
        assert.equal(entry.owner, this.resourceProtocolOwner);
        assert.equal(entry.root, this.path);
        return load.apply(this, args);
      });
      manager.loadPackages(options);
      const [a, b] = calls[0].entries;
      assert.equal(calls[0].entries.length, 2);
      assert.notEqual(a.owner, b.owner);
      await manager.unloadPackage(a.name);
      assert.deepEqual(calls.at(-1), { action: "remove", ...a });
    });

    it("withdraws failed and unclaimed routes without reusing them on a retry", (t) => {
      const { manager, calls, options } = setup(t);
      const load = t.mock.method(Package.prototype, "load", () => {
        throw new Error("failed load");
      });
      assert.throws(() => manager.loadPackages(options), /failed load/);
      const [a, b] = calls[0].entries;
      assert.deepEqual(
        calls.slice(1),
        [a, b].map((entry) => ({ action: "remove", ...entry })),
      );
      load.mock.restore();
      const replacement = manager.loadPackage(a.name);
      assert.equal(calls.at(-1).action, "add");
      assert.notEqual(replacement.resourceProtocolOwner, a.owner);
    });
  });

  describe("::loadPackage(name)", () => {
    beforeEach(() => {
      lumine.config.set("core.disabledPackages", []);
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
      const listener = lumine.notifications.onDidAddNotification(addErrorHandler);
      t.after(() => listener.dispose());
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
      const listener = lumine.notifications.onDidAddNotification(addErrorHandler);
      t.after(() => listener.dispose());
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

    it("invokes ::onDidLoadPackage listeners with the loaded package", (t) => {
      let loadedPackage = null;

      const listener = lumine.packages.onDidLoadPackage((pack) => {
        loadedPackage = pack;
      });
      t.after(() => listener.dispose());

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
      assert.deepEqual(globalThis.callArgs(released), [[providers[0]]]);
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
        const mainModule = require("../../../spec/fixtures/packages/package-with-view-providers");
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
    it("adds the package path to the module cache", (t) => {
      t.mock.method(ModuleCache, "add", () => {});
      const availablePackage = {
        ...lumine.packages.getAvailablePackage("status-bar"),
        isBundled: true,
      };
      const metadata = lumine.packages.loadPackageMetadata(availablePackage);
      lumine.packages.loadAvailablePackage(availablePackage);
      globalThis.assertCalledWith(ModuleCache.add, availablePackage.path, metadata);
    });
  });
});
