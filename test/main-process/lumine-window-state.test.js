const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const nodeFs = require("node:fs");
const os = require("node:os");
const { BrowserWindow, ipcMain, screen } = require("electron");
const LumineWindow = require("../../src/app/main/lumine-window");
const LumineApplication = require("../../src/app/main/lumine-application");
const WindowStateStore = require("../../src/app/main/window-state-store");
const { emitterEventPromise, conditionPromise } = require("../../spec/helpers/async-spec-helpers");
const { createWindowFixture, StubBrowserWindow } = require("../helpers/window-stubs");

describe("LumineWindow", () => {
  let app, service;

  beforeEach((t) => {
    ({ app, service } = createWindowFixture(t));
  });

  describe("persistent state identity", () => {
    it("generates a UUID and exposes it to the renderer", () => {
      const w = new LumineWindow(app, service, {
        browserWindowConstructor: StubBrowserWindow,
      });

      assert.match(w.windowStateId, /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-/);
      assert.equal(w.loadSettings.windowStateId, w.windowStateId);
      assert.equal(w.browserWindow.options.name, `lumine-workspace-${w.windowStateId}`);
      assert.equal(
        w.browserWindow.options.webPreferences.partition,
        `persist:lumine-workspace-${w.windowStateId}`,
      );
      assert.equal(w.browserWindow.options.windowStatePersistence, true);
    });

    it("preserves a restored state identity", () => {
      const windowStateId = "11111111-1111-4111-8111-111111111111";
      const w = new LumineWindow(app, service, {
        browserWindowConstructor: StubBrowserWindow,
        windowStateId,
      });

      assert.equal(w.windowStateId, windowStateId);
      assert.equal(w.getLoadSettingsForRenderer().windowStateId, windowStateId);
    });

    it("inherits native geometry without inheriting the document or browser storage identity", () => {
      const windowGeometryId = "11111111-1111-4111-8111-111111111111";
      const w = new LumineWindow(app, service, {
        browserWindowConstructor: StubBrowserWindow,
        windowGeometryId,
      });

      assert.equal(w.windowGeometryId, windowGeometryId);
      assert.notEqual(w.windowStateId, windowGeometryId);
      assert.equal(w.browserWindow.options.name, `lumine-workspace-${windowGeometryId}`);
      assert.equal(w.getLoadSettingsForRenderer().windowStateId, w.windowStateId);
      assert.equal(
        w.browserWindow.options.webPreferences.partition,
        `persist:lumine-workspace-${w.windowStateId}`,
      );
    });

    it("ignores invalid geometry identities", () => {
      const w = new LumineWindow(app, service, {
        browserWindowConstructor: StubBrowserWindow,
        windowGeometryId: "invalid",
      });

      assert.equal(w.windowGeometryId, w.windowStateId);
      assert.equal(w.browserWindow.options.name, `lumine-workspace-${w.windowStateId}`);
    });

    it("restores core geometry when ready to show and retires its tracker after closing", async (t) => {
      const bounds = { x: 120, y: 80, width: 900, height: 700 };
      const events = [];
      const state = {
        restore: () => events.push("restore"),
        freeze: () => events.push("freeze"),
        dispose: () => events.push("dispose"),
      };
      app.windowStateStore = {
        getWindowOptions: () => bounds,
        track: t.mock.fn(() => state),
      };
      const w = new LumineWindow(app, service, {
        browserWindowConstructor: StubBrowserWindow,
        windowDimensions: { x: 10, y: 20, width: 400, height: 300 },
      });
      const nativeWindow = w.browserWindow;
      nativeWindow.show = () => events.push("show");
      w.preserveFocus = true;
      assert.equal(w.windowStateName, `lumine-workspace-${w.windowGeometryId}`);
      assert.equal(w.windowState, state);
      const tracked = app.windowStateStore.track.mock.calls;
      assert.equal(tracked.length, 1);
      assert.equal(tracked[0].arguments[0], nativeWindow);
      assert.deepEqual(tracked[0].arguments.slice(1), [w.windowStateName]);
      assert.deepEqual(
        Object.fromEntries(Object.keys(bounds).map((key) => [key, nativeWindow.options[key]])),
        bounds,
      );
      assert.equal(nativeWindow.options.windowStatePersistence, false);
      assert.deepEqual(events, []);

      LumineApplication.prototype.showWindow.call(app, w);

      // Restore after showing to avoid a hidden-maximize event on macOS.
      assert.deepEqual(events, ["show", "restore"]);
      const event = { preventDefault: t.mock.fn() };
      w.unloadApproved = true;
      nativeWindow.emit("close", event);
      assert.deepEqual(events, ["show", "restore", "freeze"]);
      assert.equal(event.preventDefault.mock.callCount(), 0);
      nativeWindow.emit("closed");
      await w.closedPromise;
      assert.deepEqual(events, ["show", "restore", "freeze", "dispose"]);
    });

    it("does not close a destroyed window again when native teardown settles a pending quit", async (t) => {
      const w = new LumineWindow(app, service, {
        browserWindowConstructor: StubBrowserWindow,
      });
      const native = w.browserWindow;
      native.hide = t.mock.fn();
      native.close = t.mock.fn();
      const preparing = w.prepareToUnload({ reason: "close" });
      w.commitUnload(w.unloadRequest.id);
      // The timeout can destroy the native window before the renderer replies.
      native.destroy();
      native.emit("closed");
      assert.equal(await preparing, true);
      w.close();
      await w.closedPromise;
      assert.equal(native.close.mock.callCount(), 0);
    });

    it("freezes committed geometry before concealing the window", async () => {
      const events = [];
      const state = {
        restore: () => events.push("restore"),
        freeze: () => events.push("freeze"),
        dispose: () => events.push("dispose"),
      };
      app.windowStateStore = {
        getWindowOptions() {},
        track: () => state,
      };
      const w = new LumineWindow(app, service, {
        browserWindowConstructor: StubBrowserWindow,
      });
      w.browserWindow.hide = () => events.push("hide");
      const preparing = w.prepareToUnload({ reason: "close" });
      const id = w.unloadRequest.id;
      assert.deepEqual(events, []);

      w.commitUnload(id);

      assert.deepEqual(events, ["freeze", "hide"]);
      ipcMain.emit(
        "did-prepare-to-unload",
        { sender: w.browserWindow.webContents },
        {
          id,
          approved: true,
        },
      );
      assert.equal(await preparing, true);
      w.browserWindow.emit("closed");
      await w.closedPromise;
    });

    for (const mode of ["isSpec", "headless", "offscreen"]) {
      it(`does not persist geometry in ${mode} windows`, (t) => {
        app.windowStateStore = {
          getWindowOptions: t.mock.fn(),
          clear: t.mock.fn(),
          track: t.mock.fn(),
        };
        const w = new LumineWindow(app, service, {
          browserWindowConstructor: StubBrowserWindow,
          [mode]: true,
          clearWindowState: true,
        });
        assert.equal(w.browserWindow.options.name, undefined);
        assert.equal(w.browserWindow.options.windowStatePersistence, undefined);
        assert.equal(
          w.browserWindow.options.webPreferences.partition.startsWith("persist:"),
          false,
        );
        assert.equal(app.windowStateStore.getWindowOptions.mock.callCount(), 0);
        assert.equal(app.windowStateStore.clear.mock.callCount(), 0);
        assert.equal(app.windowStateStore.track.mock.callCount(), 0);
      });
    }

    it("clears a restored native identity before constructing its replacement", () => {
      const windowStateId = "11111111-1111-4111-8111-111111111111";
      const windowGeometryId = "22222222-2222-4222-8222-222222222222";
      const cleared = [];
      class ResetWindow extends StubBrowserWindow {
        static clearPersistedState(name) {
          cleared.push(name);
        }
        constructor(options) {
          assert.deepEqual(cleared, [options.name]);
          super(options);
        }
      }
      const w = new LumineWindow(app, service, {
        browserWindowConstructor: ResetWindow,
        windowStateId,
        windowGeometryId,
        clearWindowState: true,
      });
      assert.equal(w.browserWindow.options.name, `lumine-workspace-${windowGeometryId}`);
    });

    it("gives native restoration precedence over explicit initial geometry", () => {
      const w = new LumineWindow(app, service, {
        browserWindowConstructor: StubBrowserWindow,
        windowDimensions: { x: 120, y: 240, width: 960, height: 720 },
      });
      const { x, y, width, height, windowStatePersistence } = w.browserWindow.options;
      assert.deepEqual({ x, y, width, height }, { x: 120, y: 240, width: 960, height: 720 });
      assert.equal(windowStatePersistence, true);
    });

    it("restores and clears geometry through Electron after the named native window closes", async () => {
      const name = `lumine-state-spec-${require("node:crypto").randomUUID()}`;
      const { windowStateOptions } = require("../../src/app/main/window-state-persistence");
      let nativeWindow;
      try {
        nativeWindow = new BrowserWindow({
          ...windowStateOptions(name, { enabled: true }, BrowserWindow),
          show: false,
          x: 120,
          y: 100,
          width: 720,
          height: 540,
        });
        const saved = nativeWindow.getNormalBounds();
        const closed = emitterEventPromise(nativeWindow, "closed");
        nativeWindow.close();
        await closed;
        await new Promise(setImmediate);

        nativeWindow = new BrowserWindow({
          ...windowStateOptions(name, { enabled: true }, BrowserWindow),
          show: false,
          width: 320,
          height: 240,
        });
        assert.deepEqual(nativeWindow.getNormalBounds(), saved);
        const restoredClosed = emitterEventPromise(nativeWindow, "closed");
        nativeWindow.close();
        await restoredClosed;
        await new Promise(setImmediate);

        nativeWindow = new BrowserWindow({
          ...windowStateOptions(name, { enabled: true, clear: true }, BrowserWindow),
          show: false,
          width: 640,
          height: 480,
        });
        const reset = nativeWindow.getSize();
        assert.deepEqual(reset, [640, 480]);
      } finally {
        if (nativeWindow && !nativeWindow.isDestroyed()) nativeWindow.destroy();
        BrowserWindow.clearPersistedState(name);
      }
    });

    it("keeps immediate mode and bounds changes through committed close and native reopening", async () => {
      const directory = nodeFs.mkdtempSync(path.join(os.tmpdir(), "lumine-window-geometry-"));
      const windowGeometryId = require("node:crypto").randomUUID();
      const area = screen.getPrimaryDisplay().workArea;
      const rectangle = (inset, size) => ({
        x: area.x + Math.floor(area.width * inset),
        y: area.y + Math.floor(area.height * inset),
        width: Math.floor(area.width * size),
        height: Math.floor(area.height * size),
      });
      class GeometryWindow extends BrowserWindow {
        loadURL() {
          return super.loadURL("about:blank");
        }
      }
      let window;
      const open = async () => {
        app.windowStateStore = new WindowStateStore({ directory, displayService: screen });
        window = new LumineWindow(app, service, {
          browserWindowConstructor: GeometryWindow,
          windowGeometryId,
          resourcePath: path.resolve(__dirname, "../.."),
          windowDimensions: rectangle(0.1, 0.5),
        });
        await emitterEventPromise(window.browserWindow.webContents, "did-finish-load");
        window.preserveFocus = true;
        const shown = emitterEventPromise(window.browserWindow, "show");
        const restored = app.windowStateStore.read(window.windowStateName)?.maximized
          ? emitterEventPromise(window.browserWindow, "maximize")
          : Promise.resolve();
        LumineApplication.prototype.showWindow.call(app, window);
        // A normal saved mode also applies after the native show callback unwinds.
        await shown;
        await new Promise(setImmediate);
        await restored;
      };
      const close = async () => {
        const preparing = window.prepareToUnload({ reason: "close" });
        const id = window.unloadRequest.id;
        window.commitUnload(id);
        ipcMain.emit(
          "did-prepare-to-unload",
          { sender: window.browserWindow.webContents },
          {
            id,
            approved: true,
          },
        );
        assert.equal(await preparing, true);
        window.close();
        await window.closedPromise;
        // Native names are released after the closed callback returns.
        await new Promise(setImmediate);
      };
      try {
        await open();
        const originalBounds = window.browserWindow.getNormalBounds();
        const maximized = emitterEventPromise(window.browserWindow, "maximize");
        window.maximize();
        await maximized;
        await close();

        await open();
        await conditionPromise(() => window.isMaximized(), "restored maximized geometry");
        // Native backends can report the work area while maximized. The core
        // snapshot retains the normal rectangle until it is presented again.
        assert.deepEqual(app.windowStateStore.read(window.windowStateName).bounds, originalBounds);
        const unmaximized = emitterEventPromise(window.browserWindow, "unmaximize");
        window.unmaximize();
        await unmaximized;
        await close();

        await open();
        assert.equal(window.isMaximized(), false);
        assert.deepEqual(window.browserWindow.getNormalBounds(), originalBounds);
        const changedBounds = rectangle(0.15, 0.55);
        window.browserWindow.setBounds(changedBounds);
        await conditionPromise(() => {
          const actual = window.browserWindow.getNormalBounds();
          return Object.keys(changedBounds).every((key) => actual[key] === changedBounds[key]);
        }, "native normal bounds changed");
        await close();

        await open();
        assert.equal(window.isMaximized(), false);
        assert.deepEqual(window.browserWindow.getNormalBounds(), changedBounds);
        await close();
      } finally {
        if (window && !window.browserWindow.isDestroyed()) {
          window.windowState?.freeze();
          window.browserWindow.destroy();
          await window.closedPromise;
        }
        BrowserWindow.clearPersistedState(`lumine-workspace-${windowGeometryId}`);
        nodeFs.rmSync(directory, { recursive: true });
      }
    });

    it("preserves browser storage for the same desktop identity and isolates another identity", async () => {
      const crypto = require("node:crypto");
      const fixture = nodeFs.mkdtempSync(path.join(os.tmpdir(), "lumine-window-storage-"));
      const file = path.join(fixture, "index.html");
      nodeFs.writeFileSync(file, "<!doctype html><title>Window storage</title>");
      class StorageWindow extends BrowserWindow {
        loadURL() {
          return super.loadFile(file);
        }
      }
      const register = app.registerLumineWindow.bind(app);
      app.registerLumineWindow = (window) => {
        register(window);
        LumineApplication.prototype.registerLumineWindow.call(app, window);
      };
      const remove = app.removeWindow;
      app.removeWindow = (window) => {
        LumineApplication.prototype.unregisterLumineWindow.call(app, window);
        remove(window);
      };
      let window;
      const open = async (windowStateId) => {
        window = new LumineWindow(app, service, {
          browserWindowConstructor: StorageWindow,
          windowStateId,
          resourcePath: path.resolve(__dirname, "../.."),
        });
        await emitterEventPromise(window.browserWindow.webContents, "did-finish-load");
        return window.browserWindow.webContents;
      };
      const close = async () => {
        window.browserWindow.destroy();
        await window.closedPromise;
        assert.equal(window.resourceProtocol, null);
        await new Promise(setImmediate);
      };
      const identity = crypto.randomUUID();
      try {
        const first = await open(identity);
        await first.executeJavaScript('localStorage.setItem("session-cache", "retained")');
        await close();
        const reopened = await open(identity);
        assert.equal(
          await reopened.executeJavaScript('localStorage.getItem("session-cache")'),
          "retained",
        );
        await close();
        const independent = await open(crypto.randomUUID());
        assert.equal(
          await independent.executeJavaScript('localStorage.getItem("session-cache")'),
          null,
        );
        await close();
      } finally {
        if (window && !window.browserWindow.isDestroyed()) await close();
        nodeFs.rmSync(fixture, { recursive: true });
      }
    });
  });

  describe("project root tracking", () => {
    it("reserves the initial editor only for a directory with an explicit viewer", () => {
      for (const opener of [undefined, "project-folder", "folder-viewer"]) {
        const w = new LumineWindow(app, service, {
          browserWindowConstructor: StubBrowserWindow,
          locationsToOpen: [{ pathToOpen: "directory", isDirectory: true, opener }],
        });
        assert.deepEqual(w.projectRoots, ["directory"]);
        assert.equal(w.loadSettings.hasOpenFiles, opener === "folder-viewer");
      }
    });

    it("knows when it has no roots", () => {
      const w = new LumineWindow(app, service, {
        browserWindowConstructor: StubBrowserWindow,
      });
      assert.equal(w.hasProjectPaths(), false);
    });

    it("is initialized from directories in the initial locationsToOpen", () => {
      const locationsToOpen = [
        { pathToOpen: "file.txt", exists: true, isFile: true },
        { pathToOpen: "directory0", exists: true, isDirectory: true },
        { pathToOpen: "directory1", exists: true, isDirectory: true },
        { pathToOpen: "new-file.txt" },
        { pathToOpen: null },
      ];

      const w = new LumineWindow(app, service, {
        browserWindowConstructor: StubBrowserWindow,
        locationsToOpen,
      });

      assert.deepEqual(w.projectRoots, ["directory0", "directory1"]);
      assert.equal(w.loadSettings.hasOpenFiles, true);
      assert.deepEqual(w.loadSettings.initialProjectRoots, ["directory0", "directory1"]);
      assert.equal(w.hasProjectPaths(), true);
    });

    it("is updated synchronously by openLocations", async () => {
      const locationsToOpen = [
        { pathToOpen: "file.txt", isFile: true },
        { pathToOpen: "directory1", isDirectory: true },
        { pathToOpen: "directory0", isDirectory: true },
        { pathToOpen: "directory0", isDirectory: true },
        { pathToOpen: "new-file.txt" },
      ];

      const w = new LumineWindow(app, service, {
        browserWindowConstructor: StubBrowserWindow,
      });
      assert.deepEqual(w.projectRoots, []);

      const promise = w.openLocations(locationsToOpen);
      assert.deepEqual(w.projectRoots, ["directory0", "directory1"]);
      assert.deepEqual(w.loadSettings.initialProjectRoots, ["directory0", "directory1"]);
      assert.equal(w.loadSettings.hasOpenFiles, true);
      w.resolveLoadedPromise();
      await promise;
    });

    it("retains pending files when another launch adds only project roots", async () => {
      const w = new LumineWindow(app, service, {
        browserWindowConstructor: StubBrowserWindow,
        locationsToOpen: [{ pathToOpen: "file.txt", isFile: true }],
      });

      const promise = w.openLocations([{ pathToOpen: "directory0", isDirectory: true }]);

      assert.deepEqual(w.loadSettings.initialProjectRoots, ["directory0"]);
      assert.equal(w.loadSettings.hasOpenFiles, true);
      w.resolveLoadedPromise();
      await promise;
    });

    it("is updated by setProjectRoots", () => {
      const locationsToOpen = [{ pathToOpen: "directory0", exists: true, isDirectory: true }];

      const w = new LumineWindow(app, service, {
        browserWindowConstructor: StubBrowserWindow,
        locationsToOpen,
      });
      assert.deepEqual(w.projectRoots, ["directory0"]);
      assert.deepEqual(w.loadSettings.initialProjectRoots, ["directory0"]);

      w.setProjectRoots(["directory1", "directory0", "directory2"]);
      assert.deepEqual(w.projectRoots, ["directory0", "directory1", "directory2"]);
      assert.deepEqual(w.loadSettings.initialProjectRoots, [
        "directory0",
        "directory1",
        "directory2",
      ]);
    });

    it("never reports that it owns the empty path", () => {
      const locationsToOpen = [
        { pathToOpen: "directory0", exists: true, isDirectory: true },
        { pathToOpen: "directory1", exists: true, isDirectory: true },
        { pathToOpen: null },
      ];

      const w = new LumineWindow(app, service, {
        browserWindowConstructor: StubBrowserWindow,
        locationsToOpen,
      });
      assert.equal(w.containsLocation({ pathToOpen: null }), false);
    });

    it("discovers an exact path match", () => {
      const locationsToOpen = [
        { pathToOpen: "directory0", exists: true, isDirectory: true },
        { pathToOpen: "directory1", exists: true, isDirectory: true },
      ];
      const w = new LumineWindow(app, service, {
        browserWindowConstructor: StubBrowserWindow,
        locationsToOpen,
      });

      assert.equal(w.containsLocation({ pathToOpen: "directory0" }), true);
      assert.equal(w.containsLocation({ pathToOpen: "directory2" }), false);
    });

    it("discovers the path of a file within any project root", () => {
      const locationsToOpen = [
        { pathToOpen: "directory0", exists: true, isDirectory: true },
        { pathToOpen: "directory1", exists: true, isDirectory: true },
      ];
      const w = new LumineWindow(app, service, {
        browserWindowConstructor: StubBrowserWindow,
        locationsToOpen,
      });

      assert.equal(
        w.containsLocation({
          pathToOpen: path.join("directory0/file-0.txt"),
          exists: true,
          isFile: true,
        }),
        true,
      );
      assert.equal(
        w.containsLocation({
          pathToOpen: path.join("directory0/deep/file-0.txt"),
          exists: true,
          isFile: true,
        }),
        true,
      );
      assert.equal(
        w.containsLocation({
          pathToOpen: path.join("directory2/file-9.txt"),
          exists: true,
          isFile: true,
        }),
        false,
      );
      assert.equal(
        w.containsLocation({
          pathToOpen: path.join("directory2/deep/file-9.txt"),
          exists: true,
          isFile: true,
        }),
        false,
      );
    });

    it("reports that it owns nonexistent paths within a project root", () => {
      const locationsToOpen = [
        { pathToOpen: "directory0", exists: true, isDirectory: true },
        { pathToOpen: "directory1", exists: true, isDirectory: true },
      ];
      const w = new LumineWindow(app, service, {
        browserWindowConstructor: StubBrowserWindow,
        locationsToOpen,
      });

      assert.equal(
        w.containsLocation({
          pathToOpen: path.join("directory0/file-1.txt"),
          exists: false,
        }),
        true,
      );
      assert.equal(
        w.containsLocation({
          pathToOpen: path.join("directory1/subdir/file-0.txt"),
          exists: false,
        }),
        true,
      );
    });

    it("never reports that it owns directories within a project root", () => {
      const locationsToOpen = [
        { pathToOpen: "directory0", exists: true, isDirectory: true },
        { pathToOpen: "directory1", exists: true, isDirectory: true },
      ];
      const w = new LumineWindow(app, service, {
        browserWindowConstructor: StubBrowserWindow,
        locationsToOpen,
      });

      assert.equal(
        w.containsLocation({
          pathToOpen: path.join("directory0/subdir-0"),
          exists: true,
          isDirectory: true,
        }),
        false,
      );
    });

    it("checks a full list of paths and reports if it owns all of them", () => {
      const locationsToOpen = [
        { pathToOpen: "directory0", exists: true, isDirectory: true },
        { pathToOpen: "directory1", exists: true, isDirectory: true },
      ];
      const w = new LumineWindow(app, service, {
        browserWindowConstructor: StubBrowserWindow,
        locationsToOpen,
      });

      assert.equal(
        w.containsLocations([
          { pathToOpen: "directory0" },
          {
            pathToOpen: path.join("directory1/file-0.txt"),
            exists: true,
            isFile: true,
          },
        ]),
        true,
      );
      assert.equal(
        w.containsLocations([{ pathToOpen: "directory2" }, { pathToOpen: "directory0" }]),
        false,
      );
      assert.equal(
        w.containsLocations([{ pathToOpen: "directory2" }, { pathToOpen: "directory1" }]),
        false,
      );
    });
  });
});
