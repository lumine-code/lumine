const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const crypto = require("crypto");
const electron = require("electron");
const LumineApplication = require("../../src/app/main/lumine-application");
const parseCommandLine = require("../../src/app/cli/parse-arguments");
const { conditionPromise } = require("../../spec/helpers/async-spec-helpers");
const LaunchScenario = require("../helpers/launch-scenario");

describe("LumineApplication", function () {
  let scenario;
  beforeEach(async (t) => {
    scenario = new LaunchScenario(t);
    await scenario.init();
  });
  afterEach(() => scenario.destroy());

  describe("command-line interface behavior", function () {
    describe("with no open windows", function () {
      // This is also the case when a user selects the application from the OS shell
      it("opens an empty window", async function () {
        await scenario.launch(parseCommandLine([]));
        scenario.assert("[_ _]");
      });

      // This is also the case when a user clicks on a file in their file manager
      it("opens a file", async function () {
        await scenario.open(parseCommandLine(["a/1.md"]));
        scenario.assert("[_ 1.md]");
      });

      // This is also the case when a user clicks on a folder in their file manager
      // (or, on macOS, drags the folder to Lumine in their dock)
      it("opens a directory", async function () {
        await scenario.open(parseCommandLine(["a"]));
        scenario.assert("[a _]");
      });

      it("opens a file with --add", async function () {
        await scenario.open(parseCommandLine(["--add", "a/1.md"]));
        scenario.assert("[_ 1.md]");
      });

      it("opens a directory with --add", async function () {
        await scenario.open(parseCommandLine(["--add", "a"]));
        scenario.assert("[a _]");
      });

      it("opens a file with --new-window", async function () {
        await scenario.open(parseCommandLine(["--new-window", "a/1.md"]));
        scenario.assert("[_ 1.md]");
      });

      it("opens a directory with --new-window", async function () {
        await scenario.open(parseCommandLine(["--new-window", "a"]));
        scenario.assert("[a _]");
      });

      describe("with previous window state", function () {
        let app;

        beforeEach(function () {
          app = scenario.addApplication({
            applicationJson: {
              version: "1",
              windows: [
                { projectRoots: [scenario.convertRootPath("b")] },
                { projectRoots: [scenario.convertRootPath("c")] },
              ],
            },
          });
        });

        for (const restore of ["no", "yes", "always"]) {
          for (const paths of [[], ["a/1.md"]]) {
            it(`honors --clear-window-state with ${restore} restoration and ${paths.length} requested files`, async (t) => {
              app.config.set("core.restorePreviousState", restore);
              const saved = t.mock.method(app, "loadPreviousWindowOptions");
              const request = t.mock.method(app, "openWithOptions");
              const options = parseCommandLine(["--clear-window-state"]);
              await scenario.launch({ ...options, app, pathsToOpen: paths });
              assert.equal(saved.mock.callCount(), 0);
              assert.equal(request.mock.callCount(), 1);
              assert.equal(request.mock.calls[0].arguments[0].clearWindowState, true);
              scenario.assert(paths.length ? "[_ 1.md]" : "[_ _]");
            });
          }
        }

        describe('with core.restorePreviousState set to "no"', function () {
          beforeEach(function () {
            app.config.set("core.restorePreviousState", "no");
          });

          it("doesn't restore windows when launched with no arguments", async function () {
            await scenario.launch({ app });
            scenario.assert("[_ _]");
          });

          it("doesn't restore windows when launched with paths to open", async function () {
            await scenario.launch({ app, pathsToOpen: ["a/1.md"] });
            scenario.assert("[_ 1.md]");
          });

          it("doesn't restore windows when --new-window is provided", async function () {
            await scenario.launch({ app, newWindow: true });
            scenario.assert("[_ _]");
          });
        });

        describe('with core.restorePreviousState set to "yes"', function () {
          beforeEach(function () {
            app.config.set("core.restorePreviousState", "yes");
          });

          it("restores windows when launched with no arguments", async function () {
            await scenario.launch({ app });
            scenario.assert("[b _] [c _]");
          });

          it("doesn't restore windows when launched with paths to open", async function () {
            await scenario.launch({ app, pathsToOpen: ["a/1.md"] });
            scenario.assert("[_ 1.md]");
          });

          it("doesn't restore windows when --new-window is provided", async function () {
            await scenario.launch({ app, newWindow: true });
            scenario.assert("[_ _]");
          });
        });

        describe('with core.restorePreviousState set to "always"', function () {
          beforeEach(function () {
            app.config.set("core.restorePreviousState", "always");
          });

          it("restores windows when launched with no arguments", async function () {
            await scenario.launch({ app });
            scenario.assert("[b _] [c _]");
          });

          it("restores windows when launched with a project path to open", async function () {
            await scenario.launch({ app, pathsToOpen: ["a"] });
            scenario.assert("[b _] [c _] [a _]");
          });

          it("restores windows when launched with a file path to open", async function () {
            await scenario.launch({ app, pathsToOpen: ["a/1.md"] });
            scenario.assert("[b _] [c 1.md]");
          });

          it("collapses new paths into restored windows when appropriate", async function () {
            await scenario.launch({ app, pathsToOpen: ["b/2.md"] });
            scenario.assert("[b 2.md] [c _]");
          });

          it("doesn't restore windows when --new-window is provided", async function () {
            await scenario.launch({ app, newWindow: true });
            scenario.assert("[_ _]");
          });

          it("doesn't restore windows on open, just launch", async function () {
            await scenario.launch({ app, pathsToOpen: ["a"], newWindow: true });
            await scenario.open(parseCommandLine(["b"]));
            scenario.assert("[a _] [b _]");
          });
        });
      });

      describe("with unversioned application state", function () {
        it('reads "initialPaths" as project roots', async function () {
          const app = scenario.addApplication({
            applicationJson: [
              { initialPaths: [scenario.convertRootPath("a")] },
              {
                initialPaths: [scenario.convertRootPath("b"), scenario.convertRootPath("c")],
              },
            ],
          });
          app.config.set("core.restorePreviousState", "always");

          await scenario.launch({ app });
          scenario.assert("[a _] [b,c _]");
        });

        it("filters file paths from project root lists", async function () {
          const app = scenario.addApplication({
            applicationJson: [
              {
                initialPaths: [scenario.convertRootPath("b"), scenario.convertEditorPath("a/1.md")],
              },
            ],
          });
          app.config.set("core.restorePreviousState", "always");

          await scenario.launch({ app });
          scenario.assert("[b _]");
        });
      });
    });

    describe("with one empty window", function () {
      beforeEach(async function () {
        await scenario.preconditions("[_ _]");
      });

      // This is also the case when a user selects the application from the OS shell
      it("opens a new, empty window", async function () {
        await scenario.open(parseCommandLine([]));
        scenario.assert("[_ _] [_ _]");
      });

      // This is also the case when a user clicks on a file in their file manager
      it("opens a file", async function () {
        await scenario.open(parseCommandLine(["a/1.md"]));
        scenario.assert("[_ 1.md]");
      });

      // This is also the case when a user clicks on a folder in their file manager
      it("opens a directory", async function () {
        await scenario.open(parseCommandLine(["a"]));
        scenario.assert("[a _]");
      });

      it("opens a file with --add", async function () {
        await scenario.open(parseCommandLine(["--add", "a/1.md"]));
        scenario.assert("[_ 1.md]");
      });

      it("opens a directory with --add", async function () {
        await scenario.open(parseCommandLine(["--add", "a"]));
        scenario.assert("[a _]");
      });

      it("reuses the empty window for a file with --new-window", async function () {
        await scenario.open(parseCommandLine(["--new-window", "a/1.md"]));
        scenario.assert("[_ 1.md]");
      });

      it("reuses the empty window for a directory with --new-window", async function () {
        await scenario.open(parseCommandLine(["--new-window", "a"]));
        scenario.assert("[a _]");
      });

      it("does not reuse an empty window when restoring a persistent window identity", async function () {
        const windowStateId = crypto.randomUUID();

        const restored = await scenario.open({
          foldersToOpen: [scenario.convertRootPath("a")],
          newWindow: true,
          windowStateId,
        });

        scenario.assert("[_ _] [a _]");
        assert.strictEqual(restored.windowStateId, windowStateId);
      });
    });

    describe("window mode selection", () => {
      for (const [flag, mode] of [
        ["--dev", "devMode"],
        ["--safe", "safeMode"],
      ]) {
        it(`keeps ${flag} file and folder requests out of ordinary empty windows`, async () => {
          const [ordinary] = await scenario.launch({});
          const file = await scenario.open(parseCommandLine([flag, "a/1.md"]));
          assert.notStrictEqual(file, ordinary);
          assert.equal(file[mode], true);
          const folder = await scenario.open(parseCommandLine([flag, "a"]));
          assert.strictEqual(folder, file);
          scenario.assert("[_ _] [a 1.md]");
        });

        it(`skips an empty ${flag} window when choosing a normal window`, async () => {
          const [special] = await scenario.launch(parseCommandLine([flag]));
          const opened = await scenario.open(parseCommandLine(["--add", "b"]));
          assert.notStrictEqual(opened, special);
          assert.equal(opened[mode], false);
          scenario.assert("[_ _] [b _]");
        });

        it(`prefers the compatible project for ${flag} core URIs even when it lost focus`, async () => {
          const [owner] = await scenario.launch(parseCommandLine([flag, "a"]));
          const other = await scenario.open(parseCommandLine(["--new-window", "a"]));
          const uri = `lumine://core/open/file?filename=${encodeURIComponent(scenario.convertEditorPath("a/1.md"))}`;
          const [opened] = await scenario.open(parseCommandLine([flag, uri]));
          assert.equal(other.sendURIMessage.mock.callCount(), 0);
          assert.strictEqual(opened, owner);
          assert.deepEqual(owner.sendURIMessage.mock.calls[0].arguments, [uri]);
        });

        it(`creates a compatible window for a ${flag} package URI when none exists`, async () => {
          const [ordinary] = await scenario.launch({});
          const uri = "lumine://package-without-url-main/request";
          const [opened] = await scenario.open(parseCommandLine([flag, uri]));
          assert.notStrictEqual(opened, ordinary);
          assert.equal(opened[mode], true);
          assert.equal(ordinary.sendURIMessage.mock.callCount(), 0);
          opened.emit("window:loaded");
          assert.deepEqual(opened.sendURIMessage.mock.calls[0].arguments, [uri]);
        });
      }

      it("checks both mode flags and respects environment-driven development mode for URIs", async () => {
        const [safe] = await scenario.launch(parseCommandLine(["--safe", "a"]));
        process.env.LUMINE_DEV_MODE = "1";
        const [both] = await scenario.open(
          parseCommandLine(["--safe", "lumine://some-package/open"]),
        );
        assert.notStrictEqual(both, safe);
        assert.equal(both.devMode, true);
        assert.equal(both.safeMode, true);
      });

      it("keeps explicitly targeted renderer requests in their originating mode", async () => {
        const [target] = await scenario.launch(parseCommandLine(["--safe", "a"]));
        await scenario.open(parseCommandLine(["--new-window", "b"]));
        const opened = await scenario.getApplication(0).openPaths({
          window: target,
          pathsToOpen: [scenario.convertEditorPath("b/2.md")],
        });
        assert.strictEqual(opened, target);
      });

      it("does not override an explicit mode with the target window's mode", async () => {
        const [target] = await scenario.launch(parseCommandLine(["a"]));
        const opened = await scenario.getApplication(0).openPaths({
          window: target,
          safeMode: true,
          pathsToOpen: [scenario.convertEditorPath("a/1.md")],
        });
        assert.notStrictEqual(opened, target);
        assert.equal(opened.safeMode, true);
      });
    });

    describe("with one window that has a project root", function () {
      beforeEach(async function () {
        await scenario.preconditions("[a _]");
      });

      // This is also the case when a user selects the application from the OS shell
      it("opens a new, empty window", async function () {
        await scenario.open(parseCommandLine([]));
        scenario.assert("[a _] [_ _]");
      });

      // This is also the case when a user clicks on a file within the project root in their file manager
      it("opens a file within the project root", async function () {
        await scenario.open(parseCommandLine(["a/1.md"]));
        scenario.assert("[a 1.md]");
      });

      it("keeps the window close listener count constant across repeated opens", async function () {
        const window = scenario.getWindow(0);
        const closeListenerCount = window.browserWindow.listenerCount("closed");

        for (let i = 0; i < 12; i++) {
          assert.strictEqual(await scenario.open(parseCommandLine(["a/1.md"])), window);
        }

        assert.strictEqual(window.browserWindow.listenerCount("closed"), closeListenerCount);
        scenario.assert("[a 1.md]");
      });

      // This is also the case when a user clicks on a project root folder in their file manager
      it("opens a directory that matches the project root", async function () {
        await scenario.open(parseCommandLine(["a"]));
        scenario.assert("[a _]");
      });

      // This is also the case when a user clicks on a file outside the project root in their file manager
      it("opens a file outside the project root", async function () {
        await scenario.open(parseCommandLine(["b/2.md"]));
        scenario.assert("[a 2.md]");
      });

      // This is also the case when a user clicks on a new folder in their file manager
      it("opens a directory other than the project root", async function () {
        await scenario.open(parseCommandLine(["b"]));
        scenario.assert("[a _] [b _]");
      });

      it("opens a file within the project root with --add", async function () {
        await scenario.open(parseCommandLine(["--add", "a/1.md"]));
        scenario.assert("[a 1.md]");
      });

      it("opens a directory that matches the project root with --add", async function () {
        await scenario.open(parseCommandLine(["--add", "a"]));
        scenario.assert("[a _]");
      });

      it("opens a file outside the project root with --add", async function () {
        await scenario.open(parseCommandLine(["--add", "b/2.md"]));
        scenario.assert("[a 2.md]");
      });

      it("opens a directory other than the project root with --add", async function () {
        await scenario.open(parseCommandLine(["--add", "b"]));
        scenario.assert("[a,b _]");
      });

      it("opens a file within the project root with --new-window", async function () {
        await scenario.open(parseCommandLine(["--new-window", "a/1.md"]));
        scenario.assert("[a _] [_ 1.md]");
      });

      it("opens a directory that matches the project root with --new-window", async function () {
        await scenario.open(parseCommandLine(["--new-window", "a"]));
        scenario.assert("[a _] [a _]");
      });

      it("opens a file outside the project root with --new-window", async function () {
        await scenario.open(parseCommandLine(["--new-window", "b/2.md"]));
        scenario.assert("[a _] [_ 2.md]");
      });

      it("opens a directory other than the project root with --new-window", async function () {
        await scenario.open(parseCommandLine(["--new-window", "b"]));
        scenario.assert("[a _] [b _]");
      });
    });

    describe("with two windows, one with a project root and one empty", function () {
      beforeEach(async function () {
        await scenario.preconditions("[a _] [_ _]");
      });

      // This is also the case when a user selects the application from the OS shell
      it("opens a new, empty window", async function () {
        await scenario.open(parseCommandLine([]));
        scenario.assert("[a _] [_ _] [_ _]");
      });

      // This is also the case when a user clicks on a file within the project root in their file manager
      it("opens a file within the project root", async function () {
        await scenario.open(parseCommandLine(["a/1.md"]));
        scenario.assert("[a 1.md] [_ _]");
      });

      // This is also the case when a user clicks on a project root folder in their file manager
      it("opens a directory that matches the project root", async function () {
        await scenario.open(parseCommandLine(["a"]));
        scenario.assert("[a _] [_ _]");
      });

      // This is also the case when a user clicks on a file outside the project root in their file manager
      it("opens a file outside the project root", async function () {
        await scenario.open(parseCommandLine(["b/2.md"]));
        scenario.assert("[a _] [_ 2.md]");
      });

      // This is also the case when a user clicks on a new folder in their file manager
      it("opens a directory other than the project root", async function () {
        await scenario.open(parseCommandLine(["b"]));
        scenario.assert("[a _] [b _]");
      });

      it("opens a file within the project root with --add", async function () {
        await scenario.open(parseCommandLine(["--add", "a/1.md"]));
        scenario.assert("[a 1.md] [_ _]");
      });

      it("opens a directory that matches the project root with --add", async function () {
        await scenario.open(parseCommandLine(["--add", "a"]));
        scenario.assert("[a _] [_ _]");
      });

      it("opens a file outside the project root with --add", async function () {
        await scenario.open(parseCommandLine(["--add", "b/2.md"]));
        scenario.assert("[a _] [_ 2.md]");
      });

      it("opens a directory other than the project root with --add", async function () {
        await scenario.open(parseCommandLine(["--add", "b"]));
        scenario.assert("[a _] [b _]");
      });

      it("opens a file within the project root with --new-window", async function () {
        await scenario.open(parseCommandLine(["--new-window", "a/1.md"]));
        scenario.assert("[a _] [_ 1.md]");
      });

      it("opens a directory that matches the project root with --new-window", async function () {
        await scenario.open(parseCommandLine(["--new-window", "a"]));
        scenario.assert("[a _] [a _]");
      });

      it("opens a file outside the project root with --new-window", async function () {
        await scenario.open(parseCommandLine(["--new-window", "b/2.md"]));
        scenario.assert("[a _] [_ 2.md]");
      });

      it("opens a directory other than the project root with --new-window", async function () {
        await scenario.open(parseCommandLine(["--new-window", "b"]));
        scenario.assert("[a _] [b _]");
      });
    });

    describe("with two windows, one empty and one with a project root", function () {
      beforeEach(async function () {
        await scenario.preconditions("[_ _] [a _]");
      });

      // This is also the case when a user selects the application from the OS shell
      it("opens a new, empty window", async function () {
        await scenario.open(parseCommandLine([]));
        scenario.assert("[_ _] [a _] [_ _]");
      });

      // This is also the case when a user clicks on a file within the project root in their file manager
      it("opens a file within the project root", async function () {
        await scenario.open(parseCommandLine(["a/1.md"]));
        scenario.assert("[_ _] [a 1.md]");
      });

      // This is also the case when a user clicks on a project root folder in their file manager
      it("opens a directory that matches the project root", async function () {
        await scenario.open(parseCommandLine(["a"]));
        scenario.assert("[_ _] [a _]");
      });

      // This is also the case when a user clicks on a file outside the project root in their file manager
      it("opens a file outside the project root", async function () {
        await scenario.open(parseCommandLine(["b/2.md"]));
        scenario.assert("[_ 2.md] [a _]");
      });

      // This is also the case when a user clicks on a new folder in their file manager
      it("opens a directory other than the project root", async function () {
        await scenario.open(parseCommandLine(["b"]));
        scenario.assert("[b _] [a _]");
      });

      it("opens a file within the project root with --add", async function () {
        await scenario.open(parseCommandLine(["--add", "a/1.md"]));
        scenario.assert("[_ _] [a 1.md]");
      });

      it("opens a directory that matches the project root with --add", async function () {
        await scenario.open(parseCommandLine(["--add", "a"]));
        scenario.assert("[_ _] [a _]");
      });

      it("opens a file outside the project root with --add", async function () {
        await scenario.open(parseCommandLine(["--add", "b/2.md"]));
        scenario.assert("[_ _] [a 2.md]");
      });

      it("opens a directory other than the project root with --add", async function () {
        await scenario.open(parseCommandLine(["--add", "b"]));
        scenario.assert("[_ _] [a,b _]");
      });

      it("opens a file within the project root with --new-window", async function () {
        await scenario.open(parseCommandLine(["--new-window", "a/1.md"]));
        scenario.assert("[_ 1.md] [a _]");
      });

      it("opens a directory that matches the project root with --new-window", async function () {
        await scenario.open(parseCommandLine(["--new-window", "a"]));
        scenario.assert("[a _] [a _]");
      });

      it("opens a file outside the project root with --new-window", async function () {
        await scenario.open(parseCommandLine(["--new-window", "b/2.md"]));
        scenario.assert("[_ 2.md] [a _]");
      });

      it("opens a directory other than the project root with --new-window", async function () {
        await scenario.open(parseCommandLine(["--new-window", "b"]));
        scenario.assert("[b _] [a _]");
      });
    });

    describe("--wait", function () {
      it("kills the specified pid after a newly-opened window is closed", async function () {
        const [w0] = await scenario.launch(
          parseCommandLine(["--new-window", "--wait", "--pid", "101"]),
        );
        const w1 = await scenario.open(
          parseCommandLine(["--new-window", "--wait", "--pid", "202"]),
        );

        assert.equal(scenario.killedPids.length, 0);

        w0.browserWindow.emit("closed");
        assert.deepEqual(scenario.killedPids, [101]);

        w1.browserWindow.emit("closed");
        assert.deepEqual(scenario.killedPids, [101, 202]);
      });

      it("kills the specified pid after all newly-opened files in an existing window are closed", async function () {
        const [w] = await scenario.launch(parseCommandLine(["--new-window", "a"]));
        const app = scenario.getApplication(0);
        await scenario.open(
          parseCommandLine(["--add", "--wait", "--pid", "303", "a/1.md", "b/2.md"]),
        );
        scenario.assert("[a 1.md,2.md]");

        assert.equal(scenario.killedPids.length, 0);

        app.windowDidClosePathWithWaitSession(w, scenario.convertEditorPath("b/2.md"));
        assert.equal(scenario.killedPids.length, 0);
        app.windowDidClosePathWithWaitSession(w, scenario.convertEditorPath("a/1.md"));
        assert.deepEqual(scenario.killedPids, [303]);
        assert.equal(app.waitSessionsByWindow.has(w), false);
      });

      it("kills the specified pid after a newly-opened directory in an existing window is closed", async function () {
        const [w] = await scenario.launch(parseCommandLine(["--new-window", "a"]));
        await scenario.open(parseCommandLine(["--add", "--wait", "--pid", "404", "b"]));
        scenario.assert("[a,b _]");

        assert.equal(scenario.killedPids.length, 0);

        scenario
          .getApplication(0)
          .windowDidClosePathWithWaitSession(w, scenario.convertRootPath("b"));
        assert.deepEqual(scenario.killedPids, [404]);
      });

      it("releases concurrent waiters in one window as their files or the window close", async function () {
        const windowPid = 500;
        const singleFilePids = [501, 502, 503, 504, 505, 506];
        const twoFilePids = [507, 508, 509, 510, 511, 512];
        const [window] = await scenario.launch(
          parseCommandLine(["--new-window", "--wait", "--pid", String(windowPid)]),
        );
        const app = scenario.getApplication(0);
        const closeListenerCount = window.browserWindow.listenerCount("closed");

        const openedWindows = await Promise.all([
          ...singleFilePids.map((pid) =>
            scenario.open(parseCommandLine(["--wait", "--pid", String(pid), "a/1.md"])),
          ),
          ...twoFilePids.map((pid) =>
            scenario.open(parseCommandLine(["--wait", "--pid", String(pid), "a/1.md", "b/2.md"])),
          ),
        ]);

        assert.equal(
          openedWindows.every((openedWindow) => openedWindow === window),
          true,
        );
        scenario.assert("[_ 1.md,2.md]");
        assert.equal(scenario.killedPids.length, 0);
        assert.strictEqual(window.browserWindow.listenerCount("closed"), closeListenerCount);

        app.windowDidClosePathWithWaitSession(window, scenario.convertEditorPath("a/1.md"));
        assert.deepEqual(
          scenario.killedPids.toSorted((a, b) => a - b),
          singleFilePids,
        );

        window.close();
        assert.deepEqual(
          scenario.killedPids.toSorted((a, b) => a - b),
          [windowPid, ...singleFilePids, ...twoFilePids],
        );
      });
    });

    describe("lumine:// URLs", function () {
      describe("with a package-name host", function () {
        it("routes a URI away from a closing window", async function () {
          const [closing] = await scenario.launch(parseCommandLine(["a"]));
          const app = scenario.getApplication(0);
          app.packages = { getAvailablePackageMetadata: () => [] };
          closing.closing = true;
          const uri = "lumine://package-without-url-main/after-close";

          const [opened] = await scenario.open(parseCommandLine([uri]));
          assert.notStrictEqual(opened, closing);
          assert.equal(closing.sendURIMessage.mock.callCount(), 0);
          opened.emit("window:loaded");
          assert.ok(opened.sendURIMessage.mock.calls.some((call) => call.arguments[0] === uri));
        });

        it("retargets a URI if the selected window refuses it while closing", async function (t) {
          const [closing] = await scenario.launch(parseCommandLine(["a"]));
          const app = scenario.getApplication(0);
          app.packages = { getAvailablePackageMetadata: () => [] };
          closing.sendURIMessage = t.mock.fn(async () => {
            closing.closing = true;
            return false;
          });
          closing.focus.mock.resetCalls();
          const uri = "lumine://package-without-url-main/after-close";

          const [opened] = await scenario.open(parseCommandLine([uri]));
          assert.notStrictEqual(opened, closing);
          assert.equal(closing.focus.mock.callCount(), 0);
          opened.emit("window:loaded");
          assert.ok(opened.sendURIMessage.mock.calls.some((call) => call.arguments[0] === uri));
        });

        it("loads the package's urlMain in a new window", async function () {
          await scenario.launch({});

          const app = scenario.getApplication(0);
          app.packages = {
            getAvailablePackageMetadata: () => [
              { name: "package-with-url-main", urlMain: "some/url-main" },
            ],
            resolvePackagePath: () => path.resolve("packages/package-with-url-main"),
          };

          const [w1, w2] = await scenario.open(
            parseCommandLine([
              "lumine://package-with-url-main/test1",
              "lumine://package-with-url-main/test2",
            ]),
          );

          assert.strictEqual(
            w1.loadSettings.windowInitializationScript,
            path.resolve("packages/package-with-url-main/some/url-main"),
          );
          assert.strictEqual(w1.loadSettings.urlToOpen, "lumine://package-with-url-main/test1");

          assert.strictEqual(
            w2.loadSettings.windowInitializationScript,
            path.resolve("packages/package-with-url-main/some/url-main"),
          );
          assert.strictEqual(w2.loadSettings.urlToOpen, "lumine://package-with-url-main/test2");
        });

        it("sends a URI message to the most recently focused non-spec window", async function () {
          const [w0] = await scenario.launch({});
          const w1 = await scenario.open(parseCommandLine(["--new-window"]));
          const w2 = await scenario.open(parseCommandLine(["--new-window"]));
          const w3 = await scenario.open(parseCommandLine(["--test", "a/1.md"]));

          const app = scenario.getApplication(0);
          app.packages = {
            getAvailablePackageMetadata: () => [],
          };

          const [uw] = await scenario.open(
            parseCommandLine(["lumine://package-without-url-main/test"]),
          );
          assert.strictEqual(uw, w2);

          assert.ok(
            w2.sendURIMessage.mock.calls.some(
              (call) => call.arguments[0] === "lumine://package-without-url-main/test",
            ),
          );
          assert.strictEqual(w2.focus.mock.callCount(), 2);

          for (const other of [w0, w1, w3]) {
            assert.equal(other.sendURIMessage.mock.callCount(), 0);
          }
        });

        it("creates a new window and sends a URI message to it once it loads", async function () {
          const [w0] = await scenario.launch(parseCommandLine(["--test", "a/1.md"]));

          const app = scenario.getApplication(0);
          app.packages = {
            getAvailablePackageMetadata: () => [],
          };

          const [uw] = await scenario.open(
            parseCommandLine(["lumine://package-without-url-main/test"]),
          );
          assert.notStrictEqual(uw, w0);
          assert.strictEqual(
            uw.loadSettings.windowInitializationScript,
            path.resolve(__dirname, "../../src/app/renderer/initialize-window.js"),
          );

          uw.emit("window:loaded");
          assert.ok(
            uw.sendURIMessage.mock.calls.some(
              (call) => call.arguments[0] === "lumine://package-without-url-main/test",
            ),
          );
        });
      });

      describe('with a "core" host', function () {
        it("routes a new file to its project even when another window has focus", async function () {
          const [owner] = await scenario.launch(parseCommandLine(["a"]));
          const other = await scenario.open(parseCommandLine(["--new-window", "b"]));
          const filename = path.join(scenario.convertRootPath("a"), "new #1.md");
          const uri = `lumine://core/open/file?filename=${encodeURIComponent(filename)}&line=5`;
          const [opened] = await scenario.open(parseCommandLine([uri]));

          assert.strictEqual(opened, owner);
          assert.deepEqual(owner.sendURIMessage.mock.calls[0].arguments, [uri]);
          assert.equal(other.sendURIMessage.mock.callCount(), 0);
        });

        it("chooses the project after resolving parent segments in a core file URI", async function () {
          const [owner] = await scenario.launch(parseCommandLine(["b"]));
          const other = await scenario.open(parseCommandLine(["--new-window", "a"]));
          const filename = [scenario.convertRootPath("a"), "..", "b", "new.md"].join("/");
          const uri = `lumine://core/open/file?filename=${encodeURIComponent(filename)}`;
          const [opened] = await scenario.open(parseCommandLine([uri]));

          assert.strictEqual(opened, owner);
          assert.equal(other.sendURIMessage.mock.callCount(), 0);
          assert.deepEqual(owner.sendURIMessage.mock.calls[0].arguments, [uri]);
        });

        it("ignores missing, empty and ambiguous file arguments before selecting a window", async function () {
          const [owner] = await scenario.launch(parseCommandLine(["a"]));
          for (const query of ["", "filename=", "filename=a&filename=b", "filename=a%00b"]) {
            const [opened] = await scenario.open(
              parseCommandLine([`lumine://core/open/file?${query}`]),
            );
            assert.equal(opened, undefined);
          }
          assert.equal(owner.sendURIMessage.mock.callCount(), 0);
          scenario.assert("[a _]");
        });

        it("sends a URI message to the most recently focused non-spec window that owns the open locations", async function () {
          const [w0] = await scenario.launch(parseCommandLine(["a"]));
          const w1 = await scenario.open(parseCommandLine(["--new-window", "a"]));
          const w2 = await scenario.open(parseCommandLine(["--new-window", "b"]));

          const uri = `lumine://core/open/file?filename=${encodeURIComponent(
            scenario.convertEditorPath("a/1.md"),
          )}`;
          const [uw] = await scenario.open(parseCommandLine([uri]));
          assert.strictEqual(uw, w1);
          assert.ok(w1.sendURIMessage.mock.calls.some((call) => call.arguments[0] === uri));

          for (const other of [w0, w2]) {
            assert.equal(other.sendURIMessage.mock.callCount(), 0);
          }
        });

        it("creates a new window and sends a URI message to it once it loads", async function () {
          const [w0] = await scenario.launch(parseCommandLine(["--test", "a/1.md"]));

          const uri = `lumine://core/open/file?filename=${encodeURIComponent(
            scenario.convertEditorPath("b/2.md"),
          )}`;
          const [uw] = await scenario.open(parseCommandLine([uri]));
          assert.notStrictEqual(uw, w0);

          uw.emit("window:loaded");
          assert.ok(uw.sendURIMessage.mock.calls.some((call) => call.arguments[0] === uri));
        });
      });
    });

    it("opens a file to a specific line number", async function () {
      await scenario.open(parseCommandLine(["a/1.md:10"]));
      scenario.assert("[_ 1.md]");

      const w = scenario.getWindow(0);
      assert.equal(w._locations.length, 1);
      assert.strictEqual(w._locations[0].initialLine, 9);
      assert.equal(w._locations[0].initialColumn, null);
    });

    it("opens a file to a specific line number and column", async function () {
      await scenario.open(parseCommandLine(["b/2.md:12:5"]));
      scenario.assert("[_ 2.md]");

      const w = scenario.getWindow(0);
      assert.equal(w._locations.length, 1);
      assert.strictEqual(w._locations[0].initialLine, 11);
      assert.strictEqual(w._locations[0].initialColumn, 4);
    });

    it("opens a directory with a non-file protocol", async function () {
      await scenario.open(parseCommandLine(["remote://server:3437/some/directory/path"]));

      const w = scenario.getWindow(0);
      assert.equal(w._locations.length, 1);
      assert.strictEqual(w._locations[0].pathToOpen, "remote://server:3437/some/directory/path");
      assert.equal(w._locations[0].exists, false);
      assert.equal(w._locations[0].isDirectory, false);
      assert.equal(w._locations[0].isFile, false);
    });

    for (const [description, input] of [
      ["a trailing separator", (root) => root + path.sep],
      ["parent segments", (root) => root + path.sep + ".." + path.sep + "a" + path.sep],
      ...(process.platform === "win32"
        ? [
            ["a lowercase drive letter", (root) => root[0].toLowerCase() + root.slice(1)],
            ["forward slashes", (root) => root.replaceAll("\\", "/")],
          ]
        : []),
    ]) {
      it(`normalizes an absolute directory path with ${description} before creating the window`, async function () {
        const app = scenario.addApplication();
        const projectRoot = scenario.convertRootPath("a");

        const window = await app.openPaths({
          pathsToOpen: [input(projectRoot)],
          executedFrom: scenario.root,
        });

        assert.strictEqual(window.loadSettings.locationsToOpen[0].pathToOpen, projectRoot);
        assert.equal(window.loadSettings.locationsToOpen[0].isDirectory, true);
        assert.deepEqual(window.projectRoots, [projectRoot]);
        scenario.assert("[a _]");
      });
    }

    it("keeps the selected directory opener when a new window normalizes a trailing separator", async function () {
      const app = scenario.addApplication();
      const root = scenario.convertRootPath("a");
      const directory = root + path.sep;
      const window = await app.openPaths({
        pathsToOpen: [directory],
        opener: "directory-viewer",
        openerPath: directory,
        newWindow: true,
      });

      const [location] = window.loadSettings.locationsToOpen;
      assert.strictEqual(location.pathToOpen, root);
      assert.strictEqual(location.opener, "directory-viewer");
    });

    it("preserves provider URL syntax when opening a directory", async function () {
      const uri = "remote://server:3437/some%20directory/../path/";
      await scenario.open(parseCommandLine([uri]));

      const window = scenario.getWindow(0);
      assert.strictEqual(window.loadSettings.locationsToOpen[0].pathToOpen, uri);
      assert.equal(window.loadSettings.locationsToOpen[0].exists, false);
    });

    it("truncates trailing whitespace and colons", async function () {
      await scenario.open(parseCommandLine(["b/2.md::  "]));
      scenario.assert("[_ 2.md]");

      const w = scenario.getWindow(0);
      assert.equal(w._locations.length, 1);
      assert.equal(w._locations[0].initialLine, null);
      assert.equal(w._locations[0].initialColumn, null);
    });

    it("disregards test windows", async function () {
      await scenario.launch(parseCommandLine(["--test", "b"]));
      await scenario.open(parseCommandLine(["--new-window"]));
      await scenario.open(parseCommandLine(["--test", "c"]));

      await scenario.open(parseCommandLine(["a/1.md"]));

      // Test StubWindows are visible as empty editor windows here.
      scenario.assert("[_ _] [_ 1.md] [_ _]");
    });
  });

  if (process.platform === "darwin" || process.platform === "win32") {
    it("positions new windows at an offset from the previous window", async function () {
      const [w0] = await scenario.launch(parseCommandLine(["a"]));
      w0.setSize(400, 400);
      const d0 = w0.getDimensions();

      const w1 = await scenario.open(parseCommandLine(["b"]));
      const d1 = w1.getDimensions();

      assert.ok(d1.x > d0.x);
      assert.ok(d1.y > d0.y);
    });
  }

  if (process.platform === "darwin") {
    describe("with no windows open", function () {
      let app;

      beforeEach(async function (t) {
        const [w] = await scenario.launch(parseCommandLine([]));

        app = scenario.getApplication(0);
        app.removeWindow(w);
        t.mock.method(app, "promptForPathToOpen", () => {});
        const original = Object.getOwnPropertyDescriptor(global, "lumine");
        t.after(() => {
          if (original) Object.defineProperty(global, "lumine", original);
          else delete global.lumine;
        });
        global.lumine = { workspace: { getActiveTextEditor() {} } };
      });

      for (const [title, event, type] of [
        ["opens a new file", "application:open-file", "file"],
        ["opens a new directory", "application:open-folder", "folder"],
        ["opens a new file or directory", "application:open", "all"],
      ]) {
        it(title, () => {
          app.emit(event);
          assert.deepEqual(app.promptForPathToOpen.mock.calls.at(-1).arguments.slice(0, 2), [
            type,
            { devMode: false, safeMode: false, window: null },
          ]);
        });
      }

      it("reopens a project in a new window", async function () {
        const paths = scenario.convertPaths(["a", "b"]);
        app.emit("application:reopen-project", { paths });

        await conditionPromise(() => app.getAllWindows().length > 0);

        assert.deepEqual(
          app.getAllWindows().map((w) => Array.from(w._rootPaths)),
          [paths],
        );
      });
    });
  }

  describe("existing application re-use", function () {
    let createApplication;

    const version = electron.app.getVersion();

    beforeEach(function () {
      createApplication = async (options) => {
        options.version = version;

        const app = scenario.addApplication(options);
        await app.listenForArgumentsFromNewProcess(options);
        await app.launch(options);
        return app;
      };
    });

    it("creates a new application when no socket is present", async function () {
      const app0 = await LumineApplication.open({ createApplication, version });
      await app0.deleteSocketSecretFile();

      const app1 = await LumineApplication.open({ createApplication, version });
      assert.notEqual(app1, null);
      assert.notStrictEqual(app0, app1);
    });

    it("creates a new application for spec windows", async function () {
      const app0 = await LumineApplication.open({ createApplication, version });

      const app1 = await LumineApplication.open({
        createApplication,
        version,
        ...parseCommandLine(["--test", "a"]),
      });
      assert.notEqual(app1, null);
      assert.notStrictEqual(app0, app1);
    });

    it("sends a request to an existing application when a socket is present", async function () {
      const app0 = await LumineApplication.open({ createApplication, version });
      assert.equal(app0.getAllWindows().length, 1);

      const app1 = await LumineApplication.open({
        createApplication,
        version,
        ...parseCommandLine(["--new-window"]),
      });
      assert.equal(app1, null);
      assert.ok(electron.app.quit.mock.callCount() > 0);

      await conditionPromise(() => app0.getAllWindows().length === 2);
      scenario.assert("[_ _] [_ _]");
    });
  });
});
