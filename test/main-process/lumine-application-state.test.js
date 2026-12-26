const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const crypto = require("crypto");
const parseCommandLine = require("../../src/parse-command-line");
const { emitterEventPromise } = require("../../spec/helpers/async-spec-helpers");
const LaunchScenario = require("../helpers/launch-scenario");

describe("LumineApplication", function () {
  let scenario;
  beforeEach(async (t) => {
    scenario = new LaunchScenario(t.mock);
    await scenario.init();
  });
  afterEach(() => scenario.destroy());

  describe("window state serialization", function () {
    it("occurs immediately when adding a window", async function () {
      const [firstWindow] = await scenario.launch(parseCommandLine(["a"]));

      const promise = emitterEventPromise(scenario.getApplication(0), "application:did-save-state");
      const secondWindow = await scenario.open(parseCommandLine(["c", "b"]));
      await promise;

      assert.deepEqual(scenario.getApplication(0).storageFolder.store.mock.calls.at(-1).arguments, [
        "application.json",
        {
          version: "1",
          lastWindowGeometryId: secondWindow.windowGeometryId,
          windows: [
            {
              projectRoots: [scenario.convertRootPath("a")],
              windowStateId: firstWindow.windowStateId,
              windowGeometryId: firstWindow.windowGeometryId,
            },
            {
              projectRoots: [scenario.convertRootPath("b"), scenario.convertRootPath("c")],
              windowStateId: secondWindow.windowStateId,
              windowGeometryId: secondWindow.windowGeometryId,
            },
          ],
        },
      ]);
    });

    it("occurs immediately when removing a window", async function () {
      const [remainingWindow] = await scenario.launch(parseCommandLine(["a"]));
      const w = await scenario.open(parseCommandLine(["b"]));

      const promise = emitterEventPromise(scenario.getApplication(0), "application:did-save-state");
      scenario.getApplication(0).removeWindow(w);
      await promise;

      assert.deepEqual(scenario.getApplication(0).storageFolder.store.mock.calls.at(-1).arguments, [
        "application.json",
        {
          version: "1",
          lastWindowGeometryId: remainingWindow.windowGeometryId,
          windows: [
            {
              projectRoots: [scenario.convertRootPath("a")],
              windowStateId: remainingWindow.windowStateId,
              windowGeometryId: remainingWindow.windowGeometryId,
            },
          ],
        },
      ]);
    });

    it("restores the persistent identities of previous windows", async function () {
      const firstId = crypto.randomUUID();
      const secondId = crypto.randomUUID();
      const app = scenario.addApplication({
        applicationJson: {
          version: "1",
          windows: [
            { projectRoots: [scenario.convertRootPath("a")], windowStateId: firstId },
            { projectRoots: [scenario.convertRootPath("a")], windowStateId: secondId },
          ],
        },
      });
      app.config.set("core.restorePreviousState", "always");

      const windows = await scenario.launch({ app });

      assert.deepEqual(
        windows.map((window) => window.windowStateId),
        [firstId, secondId],
      );
      assert.deepEqual(
        windows.map((window) => window.windowGeometryId),
        [firstId, secondId],
      );
    });

    it("serializes only the replacement while a state identity is transferred", async function () {
      const [sourceWindow] = await scenario.launch(parseCommandLine(["a"]));
      sourceWindow.windowStateTransferPending = true;

      const replacementWindow = await scenario.open({
        foldersToOpen: [scenario.convertRootPath("b")],
        newWindow: true,
        windowStateId: sourceWindow.windowStateId,
      });

      const saved = scenario.getApplication(0).storageFolder.store.mock.calls.at(-1).arguments[1];
      assert.strictEqual(saved.lastWindowGeometryId, replacementWindow.windowGeometryId);
      assert.deepEqual(saved.windows, [
        {
          projectRoots: [scenario.convertRootPath("b")],
          windowStateId: replacementWindow.windowStateId,
          windowGeometryId: replacementWindow.windowGeometryId,
        },
      ]);
    });

    it("occurs when the window is blurred", async function () {
      const [w] = await scenario.launch(parseCommandLine(["a"]));
      const promise = emitterEventPromise(scenario.getApplication(0), "application:did-save-state");
      w.browserWindow.emit("blur");
      await promise;
    });
  });

  describe("window geometry without restoring the previous session", function () {
    let app, savedState, previousStateId, previousGeometryId;

    beforeEach(function () {
      previousStateId = crypto.randomUUID();
      previousGeometryId = crypto.randomUUID();
      savedState = {
        version: "1",
        windows: [
          {
            projectRoots: [scenario.convertRootPath("b")],
            windowStateId: previousStateId,
            windowGeometryId: previousGeometryId,
          },
        ],
      };
      app = scenario.addApplication({ applicationJson: savedState });
      app.config.set("core.restorePreviousState", "no");
    });

    for (const { description, args, restore, layout } of [
      {
        description: "a blank launch with session restoration disabled",
        args: [],
        restore: "no",
        layout: "[_ _]",
      },
      {
        description: "an explicit file with session restoration disabled",
        args: ["a/1.md"],
        restore: "no",
        layout: "[_ 1.md]",
      },
      {
        description: "an explicit project with session restoration disabled",
        args: ["a"],
        restore: "no",
        layout: "[a _]",
      },
      {
        description: "an initial --new-window launch",
        args: ["--new-window"],
        restore: "always",
        layout: "[_ _]",
      },
      {
        description: "explicit paths that suppress normal session restoration",
        args: ["a"],
        restore: "yes",
        layout: "[a _]",
      },
    ]) {
      it(`keeps the last window's geometry and a fresh session for ${description}`, async function () {
        app.config.set("core.restorePreviousState", restore);

        const [opened] = await scenario.launch({ app, ...parseCommandLine(args) });

        assert.strictEqual(opened.windowGeometryId, previousGeometryId);
        assert.notStrictEqual(opened.windowStateId, previousStateId);
        scenario.assert(layout);
      });
    }

    it("uses the most recently focused saved window and supports the old state format", async function () {
      const latestStateId = crypto.randomUUID();
      savedState.windows.push({
        projectRoots: [scenario.convertRootPath("c")],
        windowStateId: latestStateId,
      });

      const [opened] = await scenario.launch({ app });

      assert.strictEqual(opened.windowGeometryId, latestStateId);
      assert.notStrictEqual(opened.windowStateId, latestStateId);
      scenario.assert("[_ _]");
    });

    for (const restorePreviousState of ["no", "always"]) {
      it(`restores geometry from an empty application state with session restoration ${restorePreviousState}`, async function () {
        savedState.windows = [];
        savedState.lastWindowGeometryId = previousGeometryId;
        app.config.set("core.restorePreviousState", restorePreviousState);

        const [opened] = await scenario.launch({ app });

        assert.strictEqual(opened.windowGeometryId, previousGeometryId);
        assert.notStrictEqual(opened.windowStateId, previousStateId);
        assert.notStrictEqual(opened.windowStateId, previousGeometryId);
        scenario.assert("[_ _]");
      });
    }

    it("preserves the last closed window's geometry across an empty application state and process restart", async function () {
      const [first] = await scenario.launch({ app, pathsToOpen: ["a"] });
      const last = await scenario.open({ app, pathsToOpen: ["c"], newWindow: true });
      app.removeWindow(first);
      first.close();
      app.removeWindow(last);
      last.close();
      await app.saveCurrentWindowOptions(true);
      const serialized = app.storageFolder.store.mock.calls.at(-1).arguments[1];
      assert.deepEqual(serialized, {
        version: "1",
        lastWindowGeometryId: last.windowGeometryId,
        windows: [],
      });
      const nextApplication = scenario.addApplication({ applicationJson: serialized });
      nextApplication.config.set("core.restorePreviousState", "always");

      const [reopened] = await scenario.launch({ app: nextApplication });

      assert.strictEqual(reopened.windowGeometryId, last.windowGeometryId);
      assert.notStrictEqual(reopened.windowStateId, last.windowStateId);
      assert.notStrictEqual(reopened.windowGeometryId, previousGeometryId);
      assert.equal(reopened.hasProjectPaths(), false);
      assert.strictEqual(reopened._editorPaths.size, 0);
      assert.deepEqual(nextApplication.getAllWindows(), [reopened]);
    });

    it("saves the most recently focused live window's geometry instead of the previous launch's identity", async function () {
      const [first] = await scenario.launch({ app, pathsToOpen: ["a"] });
      const second = await scenario.open({ app, pathsToOpen: ["c"], newWindow: true });
      second.browserWindow.emit("focus");
      await app.saveCurrentWindowOptions();
      let serialized = app.storageFolder.store.mock.calls.at(-1).arguments[1];
      assert.strictEqual(serialized.lastWindowGeometryId, second.windowGeometryId);
      assert.notStrictEqual(serialized.lastWindowGeometryId, previousGeometryId);

      first.browserWindow.emit("focus");
      await app.saveCurrentWindowOptions();
      serialized = app.storageFolder.store.mock.calls.at(-1).arguments[1];

      assert.strictEqual(serialized.lastWindowGeometryId, first.windowGeometryId);
      assert.strictEqual(serialized.windows.at(-1).windowGeometryId, first.windowGeometryId);
    });

    it("keeps the borrowed geometry identity across later fresh launches", async function () {
      const [first] = await scenario.launch({ app });
      await app.saveCurrentWindowOptions();
      const serialized = app.storageFolder.store.mock.calls.at(-1).arguments[1];
      assert.strictEqual(serialized.lastWindowGeometryId, previousGeometryId);
      assert.deepEqual(serialized.windows, [
        {
          projectRoots: [],
          windowStateId: first.windowStateId,
          windowGeometryId: previousGeometryId,
        },
      ]);
      const nextApplication = scenario.addApplication({ applicationJson: serialized });
      nextApplication.config.set("core.restorePreviousState", "no");

      const [second] = await scenario.launch({ app: nextApplication });

      assert.strictEqual(second.windowGeometryId, previousGeometryId);
      assert.notStrictEqual(second.windowStateId, first.windowStateId);
      assert.equal(second.hasProjectPaths(), false);
    });

    it("restores a saved session's separate geometry identity", async function () {
      app.config.set("core.restorePreviousState", "always");

      const [opened] = await scenario.launch({ app });

      assert.strictEqual(opened.windowStateId, previousStateId);
      assert.strictEqual(opened.windowGeometryId, previousGeometryId);
      scenario.assert("[b _]");
    });

    it("gives an additional live window its own geometry identity and cascaded bounds", async function () {
      const [first] = await scenario.launch({ app, pathsToOpen: ["a"] });
      first._dimensions = { x: 120, y: 80, width: 900, height: 700 };

      const second = await scenario.open({ app, pathsToOpen: ["c"], newWindow: true });

      assert.strictEqual(second.windowGeometryId, second.windowStateId);
      assert.notStrictEqual(second.windowGeometryId, first.windowGeometryId);
      const offset = app.getWindowOffsetForCurrentPlatform();
      assert.deepEqual(second.loadSettings.windowDimensions, {
        x: 120 + offset,
        y: 80 + offset,
        width: 900,
        height: 700,
      });
      scenario.assert("[a _] [c _]");
    });

    for (const urlMain of [undefined, "some/url-main"]) {
      it(`keeps the last window's geometry for a fresh URI ${urlMain ? "urlMain" : "handler"} window`, async function () {
        app.packages = {
          getAvailablePackageMetadata: () => [{ name: "geometry-package", urlMain }],
          resolvePackagePath: () => path.resolve("packages/geometry-package"),
        };

        const [[opened]] = await scenario.launch({
          app,
          urlsToOpen: ["lumine://geometry-package/open"],
        });

        assert.strictEqual(opened.windowGeometryId, previousGeometryId);
        assert.notStrictEqual(opened.windowStateId, previousStateId);
        scenario.assert("[_ _]");
      });
    }

    it("uses the last closed window's geometry when reopening within the same process", async function () {
      const [first] = await scenario.launch({ app, pathsToOpen: ["a"] });
      const last = await scenario.open({ app, pathsToOpen: ["c"], newWindow: true });
      app.removeWindow(first);
      first.close();
      app.removeWindow(last);
      last.close();

      const reopened = await scenario.open({ app });

      assert.strictEqual(reopened.windowGeometryId, last.windowGeometryId);
      assert.notStrictEqual(reopened.windowStateId, last.windowStateId);
      assert.notStrictEqual(reopened.windowGeometryId, previousGeometryId);
    });
  });
});
