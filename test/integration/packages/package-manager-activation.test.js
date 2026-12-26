const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const Package = require("../../../src/packages/package");
const { Disposable } = require("lumine");

describe("PackageManager", () => {
  describe("::activatePackage(id)", () => {
    describe("when called multiple times", () => {
      for (const resourcesFail of [false, true]) {
        it(`shares pending resource readiness when discovery ${resourcesFail ? "rejects" : "resolves"}`, async (t) => {
          const pack = lumine.packages.loadPackage("package-with-main");
          await pack.settingsPromise;
          const primary = new Error("Grammar discovery failed");
          const resources = Promise.withResolvers();
          t.mock.method(pack, "loadGrammars", () => resources.promise);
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

          if (resourcesFail) resources.reject(primary);
          else resources.resolve();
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
          const mainModule = require("../../../spec/fixtures/packages/package-with-main/main-module");
          t.mock.method(mainModule, "activate", () => {});

          const pack = await lumine.packages.activatePackage("package-with-main");
          assert.notEqual(mainModule.activate.mock.callCount(), 0);
          assert.equal(pack.mainModule, mainModule);
        });
      });

      describe("when the metadata does not specify a main module", () => {
        it("requires index.js", async (t) => {
          const indexModule = require("../../../spec/fixtures/packages/package-with-index/index");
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
          const listener = lumine.notifications.onDidAddNotification(addErrorHandler);
          t.after(() => listener.dispose());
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
      assert.deepEqual(globalThis.callArgs(pack.mainModule.restoreSessionState), [
        [{ someNumber: 77 }],
      ]);
      assert.equal(pack.mainModule.someNumber, 77);
    });

    it("invokes ::onDidActivatePackage listeners with the activated package", async (t) => {
      let activatedPackage;
      const listener = lumine.packages.onDidActivatePackage((pack) => {
        activatedPackage = pack;
      });
      t.after(() => listener.dispose());

      await lumine.packages.activatePackage("package-with-main");
      assert.equal(activatedPackage.name, "package-with-main");
    });

    describe("when the package's main module throws an error on load", () => {
      it("adds a notification and rejects activation", async (t) => {
        t.mock.method(lumine.window, "isSpecMode", () => false);
        lumine.config.set("core.disabledPackages", []);
        const addErrorHandler = t.mock.fn();
        const listener = lumine.notifications.onDidAddNotification(addErrorHandler);
        t.after(() => listener.dispose());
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
      const listener = lumine.notifications.onDidAddNotification(notifications);
      t.after(() => listener.dispose());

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
      t.mock.method(pack, "loadGrammars", async () => {
        throw primary;
      });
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

        await assert.rejects(
          lumine.packages.activatePackage("this-doesnt-exist"),
          /Failed to load package 'this-doesnt-exist'/,
        );
        assert.equal(console.warn.mock.callCount(), 1);
      });
    });

    describe("when the package is disabled", () => {
      it("rejects the promise without loading or activating the package", async () => {
        lumine.config.set("core.disabledPackages", ["package-with-main"]);
        assert.equal(lumine.packages.isPackageDisabled("package-with-main"), true);

        await assert.rejects(
          lumine.packages.activatePackage("package-with-main"),
          /Cannot activate disabled package 'package-with-main'/,
        );
        assert.equal(lumine.packages.isPackageLoaded("package-with-main"), false);
        assert.equal(lumine.packages.isPackageActive("package-with-main"), false);
      });

      it("still surfaces unrelated load failures when the package is not disabled", async (t) => {
        t.mock.method(console, "warn", () => {});
        lumine.config.set("core.disabledPackages", ["some-other-package"]);
        assert.equal(lumine.packages.isPackageDisabled("this-doesnt-exist"), false);

        await assert.rejects(
          lumine.packages.activatePackage("this-doesnt-exist"),
          /Failed to load package 'this-doesnt-exist'/,
        );
      });
    });
  });
});
