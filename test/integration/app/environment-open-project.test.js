const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const Environment = require("../../../src/app/renderer/environment");
const { calledWith, returns } = require("../../helpers/environment");

describe("Environment open project", () => {
  const specRoot = path.resolve(__dirname, "../../../spec");

  describe("openInitialEmptyEditorIfNecessary", () => {
    describe("when there are no paths set", () => {
      beforeEach((testContext) => {
        const loadSettings = {
          ...lumine.applicationDelegate.getWindowLoadSettings(),
          hasOpenFiles: false,
        };
        testContext.mock.method(
          lumine.applicationDelegate,
          "getWindowLoadSettings",
          returns(loadSettings),
        );
      });

      it("opens an empty buffer", (testContext) => {
        testContext.mock.method(lumine.workspace, "open", () => {});
        lumine.openInitialEmptyEditorIfNecessary();
        assert.ok(
          calledWith(lumine.workspace.open, null, {
            pending: true,
          }),
        );
      });

      it("does not open an empty buffer when a buffer is already open", async (testContext) => {
        await lumine.workspace.open();
        testContext.mock.method(lumine.workspace, "open", () => {});
        lumine.openInitialEmptyEditorIfNecessary();
        assert.equal(lumine.workspace.open.mock.callCount(), 0);
      });

      it("does not open an empty buffer when core.openEmptyEditorOnStart is false", (testContext) => {
        lumine.config.set("core.openEmptyEditorOnStart", false);
        testContext.mock.method(lumine.workspace, "open", () => {});
        lumine.openInitialEmptyEditorIfNecessary();
        assert.equal(lumine.workspace.open.mock.callCount(), 0);
      });
    });

    describe("when the project has a path", () => {
      beforeEach((testContext) => {
        const loadSettings = {
          ...lumine.applicationDelegate.getWindowLoadSettings(),
          hasOpenFiles: true,
        };
        testContext.mock.method(
          lumine.applicationDelegate,
          "getWindowLoadSettings",
          returns(loadSettings),
        );
        testContext.mock.method(lumine.workspace, "open", () => {});
      });

      it("does not open an empty buffer", () => {
        lumine.openInitialEmptyEditorIfNecessary();
        assert.equal(lumine.workspace.open.mock.callCount(), 0);
      });
    });
  });

  describe("adding a project folder", () => {
    it("does nothing if the user dismisses the file picker", async (testContext) => {
      const projectRoots = lumine.project.getPaths();
      testContext.mock.method(lumine.window, "pickFolder", returns(Promise.resolve(null)));
      await lumine.addProjectFolder();
      assert.deepEqual(lumine.project.getPaths(), projectRoots);
    });

    describe("when there is no saved state for the added folders", () => {
      beforeEach((testContext) => {
        testContext.mock.method(
          lumine,
          "loadProjectState",
          returns(Promise.resolve({ state: null, reservationId: null })),
        );
        testContext.mock.method(lumine, "attemptRestoreProjectStateForPaths", () => {});
      });

      it("adds the selected folder to the project", async (testContext) => {
        lumine.project.setPaths([]);
        const tempDirectory = globalThis.createTempDirectory("a-new-directory");
        testContext.mock.method(
          lumine.window,
          "pickFolder",
          returns(Promise.resolve([tempDirectory])),
        );
        await lumine.addProjectFolder();
        assert.deepEqual(lumine.project.getPaths(), [tempDirectory]);
        assert.equal(lumine.attemptRestoreProjectStateForPaths.mock.callCount(), 0);
      });
    });

    describe("when there is saved state for the relevant directories", () => {
      const state = Symbol("savedState");

      beforeEach((testContext) => {
        testContext.mock.method(lumine, "loadProjectState", (dirs) =>
          Promise.resolve({
            state: dirs.join(":") === specRoot ? state : null,
            reservationId: null,
          }),
        );
        testContext.mock.method(lumine, "attemptRestoreProjectStateForPaths", () => {});
        testContext.mock.method(lumine.window, "pickFolder", returns(Promise.resolve([specRoot])));
        lumine.project.setPaths([]);
      });

      describe("when there are no project folders", () => {
        it("attempts to restore the project state", async () => {
          await lumine.addProjectFolder();
          assert.ok(calledWith(lumine.attemptRestoreProjectStateForPaths, state, [specRoot]));
          assert.deepEqual(lumine.project.getPaths(), []);
        });
      });

      describe("when there are already project folders", () => {
        const openedPath = path.join(specRoot, "fixtures");

        beforeEach(() => lumine.project.setPaths([openedPath]));

        it("does not attempt to restore the project state, instead adding the project paths", async () => {
          await lumine.addProjectFolder();
          assert.equal(lumine.attemptRestoreProjectStateForPaths.mock.callCount(), 0);
          assert.deepEqual(lumine.project.getPaths(), [openedPath, specRoot]);
        });
      });
    });
  });

  describe("attemptRestoreProjectStateForPaths(state, projectPaths, filesToOpen)", () => {
    describe("when the window is clean (empty or has only unnamed, unmodified buffers)", () => {
      let restored;

      async function saveAndReopen(projectPath, files = []) {
        const original = new Environment({ applicationDelegate: lumine.applicationDelegate });
        let state;
        try {
          original.project.setPaths([projectPath]);
          for (const file of files) await original.workspace.open(file);
          state = original.serialize();
        } finally {
          original.destroy();
        }
        restored = new Environment({ applicationDelegate: lumine.applicationDelegate });
        return state;
      }

      afterEach(() => {
        restored?.destroy();
        restored = undefined;
      });

      beforeEach(async () => {
        // Unnamed, unmodified buffer doesn't count toward "clean"-ness
        await lumine.workspace.open();
      });

      it("automatically restores the saved state into the current environment", async () => {
        const projectPath = globalThis.createTempDirectory();
        const files = ["abc", "def", "ghi"].map((contents, index) => {
          const file = path.join(projectPath, "file-" + (index + 1));
          fs.writeFileSync(file, contents);
          return file;
        });
        const state = await saveAndReopen(projectPath, files);
        await restored.attemptRestoreProjectStateForPaths(state, [projectPath], [files[1]]);
        assert.deepEqual(
          restored.workspace.getPaneItems().map((p) => p.getURI()),
          files,
        );
      });

      it("keeps persistent items open when restoring the saved state into the current environment", async () => {
        const projectPath = globalThis.createTempDirectory();

        const state = await saveAndReopen(projectPath);
        const persistentItem = {
          element: document.createElement("div"),
          getTitle: () => "Persistent Item",
          getURI: () => "lumine://persistent-item",
          getDefaultLocation: () => "left",
          isPersistentDockItem: () => true,
        };
        await restored.workspace.open(persistentItem, { activatePane: false });
        restored.workspace.getLeftDock().show();

        await restored.attemptRestoreProjectStateForPaths(state, [projectPath]);

        assert.ok(restored.workspace.paneForURI("lumine://persistent-item"));
        assert.equal(restored.workspace.getLeftDock().isVisible(), true);
      });

      describe("when a dock has a non-text editor", () => {
        it("doesn't prompt the user to restore state", async (testContext) => {
          const dock = lumine.workspace.getLeftDock();
          dock.getActivePane().addItem({
            getAllowedLocations: () => ["left"],
            getTitle() {
              return "title";
            },
            element: document.createElement("div"),
          });
          const state = {};
          testContext.mock.method(lumine.window, "confirm", () => {});
          await lumine.attemptRestoreProjectStateForPaths(
            state,
            [specRoot],
            [path.resolve(__dirname, "../../../spec/fixtures/sample.js")],
          );
          assert.equal(lumine.window.confirm.mock.callCount(), 0);
        });
      });
    });

    describe("when the window is dirty", () => {
      let editor;

      beforeEach(async () => {
        editor = await lumine.workspace.open();
        editor.setText("new editor");
      });

      describe("when a dock has a modified editor", () => {
        it("prompts the user to restore the state", async (testContext) => {
          const dock = lumine.workspace.getLeftDock();
          editor.getAllowedLocations = () => ["center", "left"];
          lumine.workspace.paneForItem(editor).moveItemToPane(editor, dock.getActivePane());
          testContext.mock.method(lumine.window, "confirm", returns(Promise.resolve(1)));
          testContext.mock.method(lumine.project, "addPath", () => {});
          testContext.mock.method(lumine.workspace, "open", () => {});
          const state = Symbol("state");
          await lumine.attemptRestoreProjectStateForPaths(
            state,
            [specRoot],
            [path.resolve(__dirname, "../../../spec/fixtures/sample.js")],
          );
          assert.ok(lumine.window.confirm.mock.callCount() > 0);
        });
      });

      it("prompts the user to restore the state in a new window, discarding it and adding folder to current window", async (testContext) => {
        testContext.mock.method(lumine.window, "confirm", returns(Promise.resolve(1)));
        testContext.mock.method(lumine.project, "addPaths", () => {});
        testContext.mock.method(lumine.workspace, "open", () => {});
        const state = Symbol("state");

        await lumine.attemptRestoreProjectStateForPaths(
          state,
          [specRoot],
          [path.resolve(__dirname, "../../../spec/fixtures/sample.js")],
        );
        assert.ok(lumine.window.confirm.mock.callCount() > 0);
        assert.equal(lumine.project.addPaths.mock.callCount(), 1);

        assert.ok(calledWith(lumine.project.addPaths, [specRoot]));
        assert.equal(lumine.workspace.open.mock.callCount(), 1);
        assert.ok(
          calledWith(
            lumine.workspace.open,
            path.resolve(__dirname, "../../../spec/fixtures/sample.js"),
          ),
        );
      });

      it("prompts the user to restore the state in a new window, opening a new window", async (testContext) => {
        testContext.mock.method(lumine.window, "confirm", returns(Promise.resolve(0)));
        testContext.mock.method(lumine.application, "openWindow", () => {});
        const state = Symbol("state");

        await lumine.attemptRestoreProjectStateForPaths(
          state,
          [specRoot],
          [path.resolve(__dirname, "../../../spec/fixtures/sample.js")],
        );
        assert.ok(lumine.window.confirm.mock.callCount() > 0);
        assert.equal(lumine.application.openWindow.mock.callCount(), 1);
        assert.ok(
          calledWith(lumine.application.openWindow, {
            pathsToOpen: [specRoot, path.resolve(__dirname, "../../../spec/fixtures/sample.js")],
            newWindow: true,
            devMode: lumine.window.isDevMode(),
            safeMode: lumine.window.isSafeMode(),
          }),
        );
      });
    });
  });
});
