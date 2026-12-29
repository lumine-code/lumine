const { BrowserWindow, app, dialog, ipcMain, safeStorage, systemPreferences } = require("electron");
const crypto = require("crypto");
const fs = require("@lumine-code/fs-plus");
const path = require("path");
const { setTimeout: delay } = require("node:timers/promises");
const { getAccentColor } = require("../../platform/os/accent-color");
const applicationLauncher = require("./application-launcher");
const { normalizeExternalUrl } = require("../../platform/os/external-url");
const PackageCatalogCache = require("../../packages/install/catalog-cache");
const windowZoom = require("./window-zoom");

const WINDOW_EVENT_CHANNEL = "window-event";
const APP_PATH_NAMES = [
  "home",
  "appData",
  "userData",
  "sessionData",
  "temp",
  "exe",
  "module",
  "desktop",
  "documents",
  "downloads",
  "music",
  "pictures",
  "videos",
  "recent",
  "logs",
  "crashDumps",
];
const packageCatalogCaches = new WeakMap();
const packageCatalogOwners = new WeakMap();

function currentApplication() {
  const application = global.lumineApplication;
  if (!application) throw new Error("Lumine application is not initialized");
  return application;
}

function currentLumineWindow(event) {
  return currentApplication().lumineWindowForSender(event.sender);
}

function assertWorkspaceFrame(event) {
  if (
    !event.senderFrame ||
    event.senderFrame !== event.sender.mainFrame ||
    event.senderFrame.isDestroyed()
  )
    throw new Error("Only the current workspace frame can use this application operation");
}

function assertString(value, name) {
  if (typeof value !== "string" || value.length === 0) {
    throw new TypeError(`${name} must be a non-empty string`);
  }
}

function assertBoolean(value, name) {
  if (typeof value !== "boolean") throw new TypeError(`${name} must be a boolean`);
}

function assertInteger(value, name, { positive = false } = {}) {
  if (!Number.isInteger(value) || (positive && value <= 0)) {
    throw new TypeError(`${name} must be ${positive ? "a positive " : "an "}integer`);
  }
}

function assertOptionalString(value, name) {
  if (value != null && typeof value !== "string") {
    throw new TypeError(`${name} must be a string when provided`);
  }
}

function assertStringArray(value, name, { optional = false } = {}) {
  if (optional && value == null) return;
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new TypeError(`${name} must be an array of strings`);
  }
}

function appPaths() {
  return Object.fromEntries(
    APP_PATH_NAMES.flatMap((name) => {
      try {
        return [[name, app.getPath(name)]];
      } catch {
        return [];
      }
    }),
  );
}

const handleWindowBootstrap = (event) => {
  const application = currentApplication();
  const lumineWindow = application.lumineWindowForSender(event.sender);
  assertWorkspaceFrame(event);
  const loadSettings = JSON.parse(JSON.stringify(lumineWindow.getLoadSettingsForRenderer()));
  // Startup transfers are consumed by one renderer generation only.
  delete lumineWindow.loadSettings.paneItemTransfer;
  const result = {
    loadSettings: Object.assign(loadSettings, {
      windowId: lumineWindow.id,
      windowStateId: lumineWindow.windowStateId,
      appPaths: appPaths(),
      appLocale: app.getLocale(),
      fileWatchSession: application.createFileWatchSession(lumineWindow),
      taskProgressGeneration: application.taskProgress.beginGeneration(lumineWindow),
      packageCatalogCacheVersion: 1,
      packageResourceGeneration: lumineWindow.resourceProtocol?.beginGeneration({
        resourcePath: lumineWindow.resourcePath,
        safeMode: lumineWindow.safeMode,
      }),
      mediaKey: lumineWindow.resourceProtocol?.mediaKey,
    }),
    startupMarkers: lumineWindow.consumeStartupMarkers(),
  };
  bindPackageCatalogOwner(application, event.sender, event.senderFrame);
  return result;
};

