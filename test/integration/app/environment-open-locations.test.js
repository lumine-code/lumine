const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { calledWith, returns } = require("../../helpers/environment");

describe("Environment open locations", () => {
  const specRoot = path.resolve(__dirname, "../../../spec");

  it("opens a new file from a core URI without creating it on disk", async () => {
    const filename = path.join(specRoot, "new file #1.txt");
    const uri = `lumine://core/open/file?filename=${encodeURIComponent(filename)}`;
    await lumine.uriHandlers.handleURI(uri);
    const editor = lumine.workspace.getActiveTextEditor();
    assert.equal(editor.getPath(), filename);
    assert.equal(editor.getText(), "");
    assert.equal(fs.existsSync(filename), false);
  });

  it("positions the cursor in the existing editor after dispatching a core URI", async () => {
    const filename = path.resolve(specRoot, "fixtures/sample.js");
    const editor = await lumine.workspace.open(filename);
    const uri = `lumine://core/open/file?filename=${encodeURIComponent(filename)}&line=2&column=4`;
    await lumine.uriHandlers.handleURI(uri);
    assert.equal(lumine.workspace.getActiveTextEditor(), editor);
    assert.deepEqual(editor.getCursorBufferPosition().serialize(), [1, 3]);
  });

  describe("::openLocations(locations)", () => {
    beforeEach(() => {
      lumine.project.setPaths([]);
    });

    describe("when there is no saved state", () => {
      beforeEach((testContext) => {
        testContext.mock.method(
          lumine,
          "loadProjectState",
          returns(Promise.resolve({ state: null, reservationId: null })),
        );
      });

      describe("when the opened path exists", () => {
        it("opens a file", async () => {
          const pathToOpen = path.resolve(specRoot, "fixtures/sample.js");
          await lumine.openLocations([{ pathToOpen, exists: true, isFile: true }]);
          assert.deepEqual(lumine.project.getPaths(), []);
        });

        it("preserves an explicit startup opener over the automatic viewer", async (testContext) => {
          const pathToOpen = path.resolve(specRoot, "fixtures/sample.js");
          const openViewer = testContext.mock.fn();
          const registration = lumine.workspace.addPathOpener({
            id: "startup-viewer",
            label: "Startup Viewer",
            canOpen: (uri) => uri === pathToOpen,
            open: openViewer,
          });
          try {
            await lumine.openLocations([{ pathToOpen, opener: "text-editor" }]);
            assert.equal(openViewer.mock.callCount(), 0);
            assert.equal(lumine.workspace.getActiveTextEditor().getPath(), pathToOpen);
          } finally {
            registration.dispose();
          }
        });

        it("opens a directory as a project folder", async () => {
          const pathToOpen = specRoot;
          await lumine.openLocations([{ pathToOpen, exists: true, isDirectory: true }]);
          assert.deepEqual(
            lumine.workspace.getTextEditors().map((e) => e.getPath()),
            [],
          );
          assert.deepEqual(lumine.project.getPaths(), [pathToOpen]);
        });
      });

      describe("when the opened path does not exist", () => {
        it("opens it as a new file", async () => {
          const pathToOpen = path.join(specRoot, "this-path-does-not-exist.txt");
          await lumine.openLocations([{ pathToOpen, exists: false }]);
          assert.deepEqual(
            lumine.workspace.getTextEditors().map((e) => e.getPath()),
            [pathToOpen],
          );
          assert.deepEqual(lumine.project.getPaths(), []);
        });

        it("may be required to be an existing directory", async (testContext) => {
          testContext.mock.method(lumine.notifications, "addWarning", () => {});

          const nonExistent = path.join(specRoot, "no");
          const existingFile = path.resolve(specRoot, "fixtures/sample.js");
          const existingDir = path.join(specRoot, "fixtures");

          await lumine.openLocations([
            { pathToOpen: nonExistent, isDirectory: true },
            { pathToOpen: existingFile, isDirectory: true },
            { pathToOpen: existingDir, isDirectory: true },
          ]);

          assert.deepEqual(lumine.workspace.getTextEditors(), []);
          assert.deepEqual(lumine.project.getPaths(), [existingDir]);

          assert.ok(lumine.notifications.addWarning.mock.callCount() > 0);
          assert.deepEqual(
            lumine.notifications.addWarning.mock.calls.at(-1).arguments[0],
            "Unable to open project folders",
          );

          assert.partialDeepStrictEqual(
            lumine.notifications.addWarning.mock.calls.at(-1).arguments[1],
            {
              detail: `Path: ${nonExistent}\nPath: ${existingFile}`,
              description: "The directories do not exist.",
              dismissable: true,
            },
          );
          const buttons = lumine.notifications.addWarning.mock.calls.at(-1).arguments[1].buttons;
          for (const text of ["Remove all", "Skip for now"])
            assert.equal(
              buttons.some(
                (button) => button.text === text && typeof button.onDidClick === "function",
              ),
              true,
            );
        });
      });

      describe("when more files are opened at once than `core.maxTextEditors` allows", () => {
        const locations = (count) =>
          Array.from({ length: count }, (_, index) => ({
            pathToOpen: path.join(specRoot, "fixtures", "dir", `file-${index}.txt`),
            exists: false,
          }));

        it("opens up to the limit and reports the rest as unopened", async (testContext) => {
          lumine.config.set("core.maxTextEditors", 3);
          testContext.mock.method(lumine.notifications, "addWarning", () => {});

          await lumine.openLocations(locations(7));

          assert.equal(lumine.workspace.getTextEditors().length, 3);
          assert.ok(lumine.notifications.addWarning.mock.callCount() > 0);
          assert.equal(
            lumine.notifications.addWarning.mock.calls.at(-1).arguments[0],
            "Opened 3 of 7 files",
          );
          assert.ok(
            lumine.notifications.addWarning.mock.calls
              .at(-1)
              .arguments[1].description.includes("core.maxTextEditors"),
          );
        });

        it("offers to open the ones it left alone", async (testContext) => {
          lumine.config.set("core.maxTextEditors", 2);
          testContext.mock.method(lumine.notifications, "addWarning", () => {});

          await lumine.openLocations(locations(5));
          assert.equal(lumine.workspace.getTextEditors().length, 2);

          const [button] = lumine.notifications.addWarning.mock.calls.at(-1).arguments[1].buttons;
          assert.equal(button.text, "Open the other 3 anyway");
          await button.onDidClick();

          assert.equal(lumine.workspace.getTextEditors().length, 5);
        });

        it("counts items already in the workspace center", async () => {
          lumine.config.set("core.maxTextEditors", 4);
          await lumine.workspace.open(path.join(specRoot, "fixtures", "sample.js"));
          assert.equal(lumine.workspace.getCenter().getPaneItems().length, 1);

          await lumine.openLocations(locations(6));

          assert.equal(lumine.workspace.getCenter().getPaneItems().length, 4);
        });

        it("never limits a single file, so a deliberate open always lands", async () => {
          lumine.config.set("core.maxTextEditors", 1);
          await lumine.openLocations(locations(1));
          await lumine.openLocations([
            {
              pathToOpen: path.join(specRoot, "fixtures", "dir", "beyond.txt"),
              exists: false,
            },
          ]);

          assert.equal(lumine.workspace.getTextEditors().length, 2);
        });

        // `--wait` resolves when the item is destroyed, so a file that never
        // opens would leave the command line waiting forever.
        it("never limits a file the command line is waiting on", async () => {
          lumine.config.set("core.maxTextEditors", 2);

          const waited = locations(5).map((location, index) =>
            index >= 3 ? { ...location, hasWaitSession: true } : location,
          );
          await lumine.openLocations(waited);

          const opened = lumine.workspace.getTextEditors().map((editor) => editor.getPath());
          assert.ok(opened.includes(waited[3].pathToOpen));
          assert.ok(opened.includes(waited[4].pathToOpen));
        });

        it("does not limit anything when set to 0", async () => {
          lumine.config.set("core.maxTextEditors", 0);
          await lumine.openLocations(locations(6));
          assert.equal(lumine.workspace.getTextEditors().length, 6);
        });
      });

      describe("when the opened path is handled by a registered directory provider", () => {
        let serviceDisposable;

        beforeEach(() => {
          serviceDisposable = lumine.packages.serviceHub.provide(
            "project.directory-provider",
            "1.0.0",
            {
              directoryForURISync(uri) {
                if (uri.startsWith("remote://")) {
                  return {
                    getPath() {
                      return uri;
                    },
                  };
                } else {
                  return null;
                }
              },
            },
          );
        });

        afterEach(() => {
          serviceDisposable.dispose();
        });

        it("adds it to the project's paths as is", async (testContext) => {
          const pathToOpen = "remote://server:7644/some/dir/path";
          testContext.mock.method(lumine.project, "addPaths", () => {});
          await lumine.openLocations([{ pathToOpen }]);
          assert.ok(calledWith(lumine.project.addPaths, new Set([pathToOpen])));
        });
      });
    });

    describe("when there is saved state for the relevant directories", () => {
      const state = Symbol("savedState");

      beforeEach((testContext) => {
        testContext.mock.method(lumine, "loadProjectState", function (dirs) {
          return Promise.resolve({
            state: dirs.join(":") === specRoot ? state : null,
            reservationId: null,
          });
        });
        testContext.mock.method(lumine, "attemptRestoreProjectStateForPaths", () => {});
      });

      describe("when there are no project folders", () => {
        it("attempts to restore the project state", async () => {
          const pathToOpen = specRoot;
          await lumine.openLocations([{ pathToOpen, isDirectory: true }]);
          assert.ok(calledWith(lumine.attemptRestoreProjectStateForPaths, state, [pathToOpen], []));
          assert.deepEqual(lumine.project.getPaths(), []);
        });

        it("includes missing mandatory project folders in computation of initial state key", async () => {
          const existingDir = path.join(specRoot, "fixtures");
          const missingDir = path.join(specRoot, "no");

          lumine.loadProjectState.mock.mockImplementation(function (dirs) {
            return Promise.resolve({
              state: dirs.join(":") === `${existingDir}:${missingDir}` ? state : null,
              reservationId: null,
            });
          });

          await lumine.openLocations([
            { pathToOpen: existingDir },
            { pathToOpen: missingDir, isDirectory: true },
          ]);

          assert.ok(
            calledWith(lumine.attemptRestoreProjectStateForPaths, state, [existingDir], []),
          );
          // The restore operation is stubbed, so the project remains empty.
          assert.deepEqual(lumine.project.getPaths(), []);
        });

        it("opens the specified files", async () => {
          await lumine.openLocations([
            {
              pathToOpen: specRoot,
              isDirectory: true,
            },
            {
              pathToOpen: path.resolve(specRoot, "fixtures/sample.js"),
            },
          ]);
          assert.ok(
            calledWith(
              lumine.attemptRestoreProjectStateForPaths,
              state,
              [specRoot],
              [path.resolve(__dirname, "../../../spec/fixtures/sample.js")],
            ),
          );
          assert.deepEqual(lumine.project.getPaths(), []);
        });
      });

      describe("when there are already project folders", () => {
        beforeEach(() => lumine.project.setPaths([specRoot]));

        it("does not attempt to restore the project state, instead adding the project paths", async () => {
          const pathToOpen = path.join(specRoot, "fixtures");
          await lumine.openLocations([{ pathToOpen, exists: true, isDirectory: true }]);
          assert.equal(lumine.attemptRestoreProjectStateForPaths.mock.callCount(), 0);
          assert.deepEqual(lumine.project.getPaths(), [specRoot, pathToOpen]);
        });

        it("opens the specified files", async () => {
          const pathToOpen = path.join(specRoot, "fixtures");
          const fileToOpen = path.join(pathToOpen, "michelle-is-awesome.txt");
          await lumine.openLocations([
            { pathToOpen, exists: true, isDirectory: true },
            { pathToOpen: fileToOpen, exists: true, isFile: true },
          ]);
          assert.ok(
            !calledWith(
              lumine.attemptRestoreProjectStateForPaths,
              state,
              [pathToOpen],
              [fileToOpen],
            ),
          );
          assert.deepEqual(lumine.project.getPaths(), [specRoot, pathToOpen]);
        });
      });
    });
  });
});
