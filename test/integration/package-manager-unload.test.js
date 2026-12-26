const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("@lumine-code/fs-plus");
const { Disposable } = require("lumine");

describe("PackageManager", () => {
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
        const settings = Promise.withResolvers();
        pack.settingsLoad = settingsLoad;
        pack.settingsPromise = settings.promise;
        let unloaded = false;

        const unload = lumine.packages.unloadPackage(pack.name).then(() => (unloaded = true));
        await Promise.resolve();

        assert.equal(settingsLoad.cancelled, true);
        assert.equal(unloaded, false);
        assert.equal(lumine.packages.isPackageLoaded(pack.name), true);

        settings.resolve();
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
        const packagePath = fs.mkdtempSync(
          path.join(lumine.getConfigDirPath(), "in-place-package-"),
        );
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
        const packagePath = fs.mkdtempSync(
          path.join(lumine.getConfigDirPath(), "persistent-element-package-"),
        );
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

    it("invokes ::onDidUnloadPackage listeners with the unloaded package", async (t) => {
      lumine.packages.loadPackage("package-with-main");
      let unloadedPackage;
      const listener = lumine.packages.onDidUnloadPackage((pack) => {
        unloadedPackage = pack;
      });
      t.after(() => listener.dispose());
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
});