function bindPackageCatalogOwner(application, sender, frame) {
  let generation = packageCatalogOwners.get(sender);
  if (!generation) {
    generation = { frame: null };
    const end = () => {
      generation.frame = null;
      packageCatalogCaches.get(application)?.endOwner(sender);
    };
    const navigate = (details, _url, inPlace, isMainFrame) => {
      if ((isMainFrame ?? details?.isMainFrame) && !(inPlace ?? details?.isSameDocument)) end();
    };
    packageCatalogOwners.set(sender, generation);
    sender.on("did-start-navigation", navigate);
    sender.on("render-process-gone", end);
    sender.once("destroyed", () => {
      end();
      sender.removeListener("did-start-navigation", navigate);
      sender.removeListener("render-process-gone", end);
      packageCatalogOwners.delete(sender);
    });
  }
  generation.frame = frame;
}

const handlePackageCatalogCache = (event, request) => {
  const application = currentApplication();
  const { sender, senderFrame } = event;
  const window = application.lumineWindowForSender(sender);
  assertWorkspaceFrame(event);
  const isLive = () =>
    packageCatalogOwners.get(sender)?.frame === senderFrame &&
    window.browserWindow.webContents === sender &&
    !sender.isDestroyed?.() &&
    !senderFrame.isDestroyed() &&
    sender.mainFrame === senderFrame &&
    !window.unloadRequest?.committed;
  if (!isLive()) throw new Error("The package catalog cache renderer generation is inactive");

  let cache = packageCatalogCaches.get(application);
  if (!cache) {
    const root = path.join(app.getPath("userData"), "Cache");
    const filename = "package-catalog-v2.json";
    cache = new PackageCatalogCache({
      cachePath: path.join(root, "package-catalog", "index-v2.json"),
      previousCachePath: path.join(root, "package-catalog", filename),
      legacyCachePath: path.join(root, "settings-view", filename),
    });
    packageCatalogCaches.set(application, cache);
  }
  return cache.dispatch(sender, request, isLive);
};

const handlePackageResource = (event, request) => {
  try {
    const window = currentLumineWindow(event);
    if (event.senderFrame !== event.sender.mainFrame)
      throw new Error("Only the workspace can update package resources");
    if (!window.resourceProtocol) throw new Error("The window resource protocol is unavailable");
    window.resourceProtocol.updatePackage(request);
    return { ok: true };
  } catch (error) {
    return { error: { message: error.message } };
  }
};
const handlePackageResourceUpdate = (event, request) => {
  event.returnValue = handlePackageResource(event, request);
};

const handleFileWatch = async (event, { session, clientId, request } = {}) => {
  try {
    const application = currentApplication();
    const window = application.lumineWindowForSender(event.sender);
    if (!session || session !== window.fileWatchSession) {
      throw Object.assign(new Error("The file watcher session has ended"), { code: "ABORT_ERR" });
    }
    assertString(clientId, "clientId");
    const owner = `${session}:${clientId}`;
    if (request?.type === "subscribe") window.fileWatchOwners.add(owner);
    const value = await application.fileWatchService.dispatch(owner, request, (notification) => {
      if (window.fileWatchSession === session) {
        window.sendToRenderer("lumine:file-watch-event", {
          session,
          clientId,
          event: notification,
        });
      }
    });
    if (request?.type === "close") window.fileWatchOwners.delete(owner);
    return { value };
  } catch (error) {
    return {
      error: { message: error.message, code: error.code, path: error.path, backend: error.backend },
    };
  }
};

