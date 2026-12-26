const { describe, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const { constant } = require("@lumine-code/underscore-plus");
const PackageManager = require("../../src/packages/package-manager");

describe("PackageManager", () => {
  function createTestElement(className) {
    const element = document.createElement("div");
    element.className = className;
    return element;
  }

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
      assert.deepEqual(globalThis.callArgs(changed), [[lumine.menu.getTemplate()]]);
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
      t.mock.method(pack, "deactivate", async () => {
        throw new Error("nope");
      });
      t.mock.method(console, "error", () => {});

      await lumine.packages.deactivatePackages();

      assert.notEqual(console.error.mock.callCount(), 0);
      assert.equal(lumine.packages.isPackageActive(other.name), false);
      assert.equal(lumine.packages.isPackageActive(pack.name), false);
    });
  });

  describe("::deactivatePackage(id)", () => {
    afterEach(async () => {
      await lumine.packages.unloadPackages();
    });

    it("calls `deactivate` on the package's main module if activate was successful", async (t) => {
      t.mock.method(lumine.window, "isSpecMode", () => false);

      const pack = await lumine.packages.activatePackage("package-with-deactivate");
      assert.ok(lumine.packages.isPackageActive("package-with-deactivate"));
      t.mock.method(pack.mainModule, "deactivate");

      await lumine.packages.deactivatePackage("package-with-deactivate");
      assert.notEqual(pack.mainModule.deactivate.mock.callCount(), 0);
      assert.equal(lumine.packages.isPackageActive(pack.name), false);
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
        const resources = Promise.withResolvers();
        const resourceError = new Error("Resource discovery failed");
        t.mock.method(pack, "loadGrammars", () => resources.promise);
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
        if (resourcesFail) resources.reject(resourceError);
        else resources.resolve();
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

    it("invokes ::onDidDeactivatePackage listeners with the deactivated package", async (t) => {
      await lumine.packages.activatePackage("package-with-main");

      let deactivatedPackage;
      const listener = lumine.packages.onDidDeactivatePackage((pack) => {
        deactivatedPackage = pack;
      });
      t.after(() => listener.dispose());

      await lumine.packages.deactivatePackage("package-with-main");
      assert.equal(deactivatedPackage.name, "package-with-main");
    });
  });
});
