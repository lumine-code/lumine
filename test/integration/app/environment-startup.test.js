const { describe, it, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const Environment = require("../../../src/app/renderer/environment");
const { showWindowSplash } = require("../../../src/app/renderer/window-splash");
const { timeoutPromise: wait } = require("../../../spec/helpers/async-spec-helpers");
const { calledWith, returns } = require("../../helpers/environment");

describe("Environment startup", () => {
  const specRoot = path.resolve(__dirname, "../../../spec");

  describe("::startEditorWindow()", () => {
    let environment;

    const buildEnvironment = ({
      initialProjectRoots,
      hasOpenFiles = false,
      state = null,
      clearWindowState = false,
    }) => {
      const loadSettings = {
        ...lumine.applicationDelegate.getWindowLoadSettings(),
        initialProjectRoots,
        hasOpenFiles,
        safeMode: true,
        clearWindowState,
      };
      mock.method(lumine.applicationDelegate, "getWindowLoadSettings", returns(loadSettings));

      environment = new Environment({
        applicationDelegate: lumine.applicationDelegate,
        enablePersistence: false,
        updateProcessEnv: () => Promise.resolve(),
      });
      environment.initialize({
        window,
        document: document.implementation.createHTMLDocument(),
      });
      mock.method(environment, "loadState", returns(Promise.resolve(state)));
      mock.method(environment, "displayWindow", returns(Promise.resolve()));
      mock.method(environment.packages, "loadPackages", () => {});
      mock.method(environment.history, "loadState", returns(Promise.resolve()));
      mock.method(environment, "openInitialEmptyEditorIfNecessary", () => {});
      return environment;
    };

    afterEach(() => {
      environment?.destroy();
      environment = undefined;
    });

    it("announces restoration before idle and waits for both window and package readiness", async (t) => {
      const env = buildEnvironment({ initialProjectRoots: [] });
      assert.equal(env.window.getStartupPhase(), "bootstrap");
      const order = [];
      const activation = Promise.withResolvers();
      const record = () => order.push(env.window.getStartupPhase());
      env.hooks.on("core:window-restoring", record);
      env.hooks.on("core:window-restored", record);
      env.hooks.on("core:window-idle", record);
      t.mock.method(env.packages, "activate", () => activation.promise);
      t.mock.method(env.packages, "getInitialShellReadiness", () => Promise.resolve());
      await env.startEditorWindow();
      t.mock.method(env.packages, "getPendingInitialActivation", () => activation.promise);
      assert.deepEqual(order, ["restoring", "restored"]);
      let runIdle;
      t.mock.method(env.domWindow, "requestIdleCallback", (callback) => {
        runIdle = callback;
        return 12;
      });
      env.setWindowLoadTime(42);
      assert.equal(runIdle, undefined);
      activation.resolve();
      await activation.promise;
      assert.deepEqual(order, ["restoring", "restored"]);
      runIdle();
      assert.deepEqual(order, ["restoring", "restored", "idle"]);
      env.hooks.on("core:window-idle", record);
      await Promise.resolve();
      assert.deepEqual(order, ["restoring", "restored", "idle", "idle"]);
    });

    it("cancels the scheduled idle turn on destruction and ignores a retired callback", async (t) => {
      const env = buildEnvironment({ initialProjectRoots: [] });
      t.mock.method(env.packages, "activate", async () => {});
      await env.startEditorWindow();
      let runIdle;
      t.mock.method(env.domWindow, "requestIdleCallback", (callback) => {
        runIdle = callback;
        return 17;
      });
      const cancel = t.mock.method(env.domWindow, "cancelIdleCallback", () => {});
      env.setWindowLoadTime(12);
      env.destroy();
      assert.ok(cancel.mock.calls.some(({ arguments: args }) => args[0] === 17));
      runIdle();
      assert.equal(env.hooks.hasOccurred("core:window-idle"), false);
    });

    it("does not publish packages from discovery that outlived its environment", async (t) => {
      const env = buildEnvironment({ initialProjectRoots: [] });
      const discovery = Promise.withResolvers();
      t.mock.method(env.packages.inventory, "loadAvailablePackageIndex", () => discovery.promise);
      const pending = env.packages.loadInitialPackages();
      env.destroy();
      discovery.resolve({ winners: [] });
      await assert.rejects(pending, { name: "AbortError" });
      assert.equal(env.packages.loadPackages.mock.callCount(), 0);
    });

    it("does not restore a late session into a destroyed environment", async (t) => {
      const env = buildEnvironment({ initialProjectRoots: [] });
      t.mock.method(env, "updateProcessEnvAndTriggerHooks", async () => {});
      const loading = Promise.withResolvers();
      const reading = Promise.withResolvers();
      env.loadState.mock.mockImplementation(() => {
        reading.resolve();
        return loading.promise;
      });
      const bootstrap = t.mock.method(env.packages, "loadInitialPackages", async () => {});
      const open = env.startEditorWindow();
      await reading.promise;
      env.destroy();
      loading.resolve(null);
      await assert.rejects(open, { code: "ABORT_ERR" });
      assert.equal(bootstrap.mock.callCount(), 0);
      assert.equal(env.hooks.hasOccurred("core:window-restored"), false);
    });

    it("permits closing a failed startup without persisting an incomplete session", async (t) => {
      const env = buildEnvironment({ initialProjectRoots: [], clearWindowState: true });
      // Only the fixture document is closing. The shared test window must
      // keep accepting input after this environment commits to unloading.
      t.mock.method(env.workspace.getMainWindow(), "getDocument", () => env.document);
      const previousInert = document.body.inert;
      t.mock.method(env.stateStore, "clear", async () => {
        throw new Error("storage unavailable");
      });
      const save = t.mock.method(env, "saveState", async () => {});
      t.mock.method(env.workspace, "confirmClose", async () => true);
      const commit = t.mock.method(env.applicationDelegate, "commitWindowUnload", async () => {});
      await assert.rejects(env.startEditorWindow(), /storage unavailable/);
      assert.equal(await env.prepareToUnloadEditorWindow({ id: "failed" }), true);
      assert.equal(env.document.body.inert, true);
      assert.equal(document.body.inert, previousInert);
      assert.equal(save.mock.callCount(), 0);
      assert.equal(commit.mock.callCount(), 1);
    });

    it("resumes pending idle work after a rejected close without replaying the old turn", async (t) => {
      const env = buildEnvironment({ initialProjectRoots: [] });
      t.mock.method(env.packages, "activate", async () => {});
      await env.startEditorWindow();
      const turns = [];
      t.mock.method(env.domWindow, "requestIdleCallback", (callback) => turns.push(callback));
      t.mock.method(env.domWindow, "cancelIdleCallback", () => {});
      t.mock.method(env, "saveState", async () => {});
      t.mock.method(env.workspace, "confirmClose", async () => true);
      t.mock.method(env.applicationDelegate, "commitWindowUnload", async () => {
        throw new Error("refused");
      });
      env.setWindowLoadTime(12);
      await assert.rejects(env.prepareToUnloadEditorWindow({ id: "close" }), /refused/);
      turns[0]();
      assert.equal(env.window.getStartupPhase(), "restored");
      turns[1]();
      assert.equal(env.window.getStartupPhase(), "idle");
    });

    it("does not announce a failed restore", async (t) => {
      const env = buildEnvironment({ initialProjectRoots: [] });
      t.mock.method(env.packages, "activate", async () => {});
      t.mock.method(env, "deserialize", async () => {
        throw new Error("broken restore");
      });
      await assert.rejects(env.startEditorWindow(), /broken restore/);
      assert.equal(env.hooks.hasOccurred("core:window-restored"), false);
    });

    it("hands off the splash at the first shell layout while documents are still restoring", async (t) => {
      const env = buildEnvironment({ initialProjectRoots: [] });
      const doc = env.document;
      showWindowSplash(doc, {});
      const shell = Promise.withResolvers();
      const documents = Promise.withResolvers();
      const started = Promise.withResolvers();
      t.mock.method(env.packages, "activate", () => shell.promise);
      t.mock.method(env, "deserialize", () => {
        started.resolve();
        return documents.promise;
      });
      const opening = env.startEditorWindow();
      try {
        await started.promise;
        assert.ok(doc.getElementById("lumine-window-splash"));
        shell.resolve();
        await shell.promise;
        await new Promise((resolve) => env.views.readDocument(resolve));
        assert.equal(doc.getElementById("lumine-window-splash"), null);
        assert.ok(doc.body.classList.contains("is-restoring-workspace"));
      } finally {
        shell.resolve();
        documents.resolve();
        await opening;
      }
      assert.ok(!doc.body.classList.contains("is-restoring-workspace"));
    });

    it("keeps a partial restore out of automatic saves, project switches and native close", async (testContext) => {
      const env = buildEnvironment({ initialProjectRoots: [] });
      env.saveStateDebounceInterval = 5;
      const restoring = Promise.withResolvers();
      const release = Promise.withResolvers();
      testContext.mock.method(env.packages, "activate", async () => {});
      testContext.mock.method(env, "deserialize", () => {
        restoring.resolve();
        return release.promise;
      });
      const checkpoint = Promise.withResolvers();
      const write = testContext.mock.method(env, "persistState", async () => checkpoint.resolve());
      const opening = env.startEditorWindow();
      try {
        await restoring.promise;
        env.document.dispatchEvent(new KeyboardEvent("keydown"));
        await wait(25);
        assert.equal(await env.prepareToUnloadEditorWindow({ id: "partial" }), false);
        await assert.rejects(env.saveState(), { code: "ABORT_ERR" });
        await assert.rejects(env.project.setState([specRoot]), { code: "ABORT_ERR" });
        assert.equal(write.mock.callCount(), 0);
      } finally {
        release.resolve();
        await opening;
      }
      await checkpoint.promise;
      assert.equal(write.mock.callCount(), 1);
    });

    for (const alreadyInitialized of [false, true]) {
      const initialization = alreadyInitialized ? "already initialized" : "initialized at startup";
      it(`restores a package ${initialization} once before activation`, async (testContext) => {
        const name = "package-with-serialization";
        const recovered = { someNumber: 40 };
        const env = buildEnvironment({
          initialProjectRoots: [],
          state: { documentStates: { [name]: recovered } },
        });
        const pack = env.packages.loadPackage(path.join(specRoot, "fixtures", "packages", name));
        pack.requireMainModule();
        const main = (pack.mainModule = {
          ...pack.mainModule,
          activate() {
            assert.equal(this.someNumber, 40);
            this.someNumber += 2;
          },
        });
        if (alreadyInitialized) pack.initializeForExternalUse("preloaded package");
        const restore = testContext.mock.method(main, "restoreSessionState");
        env.packages.loadPackages.mock.mockImplementation(() =>
          pack.initializeForExternalUse("initial package bootstrap"),
        );

        await env.startEditorWindow();

        assert.deepEqual(globalThis.callArgs(restore), [[recovered]]);
        assert.notEqual(restore.mock.calls.at(0).arguments[0], recovered);
        assert.equal(main.someNumber, 42);

        restore.mock.resetCalls();
        await env.deserialize({ documentStates: { [name]: { someNumber: 17 } } });
        assert.deepEqual(globalThis.callArgs(restore), [[{ someNumber: 17 }]]);
        assert.equal(main.someNumber, 17);
      });
    }

    it("adds launch roots before packages activate and does not announce them twice", async (testContext) => {
      const projectRoot = globalThis.createTempDirectory("startup-project-");
      const env = buildEnvironment({ initialProjectRoots: [projectRoot] });
      testContext.mock.method(env.packages, "activate", async () => {
        assert.deepEqual(env.project.getPaths(), [projectRoot]);
        await Promise.resolve();
      });

      await env.startEditorWindow();

      const didChangePaths = testContext.mock.fn();
      const subscription = env.project.onDidChangePaths(didChangePaths);
      await env.openLocations([{ pathToOpen: projectRoot, isDirectory: true }]);
      subscription.dispose();

      assert.ok(env.packages.activate.mock.callCount() > 0);
      assert.equal(didChangePaths.mock.callCount(), 0);
    });

    it("keeps restored project order and appends launch roots before opening docks", async (testContext) => {
      const firstRestoredRoot = globalThis.createTempDirectory("startup-restored-first-");
      const secondRestoredRoot = globalThis.createTempDirectory("startup-restored-second-");
      const addedRoot = globalThis.createTempDirectory("startup-added-");
      const env = buildEnvironment({
        initialProjectRoots: [secondRestoredRoot, addedRoot, firstRestoredRoot],
        state: {
          project: {
            buffers: [],
            paths: [firstRestoredRoot, secondRestoredRoot],
          },
        },
      });
      testContext.mock.method(env.packages, "activate", async () => {
        assert.deepEqual(env.project.getPaths(), [
          secondRestoredRoot,
          addedRoot,
          firstRestoredRoot,
        ]);
        await Promise.resolve();
      });
      testContext.mock.method(env.workspace, "openDefaultDockItems", async () => {
        assert.deepEqual(env.project.getPaths(), [
          firstRestoredRoot,
          secondRestoredRoot,
          addedRoot,
        ]);
      });

      await env.startEditorWindow();

      assert.ok(env.packages.activate.mock.callCount() > 0);
      assert.ok(env.workspace.openDefaultDockItems.mock.callCount() > 0);
      assert.deepEqual(env.project.getPaths(), [firstRestoredRoot, secondRestoredRoot, addedRoot]);
    });

    it("restores launch roots before opening docks when saved project paths are empty", async (testContext) => {
      const projectRoot = globalThis.createTempDirectory("startup-empty-saved-project-");
      const env = buildEnvironment({
        initialProjectRoots: [projectRoot],
        state: { project: { buffers: [], paths: [] } },
      });
      testContext.mock.method(env.packages, "activate", async () => {});
      testContext.mock.method(env.workspace, "openDefaultDockItems", async () => {
        assert.deepEqual(env.project.getPaths(), [projectRoot]);
      });
      const endInitialDockRestore = env.workspace.endInitialDockRestore.bind(env.workspace);
      testContext.mock.method(env.workspace, "endInitialDockRestore", () => {
        assert.deepEqual(env.project.getPaths(), [projectRoot]);
        endInitialDockRestore();
      });

      await env.startEditorWindow();

      assert.ok(env.workspace.openDefaultDockItems.mock.callCount() > 0);
      assert.ok(env.workspace.endInitialDockRestore.mock.callCount() > 0);
      const didChangePaths = testContext.mock.fn();
      const subscription = env.project.onDidChangePaths(didChangePaths);
      try {
        await env.openLocations([{ pathToOpen: projectRoot, isDirectory: true }]);
      } finally {
        subscription.dispose();
      }
      assert.deepEqual(env.project.getPaths(), [projectRoot]);
      assert.equal(didChangePaths.mock.callCount(), 0);
    });

    it("ignores a missing launch root without opening its parent or aborting startup", async (testContext) => {
      const parent = globalThis.createTempDirectory("startup-missing-parent-");
      const missingRoot = path.join(parent, "missing");
      const env = buildEnvironment({ initialProjectRoots: [missingRoot] });
      testContext.mock.method(env.packages, "activate", async () => {
        assert.deepEqual(env.project.getPaths(), []);
        await Promise.resolve();
      });

      await env.startEditorWindow();

      assert.ok(env.packages.activate.mock.callCount() > 0);
      assert.deepEqual(env.project.getPaths(), []);
    });

    it("restores an empty saved window while grammar discovery is pending", async (testContext) => {
      const state = {
        workspace: {
          paneContainers: {
            center: { main: { root: { deserializer: "Pane", items: [] } }, windows: [] },
          },
        },
      };
      const env = buildEnvironment({ initialProjectRoots: [], state });
      testContext.mock.method(env.window, "isSafeMode", () => true);
      const restore = testContext.mock.method(env.workspace, "deserialize", () => {});
      const grammar = Promise.withResolvers();
      testContext.mock.method(env.packages, "activate", returns(grammar.promise));
      testContext.mock.method(
        env.packages,
        "getPendingInitialActivation",
        returns(grammar.promise),
      );
      const shell = Promise.withResolvers();
      testContext.mock.method(env.packages, "getInitialShellReadiness", returns(shell.promise));
      const opened = testContext.mock.method(env.workspace, "openDefaultDockItems", async () => {});
      const start = env.startEditorWindow();
      try {
        assert.equal(opened.mock.callCount(), 0);
        shell.resolve();
        await start;
        assert.equal(restore.mock.callCount(), 1);
        assert.equal(opened.mock.callCount(), 1);
      } finally {
        grammar.resolve();
      }
    });

    it("keeps pane item deserialization behind document readiness", async (testContext) => {
      const state = { workspace: null };
      const env = buildEnvironment({ initialProjectRoots: [], state });
      testContext.mock.method(env.window, "isSafeMode", () => true);
      state.workspace = env.workspace.serialize();
      state.workspace.paneContainers.center.main.root.items.push({ deserializer: "PackageView" });
      const grammar = Promise.withResolvers();
      testContext.mock.method(env.packages, "activate", returns(grammar.promise));
      testContext.mock.method(env.packages, "getInitialShellReadiness", async () => {});
      const requested = Promise.withResolvers();
      testContext.mock.method(env.packages, "getPendingInitialActivation", () => {
        requested.resolve();
        return grammar.promise;
      });
      const deserialize = testContext.mock.method(env.workspace, "deserialize", () => {});
      const start = env.startEditorWindow();
      try {
        await requested.promise;
        assert.equal(deserialize.mock.callCount(), 0);
      } finally {
        grammar.resolve();
        await start;
      }
      assert.equal(deserialize.mock.callCount(), 1);
    });

    it("holds the initial dock restore open through activation and deserialization", async (testContext) => {
      const workspaceState = { paneContainers: {} };
      const env = buildEnvironment({
        initialProjectRoots: [],
        state: { workspace: workspaceState },
      });
      testContext.mock.method(env.workspace, "beginInitialDockRestore");
      testContext.mock.method(env.workspace, "endInitialDockRestore");
      testContext.mock.method(env.packages, "activate", async () => {
        assert.ok(calledWith(env.workspace.beginInitialDockRestore, workspaceState));
        assert.equal(env.workspace.endInitialDockRestore.mock.callCount(), 0);
      });
      testContext.mock.method(env, "deserialize", async () => {
        assert.equal(env.workspace.endInitialDockRestore.mock.callCount(), 0);
      });
      testContext.mock.method(env.workspace, "openDefaultDockItems", async () => {
        assert.ok(env.deserialize.mock.callCount() > 0);
        assert.equal(env.workspace.endInitialDockRestore.mock.callCount(), 0);
      });

      await env.startEditorWindow();

      assert.ok(env.packages.activate.mock.callCount() > 0);
      assert.ok(env.deserialize.mock.callCount() > 0);
      assert.ok(env.workspace.openDefaultDockItems.mock.callCount() > 0);
      assert.ok(env.workspace.endInitialDockRestore.mock.callCount() > 0);
    });

    it("reserves default dock geometry before awaiting package resources or painting center", async (testContext) => {
      const env = buildEnvironment({
        initialProjectRoots: [globalThis.createTempDirectory("reserved-dock-project-")],
        hasOpenFiles: true,
      });
      env.document = document;
      const element = env.workspace.getElement();
      element.style.cssText = "position:fixed;inset:0;width:1000px;height:600px;";
      const item = {
        element: document.createElement("div"),
        getTitle: () => "Reserved default panel",
        getURI: () => "lumine://reserved-startup-panel",
        getDefaultLocation: () => "left",
        getDefaultVisibility: () => "project-or-empty",
        getPreferredWidth: () => 233,
      };
      let release, entered;
      const resources = new Promise((resolve) => (release = resolve));
      const bootstrapped = new Promise((resolve) => (entered = resolve));
      testContext.mock.method(env.packages, "activate", () => {
        env.workspace.addDefaultDockItem(() => item);
        entered();
        return resources;
      });

      const starting = env.startEditorWindow();
      let initialCenter;
      try {
        await bootstrapped;
        attachToDOM(element);
        await new Promise(requestAnimationFrame);
        const dock = env.workspace.getLeftDock();
        assert.equal(dock.isVisible(), true);
        assert.equal(dock.getElement().getBoundingClientRect().width, 233);
        assert.equal(env.workspace.paneForItem(item), undefined);
        initialCenter = env.workspace
          .getCenter()
          .paneContainer.getElement()
          .getBoundingClientRect();
        assert.ok(initialCenter.width > 0);
      } finally {
        release();
        await starting;
      }

      await new Promise(requestAnimationFrame);
      const finalCenter = env.workspace
        .getCenter()
        .paneContainer.getElement()
        .getBoundingClientRect();
      assert.equal(finalCenter.left, initialCenter.left);
      assert.equal(finalCenter.width, initialCenter.width);
      assert.equal(env.workspace.getLeftDock().getElement().getBoundingClientRect().width, 233);
      assert.equal(env.workspace.getLeftDock().getActivePaneItem(), item);
    });

    for (const [launch, hasProject, hasOpenFiles, visible] of [
      ["a project", true, false, true],
      ["a project with an initial file", true, true, true],
      ["only an initial file", false, true, false],
      ["an empty window", false, false, true],
    ]) {
      it(`resolves default dock visibility when starting ${launch}`, async (testContext) => {
        const env = buildEnvironment({
          initialProjectRoots: hasProject
            ? [globalThis.createTempDirectory("default-dock-project-")]
            : [],
          hasOpenFiles,
        });
        const item = {
          element: document.createElement("div"),
          getTitle: () => "Default panel",
          getURI: () => "lumine://default-startup-panel",
          getDefaultLocation: () => "left",
          getDefaultVisibility: () => "project-or-empty",
        };
        testContext.mock.method(env.packages, "activate", async () => {
          env.workspace.addDefaultDockItem(() => item);
        });

        await env.startEditorWindow();

        assert.equal(env.workspace.getLeftDock().isVisible(), visible);
        assert.equal(Boolean(env.workspace.paneForItem(item)), visible);
      });
    }

    it("clears private states and the project index together", async (testContext) => {
      const env = buildEnvironment({ initialProjectRoots: [], clearWindowState: true });
      testContext.mock.method(env.stateStore, "clear", returns(Promise.resolve()));
      testContext.mock.method(env.projectStateIndex, "clear", returns(Promise.resolve()));

      await env.startEditorWindow();

      assert.ok(env.stateStore.clear.mock.callCount() > 0);
      assert.ok(env.projectStateIndex.clear.mock.callCount() > 0);
    });
  });
});
