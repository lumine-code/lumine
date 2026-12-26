const { ipcRenderer } = require("electron");
const ipcHelpers = require("../../platform/ipc-helpers");
const { Emitter, Disposable } = require("@lumine-code/event-kit");
const getWindowLoadSettings = require("../../platform/get-window-load-settings");

const WINDOW_EVENT_CHANNEL = "window-event";

module.exports = class ApplicationDelegate {
  constructor() {
    this.pendingSettingsUpdateCount = 0;
    this._ipcMessageEmitter = null;
  }

  ipcMessageEmitter() {
    if (!this._ipcMessageEmitter) {
      this._ipcMessageEmitter = new Emitter();
      ipcRenderer.on("message", (_event, message, detail, revision) => {
        if (
          message === "did-change-user-settings" &&
          !getWindowLoadSettings.updateUserSettings(detail, revision)
        )
          return;
        this._ipcMessageEmitter.emit(message, detail);
      });
    }
    return this._ipcMessageEmitter;
  }

  getWindowLoadSettings() {
    return getWindowLoadSettings();
  }

  updatePackageResource(request) {
    const response = ipcRenderer.sendSync("lumine:package-resource", request);
    if (response?.ok !== true)
      throw new Error(response?.error?.message || "Unable to update package resources");
  }

  open(params) {
    return ipcRenderer.send("open", params);
  }

  onDidEnterFullScreen(callback) {
    return ipcHelpers.on(ipcRenderer, "did-enter-full-screen", callback);
  }

  onDidLeaveFullScreen(callback) {
    return ipcHelpers.on(ipcRenderer, "did-leave-full-screen", callback);
  }

  onDidMaximizeWindow(callback) {
    return ipcHelpers.on(ipcRenderer, "did-maximize-window", callback);
  }

  onDidUnmaximizeWindow(callback) {
    return ipcHelpers.on(ipcRenderer, "did-unmaximize-window", callback);
  }

  onDidFocusWindow(callback) {
    return ipcHelpers.on(ipcRenderer, "did-focus-window", callback);
  }

  onDidBlurWindow(callback) {
    return ipcHelpers.on(ipcRenderer, "did-blur-window", callback);
  }

  onDidChangeZoomFactor(callback) {
    return ipcHelpers.on(ipcRenderer, "did-change-zoom-factor", (_event, factor) =>
      callback(factor),
    );
  }

  onDidChangeZoomState(callback) {
    return ipcHelpers.on(ipcRenderer, "did-change-zoom-state", (_event, state) => callback(state));
  }

  onWillReloadWindow(callback) {
    return ipcHelpers.on(ipcRenderer, "will-reload-window", callback);
  }

  onDidMouseDownInWindow(callback) {
    return ipcHelpers.on(ipcRenderer, "did-mouse-down-in-window", (_event, detail) =>
      callback(detail),
    );
  }

  didClosePathWithWaitSession(path) {
    return this.invokeWindow("didClosePathWithWaitSession", path);
  }

  setWindowDocumentEdited(edited) {
    return this.invokeWindow("setDocumentEdited", edited);
  }

  setRepresentedFilename(filename) {
    return this.invokeWindow("setRepresentedFilename", filename);
  }

  addRecentDocument(filename) {
    return ipcRenderer.send("add-recent-document", filename);
  }

  setProjectRoots(paths) {
    return this.invokeWindow("setProjectRoots", paths);
  }

  reserveProjectStateAdoption(paths) {
    return this.invokeWindow("reserveProjectStateAdoption", paths);
  }

  releaseProjectStateAdoption(reservationId) {
    return this.invokeWindow("releaseProjectStateAdoption", reservationId);
  }

  performWebContentsAction(action) {
    return this.invokeWindow(action);
  }

  async setUserSettings(config, configFilePath) {
    this.pendingSettingsUpdateCount++;
    try {
      await ipcHelpers.call("set-user-settings", JSON.stringify(config), configFilePath);
    } finally {
      this.pendingSettingsUpdateCount--;
    }
  }

  onDidChangeUserSettings(callback) {
    return this.ipcMessageEmitter().on("did-change-user-settings", (detail) => {
      if (this.pendingSettingsUpdateCount === 0) callback(detail);
    });
  }

  onDidFailToReadUserSettings(callback) {
    return this.ipcMessageEmitter().on("did-fail-to-read-user-settings", callback);
  }

  confirm(options) {
    return this.invokeWindow("confirm", options);
  }

  showMessageDialog(_params) {}

  showSaveDialog(options = {}) {
    return this.invokeWindow("showSaveDialog", options);
  }

  setSheetOffset(offsetY) {
    return this.invokeWindow("setSheetOffset", offsetY);
  }

  onDidOpenLocations(callback) {
    return this.ipcMessageEmitter().on("open-locations", callback);
  }

  onApplicationMenuCommand(handler) {
    const outerCallback = (event, ...args) => handler(...args);

    ipcRenderer.on("command", outerCallback);
    return new Disposable(() => ipcRenderer.removeListener("command", outerCallback));
  }

  onDidChangeApplicationMenuVisibility(callback) {
    return this.ipcMessageEmitter().on("did-change-application-menu-visibility", callback);
  }

  onURIMessage(handler) {
    const outerCallback = (event, ...args) => handler(...args);

    ipcRenderer.on("uri-message", outerCallback);
    return new Disposable(() => ipcRenderer.removeListener("uri-message", outerCallback));
  }

  onDidRequestUnload(callback) {
    // The main process waits on this reply with no timeout, so a handler that
    // throws would leave it waiting forever: no reload, no close, and no second
    // chance to ask. Always answer. Refusing is the safe answer to a failure
    // here, since the alternative discards whatever the handler did not get to
    // save. The main process remembers a durable commit separately, so a later
    // cleanup failure still finishes unloading the concealed generation.
    const outerCallback = async (_event, request) => {
      let shouldUnload;
      try {
        shouldUnload = await callback(request);
      } catch (error) {
        console.error("Failed to prepare the window to unload", error);
        shouldUnload = false;
      }
      ipcRenderer.send("did-prepare-to-unload", { id: request.id, approved: shouldUnload });
    };

    ipcRenderer.on("prepare-to-unload", outerCallback);
    return new Disposable(() => ipcRenderer.removeListener("prepare-to-unload", outerCallback));
  }

  /** @private Acknowledge the saved session before its native close presentation disappears. */
  commitWindowUnload(id) {
    return this.invokeWindow("commitUnload", id);
  }

  onDidChangeHistoryManager(callback) {
    const outerCallback = (event, _message) => callback(event);

    ipcRenderer.on("did-change-history-manager", outerCallback);
    return new Disposable(() =>
      ipcRenderer.removeListener("did-change-history-manager", outerCallback),
    );
  }

  didChangeHistoryManager() {
    return ipcRenderer.send("did-change-history-manager");
  }

  onDidChangePackageStorage(callback) {
    const listener = (_event, change) => callback(change);
    ipcRenderer.on("did-change-package-storage", listener);
    return new Disposable(() => ipcRenderer.removeListener("did-change-package-storage", listener));
  }

  didChangePackageStorage(change) {
    ipcRenderer.send("did-change-package-storage", change);
  }

  onDidChangeAccentColor(callback) {
    const outerCallback = (_event, accentColor) => callback(accentColor);

    ipcRenderer.on("did-change-accent-color", outerCallback);
    return new Disposable(() =>
      ipcRenderer.removeListener("did-change-accent-color", outerCallback),
    );
  }

  broadcastToOtherWindows(eventName, ...args) {
    if (typeof eventName !== "string") {
      throw new TypeError("Window event name must be a string");
    }
    return ipcRenderer.invoke("lumine:window-broadcast", eventName, ...args);
  }

  onDidReceiveWindowEvent(eventName, callback) {
    const outerCallback = (_event, receivedEventName, ...args) => {
      if (receivedEventName === eventName) callback(...args);
    };

    ipcRenderer.on(WINDOW_EVENT_CHANNEL, outerCallback);
    return new Disposable(() => ipcRenderer.removeListener(WINDOW_EVENT_CHANNEL, outerCallback));
  }

  openExternal(url) {
    return this.openExternalDirect(url);
  }

  emitWillSavePath(path) {
    return ipcHelpers.call("will-save-path", path);
  }

  emitDidSavePath(path, lease) {
    return ipcHelpers.call("did-save-path", path, lease);
  }

  resolveProxy(requestId, url) {
    return ipcRenderer.send("resolve-proxy", requestId, url);
  }

  onDidResolveProxy(callback) {
    const outerCallback = (event, requestId, proxy) => callback(requestId, proxy);

    ipcRenderer.on("did-resolve-proxy", outerCallback);
    return new Disposable(() => ipcRenderer.removeListener("did-resolve-proxy", outerCallback));
  }

  openExternalDirect(url) {
    return this.invokeShellMethod("openExternal", url);
  }

  openPath(filePath) {
    return this.invokeShellMethod("openPath", filePath);
  }

  openApplication(executablePath, args = [], options = {}) {
    return this.invokeShellMethod("openApplication", executablePath, args, options);
  }

  trashItem(filePath) {
    return this.invokeShellMethod("trashItem", filePath);
  }

  showItemInFolder(filePath) {
    return this.invokeShellMethod("showItemInFolder", filePath);
  }

  invokeShellMethod(channel, ...args) {
    return this.invokeApp(channel, ...args).then(({ outcome, error, result }) => {
      if (outcome === "success") {
        return result;
      } else if (outcome === "failure") {
        const failure = new Error(error.message);
        if (error.code !== undefined) failure.code = error.code;
        throw failure;
      }
    });
  }

  invokeWindow(action, ...args) {
    return ipcRenderer.invoke("lumine:window", action, ...args);
  }

  invokeAuxiliaryWindow(action, ...args) {
    return ipcRenderer.invoke("lumine:auxiliary-window", action, ...args);
  }

  onAuxiliaryWindowEvent(callback) {
    return ipcHelpers.on(ipcRenderer, "auxiliary-window-event", (_event, detail) =>
      callback(detail),
    );
  }

  onAuxiliaryWindowCommand(callback) {
    return ipcHelpers.on(ipcRenderer, "auxiliary-window-command", (_event, detail) =>
      callback(detail),
    );
  }

  invokeApp(action, ...args) {
    return ipcRenderer.invoke("lumine:app", action, ...args);
  }

  invokeSafeStorage(action, ...args) {
    return ipcRenderer.invoke("lumine:safe-storage", action, ...args);
  }
};