const handleWindowAction = async (event, action, ...args) => {
  let lumineWindow;
  try {
    lumineWindow = currentLumineWindow(event);
  } catch (error) {
    // Menu refreshes and the renderer's one-way loaded signal may already be
    // crossing IPC when teardown unregisters their renderer. Neither can be
    // applied without the registered BrowserWindow, so discard only these
    // stale, non-mutating actions; every other action keeps strict validation.
    if (action === "updateApplicationMenu" || action === "loaded" || action === "setSheetOffset") {
      return;
    }
    error.message = `${error.message} (window action: ${action})`;
    throw error;
  }
  const window = lumineWindow.browserWindow;

  if (
    lumineWindow.unloadRequest?.committed &&
    ["pickFolder", "showOpenDialog", "showSaveDialog", "confirm"].includes(action)
  )
    throw Object.assign(new Error("The window has committed to unloading."), { code: "ABORT_ERR" });
  if (
    lumineWindow.isClosing() &&
    [
      "focus",
      "show",
      "minimize",
      "maximize",
      "unmaximize",
      "setFullScreen",
      "openDevTools",
      "toggleDevTools",
      "zoomIn",
      "zoomOut",
      "resetZoom",
    ].includes(action)
  )
    return;

  switch (action) {
    case "getZoomState":
      return windowZoom.getZoomState(lumineWindow, window.webContents);
    case "getZoomFactor":
    case "zoomIn":
    case "zoomOut":
      return windowZoom[action](window.webContents);
    case "resetZoom":
      return windowZoom.resetZoom(
        window.webContents,
        windowZoom.getDefaultZoomFactor(lumineWindow),
      );
    case "getState": {
      const [x, y] = window.getPosition();
      const [width, height] = window.getSize();
      return {
        id: lumineWindow.id,
        position: { x, y },
        size: { width, height },
        maximized: window.isMaximized(),
        fullScreen: window.isFullScreen(),
        visible: window.isVisible(),
      };
    }
    case "getSize": {
      const [width, height] = window.getSize();
      return { width, height };
    }
    case "setSize":
      assertInteger(args[0], "width", { positive: true });
      assertInteger(args[1], "height", { positive: true });
      window.setSize(args[0], args[1]);
      lumineWindow.windowState?.boundsChanged();
      return;
    case "getPosition": {
      const [x, y] = window.getPosition();
      return { x, y };
    }
    case "setPosition":
      assertInteger(args[0], "x");
      assertInteger(args[1], "y");
      window.setPosition(args[0], args[1]);
      lumineWindow.windowState?.boundsChanged();
      return;
    case "center":
      window.center();
      lumineWindow.windowState?.boundsChanged();
      return;
    case "focus":
      // A nested Electron spec process can become macOS's active application.
      // Focusing the parent BrowserWindow alone does not reactivate its app,
      // so the spec runner must reclaim application focus before page focus.
      if (lumineWindow.isSpec && !lumineWindow.offscreen && process.platform === "darwin") {
        app.focus({ steal: true });
      }
      lumineWindow.focus();
      window.webContents.focus();
      return;
    case "show":
      currentApplication().showWindow(lumineWindow);
      return;
    case "showInactive":
      if (!lumineWindow.isSpec) throw new Error("showInactive is restricted to spec windows");
      if (!lumineWindow.offscreen) window.showInactive();
      return;
    case "hide":
      window.hide();
      return;
    case "close":
      lumineWindow.close();
      return;
    case "commitUnload":
      return lumineWindow.commitUnload(args[0]);
    case "reload":
      await lumineWindow.reload();
      return;
    case "minimize":
      lumineWindow.minimize();
      return;
    case "maximize":
      lumineWindow.maximize();
      return;
    case "unmaximize":
      lumineWindow.unmaximize();
      return;
    case "isMaximized":
      return window.isMaximized();
    case "isFullScreen":
      return window.isFullScreen();
    case "isVisible":
      return window.isVisible();
    case "setFullScreen":
      assertBoolean(args[0], "fullScreen");
      lumineWindow.setFullScreen(args[0]);
      return;
    case "pickFolder": {
      const { canceled, filePaths } = await dialog.showOpenDialog(window, {
        properties: ["openDirectory", "multiSelections", "createDirectory"],
        title: "Open Folder",
      });
      return canceled || filePaths.length === 0 ? null : filePaths;
    }
    case "showOpenDialog":
      if (!args[0] || typeof args[0] !== "object" || Array.isArray(args[0])) {
        throw new TypeError("Open dialog options must be an object");
      }
      return dialog.showOpenDialog(window, args[0]);
    case "showSaveDialog":
      if (!args[0] || typeof args[0] !== "object" || Array.isArray(args[0])) {
        throw new TypeError("Save dialog options must be an object");
      }
      return lumineWindow.showSaveDialog(args[0]);
    case "confirm": {
      const options = args[0];
      if (!options || typeof options !== "object" || Array.isArray(options)) {
        throw new TypeError("Confirm options must be an object");
      }
      if (
        !Array.isArray(options.buttons) ||
        !options.buttons.every((item) => typeof item === "string")
      ) {
        throw new TypeError("Confirm options.buttons must be an array of strings");
      }
      const result = await dialog.showMessageBox(
        window,
        Object.assign({ type: "info", normalizeAccessKeys: true }, options),
      );
      return result.response;
    }
    case "downloadURL":
      assertString(args[0], "url");
      window.webContents.downloadURL(args[0]);
      return;
    case "getPrimaryDisplayWorkAreaSize": {
      const { width, height } = screen.getPrimaryDisplay().workAreaSize;
      return { width, height };
    }
    case "setSheetOffset":
      if (args.length !== 1 || !Number.isInteger(args[0]) || args[0] < 0) {
        throw new TypeError("sheet offset must be a non-negative integer");
      }
      if (process.platform === "darwin") window.setSheetOffset(args[0]);
      return;
    case "openDevTools":
      lumineWindow.openDevTools();
      return;
    case "closeDevTools":
      lumineWindow.closeDevTools();
      return;
    case "toggleDevTools":
      lumineWindow.toggleDevTools();
      return;
    case "executeJavaScriptInDevTools":
      assertString(args[0], "code");
      if (window.webContents.devToolsWebContents) {
        await window.webContents.devToolsWebContents.executeJavaScript(args[0]);
      }
      return;
    case "didClosePathWithWaitSession":
      assertString(args[0], "path");
      lumineWindow.didClosePathWithWaitSession(args[0]);
      return;
    case "setDocumentEdited":
      assertBoolean(args[0], "edited");
      lumineWindow.setDocumentEdited(args[0]);
      return;
    case "setRepresentedFilename":
      if (typeof args[0] !== "string") throw new TypeError("filename must be a string");
      lumineWindow.setRepresentedFilename(args[0]);
      return;
    case "setProjectRoots":
      if (!Array.isArray(args[0]) || !args[0].every((item) => typeof item === "string")) {
        throw new TypeError("Project roots must be an array of strings");
      }
      await lumineWindow.setProjectRoots(args[0]);
      return;
    case "reserveProjectStateAdoption":
      if (!Array.isArray(args[0]) || !args[0].every((item) => typeof item === "string")) {
        throw new TypeError("Project roots must be an array of strings");
      }
      return currentApplication().projectStateCoordinator.reserve(lumineWindow, args[0]);
    case "releaseProjectStateAdoption":
      assertString(args[0], "reservationId");
      currentApplication().projectStateCoordinator.release(lumineWindow, args[0]);
      return;
    case "loaded":
      window.emit("window:loaded");
      return;
    case "locationsOpened":
      window.emit("window:locations-opened");
      return;
    case "updateApplicationMenu":
      if (args.length !== 1 || !Array.isArray(args[0]))
        throw new TypeError("Application-menu data must be a serializable template");
      if (currentApplication().applicationMenu) {
        currentApplication().applicationMenu.update(window, args[0]);
      }
      return;
    case "sendInputEvent":
      if (!lumineWindow.isSpec) throw new Error("Input injection is restricted to spec windows");
      if (!args[0] || typeof args[0] !== "object" || Array.isArray(args[0])) {
        throw new TypeError("Input event must be an object");
      }
      if (
        ![
          "keyDown",
          "keyUp",
          "char",
          "mouseMove",
          "mouseDown",
          "mouseUp",
          "mouseEnter",
          "mouseLeave",
          "contextMenu",
          "mouseWheel",
        ].includes(args[0].type)
      ) {
        throw new TypeError("Unsupported input event type");
      }
      window.webContents.sendInputEvent(args[0]);
      return;
    case "copy":
    case "paste":
    case "undo":
    case "redo":
    case "selectAll":
    case "cut":
      window.webContents[action]();
      return;
    default:
      throw new Error(`Unsupported window action: ${action}`);
  }
};

