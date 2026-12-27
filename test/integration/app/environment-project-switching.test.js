const { describe, it, beforeEach, afterEach, mock } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const Environment = require("../../../src/app/renderer/environment");
const Clipboard = require("../../../src/platform/os/clipboard");
const {
  getProjectStateKey,
  getWindowProjectStateKey,
} = require("../../../src/session/project/project-state-keys");
const { calledWith, returns, resolvesWith } = require("../../helpers/environment");

describe("Environment project switching", () => {
  describe("project.setState(projectPaths)", () => {
    let env, dirA, dirB, fileA, fileB;

    // A window of its own, so setting project state can tear down a whole
    // workspace without taking the spec runner's `lumine` with it. Persistence is
    // on and the state store points at the spec home, because this is nothing
    // but a state store round trip.
    const buildEnvironment = () => {
      const built = new Environment({
        applicationDelegate: lumine.applicationDelegate,
        enablePersistence: true,
      });
      // This synthetic window has no user config file; keep its settings local
      // rather than sending an undefined config path to the real main process.
      built.config.saveCallback = () => {};
      const configDirPath = lumine.getConfigDirPath();
      built.stateStore.initialize({ configDirPath });
      built.projectStateIndex.initialize({ configDirPath });
      // The workspace keeps a store of its own for remembered item locations,
      // which ::open consults whenever persistence is on.
      built.workspace.initialize({ configDirPath });
      return built;
    };

    const openPaths = (environment) =>
      environment.workspace.getTextEditors().map((editor) => editor.getPath());

    const prepareForReset = () => {
      const { resourcePath, devMode } = env.applicationDelegate.getWindowLoadSettings();
      env.clipboard = new Clipboard();
      env.initialStyleElements = env.styles.getSnapshot();
      env.keymaps.resourcePath = resourcePath;
      env.keymaps.devMode = devMode;
      env.menu.resourcePath = resourcePath;
      env.contextMenu.initialize({ resourcePath, devMode });
    };

    const savedIncomingState = async () => {
      await env.workspace.open(fileA);
      assert.equal(await env.project.setState([dirB]), true);
      await env.workspace.open(fileB);
      const state = env.serialize({ isUnloading: true });
      state.uriHistory = {
        version: 1,
        history: [{ id: 91, uri: "lumine://core/obsolete-project", handled: true, host: "core" }],
        nextId: 91,
      };
      assert.equal(await env.project.setState([dirA]), true);
      return state;
    };

    const addDockEditor = async (filePath) => {
      const buffer = await env.project.bufferForPath(filePath);
      const dockEditor = env.workspace.buildTextEditor({ buffer });
      const dockItem = {
        element: dockEditor.getElement(),
        getTitle: () => "Dock Editor",
        getURI: () => "lumine://dock-editor",
        getDefaultLocation: () => "bottom",
        destroy: () => dockEditor.destroy(),
      };
      await env.workspace.open(dockItem, { activatePane: false });
      return { buffer, dockEditor, dockItem };
    };

    const addDocumentStatePackage = (state) => {
      const mainModule = {
        state,
        restoreSessionState: mock.fn(function (incoming) {
          this.state = structuredClone(incoming);
        }),
      };
      const pack = {
        name: "project-state-package",
        mainModule,
        serializeSessionState: () => structuredClone(mainModule.state),
        restoreSessionState: (incoming) => mainModule.restoreSessionState(incoming),
        mainInitialized: true,
      };
      env.packages.activePackages[pack.name] = pack;
      env.packages.loadedPackages[pack.name] = pack;
      env.packages.packageLifecycles.set(pack.name, { pack, state: "active" });
      return pack;
    };

    beforeEach(async () => {
      // `temp` hands back a path that may be shortened or symlinked; the
      // project resolves what it is given, so settle both sides on the real one
      // up front.
      dirA = fs.realpathSync.native(globalThis.createTempDirectory("state-a-"));
      dirB = fs.realpathSync.native(globalThis.createTempDirectory("state-b-"));
      fileA = path.join(dirA, "a.txt");
      fileB = path.join(dirB, "b.txt");
      fs.writeFileSync(fileA, "aaa");
      fs.writeFileSync(fileB, "bbb");

      env = buildEnvironment();
      // State persistence will fail if other Lumine instances are running
      assert.equal(await env.stateStore.connect(), true);
      // Off by default here so an untitled editor does not stand in the way of
      // asserting what was restored; the spec below turns it back on.
      env.config.set("core.openEmptyEditorOnStart", false);
      env.project.setPaths([dirA]);
    });

    afterEach(() => {
      try {
        env?.stateStore.close();
      } finally {
        env?.destroy();
        env = undefined;
      }
    });

    it("saves the state of the outgoing project and restores the incoming one's", async () => {
      await env.workspace.open(fileA);

      assert.equal(await env.project.setState([dirB]), true);
      assert.deepEqual(env.project.getPaths(), [dirB]);
      assert.deepEqual(openPaths(env), []);

      await env.workspace.open(fileB);

      assert.equal(await env.project.setState([dirA]), true);
      assert.deepEqual(env.project.getPaths(), [dirA]);
      assert.deepEqual(openPaths(env), [fileA]);

      assert.equal(await env.project.setState([dirB]), true);
      assert.deepEqual(openPaths(env), [fileB]);
    });

    it("carries unsaved changes across and back", async () => {
      const editor = await env.workspace.open(fileA);
      editor.setText("edited but never saved");

      assert.equal(await env.project.setState([dirB]), true);
      assert.equal(await env.project.setState([dirA]), true);

      assert.deepEqual(openPaths(env), [fileA]);
      assert.equal(env.workspace.getActiveTextEditor().getText(), "edited but never saved");
      assert.equal(env.workspace.getActiveTextEditor().getFileState(), "modified");
    });

    it("starts clean when the incoming project has no saved state", async () => {
      await env.workspace.open(fileA);

      assert.equal(await env.project.setState([dirB]), true);
      assert.deepEqual(env.project.getPaths(), [dirB]);
      assert.deepEqual(env.workspace.getCenter().getPaneItems(), []);
    });

    it("opens an empty editor for a project with no saved state when configured to", async () => {
      env.config.set("core.openEmptyEditorOnStart", true);
      await env.workspace.open(fileA);

      assert.equal(await env.project.setState([dirB]), true);
      assert.deepEqual(openPaths(env), [undefined]);
    });

    it("destroys the outgoing project's buffers", async () => {
      await env.workspace.open(fileA);
      const buffer = env.project.getBuffers()[0];

      assert.equal(await env.project.setState([dirB]), true);

      assert.equal(buffer.isDestroyed(), true);
      assert.deepEqual(env.project.getBuffers(), []);
    });

    // The docks belong to the window, not to the project: a tree view, a
    // terminal or a panel must keep running across a project change.
    it("leaves the docks alone", async (testContext) => {
      const dockItem = {
        element: document.createElement("div"),
        getTitle: () => "Dock Item",
        getURI: () => "lumine://dock-item",
        getDefaultLocation: () => "bottom",
        shouldPromptToSave: testContext.mock.fn(() => true),
        save: testContext.mock.fn(),
      };
      testContext.mock.method(env.applicationDelegate, "confirm", returns(Promise.resolve(1)));
      await env.workspace.open(dockItem, { activatePane: false });
      env.workspace.getBottomDock().show();
      await env.workspace.open(fileA);

      assert.equal(await env.project.setState([dirB]), true);

      assert.equal(
        env.workspace.paneForURI("lumine://dock-item"),
        env.workspace.getBottomDock().getActivePane(),
      );
      assert.equal(env.workspace.getBottomDock().isVisible(), true);
      assert.deepEqual(env.workspace.getCenter().getPaneItems(), []);
      assert.equal(dockItem.shouldPromptToSave.mock.callCount(), 0);
      assert.equal(dockItem.save.mock.callCount(), 0);
    });

    it("does nothing when the paths are already open", async () => {
      await env.workspace.open(fileA);

      assert.equal(await env.project.setState([dirA]), false);
      assert.deepEqual(env.project.getPaths(), [dirA]);
      assert.deepEqual(openPaths(env), [fileA]);
    });

    it("does nothing when given no paths", async () => {
      await env.workspace.open(fileA);

      assert.equal(await env.project.setState([]), false);
      assert.deepEqual(env.project.getPaths(), [dirA]);
      assert.deepEqual(openPaths(env), [fileA]);
    });

    it("leaves the window alone when the user cancels at the save prompt", async (testContext) => {
      await env.workspace.open(fileA);
      testContext.mock.method(env.workspace, "confirmClose", returns(Promise.resolve(false)));

      assert.equal(await env.project.setState([dirB]), false);
      assert.deepEqual(env.project.getPaths(), [dirA]);
      assert.deepEqual(openPaths(env), [fileA]);
    });

    it("runs overlapping switches in order against the project each one leaves open", async (testContext) => {
      const editor = await env.workspace.open(fileA);
      editor.setText("unsaved outgoing text");
      const confirmation = Promise.withResolvers();
      const prompted = Promise.withResolvers();
      testContext.mock.method(env.workspace, "confirmClose", () => {
        prompted.resolve();
        return confirmation.promise;
      });

      const toB = env.project.setState([dirB]);
      await prompted.promise;
      const backToA = env.project.setState([dirA]);
      await Promise.resolve();
      assert.equal(env.workspace.confirmClose.mock.callCount(), 1);
      confirmation.resolve(true);

      assert.equal(await toB, true);
      assert.equal(await backToA, true);
      assert.deepEqual(env.project.getPaths(), [dirA]);
      assert.equal(env.workspace.getActiveTextEditor().getText(), "unsaved outgoing text");
    });

    it("invalidates pending and queued switches on destruction and releases a late reservation", async (testContext) => {
      await env.workspace.open(fileA);
      const project = env.project;
      let startLoad, finishLoad;
      const loadStarted = new Promise((resolve) => (startLoad = resolve));
      testContext.mock.method(env, "loadProjectState", () => {
        startLoad();
        return new Promise((resolve) => (finishLoad = resolve));
      });
      testContext.mock.method(env, "restoreStateIntoThisEnvironment");
      testContext.mock.method(
        env,
        "releaseUnusedProjectStateReservation",
        returns(Promise.resolve()),
      );
      const pending = project.setState([dirB]).catch((error) => error);
      await loadStarted;
      const queued = project.setState([dirA]).catch((error) => error);
      env.destroy();
      const future = project.setState([dirB]).catch((error) => error);
      finishLoad({ state: { project: { paths: [dirB] } }, reservationId: "late-adoption" });

      for (const result of [pending, queued, future])
        assert.equal((await result).code, "ABORT_ERR");
      assert.equal(env.loadProjectState.mock.callCount(), 1);
      assert.equal(env.restoreStateIntoThisEnvironment.mock.callCount(), 0);
      assert.deepEqual(globalThis.callArgs(env.releaseUnusedProjectStateReservation), [
        ["late-adoption", [dirB]],
      ]);
    });

    it("restores documents without reading or overriding the native display mode", async (testContext) => {
      const incoming = await savedIncomingState();
      testContext.mock.method(env.window, "isFullScreen");
      testContext.mock.method(env.window, "setFullScreen");
      testContext.mock.method(env, "deserialize");
      await env.restoreStateIntoThisEnvironment(incoming);
      assert.ok(env.deserialize.mock.callCount() > 0);
      assert.equal(env.window.isFullScreen.mock.callCount(), 0);
      assert.equal(env.window.setFullScreen.mock.callCount(), 0);
      assert.equal(incoming.fullScreen, undefined);
    });

    for (const invalidation of ["reset", "destroy"]) {
      it(`does not deserialize URI, project, or workspace state after ${invalidation} during project storage restoration`, async (testContext) => {
        const incoming = await savedIncomingState();
        if (invalidation === "reset") prepareForReset();
        testContext.mock.method(
          env,
          "loadProjectState",
          returns(Promise.resolve({ state: incoming, reservationId: null })),
        );
        testContext.mock.method(env.window, "isFullScreen", resolvesWith(false));
        testContext.mock.method(env.window, "setFullScreen", async () => {});
        let startPackages, finishPackages;
        let firstStorageSwitch = true;
        const packagesStarted = new Promise((resolve) => (startPackages = resolve));
        testContext.mock.method(env.packages.storage, "switchProject", () => {
          if (!firstStorageSwitch) return Promise.resolve();
          firstStorageSwitch = false;
          startPackages();
          return new Promise((resolve) => (finishPackages = resolve));
        });
        const project = env.project;
        const workspace = env.workspace;
        const uriHandlers = env.uriHandlers;
        testContext.mock.method(uriHandlers, "deserialize");
        testContext.mock.method(project, "deserialize");
        testContext.mock.method(workspace, "deserialize");
        const transition = project.setState([dirB]).catch((error) => error);
        await packagesStarted;
        let editor;
        if (invalidation === "reset") {
          await env.reset();
          env.config.set("core.openEmptyEditorOnStart", false);
          project.setPaths([dirA]);
          editor = await workspace.open(fileA);
          editor.setText("Current generation after package reset");
        } else {
          env.destroy();
        }
        const currentHistory = uriHandlers.serialize();
        const currentPaths = project.getPaths();
        finishPackages();

        assert.equal((await transition).code, "ABORT_ERR");
        assert.equal(uriHandlers.deserialize.mock.callCount(), 0);
        assert.equal(project.deserialize.mock.callCount(), 0);
        assert.equal(workspace.deserialize.mock.callCount(), 0);
        assert.deepEqual(uriHandlers.serialize(), currentHistory);
        assert.deepEqual(project.getPaths(), currentPaths);
        if (invalidation === "reset") {
          assert.deepEqual(openPaths(env), [fileA]);
          assert.equal(workspace.getActiveTextEditor(), editor);
          assert.equal(editor.getText(), "Current generation after package reset");
          assert.equal(editor.isDestroyed(), false);
        }
      });
    }

    it("refuses a new project switch while an environment reset is still pending", async (testContext) => {
      await env.workspace.open(fileA);
      prepareForReset();
      let startReset, finishReset;
      const resetStarted = new Promise((resolve) => (startReset = resolve));
      const unwatch = env.themes.unwatchUserStylesheet.bind(env.themes);
      const unwatchSpy = testContext.mock.method(env.themes, "unwatchUserStylesheet", async () => {
        startReset();
        await new Promise((resolve) => (finishReset = resolve));
        await unwatch();
      });
      testContext.mock.method(env, "saveState");
      testContext.mock.method(env, "loadProjectState");
      const resetting = env.reset();
      await resetStarted;
      const transition = await env.project.setState([dirB]).catch((error) => error);

      assert.equal(transition.code, "ABORT_ERR");
      assert.equal(env.saveState.mock.callCount(), 0);
      assert.equal(env.loadProjectState.mock.callCount(), 0);
      finishReset();
      await resetting;
      unwatchSpy.mock.restore();
    });

    it("rejects files and missing folders before changing the outgoing session", async (testContext) => {
      const editor = await env.workspace.open(fileA);
      testContext.mock.method(env, "saveState");
      for (const requested of [fileB, path.join(dirB, "missing"), null]) {
        await assert.rejects(env.project.setState([requested]));
        assert.deepEqual(env.project.getPaths(), [dirA]);
        assert.equal(env.workspace.getActiveTextEditor(), editor);
      }
      assert.equal(env.saveState.mock.callCount(), 0);
    });

    it("allows a later switch after an earlier one rejects", async () => {
      await env.workspace.open(fileA);
      const rejected = env.project.setState([fileB]);
      const valid = env.project.setState([dirB]);
      await assert.rejects(rejected);
      assert.equal(await valid, true);
      assert.deepEqual(env.project.getPaths(), [dirB]);
    });

    it("leaves editors open when the target disappears during the save prompt", async (testContext) => {
      const editor = await env.workspace.open(fileA);
      testContext.mock.method(env.workspace, "confirmClose", async () => {
        fs.unlinkSync(fileB);
        fs.rmdirSync(dirB);
        return true;
      });

      await assert.rejects(env.project.setState([dirB]));
      assert.deepEqual(env.project.getPaths(), [dirA]);
      assert.equal(env.workspace.getActiveTextEditor(), editor);
      assert.equal(editor.isDestroyed(), false);
    });

    it("leaves editors open when the target disappears during its state read", async (testContext) => {
      const editor = await env.workspace.open(fileA);
      testContext.mock.method(env, "loadProjectState", async () => {
        fs.unlinkSync(fileB);
        fs.rmdirSync(dirB);
        return { state: null, reservationId: null };
      });

      await assert.rejects(env.project.setState([dirB]));
      assert.deepEqual(env.project.getPaths(), [dirA]);
      assert.equal(env.workspace.getActiveTextEditor(), editor);
    });

    it("persists the result of saving during confirmation", async (testContext) => {
      const editor = await env.workspace.open(fileA);
      editor.setText("saved during confirmation");
      testContext.mock.method(env.workspace, "confirmClose", async () => {
        await editor.save();
        return true;
      });

      assert.equal(await env.project.setState([dirB]), true);
      env.workspace.confirmClose.mock.mockImplementation(returns(Promise.resolve(true)));
      assert.equal(await env.project.setState([dirA]), true);
      assert.equal(env.workspace.getActiveTextEditor().getText(), "saved during confirmation");
      assert.equal(env.workspace.getActiveTextEditor().getFileState(), "unmodified");
    });

    it("persists a new path chosen by Save As during confirmation", async (testContext) => {
      const editor = await env.workspace.open(fileA);
      const renamed = path.join(dirA, "renamed.txt");
      testContext.mock.method(env.workspace, "confirmClose", async () => {
        await editor.saveAs(renamed);
        return true;
      });

      assert.equal(await env.project.setState([dirB]), true);
      env.workspace.confirmClose.mock.mockImplementation(returns(Promise.resolve(true)));
      assert.equal(await env.project.setState([dirA]), true);
      assert.deepEqual(openPaths(env), [renamed]);
    });

    it("keeps retained dock editor buffers registered and shares them with restored editors", async () => {
      const { buffer, dockEditor, dockItem } = await addDockEditor(fileA);
      await env.workspace.open(fileA);
      assert.equal(await env.project.setState([dirB]), true);
      dockEditor.setText("edited from the retained dock");
      assert.equal(await env.project.setState([dirA]), true);

      assert.deepEqual(env.project.getBuffers(), [buffer]);
      assert.equal(buffer.isDestroyed(), false);
      assert.equal(env.workspace.getActiveTextEditor().getBuffer(), buffer);
      assert.equal(env.workspace.getActiveTextEditor().getText(), "edited from the retained dock");
      assert.equal(
        env.workspace.paneForItem(dockItem),
        env.workspace.getBottomDock().getActivePane(),
      );
      env.workspace.getActiveTextEditor().undo();
      assert.equal(dockEditor.getText(), "aaa");
    });

    it("restores retained-buffer center selections and folds with independent layers", async () => {
      fs.writeFileSync(fileA, "one\ntwo\nthree\nfour\nfive\n");
      const { dockEditor } = await addDockEditor(fileA);
      const editor = await env.workspace.open(fileA);
      editor.setSelectedBufferRange(
        [
          [1, 1],
          [1, 3],
        ],
        { reversed: true },
      );
      editor.foldBufferRange([
        [2, 0],
        [4, 0],
      ]);
      const folds = editor.displayLayer.foldRangesSnapshot().map((range) => range.serialize());

      assert.equal(await env.project.setState([dirB]), true);
      assert.equal(await env.project.setState([dirA]), true);
      const restored = env.workspace.getActiveTextEditor();
      assert.deepEqual(restored.getSelectedBufferRange().serialize(), [
        [1, 1],
        [1, 3],
      ]);
      assert.equal(restored.getLastSelection().isReversed(), true);
      assert.deepEqual(
        restored.displayLayer.foldRangesSnapshot().map((range) => range.serialize()),
        folds,
      );
      assert.notEqual(restored.displayLayer, dockEditor.displayLayer);
      assert.notEqual(restored.selectionsMarkerLayer, dockEditor.selectionsMarkerLayer);
      await env.workspace.paneForItem(restored).destroyItem(restored, true);
      assert.equal(dockEditor.displayLayer.isDestroyed(), false);
      dockEditor.insertText("still editable");
      assert.ok(dockEditor.getText().includes("still editable"));
    });

    it("adopts another window's saved center without reusing a live dock's layer identities", async (testContext) => {
      fs.writeFileSync(fileB, "one\ntwo\nthree\nfour\nfive\n");
      const { buffer, dockEditor } = await addDockEditor(fileB);
      dockEditor.setCursorBufferPosition([0, 1]);
      const source = buildEnvironment();
      try {
        source.project.setPaths([dirB]);
        const editor = await source.workspace.open(fileB);
        assert.equal(editor.displayLayer.id, dockEditor.displayLayer.id);
        editor.setSelectedBufferRange([
          [1, 1],
          [1, 3],
        ]);
        editor.foldBufferRange([
          [2, 0],
          [4, 0],
        ]);
        const state = source.serialize({ isUnloading: true });
        const removePortableViews = (node) => {
          if (!node || typeof node !== "object") return;
          if (node.deserializer === "TextEditor") {
            delete node.viewState;
            delete node.foldedBufferRanges;
          }
          for (const child of Object.values(node)) removePortableViews(child);
        };
        removePortableViews(state.workspace);
        const stateKey = getWindowProjectStateKey(source.windowStateId, [dirB]);
        await source.stateStore.save(stateKey, state);
        await source.projectStateIndex.save(getProjectStateKey([dirB]), stateKey);
      } finally {
        source.stateStore.close();
        source.destroy();
      }
      testContext.mock.method(
        env.applicationDelegate,
        "reserveProjectStateAdoption",
        returns(Promise.resolve({ allowed: true, reservationId: null })),
      );

      assert.equal(await env.project.setState([dirB]), true);
      const restored = env.workspace.getActiveTextEditor();
      assert.equal(restored.getBuffer(), buffer);
      assert.deepEqual(restored.getSelectedBufferRange().serialize(), [
        [1, 1],
        [1, 3],
      ]);
      assert.equal(restored.isFoldedAtBufferRow(2), true);
      assert.notEqual(restored.displayLayer, dockEditor.displayLayer);
      assert.notEqual(restored.selectionsMarkerLayer, dockEditor.selectionsMarkerLayer);
      assert.deepEqual(dockEditor.getCursorBufferPosition().serialize(), [0, 1]);
      await env.workspace.paneForItem(restored).destroyItem(restored, true);
      assert.equal(dockEditor.displayLayer.isDestroyed(), false);
      assert.equal(dockEditor.selectionsMarkerLayer.isDestroyed(), false);
    });

    it("recovers the outgoing session if incoming project deserialization fails", async (testContext) => {
      await env.workspace.open(fileA);
      assert.equal(await env.project.setState([dirB]), true);
      const editor = await env.workspace.open(fileB);
      editor.setText("unsaved B");
      const projectFile = path.join(dirB, "project.json");
      env.config.resetProjectSettings(
        {
          "*": { editor: { tabLength: 7 } },
          ".source.js": { editor: { tabLength: 5 } },
        },
        projectFile,
      );
      const deserialize = env.project.deserialize.bind(env.project);
      let failed = false;
      testContext.mock.method(env.project, "deserialize", async (...args) => {
        await deserialize(...args);
        if (!failed) {
          failed = true;
          throw new Error("Incoming project failed");
        }
      });

      await assert.rejects(
        env.project.setState([dirA]),
        (error) => error instanceof Error && error.message === "Incoming project failed",
      );
      assert.deepEqual(env.project.getPaths(), [dirB]);
      assert.deepEqual(openPaths(env), [fileB]);
      assert.equal(env.workspace.getActiveTextEditor().getText(), "unsaved B");
      assert.equal(env.config.get("editor.tabLength"), 7);
      assert.equal(env.config.get("editor.tabLength", { scope: ["source.js"] }), 5);
      assert.equal(env.config.projectFile, projectFile);
    });

    it("preserves project configuration and both errors when incoming and outgoing restoration fail", async (testContext) => {
      await env.workspace.open(fileA);
      const projectFile = path.join(dirA, "project.json");
      env.config.resetProjectSettings(
        {
          "*": { editor: { tabLength: 7 } },
          ".source.js": { editor: { tabLength: 5 } },
        },
        projectFile,
      );
      testContext.mock.method(
        env,
        "loadProjectState",
        returns(Promise.resolve({ state: { project: { paths: [dirB] } }, reservationId: null })),
      );
      const incomingError = new Error("Incoming project restoration failed");
      const outgoingError = new Error("Outgoing project rollback failed");
      let restoration = 0;
      testContext.mock.method(env, "restoreStateIntoThisEnvironment", async () => {
        throw ++restoration === 1 ? incomingError : outgoingError;
      });
      let failure;

      await env.project.setState([dirB]).catch((error) => (failure = error));

      assert.equal(failure instanceof AggregateError, true);
      assert.deepEqual(failure.errors, [incomingError, outgoingError]);
      assert.equal(failure.errors[0], incomingError);
      assert.equal(failure.cause, incomingError);
      assert.equal(env.restoreStateIntoThisEnvironment.mock.callCount(), 2);
      assert.equal(env.config.get("editor.tabLength"), 7);
      assert.equal(env.config.get("editor.tabLength", { scope: ["source.js"] }), 5);
      assert.equal(env.config.projectFile, projectFile);
    });

    it("replaces inactive document recovery data when changing sessions", async () => {
      await env.workspace.open(fileA);
      env.packages.documentStates = { "inactive-package": { value: "saved A" } };
      assert.equal(await env.project.setState([dirB]), true);
      const windowPackageStates = { "inactive-package": { value: "current window" } };
      env.packages.documentStates = windowPackageStates;
      assert.equal(await env.project.setState([dirA]), true);
      assert.notEqual(env.packages.documentStates, windowPackageStates);
      assert.deepEqual(env.packages.getDocumentState("inactive-package"), { value: "saved A" });
    });

    it("restores package-owned documents across projects while preserving its live dock", async (testContext) => {
      const stateA = { documents: [{ filePath: fileA, text: "unsaved A" }] };
      const stateB = { documents: [{ filePath: fileB, text: "unsaved B" }] };
      const pack = addDocumentStatePackage(stateA);
      const dockItem = {
        element: document.createElement("div"),
        getTitle: () => "Live Package Panel",
        getURI: () => "lumine://project-state-package-panel",
        getDefaultLocation: () => "bottom",
      };
      await env.workspace.open(dockItem, { activatePane: false });
      env.workspace.getBottomDock().show();
      await env.workspace.open(fileA);
      const dockPane = env.workspace.paneForItem(dockItem);
      const activate = testContext.mock.method(env.packages, "activatePackage");

      assert.equal(await env.project.setState([dirB]), true);
      assert.ok(calledWith(pack.mainModule.restoreSessionState, {}));
      assert.deepEqual(pack.mainModule.state, {});
      pack.mainModule.state = stateB;
      await env.workspace.open(fileB);
      const windowStates = { "inactive-package": { value: "window" } };
      env.packages.documentStates = windowStates;
      const deserializeWorkspace = env.workspace.deserialize.bind(env.workspace);
      testContext.mock.method(env.workspace, "deserialize", (...args) => {
        assert.deepEqual(pack.mainModule.state, stateA);
        return deserializeWorkspace(...args);
      });

      assert.equal(await env.project.setState([dirA]), true);
      assert.ok(calledWith(pack.mainModule.restoreSessionState, stateA));
      assert.deepEqual(pack.mainModule.state, stateA);
      assert.equal(env.packages.getActivePackage(pack.name), pack);
      assert.equal(activate.mock.callCount(), 0);
      assert.notEqual(env.packages.documentStates, windowStates);
      assert.equal(env.packages.getDocumentState("inactive-package"), undefined);
      assert.equal(env.workspace.paneForItem(dockItem), dockPane);
      assert.equal(dockPane.getActiveItem(), dockItem);
      assert.equal(env.workspace.getBottomDock().isVisible(), true);
      assert.deepEqual(openPaths(env), [fileA]);
    });

    it("rolls active package state back when an incoming restore hook rejects", async () => {
      const stateA = { documents: [{ filePath: fileA, text: "unsaved A" }] };
      const stateB = { documents: [{ filePath: fileB, text: "unsaved B" }] };
      const pack = addDocumentStatePackage(stateA);
      await env.workspace.open(fileA);
      assert.equal(await env.project.setState([dirB]), true);
      pack.mainModule.state = stateB;
      await env.workspace.open(fileB);
      let rejectIncoming = true;
      pack.mainModule.restoreSessionState.mock.mockImplementation(function (state) {
        this.state = structuredClone(state);
        if (rejectIncoming) {
          rejectIncoming = false;
          throw new Error("Package state restoration failed");
        }
      });

      await assert.rejects(
        env.project.setState([dirA]),
        (error) => error instanceof Error && error.message === "Package state restoration failed",
      );
      assert.deepEqual(pack.mainModule.restoreSessionState.mock.calls.at(-1).arguments, [stateB]);
      assert.deepEqual(pack.mainModule.state, stateB);
      assert.equal(env.packages.getActivePackage(pack.name), pack);
      assert.deepEqual(env.project.getPaths(), [dirB]);
      assert.deepEqual(openPaths(env), [fileB]);
    });
  });
});
