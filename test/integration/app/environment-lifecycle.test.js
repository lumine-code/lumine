const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { Disposable } = require("@lumine-code/event-kit");
const Environment = require("../../../src/app/renderer/environment");
const Clipboard = require("../../../src/platform/os/clipboard");
const { combineLifecycleErrors } = require("../../../src/base/lifecycle-errors");
const { calledWith, returns, rejectsWith, matchesError } = require("../../helpers/environment");

describe("Environment lifecycle", () => {
  describe("environment lifecycle cleanup", () => {
    let environment;

    beforeEach(() => {
      environment = new Environment({
        applicationDelegate: lumine.applicationDelegate,
        clipboard: new Clipboard(),
      });
      const { resourcePath, devMode } = environment.applicationDelegate.getWindowLoadSettings();
      environment.configDirPath = lumine.getConfigDirPath();
      environment.initialStyleElements = environment.styles.getSnapshot();
      environment.keymaps.resourcePath = resourcePath;
      environment.keymaps.devMode = devMode;
      environment.menu.resourcePath = resourcePath;
      environment.contextMenu.initialize({ resourcePath, devMode });
      environment.workspace.initialize({ configDirPath: environment.configDirPath });
    });

    afterEach(() => environment.destroy());

    it("waits for a surviving window operation before resetting packages or main panes", async (testContext) => {
      const workspace = environment.workspace;
      const main = workspace.getMainWindow();
      const pane = workspace.getActivePane();
      const editor = await workspace.open();
      const { promise: gate, resolve: release } = Promise.withResolvers();
      const { promise: started, resolve: entered } = Promise.withResolvers();
      const operation = workspace.runWindowOperation([main], async () => {
        entered();
        await gate;
        // The cleanup gate excludes new external operations, while the existing
        // owner is still allowed to finish its synchronous mutation phase.
        workspace.runWindowMutation(() => pane.moveItem(editor, 0));
      });
      await started;
      const packages = testContext.mock.method(environment.packages, "reset");
      const resetWorkspace = testContext.mock.method(workspace, "reset");
      const resetting = environment.reset();
      try {
        await flushMicrotasks();
        assert.equal(packages.mock.callCount(), 0);
        assert.equal(resetWorkspace.mock.callCount(), 0);
        assert.equal(pane.isDestroyed(), false);
        await assert.rejects(
          workspace.runWindowOperation([main], () => {}),
          (error) =>
            error instanceof Error &&
            error.message === "The workspace windows are preparing to unload.",
        );
      } finally {
        release();
        await operation;
        await resetting;
      }
      assert.ok(packages.mock.callCount() > 0);
      assert.ok(resetWorkspace.mock.callCount() > 0);
      assert.equal(pane.isDestroyed(), true);
      assert.equal(workspace.windowOperations.size, 0);
      assert.equal(workspace.windowLifecycleChanging, false);
    });

    it("releases the reset window barrier when package cleanup rejects and permits another operation", async (testContext) => {
      const workspace = environment.workspace;
      const failure = new Error("Held reset failure");
      testContext.mock.method(environment.packages, "reset", rejectsWith(failure));
      await assert.rejects(environment.reset(), matchesError(failure));
      assert.equal(workspace.windowLifecycleChanging, false);
      await assert.deepEqual(
        await workspace.runWindowOperation([workspace.getMainWindow()], () => "ready"),
        "ready",
      );
    });

    it("disconnects presentation observers and pending frames when the environment is destroyed", (testContext) => {
      const root = document.createElement("div");
      attachToDOM(root);
      environment.views.addWindowParticipant(root, {});
      const views = environment.views;
      const observer = views.participantObservers.get(document);
      const disconnect = testContext.mock.method(observer, "disconnect");
      const update = testContext.mock.fn();
      views.updateDocument(update);
      environment.destroy();
      assert.ok(disconnect.mock.callCount() > 0);
      assert.equal(views.participantObservers.size, 0);
      views.performDocumentUpdate();
      assert.equal(update.mock.callCount(), 0);
      root.remove();
    });

    it("resets the workspace, project, editor factory and registries after package reset rejects, then permits retry", async (testContext) => {
      const editor = await environment.workspace.open();
      const buffer = editor.getBuffer();
      const previousPane = environment.workspace.getCenter().getActivePane();
      environment.pathsWithWaitSessions.add("previous-session");
      const failure = Object.freeze(new Error("Package reset failed"));
      const packageReset = testContext.mock.method(
        environment.packages,
        "reset",
        rejectsWith(failure),
      );
      const factory = testContext.mock.method(environment.textEditorFactory, "clear");
      const editors = testContext.mock.method(environment.textEditors, "clear");
      const attach = testContext.mock.method(environment.repositories, "attachWorkspace");
      const providers = testContext.mock.method(environment.repositories, "consumeServices");
      const icons = testContext.mock.method(environment.icons, "clear");
      const views = testContext.mock.method(environment.views, "clear");

      await assert.rejects(environment.reset(), matchesError(failure));

      assert.equal(previousPane.isDestroyed(), true);
      assert.equal(editor.isDestroyed(), true);
      assert.equal(buffer.isDestroyed(), true);
      assert.deepEqual(environment.workspace.getPaneItems(), []);
      assert.deepEqual(environment.project.getBuffers(), []);
      assert.deepEqual(environment.project.getPaths(), []);
      assert.equal(environment.textEditorFactory.managedEditors.size, 0);
      assert.deepEqual(environment.textEditors.getEditors(), []);
      for (const stage of [factory, editors, attach, providers, icons, views]) {
        assert.ok(stage.mock.callCount() > 0);
      }
      assert.equal(environment.pathsWithWaitSessions.size, 0);
      assert.equal(await environment.project.setState([]), false);

      packageReset.mock.restore();
      const currentEditor = await environment.workspace.open();
      await environment.reset();
      assert.equal(currentEditor.isDestroyed(), true);
      assert.deepEqual(environment.workspace.getPaneItems(), []);
      assert.deepEqual(environment.project.getBuffers(), []);
    });

    it("retains errors from early and late reset stages while still running final cleanup", async (testContext) => {
      const first = Object.freeze(new Error("Theme cleanup failed"));
      const second = new Error("First package reset failure");
      const third = new Error("Second package reset failure");
      const last = new Error("Workspace reset callback failed");
      const stopObserving = environment.themes.stopObservingThemeChanges.bind(environment.themes);
      const themes = testContext.mock.method(
        environment.themes,
        "stopObservingThemeChanges",
        () => {
          stopObserving();
          throw first;
        },
      );
      testContext.mock.method(
        environment.packages,
        "reset",
        rejectsWith(combineLifecycleErrors([second, third], "Package reset failed")),
      );
      const resetWorkspace = environment.workspace.reset.bind(environment.workspace);
      testContext.mock.method(environment.workspace, "reset", (...args) => {
        resetWorkspace(...args);
        throw last;
      });
      const views = testContext.mock.method(environment.views, "clear");
      const paste = testContext.mock.method(environment.pasteProviders, "clear");
      environment.pathsWithWaitSessions.add("previous-session");
      const failure = await environment.reset().catch((error) => error);
      themes.mock.restore();

      assert.equal(failure instanceof AggregateError, true);
      assert.deepEqual(failure.errors, [first, second, third, last]);
      assert.equal(failure.cause, first);
      assert.ok(views.mock.callCount() > 0);
      assert.ok(paste.mock.callCount() > 0);
      assert.equal(environment.pathsWithWaitSessions.size, 0);
      assert.equal(await environment.project.setState([]), false);
    });

    it("does not resume reset stages or revive models after destruction during package reset", async (testContext) => {
      let started, finishReset;
      const entered = new Promise((resolve) => (started = resolve));
      const pending = new Promise((resolve) => (finishReset = resolve));
      testContext.mock.method(environment.packages, "reset", () => {
        started();
        return pending;
      });
      const workspace = environment.workspace;
      const project = environment.project;
      const factory = environment.textEditorFactory;
      const resetWorkspace = testContext.mock.method(workspace, "reset");
      const resetProject = testContext.mock.method(project, "reset");
      const clearFactory = testContext.mock.method(factory, "clear");
      const reset = environment.reset().catch((error) => error);
      await entered;
      environment.destroy();
      finishReset();

      assert.equal((await reset).code, "ABORT_ERR");
      assert.equal(resetWorkspace.mock.callCount(), 0);
      assert.equal(resetProject.mock.callCount(), 0);
      assert.equal(clearFactory.mock.callCount(), 0);
      assert.equal(workspace.isDestroyed(), true);
      assert.equal(project.isDestroyed(), true);
      assert.equal(factory.destroyed, true);
      assert.equal(environment.workspace, null);
      assert.equal(environment.project, null);
      await assert.rejects(
        environment.reset(),
        (error) => error instanceof Error && error.message === "Environment reset was cancelled",
      );
    });

    for (const failDisposables of [false, true]) {
      it(`destroys every owned surface after a reentrant will-destroy failure${failDisposables ? " and composite cleanup failure" : ""}`, async (testContext) => {
        const editor = await environment.workspace.open();
        const buffer = editor.getBuffer();
        const workspace = environment.workspace;
        const project = environment.project;
        const factory = environment.textEditorFactory;
        const registry = environment.repositories;
        const primary = Object.freeze(new Error("Will-destroy callback failed"));
        const cleanup = new Error("Subscription cleanup failed");
        const willDestroy = testContext.mock.fn(() => {
          assert.equal(environment.workspace, workspace);
          assert.equal(environment.project, project);
          environment.destroy();
          throw primary;
        });
        environment.emitter.on("will-destroy", willDestroy);
        if (failDisposables) {
          environment.disposables.add(
            new Disposable(() => {
              throw cleanup;
            }),
          );
        }
        const remaining = testContext.mock.fn();
        environment.disposables.add(new Disposable(remaining));
        const stages = [
          testContext.mock.method(workspace, "destroy"),
          testContext.mock.method(project, "destroy"),
          testContext.mock.method(factory, "destroy"),
          testContext.mock.method(registry, "destroy"),
          testContext.mock.method(environment.fileWatchClient, "close"),
          testContext.mock.method(environment.stateStore, "close"),
          testContext.mock.method(environment.projectStateIndex, "close"),
          testContext.mock.method(environment, "uninstallWindowEventHandler"),
        ];
        let failure;
        try {
          environment.destroy();
        } catch (error) {
          failure = error;
        }

        if (failDisposables) {
          assert.equal(failure instanceof AggregateError, true);
          assert.deepEqual(failure.errors, [primary, cleanup]);
          assert.equal(failure.cause, primary);
        } else {
          assert.equal(failure, primary);
        }
        assert.equal(willDestroy.mock.callCount(), 1);
        assert.equal(remaining.mock.callCount(), 1);
        assert.equal(editor.isDestroyed(), true);
        assert.equal(buffer.isDestroyed(), true);
        assert.equal(workspace.isDestroyed(), true);
        assert.equal(project.isDestroyed(), true);
        assert.equal(factory.destroyed, true);
        assert.equal(registry.destroyed, true);
        assert.equal(environment.workspace, null);
        assert.equal(environment.project, null);
        assert.equal(environment.isDestroying, true);
        assert.doesNotThrow(() => environment.destroy());
        for (const stage of stages) assert.equal(stage.mock.callCount(), 1);
      });
    }
  });

  describe("::destroy()", () => {
    it("does not throw exceptions when unsubscribing from ipc events (regression)", async (testContext) => {
      const fakeDocument = {
        addEventListener() {},
        removeEventListener() {},
        head: document.createElement("head"),
        body: document.createElement("body"),
      };
      const lumineEnvironment = new Environment({
        applicationDelegate: lumine.applicationDelegate,
      });
      lumineEnvironment.initialize({ window, document: fakeDocument });
      testContext.mock.method(
        lumineEnvironment.packages,
        "loadPackages",
        returns(Promise.resolve()),
      );
      testContext.mock.method(lumineEnvironment.packages, "activate", () => Promise.resolve());
      testContext.mock.method(lumineEnvironment, "displayWindow", returns(Promise.resolve()));
      await lumineEnvironment.startEditorWindow();
      const themeManager = lumineEnvironment.themes;
      testContext.mock.method(themeManager, "destroy");
      lumineEnvironment.unloadEditorWindow();
      lumineEnvironment.destroy();
      assert.ok(themeManager.destroy.mock.callCount() > 0);
      assert.equal(lumineEnvironment.themes, null);
    });
  });

  describe("RuntimeService::whenShellEnvironmentLoaded()", () => {
    let lumineEnvironment, envLoaded;

    beforeEach(() => {
      const { promise, resolve: resolvePromise } = Promise.withResolvers();
      envLoaded = () => {
        resolvePromise();
        return promise;
      };
      lumineEnvironment = new Environment({
        applicationDelegate: lumine.applicationDelegate,
        updateProcessEnv() {
          return promise;
        },
      });
      lumineEnvironment.initialize({ window, document });
    });

    afterEach(() => lumineEnvironment.destroy());

    it("is triggered once the shell environment is loaded", async () => {
      const loaded = lumineEnvironment.runtime.whenShellEnvironmentLoaded();
      lumineEnvironment.updateProcessEnvAndTriggerHooks();
      await envLoaded();
      await loaded;
    });

    it("resolves immediately if the shell environment is already loaded", async () => {
      lumineEnvironment.updateProcessEnvAndTriggerHooks();
      await envLoaded();
      await lumineEnvironment.runtime.whenShellEnvironmentLoaded();
    });

    it("does not report shell-hook readiness before activated packages are ready", async (testContext) => {
      const { promise: activation, resolve: resolveActivation } = Promise.withResolvers();
      testContext.mock.method(lumineEnvironment.hooks, "trigger", returns(activation));
      let ready = false;

      const update = lumineEnvironment.updateProcessEnvAndTriggerHooks().then(() => (ready = true));
      await envLoaded();
      await Promise.resolve();

      assert.ok(calledWith(lumineEnvironment.hooks.trigger, "core:loaded-shell-environment"));
      assert.equal(ready, false);

      resolveActivation();
      await update;
      assert.equal(ready, true);
    });
  });

  describe("WindowService::whenLoaded()", () => {
    let lumineEnvironment;

    beforeEach(() => {
      lumineEnvironment = new Environment({
        applicationDelegate: lumine.applicationDelegate,
      });
      lumineEnvironment.initialize({ window, document });
    });

    afterEach(() => lumineEnvironment.destroy());

    it("resolves once the window load time is recorded", async () => {
      const loaded = lumineEnvironment.window.whenLoaded();
      lumineEnvironment.setWindowLoadTime(42);
      assert.equal(await loaded, 42);
      assert.equal(lumineEnvironment.window.getLoadTime(), 42);
    });

    it("resolves immediately if the window has already loaded", async () => {
      lumineEnvironment.setWindowLoadTime(42);
      assert.equal(await lumineEnvironment.window.whenLoaded(), 42);
    });
  });
});