const handleAuxiliaryWindow = (event, action, ...args) => {
  if (event.senderFrame !== event.sender.mainFrame)
    throw new Error("Only the workspace runtime may address its presentation windows.");
  const broker = currentLumineWindow(event).auxiliaryWindowBroker;
  switch (action) {
    case "prepare":
      return broker.prepare(args[0]);
    case "resolve":
      return broker.resolve(args[0]);
    case "cancel":
      return broker.cancel(args[0]);
    case "invoke":
      return broker.invoke(...args);
    default:
      throw new Error(`Unknown auxiliary window request: ${action}`);
  }
};

const handleAuxiliaryWindowKeyboardState = (event, id, snapshot) => {
  try {
    if (event.senderFrame !== event.sender.mainFrame || event.senderFrame.isDestroyed())
      throw new Error("Only the workspace runtime may publish embedded keymaps.");
    event.returnValue = currentLumineWindow(event).auxiliaryWindowBroker.invoke(
      id,
      "updateEmbeddedKeyboard",
      snapshot,
    );
  } catch {
    event.returnValue = { ok: false };
  }
};

const handleWindowBroadcast = (event, eventName, ...args) => {
  assertString(eventName, "eventName");
  const application = currentApplication();
  currentLumineWindow(event);
  for (const lumineWindow of application.getAllWindows()) {
    const contents = lumineWindow.browserWindow.webContents;
    if (contents === event.sender || contents.isDestroyed?.()) continue;
    if (application.lumineWindowsByWebContentsId.get(contents.id) !== lumineWindow) continue;
    lumineWindow.sendToRenderer(WINDOW_EVENT_CHANNEL, eventName, ...args);
  }
};

