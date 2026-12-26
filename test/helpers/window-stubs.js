const nodeFs = require("fs");
const { EventEmitter } = require("events");
const LumineApplication = require("../../src/lumine-application");
const FileWatchService = require("../../src/file-watch-service");
const TaskProgressManager = require("../../src/task-progress-manager");
const { spy } = require("sinon");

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
  constructor(sinon) {
    this.fileWatchService = new FileWatchService();
    this.taskProgress = new TaskProgressManager({ setBadgeCount: sinon.spy() });
    this.config = { get: (key) => this.config[key] || null };
    this.configFile = {
      path: "stub-config-path",
      get() {
        return "stub-config";
      },
    };

    this.removeWindow = sinon.spy((window) => {
      this.windows = this.windows.filter((candidate) => candidate !== window);
    });
    this.saveCurrentWindowOptions = sinon.spy();
    this.exit = sinon.spy();
    this.windows = [];
    this.lumineWindowsByWebContentsId = new Map();
  }

  registerLumineWindow(lumineWindow) {
    this.windows.push(lumineWindow);
    this.lumineWindowsByWebContentsId.set(lumineWindow.browserWindow.webContents.id, lumineWindow);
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

class StubRecoveryService {
  constructor(sinon) {
    this.didCloseWindow = sinon.spy();
    this.didCrashWindow = sinon.spy();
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
    };

    this.webContents = new EventEmitter();
    this.webContents.zoomFactor = options.webPreferences?.zoomFactor ?? 1;
    this.webContents.getZoomFactor = () => this.webContents.zoomFactor;
    this.webContents.setZoomFactor = (factor) => {
      this.webContents.zoomFactor = factor;
    };
    this.webContents.setVisualZoomLevelLimits = () => {};
    this.webContents.setFrameRate = spy();
    this.webContents.startPainting = spy();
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

module.exports = { StubApplication, StubRecoveryService, StubBrowserWindow, removeDirectoryLink };
