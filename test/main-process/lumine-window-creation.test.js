const { describe, it, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const nodeFs = require("node:fs");
const os = require("node:os");
const dedent = require("dedent");
const LumineWindow = require("../../src/app/main/lumine-window");
const { scanBundledPackageNames } = require("../../src/packages/bundled-packages");
const { emitterEventPromise, conditionPromise } = require("../../spec/helpers/async-spec-helpers");
const {
  createWindowFixture,
  StubBrowserWindow,
  removeDirectoryLink,
} = require("../helpers/window-stubs");

describe("LumineWindow", () => {
  let app, service;

  beforeEach((t) => {
    ({ app, service } = createWindowFixture(t));
  });

  describe("creating a real window", () => {
    let resourcePath, windowInitializationScript, lumineHome, browserWindow;
    let original, extraWindows, devPackageLinks;

    beforeEach(async () => {
      browserWindow = null;
      lumineHome = null;
      extraWindows = new Set();
      devPackageLinks = [];
      original = {
        LUMINE_HOME: process.env.LUMINE_HOME,
        LUMINE_DISABLE_SHELLING_OUT_FOR_ENVIRONMENT:
          process.env.LUMINE_DISABLE_SHELLING_OUT_FOR_ENVIRONMENT,
      };

      resourcePath = path.resolve(__dirname, "../..");

      windowInitializationScript = require.resolve(
        path.join(resourcePath, "src/app/renderer/initialize-window"),
      );

      lumineHome = await nodeFs.promises.mkdtemp(path.join(os.tmpdir(), "launch-"));
      const packagesDevPath = path.join(lumineHome, "packages-dev");
      nodeFs.mkdirSync(packagesDevPath);
      for (const packageName of scanBundledPackageNames(resourcePath)) {
        const workspacePackagePath = path.resolve(resourcePath, "..", packageName);
        if (!nodeFs.existsSync(path.join(workspacePackagePath, "package.json"))) continue;

        const linkPath = path.join(packagesDevPath, packageName);
        nodeFs.symlinkSync(
          workspacePackagePath,
          linkPath,
          process.platform === "win32" ? "junction" : "dir",
        );
        devPackageLinks.push(linkPath);
      }

      const config = dedent`
        '*':
          about:
            showOnStartup: false
      `;
      await nodeFs.promises.writeFile(path.join(lumineHome, "config.cson"), config, "utf8");

      process.env.LUMINE_HOME = lumineHome;
      process.env.LUMINE_DISABLE_SHELLING_OUT_FOR_ENVIRONMENT = "true";
    });

    afterEach(async () => {
      // Unload the editor first — it flushes state to LUMINE_HOME — then take
      // the renderer down, so the watcher and storage handles it holds under
      // that directory are released before the rm below has to fight them.
      // Destroying the runner's last window is safe: the main-process test
      // bootstrap subscribes `window-all-closed`, so Electron's default
      // quit-on-last-window cannot take the runner down mid-suite.
      try {
        const testWindows = new Set([browserWindow, ...extraWindows]);
        for (const testWindow of testWindows) {
          if (!testWindow || testWindow.isDestroyed()) continue;
          if (!testWindow.webContents.isCrashed()) {
            const owner = app.windows.find((window) => window.browserWindow === testWindow);
            if (owner) await owner.prepareToUnload({ reason: "close" });
          }
          testWindow.destroy();
        }
        await Promise.all(app.windows.map((window) => app.releaseFileWatchSession(window)));
      } finally {
        for (const [key, value] of Object.entries(original)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
      if (lumineHome) {
        // Never let a recursive cleanup traverse a package-dev junction into
        // its working tree. Remove every reparse point explicitly first.
        for (const linkPath of devPackageLinks) removeDirectoryLink(linkPath);
        // The renderer is gone, but the OS releases a dead process's handles
        // asynchronously — on Windows especially — so retry rather than wait
        // a fixed grace.
        await nodeFs.promises.rm(lumineHome, {
          recursive: true,
          force: true,
          maxRetries: 20,
          retryDelay: 100,
        });
      }
    });

    it("creates a real, properly configured BrowserWindow", async () => {
      const w = new LumineWindow(app, service, {
        resourcePath,
        windowInitializationScript,
        devMode: true,
        headless: true,
        extra: "extra-load-setting",
      });
      ({ browserWindow } = w);

      assert.equal(browserWindow.isVisible(), false);
      assert.equal(browserWindow.getTitle().startsWith("Lumine"), true);

      const settings = w.getLoadSettingsForRenderer();
      assert.equal(settings.userSettings, "stub-config");
      assert.equal(settings.extra, "extra-load-setting");
      assert.equal(settings.resourcePath, resourcePath);
      assert.equal(settings.lumineHome, lumineHome);
      assert.equal(settings.devMode, true);
      assert.equal(settings.safeMode, false);
      assert.equal(settings.clearWindowState, false);

      await emitterEventPromise(browserWindow, "ready-to-show");
      await w.getLoadedPromise();

      const contents = browserWindow.webContents;
      assert.equal(contents.getURL(), "lumine-app://editor/static/index.html");
      assert.equal(await contents.executeJavaScript("crossOriginIsolated"), true);
      // Audits.enable replays issues collected during Node bootstrap, before
      // the editor's first script could have observed a deprecation.
      const issues = [];
      contents.debugger.attach("1.3");
      try {
        contents.debugger.on("message", (_, method, params) => {
          if (method !== "Audits.issueAdded") return;
          const { code, details } = params.issue;
          if (
            code === "SharedArrayBufferIssue" ||
            details.deprecationIssueDetails?.type === "SharedArrayBufferConstructedWithoutIsolation"
          )
            issues.push(params.issue);
        });
        await contents.debugger.sendCommand("Audits.enable");
        assert.deepEqual(issues, []);
      } finally {
        contents.debugger.detach();
      }
    });

    for (const existingAssets of [false, true]) {
      it(`serves user assets through the normal application document with ${existingAssets ? "an existing" : "a fresh"} assets directory`, async () => {
        const assetsPath = path.join(lumineHome, "assets");
        if (existingAssets) {
          nodeFs.mkdirSync(assetsPath);
          nodeFs.writeFileSync(path.join(assetsPath, "probe.txt"), "native asset");
        }
        const w = new LumineWindow(app, service, {
          resourcePath,
          windowInitializationScript,
          devMode: true,
          headless: true,
        });
        browserWindow = w.browserWindow;
        await w.getLoadedPromise();
        assert.equal(nodeFs.statSync(assetsPath).isDirectory(), true);
        nodeFs.writeFileSync(path.join(assetsPath, "probe.txt"), "native asset");
        nodeFs.writeFileSync(
          path.join(assetsPath, "probe.svg"),
          '<svg xmlns="http://www.w3.org/2000/svg" width="3" height="5"></svg>',
        );
        nodeFs.writeFileSync(
          path.join(assetsPath, "probe.css"),
          ".native-asset-probe { --native-asset-probe: loaded; }",
        );
        nodeFs.copyFileSync(
          path.join(resourcePath, "static", "icons", "octicons.woff"),
          path.join(assetsPath, "probe.woff"),
        );
        const assetURL = "lumine-assets://local/probe.txt";
        const diagnostic = {};
        try {
          diagnostic.main = await (await browserWindow.webContents.session.fetch(assetURL)).text();
        } catch (error) {
          diagnostic.main = error.message;
        }
        diagnostic.renderer = await browserWindow.webContents.executeJavaScript(
          `fetch(${JSON.stringify(assetURL)}).then(response => response.text()).catch(error => error.message)`,
        );
        assert.deepEqual(diagnostic, { main: "native asset", renderer: "native asset" });
        const rendered = await browserWindow.webContents.executeJavaScript(`(async () => {
        const root = "lumine-assets://local/";
        const image = new Image();
        const imageReady = new Promise((resolve, reject) => {
          image.onload = resolve;
          image.onerror = () => reject(new Error("Native image failed to load"));
        });
        image.src = root + "probe.svg";
        const font = new FontFace("LumineNativeAssetProbe", "url(" + root + "probe.woff)");
        const link = document.createElement("link");
        link.rel = "stylesheet";
        link.href = root + "probe.css";
        const stylesheetReady = new Promise((resolve, reject) => {
          link.onload = resolve;
          link.onerror = () => reject(new Error("Native stylesheet failed to load"));
        });
        const probe = document.createElement("div");
        probe.className = "native-asset-probe";
        document.head.append(link);
        document.body.append(probe);
        try {
          await Promise.all([imageReady, font.load(), stylesheetReady]);
          return {
            image: [image.naturalWidth, image.naturalHeight],
            font: font.status,
            stylesheet: getComputedStyle(probe).getPropertyValue("--native-asset-probe").trim(),
          };
        } finally {
          link.remove();
          probe.remove();
        }
      })()`);
        assert.deepEqual(rendered, { image: [3, 5], font: "loaded", stylesheet: "loaded" });
      });
    }

    it("does not hide the focused renderer during a main-process reload", async (t) => {
      const w = new LumineWindow(app, service, {
        resourcePath,
        windowInitializationScript,
        devMode: true,
        headless: true,
      });
      ({ browserWindow } = w);
      await w.getLoadedPromise();
      t.mock.method(browserWindow, "hide");
      // Exercise the focused beforeunload branch without taking native focus
      // from another application or changing the runner's hidden-window policy.
      await browserWindow.webContents.executeJavaScript(`
        document.hasFocus = () => true;
        void 0;
      `);

      await w.reload();

      assert.equal(browserWindow.hide.mock.callCount(), 0);
      assert.equal(browserWindow.isDestroyed(), false);
    });

    it("moves an unsaved editor through new-window startup and real commit acknowledgement", async () => {
      const source = new LumineWindow(app, service, {
        resourcePath,
        windowInitializationScript,
        devMode: true,
        headless: true,
        clearWindowState: true,
      });
      browserWindow = source.browserWindow;
      await source.getLoadedPromise();
      let destination;
      app.openPaths = async (options) => {
        destination = new LumineWindow(app, service, {
          resourcePath,
          windowInitializationScript,
          devMode: options.devMode,
          safeMode: options.safeMode,
          headless: true,
          clearWindowState: options.clearWindowState,
          paneItemTransfer: options.paneItemTransfer,
        });
        extraWindows.add(destination.browserWindow);
        return destination;
      };
      const result = await source.browserWindow.webContents.executeJavaScript(`
        (async () => {
          globalThis.transferSourceItem = await lumine.workspace.open("");
          transferSourceItem.setText("unsaved source draft\\nsecond line");
          transferSourceItem.setSelectedBufferRange([[0, 2], [1, 4]], {reversed: true});
          const scope = lumine.paneItemTransfers.createScope();
          try {
            return await scope.openInNewWindow(
              lumine.workspace.paneForItem(transferSourceItem), transferSourceItem
            );
          } finally {
            scope.dispose();
          }
        })()
      `);
      await destination.getLoadedPromise();
      assert.equal(result.windowId, destination.id);
      assert.equal(
        await source.browserWindow.webContents.executeJavaScript(
          "transferSourceItem.isDestroyed()",
        ),
        true,
      );
      const staged = await destination.browserWindow.webContents.executeJavaScript(`
        (() => {
          const item = lumine.workspace.getActivePaneItem();
          return {
            text: item.getText(),
            modified: item.getFileState(),
            selections: item.serializeViewState().selections
          };
        })()
      `);
      assert.equal(staged.text, "unsaved source draft\nsecond line");
      assert.equal(staged.modified, "modified");
      assert.deepEqual(staged.selections, [
        {
          range: [
            [0, 2],
            [1, 4],
          ],
          reversed: true,
        },
      ]);
      // This assertion leaves an unsaved untitled buffer. Avoid a native save
      // prompt when the fixture unloads its isolated destination window.
      await destination.browserWindow.webContents.executeJavaScript(
        "lumine.workspace.confirmClose = () => true; void 0;",
      );
    });

    it("shares one watcher worker across main and two renderers through veto, reload, close and crash", async () => {
      const sharedFile = path.join(lumineHome, "shared-observation.txt");
      const privateFile = path.join(lumineHome, "second-window-observation.txt");
      nodeFs.writeFileSync(sharedFile, "initial shared contents");
      nodeFs.writeFileSync(privateFile, "initial private contents");
      const mainClient = app.fileWatchService.createClient("main-process-observer");
      const mainWatch = mainClient.watchFile(sharedFile);
      const mainEvents = [];
      mainWatch.onDidChange((events) => mainEvents.push(...events));
      await mainWatch.ready;

      const createWindow = async () => {
        const window = new LumineWindow(app, service, {
          resourcePath,
          windowInitializationScript,
          devMode: true,
          headless: true,
        });
        extraWindows.add(window.browserWindow);
        await window.getLoadedPromise();
        return window;
      };
      const attach = (window, paths) =>
        window.browserWindow.webContents.executeJavaScript(`
        (async () => {
          globalThis.fileWatchProbe = { events: [], handles: [] };
          for (const filePath of ${JSON.stringify(paths)}) {
            const handle = require("lumine").watchFile(filePath);
            fileWatchProbe.handles.push(handle);
            handle.onDidChange(events => fileWatchProbe.events.push(...events));
            await handle.ready;
          }
        })()
      `);
      const count = (window, targetPath) =>
        window.browserWindow.webContents.executeJavaScript(
          `fileWatchProbe.events.filter(event => event.path === ${JSON.stringify(targetPath)}).length`,
        );
      const expectWrite = async (windows, text) => {
        const before = await Promise.all(windows.map((window) => count(window, sharedFile)));
        const mainBefore = mainEvents.length;
        nodeFs.writeFileSync(sharedFile, text);
        await conditionPromise(async () => {
          const after = await Promise.all(windows.map((window) => count(window, sharedFile)));
          return (
            mainEvents.length > mainBefore && after.every((value, index) => value > before[index])
          );
        }, `all remaining owners observing ${text}`);
      };
      const ownsSession = (session) =>
        [...app.fileWatchService.owners.keys()].some((owner) => owner.startsWith(`${session}:`));

      try {
        const first = await createWindow();
        const second = await createWindow();
        await attach(first, [sharedFile]);
        await attach(second, [sharedFile, privateFile]);
        const workerPid = app.fileWatchService.worker.pid;
        await expectWrite([first, second], "both renderer sessions are watching");

        nodeFs.writeFileSync(privateFile, "only the second window watches this file");
        await conditionPromise(
          async () => (await count(second, privateFile)) > 0,
          "private observation",
        );
        assert.equal(await count(first, privateFile), 0);
        assert.equal(
          mainEvents.some((event) => event.path === privateFile),
          false,
        );

        // Exercise the real renderer-to-main unload veto, without displaying a
        // user dialog or touching windows other than these two test windows.
        const firstSession = first.fileWatchSession;
        await first.browserWindow.webContents.executeJavaScript(`
          globalThis.originalConfirmClose = lumine.workspace.confirmClose;
          lumine.workspace.confirmClose = () => false;
          void 0;
        `);
        first.close();
        await conditionPromise(() => Boolean(first.lastPrepareToUnloadPromise), "close handshake");
        assert.equal(await first.lastPrepareToUnloadPromise, false);
        assert.equal(first.browserWindow.isDestroyed(), false);
        assert.equal(first.fileWatchSession, firstSession);
        assert.equal(ownsSession(firstSession), true);
        await expectWrite([first, second], "watching survives a cancelled close");
        await first.browserWindow.webContents.executeJavaScript(`
          lumine.workspace.confirmClose = originalConfirmClose;
          delete globalThis.originalConfirmClose;
          void 0;
        `);

        await first.reload();
        assert.notEqual(first.fileWatchSession, firstSession);
        await conditionPromise(() => !ownsSession(firstSession), "old renderer owner cleanup");
        const staleReply = await first.browserWindow.webContents.executeJavaScript(`
          require("electron").ipcRenderer.invoke("lumine:file-watch", {
            session: ${JSON.stringify(firstSession)}, clientId: "stale-session-probe",
            request: { type: "subscribe", id: 1, kind: "file", recursive: false,
              path: ${JSON.stringify(sharedFile)} }
          })
        `);
        assert.equal(staleReply.error.code, "ABORT_ERR");
        await attach(first, [sharedFile]);
        await expectWrite([first, second], "watching survives another window reloading");
        assert.equal(app.fileWatchService.worker.pid, workerPid);

        const reloadedSession = first.fileWatchSession;
        first.close();
        await first.closedPromise;
        await conditionPromise(
          () => !ownsSession(reloadedSession),
          "closed renderer owner cleanup",
        );
        await expectWrite([second], "watching survives another window closing");

        const secondSession = second.fileWatchSession;
        const crashed = emitterEventPromise(
          second.browserWindow.webContents,
          "render-process-gone",
        );
        second.browserWindow.webContents.forcefullyCrashRenderer();
        await crashed;
        await conditionPromise(() => !ownsSession(secondSession), "crashed renderer owner cleanup");
        await expectWrite([], "main configuration observation survives the last renderer crash");
        assert.equal(app.fileWatchService.worker.pid, workerPid);
        assert.deepEqual([...app.fileWatchService.owners.keys()], ["main-process-observer"]);
      } finally {
        await mainClient.close();
      }
      assert.equal(app.fileWatchService.owners.size, 0);
      assert.deepEqual(app.fileWatchService.diagnostics().subscriptions, []);
      const diagnostics = await app.fileWatchService.requestWorker("diagnostics");
      assert.deepEqual(diagnostics.sources, []);
      assert.equal(diagnostics.subscriptions, 0);
    });
  });

  describe("launch behavior", () => {
    it("sets the Lumine window icon for source launches on Windows", () => {
      const { browserWindow } = new LumineWindow(app, service, {
        browserWindowConstructor: StubBrowserWindow,
      });

      if (process.platform === "win32" && process.defaultApp) {
        assert.notEqual(browserWindow.options.icon, undefined);
        assert.equal(browserWindow.options.icon.isEmpty(), false);
      }
    });

    it("creates every editor and spec window without a native frame", () => {
      for (const isSpec of [false, true]) {
        const { browserWindow } = new LumineWindow(app, service, {
          browserWindowConstructor: StubBrowserWindow,
          isSpec,
        });
        assert.equal(browserWindow.options.frame, false);
        assert.equal(browserWindow.options.disableAutoHideCursor, true);
        assert.equal(browserWindow.options.webPreferences.webviewTag, false);
      }
    });

    it("drives offscreen spec windows at a normal animation frame rate", () => {
      const { browserWindow } = new LumineWindow(app, service, {
        browserWindowConstructor: StubBrowserWindow,
        isSpec: true,
        headless: true,
        offscreen: true,
      });

      assert.equal(browserWindow.options.webPreferences.offscreen, true);
      assert.deepEqual(browserWindow.behavior.frameRates, [60]);
      assert.equal(browserWindow.behavior.paintStarts, 1);
    });

    it("never reveals offscreen windows through native presentation operations", (t) => {
      const window = new LumineWindow(app, service, {
        browserWindowConstructor: StubBrowserWindow,
        isSpec: true,
        headless: true,
        offscreen: true,
      });
      for (const method of [
        "focus",
        "minimize",
        "maximize",
        "unmaximize",
        "restore",
        "setFullScreen",
      ]) {
        const nativeOperation = t.mock.fn();
        window.browserWindow[method] = nativeOperation;
        window[method](true);
        assert.equal(
          nativeOperation.mock.callCount(),
          0,
          `${method} must not reveal the offscreen host`,
        );
      }
      assert.equal(window.browserWindow.behavior.paintStarts, 1);
    });

    it("opens initial locations", async () => {
      const locationsToOpen = [
        {
          pathToOpen: "file.txt",
          initialLine: 1,
          initialColumn: 2,
          isDirectory: false,
          hasWaitSession: false,
        },
        {
          pathToOpen: "/directory",
          initialLine: null,
          initialColumn: null,
          isDirectory: true,
          hasWaitSession: false,
        },
      ];

      const w = new LumineWindow(app, service, {
        browserWindowConstructor: StubBrowserWindow,
        locationsToOpen,
      });
      assert.deepEqual(w.projectRoots, ["/directory"]);

      const loadPromise = emitterEventPromise(w, "window:loaded");
      w.browserWindow.emit("window:loaded");
      await loadPromise;
      await conditionPromise(() => w.browserWindow.sent.length > 0, "initial locations delivery");

      assert.deepEqual(w.browserWindow.sent, [["message", "open-locations", locationsToOpen]]);
    });

    it("does not open an initial null location", async () => {
      const w = new LumineWindow(app, service, {
        browserWindowConstructor: StubBrowserWindow,
        locationsToOpen: [{ pathToOpen: null }],
      });

      const loadPromise = emitterEventPromise(w, "window:loaded");
      w.browserWindow.emit("window:loaded");
      await loadPromise;

      assert.equal(w.browserWindow.sent.length, 0);
    });

    it("does not open initial locations in spec mode", async () => {
      const w = new LumineWindow(app, service, {
        browserWindowConstructor: StubBrowserWindow,
        locationsToOpen: [{ pathToOpen: "file.txt" }],
        isSpec: true,
      });

      const loadPromise = emitterEventPromise(w, "window:loaded");
      w.browserWindow.emit("window:loaded");
      await loadPromise;

      assert.equal(w.browserWindow.sent.length, 0);
    });

    it("hands offscreen focus to the committed web view exactly once", (t) => {
      const w = new LumineWindow(app, service, {
        browserWindowConstructor: StubBrowserWindow,
        isSpec: true,
        offscreen: true,
      });
      assert.equal(w.browserWindow.behavior.focusOnWebView, false);
      const focus = t.mock.method(w.browserWindow, "focusOnWebView");
      w.browserWindow.webContents.emit("did-navigate");
      w.browserWindow.webContents.emit("did-navigate");
      assert.equal(focus.mock.callCount(), 1);
    });

    it("focuses the webView for specs", () => {
      const w = new LumineWindow(app, service, {
        browserWindowConstructor: StubBrowserWindow,
        isSpec: true,
      });

      assert.equal(w.browserWindow.behavior.focusOnWebView, true);
    });
  });
});