async function printDestination(outputPath) {
  const destination = path.resolve(outputPath);
  try {
    return await fs.promises.realpath(destination);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  // A dangling final link still names the file an ordinary write would create.
  let link;
  try {
    link = await fs.promises.readlink(destination);
  } catch (error) {
    if (["ENOENT", "EINVAL"].includes(error.code)) return destination;
    throw error;
  }
  const parent = await fs.promises.realpath(path.dirname(destination));
  return printDestination(path.resolve(parent, link));
}

async function publishPrintedPdf(outputPath, pdf) {
  const destination = await printDestination(outputPath);
  const directory = path.dirname(destination);
  await fs.promises.mkdir(directory, { recursive: true });
  const existing = await fs.promises.stat(destination).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (existing) {
    if (!existing.isFile()) {
      throw Object.assign(new Error(`The PDF destination is not a file: ${outputPath}`), {
        code: existing.isDirectory() ? "EISDIR" : "EINVAL",
      });
    }
    await fs.promises.access(destination, fs.constants.W_OK);
  }
  const mode = existing ? existing.mode & 0o777 : undefined;
  const temporary = path.join(directory, `.lumine-print-${crypto.randomUUID()}.tmp`);
  const file = await fs.promises.open(temporary, "wx", mode);
  try {
    try {
      await file.writeFile(pdf);
      if (existing && process.platform !== "win32") await file.chmod(mode);
    } finally {
      await file.close();
    }
    for (let retry = 0; ; retry++) {
      try {
        await fs.promises.rename(temporary, destination);
        return;
      } catch (error) {
        // A Windows reader may still hold the previous file while copying it.
        if (
          process.platform !== "win32" ||
          retry >= 4 ||
          !["EACCES", "EBUSY", "EPERM"].includes(error.code)
        )
          throw error;
        await delay(50 * (retry + 1));
      }
    }
  } catch (error) {
    await fs.promises.unlink(temporary).catch(() => {});
    throw error;
  }
}

// Render a complete HTML document to a PDF file.
//
// A package cannot do this itself: `BrowserWindow` is main-process only, and
// printing the window the document is displayed in would capture the tree view,
// the tabs and the status bar along with it. So the document is loaded into a
// window of its own, offscreen, with scripting off and no node — it is a user's
// own file rendered by a package, which is not a reason to run whatever script
// it happens to contain.
//
// It goes through a temporary file rather than a `data:` URL because a document
// with inlined images is easily larger than a URL is meant to be.
const printHtmlToPDF = async (html, outputPath, options) => {
  const sourcePath = path.join(app.getPath("temp"), `lumine-print-${crypto.randomUUID()}.html`);
  const printWindow = new BrowserWindow({
    frame: false,
    show: false,
    webPreferences: {
      javascript: false,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
    },
  });

  try {
    fs.writeFileSync(sourcePath, html);
    await printWindow.loadFile(sourcePath);
    // Backgrounds default on: a document whose code blocks and callouts lose
    // their fill prints as something the user did not see on screen.
    const pdf = await printWindow.webContents.printToPDF({ printBackground: true, ...options });
    await publishPrintedPdf(outputPath, pdf);
  } finally {
    printWindow.destroy();
    try {
      fs.unlinkSync(sourcePath);
    } catch {
      // Best effort: the PDF is already written, and the temp directory is the
      // operating system's problem after that.
    }
  }
};

const handleAppAction = async (shellInvoker, event, action, ...args) => {
  currentLumineWindow(event);
  const application = currentApplication();
  switch (action) {
    case "openPaneItemInNewWindow": {
      const sourceWindow = currentLumineWindow(event);
      const descriptor = args[0];
      if (
        descriptor?.kind !== "pane-item" ||
        descriptor.source?.windowId !== sourceWindow.id ||
        typeof descriptor.token !== "string" ||
        !descriptor.token ||
        descriptor.items?.length !== 1 ||
        typeof descriptor.items[0]?.uri !== "string"
      ) {
        throw new TypeError("A new window requires a valid pane item transfer from its source");
      }
      const destination = await application.openPaths({
        pathsToOpen: sourceWindow.projectRoots.length > 0 ? [...sourceWindow.projectRoots] : [null],
        newWindow: true,
        clearWindowState: true,
        devMode: sourceWindow.loadSettings.devMode,
        safeMode: sourceWindow.loadSettings.safeMode,
        paneItemTransfer: descriptor,
      });
      return destination.id;
    }
    case "setTaskProgress":
      assertWorkspaceFrame(event);
      application.taskProgress.update(currentLumineWindow(event), args[0], args[1], args[2]);
      return;
    case "removeTaskProgress":
      assertWorkspaceFrame(event);
      application.taskProgress.remove(currentLumineWindow(event), args[0], args[1]);
      return;
    case "getUserDefault":
      assertString(args[0], "key");
      if (
        !["string", "boolean", "integer", "float", "double", "url", "array", "dictionary"].includes(
          args[1],
        )
      ) {
        throw new TypeError("Unsupported user-default type");
      }
      return systemPreferences.getUserDefault(args[0], args[1]);
    case "getAccentColor":
      // `null` where the platform has no accent to give — a normal answer, not
      // an error, so the renderer simply keeps the theme's own accent.
      return getAccentColor();
    case "isDefaultProtocolClient":
      assertString(args[0], "protocol");
      assertOptionalString(args[1], "path");
      assertStringArray(args[2], "args", { optional: true });
      return app.isDefaultProtocolClient(args[0], args[1], args[2]);
    case "setAsDefaultProtocolClient":
      assertString(args[0], "protocol");
      assertOptionalString(args[1], "path");
      assertStringArray(args[2], "args", { optional: true });
      return app.setAsDefaultProtocolClient(args[0], args[1], args[2]);
    case "getFileIcon": {
      assertString(args[0], "path");
      const options = args[1] || {};
      if (typeof options !== "object" || Array.isArray(options)) {
        throw new TypeError("File-icon options must be an object");
      }
      if (options.size != null && !["small", "normal", "large"].includes(options.size)) {
        throw new TypeError("Unsupported file-icon size");
      }
      const icon = await app.getFileIcon(args[0], options);
      return icon && !icon.isEmpty() ? icon.toDataURL() : null;
    }
    case "printToPDF": {
      assertString(args[0], "html");
      assertString(args[1], "outputPath");
      const printOptions = args[2] ?? {};
      if (typeof printOptions !== "object" || Array.isArray(printOptions)) {
        throw new TypeError("PDF options must be an object");
      }
      try {
        await printHtmlToPDF(args[0], args[1], printOptions);
        return { outcome: "success", result: args[1] };
      } catch (error) {
        return { outcome: "failure", error: { message: error.message, code: error.code } };
      }
    }
    case "restart":
      application.restart();
      return;
    case "openApplication":
      try {
        const result = await applicationLauncher.openApplication(...args);
        return { outcome: "success", result };
      } catch (error) {
        return { outcome: "failure", error: { message: error.message, code: error.code } };
      }
    case "trashItem":
    case "showItemInFolder":
    case "openPath":
    case "openExternal":
      try {
        let target;
        if (action === "openExternal") {
          target = normalizeExternalUrl(args[0]);
        } else {
          assertString(args[0], "path");
          target = args[0];
        }
        const result = await shellInvoker.invoke(action, target);
        return { outcome: "success", result };
      } catch (error) {
        return { outcome: "failure", error: { message: error.message, code: error.code } };
      }
    default:
      throw new Error(`Unsupported application action: ${action}`);
  }
};

const handleSafeStorageAction = async (event, action, value) => {
  currentLumineWindow(event);
  switch (action) {
    case "isEncryptionAvailable":
      return safeStorage.isAsyncEncryptionAvailable();
    case "encrypt": {
      assertString(value, "plaintext");
      const encrypted = await safeStorage.encryptStringAsync(String(value));
      return encrypted.toString("base64");
    }
    case "decrypt": {
      assertString(value, "ciphertext");
      const { result, shouldReEncrypt } = await safeStorage.decryptStringAsync(
        Buffer.from(value, "base64"),
      );
      let replacementCiphertext = null;
      if (shouldReEncrypt) {
        replacementCiphertext = (await safeStorage.encryptStringAsync(result)).toString("base64");
      }
      return { result, replacementCiphertext };
    }
    default:
      throw new Error(`Unsupported safe-storage action: ${action}`);
  }
};

const handleSetupError = (event, detail) => {
  const lumineWindow = currentLumineWindow(event);
  if (lumineWindow.isSpec) {
    process.stderr.write(`${detail || "The spec window failed to initialize."}\n`);
    app.exit(1);
    return;
  }
  const window = lumineWindow.browserWindow;
  window.setSize(800, 600);
  window.center();
  window.show();
  window.webContents.openDevTools();
};

const handleProfileStartup = async (event) => {
  const contents = currentLumineWindow(event).browserWindow.webContents;
  if (contents.devToolsWebContents) return;
  const opened = new Promise((resolve) => contents.once("devtools-opened", resolve));
  contents.openDevTools();
  await opened;
};

const handleTestOutput = (event, stream, value) => {
  const lumineWindow = currentLumineWindow(event);
  if (!lumineWindow.isSpec) throw new Error("Test IPC is restricted to spec windows");
  switch (stream) {
    case "stdout":
      fs.writeSync(1, String(value));
      break;
    case "stderr":
      fs.writeSync(2, String(value));
      break;
    default:
      throw new Error(`Unsupported test output stream: ${stream}`);
  }
  event.returnValue = true;
};

const handleTestExit = (event, action, value) => {
  const lumineWindow = currentLumineWindow(event);
  if (!lumineWindow.isSpec) throw new Error("Test IPC is restricted to spec windows");
  assertInteger(value, "exit status");
  switch (action) {
    case "exit":
      // A headless test is a command-line process, not an application window.
      // Exit synchronously once its reporter has flushed: on macOS an active
      // renderer can prevent both app.exit() and a scheduled process.exit()
      // from ever running.
      // eslint-disable-next-line n/no-process-exit
      process.exit(value);
      return;
    default:
      throw new Error(`Unsupported test exit action: ${action}`);
  }
};

module.exports = function registerApplicationIpc(shellInvoker) {
  const appAction = handleAppAction.bind(null, shellInvoker);

  ipcMain.handle("lumine:window-bootstrap", handleWindowBootstrap);
  ipcMain.handle("lumine:package-catalog-cache", handlePackageCatalogCache);
  ipcMain.on("lumine:package-resource", handlePackageResourceUpdate);
  ipcMain.handle("lumine:file-watch", handleFileWatch);
  ipcMain.handle("lumine:window", handleWindowAction);
  ipcMain.handle("lumine:auxiliary-window", handleAuxiliaryWindow);
  ipcMain.on("lumine:auxiliary-window-keyboard-state", handleAuxiliaryWindowKeyboardState);
  ipcMain.handle("lumine:window-broadcast", handleWindowBroadcast);
  ipcMain.handle("lumine:app", appAction);
  ipcMain.handle("lumine:safe-storage", handleSafeStorageAction);
  ipcMain.handle("lumine:setup-error", handleSetupError);
  ipcMain.handle("lumine:profile-startup", handleProfileStartup);
  ipcMain.on("lumine:test-output", handleTestOutput);
  ipcMain.on("lumine:test-exit", handleTestExit);

  return {
    handlePackageResource,
    handlePackageCatalogCache,
    handleAppAction: appAction,
    handleSafeStorageAction,
    handleWindowAction,
    handleWindowBootstrap,
    handleWindowBroadcast,
  };
};
