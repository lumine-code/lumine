const nodeFs = require("node:fs");
const { EventEmitter } = require("node:events");
const LumineApplication = require("../../src/app/main/lumine-application");
const FileWatchService = require("../../src/platform/file-watch/service");
const TaskProgressManager = require("../../src/platform/process/task-progress-manager");

function createWindowFixture(t) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "lumineApplication");
  const app = new StubApplication(t.mock);
  const service = { didCloseWindow() {}, didCrashWindow: t.mock.fn() };
  // The suite's own teardown must unload real windows before their shared services stop.
  t.after(async () => {
    try {
      app.taskProgress.dispose();
      await app.fileWatchService.close();
    } finally {
      if (previous) Object.defineProperty(globalThis, "lumineApplication", previous);
      else delete globalThis.lumineApplication;
    }
  });
  return { app, service };
}

function removeDirectoryLink(linkPath) {
  try {
    nodeFs.unlinkSync(linkPath);
  } catch (error) {
    if (error.code === "ENOENT") return;
    if (error.code !== "EPERM" && error.code !== "EISDIR") throw error;
    nodeFs.rmdirSync(linkPath);
  }
}

class StubApplication {
  createFileWatchSession(window) {
    return LumineApplication.prototype.createFileWatchSession.call(this, window);
  }
  releaseFileWatchSession(window) {
    return LumineApplication.prototype.releaseFileWatchSession.call(this, window);
  }
  constructor(mock) {
    this.fileWatchService = new FileWatchService();
    this.taskProgress = new TaskProgressManager({ setBadgeCount() {} });
    this.config = { get: (key) => this.config[key] || null };
    this.configFile = {
      path: "stub-config-path",
      get() {
        return "stub-config";
      },
    };

    this.removeWindow = (window) => {
      LumineApplication.prototype.unregisterLumineWindow.call(this, window);
      this.windows = this.windows.filter((candidate) => candidate !== window);
    };
    this.exit = mock.fn();
    this.windows = [];
    this.lumineWindowsByWebContentsId = new Map();
  }

  saveCurrentWindowOptions() {}

  registerLumineWindow(lumineWindow) {
    this.windows.push(lumineWindow);
    LumineApplication.prototype.registerLumineWindow.call(this, lumineWindow);
    global.lumineApplication = this;
  }

  lumineWindowForSender(sender) {
    const lumineWindow = this.windows.find(
      (window) =>
        !window.browserWindow.isDestroyed() && window.browserWindow.webContents === sender,
    );
    if (!lumineWindow) throw new Error("IPC sender is not a registered Lumine window");
    return lumineWindow;
  }

  getAllWindows() {
    return this.windows.slice();
  }
}

class StubBrowserWindow extends EventEmitter {
  constructor(options) {
    super();
    this.options = options;
    this.sent = [];
    this.destroyed = false;
    this.behavior = {
      focusOnWebView: false,
      reloaded: false,
      frameRates: [],
      paintStarts: 0,
    };

    this.webContents = new EventEmitter();
    this.webContents.zoomFactor = options.webPreferences?.zoomFactor ?? 1;
    this.webContents.getZoomFactor = () => this.webContents.zoomFactor;
    this.webContents.setZoomFactor = (factor) => {
      this.webContents.zoomFactor = factor;
    };
    this.webContents.setVisualZoomLevelLimits = () => {};
    this.webContents.setFrameRate = (rate) => {
      this.behavior.frameRates.push(rate);
    };
    this.webContents.startPainting = () => {
      this.behavior.paintStarts++;
    };
    this.webContents.isDestroyed = () => this.destroyed;
    this.webContents.send = (...args) => {
      this.sent.push(args);
    };
    // IPC is gated on the main frame's liveness even though it leaves through
    // `webContents.send`: a disposed render frame outlives both `isDestroyed()`
    // checks above, so `mainFrame.isDestroyed()` is the only place LumineWindow
    // can tell there is no renderer left to send to. Its `detached` flag is
    // NOT part of that gate — it can stay stale-true on a healthy window after
    // a crash-and-reload.
    this.webContents.mainFrame = {
      detached: false,
      destroyed: false,
      isDestroyed() {
        return this.destroyed;
      },
    };
  }

  loadURL() {}

  isDestroyed() {
    return this.destroyed;
  }

  destroy() {
    this.destroyed = true;
  }

  reload() {
    this.behavior.reloaded = true;
  }

  focusOnWebView() {
    this.behavior.focusOnWebView = true;
  }
}

module.exports = { createWindowFixture, StubBrowserWindow, removeDirectoryLink };
