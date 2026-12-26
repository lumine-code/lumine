const LumineWindow = require("./lumine-window");
const LumineProtocolHandler = require("./lumine-protocol-handler");
const { onDidChangeAccentColor } = require("./accent-color");
const StorageFolder = require("./storage-folder");
const Config = require("./config");
const ConfigFile = require("./config-file");
const FileWatchService = require("./file-watch-service");
const FileRecoveryService = require("./file-recovery-service");
const ProjectStateCoordinator = require("./project-state-coordinator");
const SessionStateMaintenance = require("./session-state-maintenance");
const TaskProgressManager = require("./task-progress-manager");
const ShellInvoker = require("./shell-invoker");
const StartupTime = require("./startup-time");
const ipcHelpers = require("./ipc-helpers");
const registerApplicationIpc = require("./application-ipc");
const WindowStateStore = require("./window-state-store");
const { getConfigFilePath } = require("./get-app-details.js");
const {
  BrowserWindow,
  ClipboardItem,
  Menu,
  app,
  clipboard,
  dialog,
  ipcMain,
  screen,
  shell,
} = require("electron");
const { CompositeDisposable, Disposable } = require("@lumine-code/event-kit");
const crypto = require("crypto");
const fs = require("@lumine-code/fs-plus");
const path = require("path");
const os = require("os");
const net = require("net");
const parseUri = require("./parse-uri");
const { promisify } = require("util");
const { EventEmitter } = require("events");
const { createRequire } = require("node:module");
const _ = require("@lumine-code/underscore-plus");
let FindParentDir = null;
const ConfigSchema = require("./config-schema");

const LocationSuffixRegExp = /(:\d+)(:\d+)?$/;
const shellInvoker = new ShellInvoker(shell);
const FIND_TEXT_MIME_TYPE = "electron application/findtext";

// Increment this when changing the serialization format of `${LUMINE_HOME}/storage/application.json` used by
// LumineApplication::saveCurrentWindowOptions() and LumineApplication::loadPreviousWindowOptions() in a backward-
// incompatible way.
const APPLICATION_STATE_VERSION = "1";

const getSocketSecretPath = (applicationVersion) => {
  const { username } = os.userInfo();
  const lumineHome = path.resolve(process.env.LUMINE_HOME);

  return path.join(lumineHome, "storage", `socket-secret-${username}-${applicationVersion}`);
};

// Pre-`storage/` location of the socket secret. Kept only so that upgrading from
// an older build can clean up the stray file it left at the config root.
const getLegacySocketSecretPath = (applicationVersion) => {
  const { username } = os.userInfo();
  const lumineHome = path.resolve(process.env.LUMINE_HOME);

  return path.join(lumineHome, `.lumine-socket-secret-${username}-${applicationVersion}`);
};

const unlinkIfExists = (targetPath) => {
  if (!fs.existsSync(targetPath)) return;
  try {
    fs.unlinkSync(targetPath);
  } catch (error) {
    // Ignore ENOENT in case the file was deleted between the exists check and
    // the call to unlink sync. This occurred occasionally on CI.
    if (error.code !== "ENOENT") throw error;
  }
};

const getSocketPath = (socketSecret) => {
  if (!socketSecret) {
    return null;
  }

  // Hash the secret to create the socket name to not expose it.
  const socketName = crypto
    .createHmac("sha256", socketSecret)
    .update("socketName")
    .digest("hex")
    .substr(0, 12);

  if (process.platform === "win32") {
    return `\\\\.\\pipe\\lumine-${socketName}-sock`;
  } else {
    return path.join(os.tmpdir(), `lumine-${socketName}.sock`);
  }
};

const getExistingSocketSecret = (applicationVersion) => {
  const socketSecretPath = getSocketSecretPath(applicationVersion);

  if (!fs.existsSync(socketSecretPath)) {
    return null;
  }

  return fs.readFileSync(socketSecretPath, "utf8");
};

const getRandomBytes = promisify(crypto.randomBytes);
const writeFile = promisify(fs.writeFile);

const createSocketSecret = async (applicationVersion) => {
  const socketSecret = (await getRandomBytes(16)).toString("hex");

  await writeFile(getSocketSecretPath(applicationVersion), socketSecret, {
    encoding: "utf8",
    mode: 0o600,
  });

  return socketSecret;
};

const encryptOptions = (options, secret) => {
  const message = JSON.stringify(options);
  const initVector = crypto.randomBytes(16); // AES uses 16 bytes for iV
  const cipher = crypto.createCipheriv("aes-256-gcm", secret, initVector);

  let content = cipher.update(message, "utf8", "hex");
  content += cipher.final("hex");

  const authTag = cipher.getAuthTag().toString("hex");

  return JSON.stringify({
    authTag,
    content,
    initVector: initVector.toString("hex"),
  });
};

const decryptOptions = (optionsMessage, secret) => {
  const { authTag, content, initVector } = JSON.parse(optionsMessage);

  const decipher = crypto.createDecipheriv("aes-256-gcm", secret, Buffer.from(initVector, "hex"));
  decipher.setAuthTag(Buffer.from(authTag, "hex"));

  let message = decipher.update(content, "hex", "utf8");
  message += decipher.final("utf8");

  return JSON.parse(message);
};

const applicationIpcHandlers = registerApplicationIpc(shellInvoker);

/**
 * The application's singleton class.
 *
 * It's the entry point into the Lumine application and maintains the global state
 * of the application. It runs in the main process, so it is not part of the API
 * a package can reach.
 *
 * @private
 */
module.exports = class LumineApplication extends EventEmitter {
  /**
   * @public
   * @status public
   *
   * The entry point into the Lumine application.
   */
  static open(options) {
    StartupTime.addMarker("main-process:lumine-application:open");

    const createApplication =
      options.createApplication ||
      (async () => {
        const app = new LumineApplication(options);
        await app.initialize(options);
        return app;
      });

    if (options.test || options.nativeSingleInstance) return createApplication(options);
    const socketSecret = getExistingSocketSecret(options.version);
    const socketPath = getSocketPath(socketSecret);

    // FIXME: Sometimes when socketPath doesn't exist, net.connect would strangely
    // take a few seconds to trigger 'error' event, it could be a bug of node
    // or electron, before it's fixed we check the existence of socketPath to
    // speedup startup.
    if (!socketPath || (process.platform !== "win32" && !fs.existsSync(socketPath))) {
      return createApplication(options);
    }

    // We haven't returned yet, so another editor main process must be running.

    return new Promise((resolve) => {
      const client = net.connect({ path: socketPath }, () => {
        client.write(encryptOptions(options, socketSecret), () => {
          client.end();
          app.quit();
          resolve(null);
        });
      });

      client.on("error", () => resolve(createApplication(options)));
    });
  }

  exit(status) {
    app.exit(status);
  }

  constructor(options) {
    StartupTime.addMarker("main-process:lumine-application:constructor:start");

    super();
    global.lumineApplication = this;
    this.quitting = false;
    this.quittingForUpdate = false;
    this.pendingWindowOpenCount = 0;
    this.quitAfterOpening = false;
    this.getAllWindows = this.getAllWindows.bind(this);
    this.getLastFocusedWindow = this.getLastFocusedWindow.bind(this);
    this.resourcePath = options.resourcePath;
    this.devResourcePath = options.devResourcePath;
    this.version = options.version;
    this.devMode = options.devMode;
    this.safeMode = options.safeMode;
    this.logFile = options.logFile;
    this.userDataDir = options.userDataDir;
    this._killProcess = options.killProcess || process.kill.bind(process);
    this.waitSessionsByWindow = new Map();
    this.lumineWindowsByWebContentsId = new Map();
    this.windowStack = new WindowStack();
    this.windowStateStore =
      options.windowStateStore ||
      new WindowStateStore({
        directory: path.join(process.env.LUMINE_HOME, "storage", "window-state"),
        displayService: screen,
      });
    this.taskProgress = new TaskProgressManager({
      setBadgeCount: (count) => app.setBadgeCount(count),
    });
    this.projectStateCoordinator = new ProjectStateCoordinator(this.getAllWindows);
    this.pendingWindowStateIds = new Map();
    this.sessionStateMaintenance =
      options.sessionStateMaintenance ||
      new SessionStateMaintenance({
        storagePath: path.join(process.env.LUMINE_HOME, "storage"),
        getProtectedWindowIds: () => this.getSessionStateProtectedWindowIds(),
      });

    this.fileWatchService = options.fileWatchService || new FileWatchService();
    this.mainFileWatchClient = this.fileWatchService.createClient("application-config");

    let configFilePath = getConfigFilePath({ returnPlaceholder: true });

    this.configFile = ConfigFile.at(configFilePath, this.mainFileWatchClient);
    this.config = new Config({
      saveCallback: (settings) => {
        if (!this.quitting) {
          return this.configFile
            .update(settings)
            .catch((error) => console.error("Failed to save user settings", error));
        }
      },
    });
    this.config.setSchema(null, {
      type: "object",
      properties: _.clone(ConfigSchema),
    });

    this.fileRecoveryService = new FileRecoveryService(
      path.join(process.env.LUMINE_HOME, "recovery"),
    );
    this.storageFolder = new StorageFolder(process.env.LUMINE_HOME);

    this.disposable = new CompositeDisposable();
    this.handleEvents();

    StartupTime.addMarker("main-process:lumine-application:constructor:end");
  }

  // This stuff was previously done in the constructor, but we want to be able to construct this object
  // for testing purposes without booting up the world. As you add tests, feel free to move instantiation
  // of these various sub-objects into the constructor, but you'll need to remove the side-effects they
  // perform during their construction, adding an initialize method that you call here.
  async initialize(options) {
    StartupTime.addMarker("main-process:lumine-application:initialize:start");

    global.lumineApplication = this;

    this.applicationMenu = null;
    if (process.platform === "darwin") {
      const MacApplicationMenu = require("./application-menu");
      this.applicationMenu = new MacApplicationMenu(this.version);
    }
    const configFilePromise = this.loadInitialConfig();
    const socketServer =
      options.test || options.nativeSingleInstance
        ? undefined
        : this.listenForArgumentsFromNewProcess();
    await Promise.all([socketServer, configFilePromise]);
    this.setupDockMenu();

    const result = await this.launch(options);

    StartupTime.addMarker("main-process:lumine-application:initialize:end");

    return result;
  }

  async destroy() {
    const windowsClosePromises = this.getAllWindows().map((window) => {
      window.close();
      return window.closedPromise;
    });
    await Promise.all(windowsClosePromises);
    await this.sessionStateMaintenance.close();
    this.taskProgress.dispose();
    this.disposable.dispose();
    await this.fileWatchService.close();
  }

  createFileWatchSession(window) {
    void this.releaseFileWatchSession(window).catch((error) => console.error(error));
    window.fileWatchSession = crypto.randomUUID();
    window.fileWatchOwners = new Set();
    return window.fileWatchSession;
  }

  async releaseFileWatchSession(window) {
    const owners = window.fileWatchOwners || [];
    window.fileWatchSession = null;
    window.fileWatchOwners = new Set();
    await Promise.all([...owners].map((owner) => this.fileWatchService.closeOwner(owner)));
  }

  loadInitialConfig() {
    this.configFilePromise ??= this.configFile.loadInitial().then(() => {
      if (this.disposable.disposed) return;
      this.disposable.add(
        this.config.onDidChange("core.colorProfile", () => this.promptForRestart()),
        this.config.onDidChange("core.allowWindowTransparency", () => this.promptForRestart()),
      );
      void this.configFile.watch({ lifetime: this.disposable }).catch((error) => {
        console.error("Unable to start configuration observation", error);
      });
    });
    return this.configFilePromise;
  }

  async launch(options) {
    await (this.configFilePromise ?? this.loadInitialConfig());

    let optionsForWindowsToOpen = [];
    let shouldReopenPreviousWindows = false;

    if (options.test) {
      optionsForWindowsToOpen.push(options);
    } else if (options.newWindow) {
      shouldReopenPreviousWindows = false;
    } else if (
      (options.pathsToOpen && options.pathsToOpen.length > 0) ||
      (options.urlsToOpen && options.urlsToOpen.length > 0)
    ) {
      optionsForWindowsToOpen.push(options);
      shouldReopenPreviousWindows = this.config.get("core.restorePreviousState") === "always";
    } else {
      shouldReopenPreviousWindows = this.config.get("core.restorePreviousState") !== "no";
    }

    if (!options.test) {
      const previousWindowOptions = await this.loadPreviousWindowOptions();
      if (shouldReopenPreviousWindows) {
        optionsForWindowsToOpen = [...previousWindowOptions, ...optionsForWindowsToOpen];
      }
    }

    if (optionsForWindowsToOpen.length === 0) {
      optionsForWindowsToOpen.push(options);
    }

    // Preserve window opening order
    const windows = [];
    const restoringIds = optionsForWindowsToOpen
      .map((options) => options.windowStateId)
      .filter((id) => typeof id === "string");
    for (const id of restoringIds) {
      this.pendingWindowStateIds.set(id, (this.pendingWindowStateIds.get(id) || 0) + 1);
    }
    try {
      for (const options of optionsForWindowsToOpen) {
        windows.push(await this.openWithOptions(options));
      }
      return windows;
    } finally {
      for (const id of restoringIds) {
        const count = this.pendingWindowStateIds.get(id);
        if (count > 1) this.pendingWindowStateIds.set(id, count - 1);
        else this.pendingWindowStateIds.delete(id);
      }
    }
  }

  getSessionStateProtectedWindowIds() {
    return new Set([
      ...this.pendingWindowStateIds.keys(),
      ...this.getAllWindows()
        .filter((window) => !window.isSpec)
        .map((window) => window.windowStateId)
        .filter((id) => typeof id === "string"),
    ]);
  }

  requestSessionStateCleanup() {
    if (!this.quitting) this.sessionStateMaintenance.schedule();
  }

  openWithOptions(options) {
    const {
      pathsToOpen,
      windowStateId,
      windowGeometryId,
      executedFrom,
      foldersToOpen,
      urlsToOpen,
      test,
      pidToKillWhenClosed,
      devMode,
      safeMode,
      newWindow,
      logFile,
      profileStartup,
      timeout,
      clearWindowState,
      addToLastWindow,
      preserveFocus,
      env,
    } = options;

    if (test) {
      return this.runTests({
        headless: true,
        devMode,
        resourcePath: this.resourcePath,
        executedFrom,
        pathsToOpen,
        windowStateId,
        logFile,
        timeout,
        env,
      });
    } else if (
      (pathsToOpen && pathsToOpen.length > 0) ||
      (foldersToOpen && foldersToOpen.length > 0)
    ) {
      return this.openPaths({
        pathsToOpen,
        foldersToOpen,
        windowStateId,
        windowGeometryId,
        executedFrom,
        pidToKillWhenClosed,
        newWindow,
        devMode,
        safeMode,
        profileStartup,
        clearWindowState,
        addToLastWindow,
        preserveFocus,
        env,
      });
    } else if (urlsToOpen && urlsToOpen.length > 0) {
      return Promise.all(
        urlsToOpen.map((urlToOpen) => this.openUrl({ urlToOpen, devMode, safeMode, env })),
      );
    } else {
      // Always open an editor window if this is the first instance of Lumine.
      return this.openPath({
        pathToOpen: null,
        windowStateId,
        windowGeometryId,
        pidToKillWhenClosed,
        newWindow,
        devMode,
        safeMode,
        profileStartup,
        clearWindowState,
        addToLastWindow,
        preserveFocus,
        env,
      });
    }
  }

  /**
   * @public
   * @status public
   *
   * Create a new `LumineWindow` bound to this application.
   */
  createWindow(settings) {
    return new LumineWindow(this, this.fileRecoveryService, settings);
  }

  /**
   * @public
   * @status public
   *
   * Removes the `LumineWindow` from the global window list.
   */
  removeWindow(window) {
    this.projectStateCoordinator.releaseWindow(window);
    this.unregisterLumineWindow(window);
    this.windowStack.removeWindow(window);
    if (!window.isSpec && this.getAllWindows().length === 0) {
      this.lastWindowGeometryId = window.windowGeometryId;
    }
    if (!window.isSpec) this.requestSessionStateCleanup();
    if (this.getAllWindows().length === 0 && process.platform !== "darwin") {
      if (this.pendingWindowOpenCount > 0) this.quitAfterOpening = true;
      else app.quit();
      return;
    }
    if (!window.isSpec) this.saveCurrentWindowOptions(true);
  }

  /**
   * @public
   * @status public
   *
   * Adds the `LumineWindow` to the global window list.
   */
  addWindow(window) {
    this.registerLumineWindow(window);
    this.windowStack.addWindow(window);
    if (this.applicationMenu) this.applicationMenu.addWindow(window.browserWindow);

    if (!window.isSpec) {
      const focusHandler = () => this.windowStack.touch(window);
      const blurHandler = () => this.saveCurrentWindowOptions(false);
      const accentColorChangeDisposable = onDidChangeAccentColor((newValue) => {
        window.sendToRenderer("did-change-accent-color", newValue);
      });
      window.browserWindow.on("focus", focusHandler);
      window.browserWindow.on("blur", blurHandler);
      window.browserWindow.once("closed", () => {
        this.killProcessesForWindow(window);
        this.windowStack.removeWindow(window);
        window.browserWindow.removeListener("focus", focusHandler);
        window.browserWindow.removeListener("blur", blurHandler);
        accentColorChangeDisposable.dispose();
      });
      window.browserWindow.webContents.once("did-finish-load", blurHandler);
      window.loadedPromise?.then(
        () => this.requestSessionStateCleanup(),
        () => {},
      );
      this.saveCurrentWindowOptions(false);
    }
  }

  getAllWindows() {
    return this.windowStack.all().slice();
  }

  registerLumineWindow(lumineWindow) {
    const id = lumineWindow?.browserWindow?.webContents?.id;
    if (id != null) this.lumineWindowsByWebContentsId.set(id, lumineWindow);
    if (!lumineWindow.resourceProtocol && lumineWindow.browserWindow?.webContents?.session) {
      lumineWindow.resourceProtocol = new LumineProtocolHandler({
        session: lumineWindow.browserWindow.webContents.session,
        assetsPath: path.join(process.env.LUMINE_HOME, "assets"),
        resourcePath: lumineWindow.resourcePath,
        safeMode: lumineWindow.safeMode,
      });
    }
  }

  unregisterLumineWindow(lumineWindow) {
    for (const [id, registeredWindow] of this.lumineWindowsByWebContentsId) {
      if (registeredWindow === lumineWindow) this.lumineWindowsByWebContentsId.delete(id);
    }
    lumineWindow.resourceProtocol?.dispose();
    lumineWindow.resourceProtocol = null;
  }

  showWindow(lumineWindow) {
    if (lumineWindow.offscreen || lumineWindow.isClosing()) return;
    const window = lumineWindow.browserWindow;
    window.show();
    lumineWindow.windowState?.restore();
    if (lumineWindow.preserveFocus) {
      lumineWindow.preserveFocus = false;
      return;
    }
    if (process.platform === "win32") {
      window.focus();
    } else if (process.platform === "darwin") {
      app.focus({ steal: true });
    }
  }

  getLastFocusedWindow(predicate) {
    return this.windowStack.getLastFocusedWindow(
      (window) => !window.isClosing() && (!predicate || predicate(window)),
    );
  }

  // Creates server to listen for additional lumine application launches.
  //
  // You can run the lumine command multiple times, but after the first launch
  // the other launches will just pass their information to this server and then
  // close immediately.
  async listenForArgumentsFromNewProcess() {
    this.socketSecretPromise = createSocketSecret(this.version);
    this.socketSecret = await this.socketSecretPromise;
    this.socketPath = getSocketPath(this.socketSecret);

    await this.deleteSocketFile();

    const server = net.createServer((connection) => {
      let data = "";
      connection.on("data", (chunk) => {
        data += chunk;
      });
      connection.on("end", async () => {
        let options;
        try {
          options = decryptOptions(data, this.socketSecret);
        } catch {
          // Error while parsing/decrypting the options passed by the client.
          // We cannot trust the client, aborting.
          return;
        }
        try {
          await (this.configFilePromise ?? this.loadInitialConfig());
          await this.openWithOptions(options);
        } catch (error) {
          console.error("Unable to open locations from another Lumine instance", error);
        }
      });
    });

    return new Promise((resolve) => {
      server.listen(this.socketPath, resolve);
      server.on("error", (error) => console.error("Application server failed", error));
    });
  }

  async deleteSocketFile() {
    if (process.platform === "win32") return;

    if (!this.socketSecretPromise) {
      return;
    }
    await this.socketSecretPromise;

    if (fs.existsSync(this.socketPath)) {
      try {
        fs.unlinkSync(this.socketPath);
      } catch (error) {
        // Ignore ENOENT errors in case the file was deleted between the exists
        // check and the call to unlink sync. This occurred occasionally on CI
        // which is why this check is here.
        if (error.code !== "ENOENT") throw error;
      }
    }
  }

  async deleteSocketSecretFile() {
    if (!this.socketSecretPromise) {
      return;
    }
    await this.socketSecretPromise;

    unlinkIfExists(getSocketSecretPath(this.version));
    // Remove the pre-`storage/` file too, so upgrading doesn't leave a stray
    // secret at the config root.
    unlinkIfExists(getLegacySocketSecretPath(this.version));
  }

  // Registers basic application commands, non-idempotent.
  handleEvents() {
    const createOpenSettings = ({ event, sameWindow }) => {
      const targetWindow = event ? this.lumineWindowForEvent(event) : this.focusedWindow();
      return {
        devMode: targetWindow ? targetWindow.devMode : false,
        safeMode: targetWindow ? targetWindow.safeMode : false,
        window: sameWindow && targetWindow ? targetWindow : null,
      };
    };

    this.on("application:quit", () => app.quit());
    this.on("application:new-window", () => this.openPath(createOpenSettings({})));
    this.on("application:new-file", () => (this.focusedWindow() || this).openPath());
    this.on("application:open-dev", () => this.promptForPathToOpen("all", { devMode: true }));
    this.on("application:restart-window-in-developer-mode", () =>
      this.restartWindowInDeveloperMode(),
    );
    this.on("application:reload-all-windows", () => this.reloadAllWindows());
    this.on("application:open-safe", () => this.promptForPathToOpen("all", { safeMode: true }));

    this.on("application:open-documentation", () =>
      shellInvoker.invoke("openExternal", "https://lumine-code.github.io/"),
    );
    this.on("application:open-api-reference", () =>
      shellInvoker.invoke("openExternal", "https://lumine-code.github.io/api/"),
    );
    this.on("application:report-issue", () =>
      shellInvoker.invoke(
        "openExternal",
        "https://github.com/lumine-code/lumine/issues/new/choose",
      ),
    );
    this.on("application:search-issues", () =>
      shellInvoker.invoke(
        "openExternal",
        "https://github.com/lumine-code/lumine/issues?q=is%3Aissue+is%3Aopen+sort%3Aupdated-desc",
      ),
    );

    if (process.platform === "darwin") {
      this.on("application:reopen-project", ({ paths }) => {
        const focusedWindow = this.focusedWindow();
        if (focusedWindow) {
          const { safeMode, devMode } = focusedWindow;
          this.openPaths({ pathsToOpen: paths, safeMode, devMode });
          return;
        }
        this.openPaths({ pathsToOpen: paths });
      });

      this.on("application:open", () => {
        const win = this.focusedWindow();
        if (win) {
          win.sendCommand("application:open");
        } else {
          this.promptForPathToOpen("all", createOpenSettings({ sameWindow: true }));
        }
      });
      this.on("application:open-file", () => {
        const win = this.focusedWindow();
        if (win) {
          win.sendCommand("application:open-file");
        } else {
          this.promptForPathToOpen("file", createOpenSettings({ sameWindow: true }));
        }
      });
      this.on("application:open-folder", () => {
        const win = this.focusedWindow();
        if (win) {
          win.sendCommand("application:open-folder");
        } else {
          this.promptForPathToOpen("folder", createOpenSettings({ sameWindow: true }));
        }
      });

      this.on("application:bring-all-windows-to-front", () =>
        Menu.sendActionToFirstResponder("arrangeInFront:"),
      );
      this.on("application:hide", () => Menu.sendActionToFirstResponder("hide:"));
      this.on("application:hide-other-applications", () =>
        Menu.sendActionToFirstResponder("hideOtherApplications:"),
      );
      this.on("application:minimize", () => Menu.sendActionToFirstResponder("performMiniaturize:"));
      this.on("application:unhide-all-applications", () =>
        Menu.sendActionToFirstResponder("unhideAllApplications:"),
      );
      this.on("application:zoom", () => Menu.sendActionToFirstResponder("zoom:"));
    } else {
      this.on("application:minimize", () => {
        const window = this.focusedWindow();
        if (window) (window.getFocusedNativeWindow?.() ?? window).minimize();
      });
      this.on("application:zoom", function () {
        const window = this.focusedWindow();
        if (window) (window.getFocusedNativeWindow?.() ?? window).maximize();
      });
    }

    this.openPathOnEvent("application:about", "lumine://about");
    this.openPathOnEvent("application:show-settings", "lumine://config");
    this.openPathOnEvent("application:open-your-config", "lumine://.lumine/config");
    this.openPathOnEvent("application:open-your-init-script", "lumine://.lumine/init-script");
    this.openPathOnEvent("application:open-your-keymap", "lumine://.lumine/keymap");
    this.openPathOnEvent("application:open-your-snippets", "lumine://.lumine/snippets");
    this.openPathOnEvent("application:open-your-stylesheet", "lumine://.lumine/stylesheet");
    const legalPath = (name) => {
      const source = path.join(__dirname, "..", name);
      return fs.existsSync(source) ? source : path.join(process.resourcesPath, name);
    };
    this.openPathOnEvent("application:open-license", legalPath("LICENSE"));
    this.openPathOnEvent("application:open-third-party-notices", legalPath("THIRD_PARTY_NOTICES"));

    this.disposable.add(
      this.configFile.onDidChange((settings) => {
        for (const window of this.getAllWindows()) {
          window.didChangeUserSettings(settings);
        }
        this.config.resetUserSettings(settings);
      }),
      this.config.onDidChange("core.zoomFactor", ({ newValue }) => {
        for (const window of this.getAllWindows()) {
          if (!window.isSpec) window.applyDefaultZoomFactor(newValue);
        }
      }),
      this.configFile.onDidError((notification) => {
        // A window can exist before its renderer can receive notifications.
        console.error(notification.message, notification.detail);
        const window = this.focusedWindow() || this.getLastFocusedWindow();
        window?.didFailToReadUserSettings(notification);
      }),
    );

    this.disposable.add(
      ipcHelpers.on(app, "before-quit", async (event) => {
        let resolveBeforeQuitPromise;
        this.lastBeforeQuitPromise = new Promise((resolve) => {
          resolveBeforeQuitPromise = resolve;
        });

        if (!this.quitting) {
          if (this.pendingWindowOpenCount > 0 && this.getAllWindows().length === 0) {
            event.preventDefault();
            this.quitAfterOpening = true;
            resolveBeforeQuitPromise();
            return;
          }
          this.quitting = true;
          event.preventDefault();
          const windowUnloadPromises = this.getAllWindows().map(async (window) => {
            const unloaded = await window.prepareToUnload({ reason: "close" });
            if (unloaded) {
              window.close();
              await window.closedPromise;
            }
            return unloaded;
          });
          const windowUnloadedResults = await Promise.all(windowUnloadPromises);
          if (
            windowUnloadedResults.every(Boolean) &&
            this.getAllWindows().length === 0 &&
            this.pendingWindowOpenCount === 0
          ) {
            // Commit to process exit synchronously. Closing shared services
            // earlier would let a new file request open against a dead service
            // while their asynchronous cleanup was still finishing.
            app.quit();
          } else {
            this.quitting = false;
          }
        }

        resolveBeforeQuitPromise();
      }),
    );

    this.disposable.add(
      ipcHelpers.on(app, "will-quit", () => {
        void this.sessionStateMaintenance.close();
        void this.fileWatchService.close({ force: true });
        this.killAllProcesses();

        return Promise.all([this.deleteSocketFile(), this.deleteSocketSecretFile()]);
      }),
    );

    // See: https://www.electronjs.org/docs/api/app#event-window-all-closed
    this.disposable.add(
      ipcHelpers.on(app, "window-all-closed", () => {
        if (this.applicationMenu != null) {
          this.applicationMenu.enableWindowSpecificItems(false);
        }
        // Don't quit when the last window is closed on macOS.
        if (process.platform !== "darwin") {
          if (this.pendingWindowOpenCount > 0) this.quitAfterOpening = true;
          else app.quit();
        }
      }),
    );

    // Triggered by the 'open-file' event from Electron:
    // https://electronjs.org/docs/api/app#event-open-file-macos
    // For example, this is fired when a file is dragged and dropped onto the Lumine application icon in the dock.
    this.disposable.add(
      ipcHelpers.on(app, "open-file", (event, pathToOpen) => {
        event.preventDefault();
        this.openPath({ pathToOpen });
      }),
    );

    this.disposable.add(
      ipcHelpers.on(app, "open-url", (event, urlToOpen) => {
        event.preventDefault();
        this.openUrl({
          urlToOpen,
          devMode: this.devMode,
          safeMode: this.safeMode,
        });
      }),
    );

    this.disposable.add(
      ipcHelpers.on(app, "activate", (event, hasVisibleWindows) => {
        if (hasVisibleWindows) return;
        if (event) event.preventDefault();
        this.emit("application:new-window");
      }),
    );

    this.disposable.add(
      ipcHelpers.on(ipcMain, "resolve-proxy", async (event, requestId, url) => {
        const proxy = await event.sender.session.resolveProxy(url);
        if (!event.sender.isDestroyed()) event.sender.send("did-resolve-proxy", requestId, proxy);
      }),
    );

    this.disposable.add(
      ipcHelpers.on(ipcMain, "did-change-history-manager", (event) => {
        for (let lumineWindow of this.getAllWindows()) {
          if (lumineWindow.browserWindow.webContents !== event.sender) {
            lumineWindow.sendToRenderer("did-change-history-manager");
          }
        }
      }),
      ipcHelpers.on(ipcMain, "did-change-package-storage", (event, change) => {
        if (!change || typeof change.scopeId !== "string" || typeof change.sourceId !== "string")
          return;
        if (change.revision != null && !Number.isFinite(change.revision)) return;
        for (const window of this.getAllWindows()) {
          if (window.browserWindow.webContents !== event.sender)
            window.sendToRenderer("did-change-package-storage", change);
        }
      }),
    );

    // A request from the associated render process to open a set of paths using the standard window location logic.
    // Used for application:reopen-project.
    this.disposable.add(
      ipcHelpers.on(ipcMain, "open", (event, options) => {
        if (options) {
          options = { ...options };
          // Persistent identities belong to restored or explicitly replaced
          // main-process windows; renderer callers always open a new identity.
          delete options.windowStateId;
          delete options.windowGeometryId;
          if (typeof options.pathsToOpen === "string") {
            options.pathsToOpen = [options.pathsToOpen];
          }

          if (options.here) {
            options.window = this.lumineWindowForEvent(event);
          }

          if (options.pathsToOpen && options.pathsToOpen.length > 0) {
            this.openPaths(options);
          } else {
            this.openPaths({ ...options, pathsToOpen: [null] });
          }
        } else {
          this.promptForPathToOpen("all", {});
        }
      }),
    );

    // Prompt for a file, folder, or either, then open the chosen paths. Files will be opened in the originating
    // window; folders will be opened in a new window unless an existing window exactly contains all of them.
    this.disposable.add(
      ipcHelpers.on(ipcMain, "open-chosen-any", (event, defaultPath) => {
        this.promptForPathToOpen(
          "all",
          createOpenSettings({ event, sameWindow: true }),
          defaultPath,
        );
      }),
    );
    this.disposable.add(
      ipcHelpers.on(ipcMain, "open-chosen-file", (event, defaultPath) => {
        this.promptForPathToOpen(
          "file",
          createOpenSettings({ event, sameWindow: true }),
          defaultPath,
        );
      }),
    );
    this.disposable.add(
      ipcHelpers.on(ipcMain, "open-chosen-folder", (event, defaultPath) => {
        this.promptForPathToOpen("folder", createOpenSettings({ event }), defaultPath);
      }),
    );

    this.disposable.add(
      ipcHelpers.on(ipcMain, "run-package-specs", (event, packageSpecPath, options = {}) => {
        this.runTests(
          Object.assign(
            {
              resourcePath: this.devResourcePath,
              pathsToOpen: [packageSpecPath],
              headless: false,
            },
            options,
          ),
        );
      }),
    );

    this.disposable.add(
      ipcHelpers.on(ipcMain, "command", (event, command) => {
        this.emit(command);
      }),
    );

    this.disposable.add(
      ipcHelpers.respondTo("set-user-settings", (window, settings, filePath) => {
        if (!this.quitting) {
          return ConfigFile.at(filePath || this.configFilePath, this.mainFileWatchClient).update(
            JSON.parse(settings),
          );
        }
      }),
    );

    // Electron 44 exposes its Promise-based clipboard only in the main process.
    // `src/clipboard-bridge.js` reaches this allow list through asynchronous IPC.
    // Return an envelope so a rejected clipboard operation cannot strand the
    // renderer waiting for a response.
    this.disposable.add(
      ipcHelpers.respondTo("clipboard", async (window, method, args) => {
        try {
          return { ok: true, value: await this.handleClipboardRequest(method, args || []) };
        } catch (error) {
          console.error(`Clipboard request '${method}' failed`, error);
          return { ok: false, error: error?.message || String(error) };
        }
      }),
    );

    this.disposable.add(
      ipcHelpers.on(ipcMain, "add-recent-document", (event, filename) =>
        app.addRecentDocument(filename),
      ),
    );

    this.disposable.add(
      ipcHelpers.respondTo("will-save-path", (window, path) =>
        this.fileRecoveryService.willSavePath(window, path),
      ),
    );

    this.disposable.add(
      ipcHelpers.respondTo("did-save-path", (window, path, lease) =>
        this.fileRecoveryService.didSavePath(window, path, lease),
      ),
    );

    this.disposable.add(this.disableVisualZoomOnDisplayChange());
  }

  // Performs one Promise-based Electron 44 clipboard operation on behalf of a
  // renderer. The method name arrives over IPC, so this is an allow list rather
  // than a dispatch table: anything unrecognised reads as an empty clipboard.
  async handleClipboardRequest(method, args) {
    const type = method === "readText" ? args[0] : method === "writeText" ? args[1] : null;
    const target = type === "selection" ? clipboard.selection : clipboard;
    if (!target) return null;

    switch (method) {
      case "readText":
        return target.readText();
      case "writeText":
        await target.writeText(args[0]);
        return null;
      case "readFindText": {
        const item = (await clipboard.read()).find((entry) =>
          entry.types.includes(FIND_TEXT_MIME_TYPE),
        );
        if (!item) return "";
        return (await item.getType(FIND_TEXT_MIME_TYPE)).text();
      }
      case "writeFindText":
        await clipboard.write([new ClipboardItem({ [FIND_TEXT_MIME_TYPE]: args[0] })]);
        return null;
      case "readImage": {
        for (const item of await clipboard.read()) {
          const type = item.types.includes("image/png")
            ? "image/png"
            : item.types.find((entry) => entry.startsWith("image/"));
          if (type) return Buffer.from(await (await item.getType(type)).arrayBuffer());
        }
        return null;
      }
      case "writeImage":
        await clipboard.write([
          new ClipboardItem({
            "image/png": new Blob([Buffer.from(args[0])], { type: "image/png" }),
          }),
        ]);
        return null;
      default:
        return null;
    }
  }

  setupDockMenu() {
    if (process.platform === "darwin") {
      return app.dock.setMenu(
        Menu.buildFromTemplate([
          {
            label: "New Window",
            click: () => this.emit("application:new-window"),
          },
        ]),
      );
    }
  }

  /**
   * @public
   * @status public
   *
   * Executes the given command.
   *
   * If it isn't handled globally, delegate to the currently focused window.
   *
   * command - The string representing the command.
   * args - The optional arguments to pass along.
   */
  sendCommand(command, ...args) {
    if (!this.emit(command, ...args)) {
      const focusedWindow = this.focusedWindow();
      if (focusedWindow) {
        return focusedWindow.sendCommand(command, ...args);
      } else {
        return this.sendCommandToFirstResponder(command);
      }
    }
  }

  /**
   * @public
   * @status public
   *
   * Executes the given command on the given window.
   *
   * command - The string representing the command.
   * lumineWindow - The `LumineWindow` to send the command to.
   * args - The optional arguments to pass along.
   */
  sendCommandToWindow(command, lumineWindow, ...args) {
    if (!this.emit(command, ...args)) {
      if (lumineWindow) {
        return lumineWindow.sendCommand(command, ...args);
      } else {
        return this.sendCommandToFirstResponder(command);
      }
    }
  }

  // Translates the command into macOS action and sends it to application's first
  // responder.
  sendCommandToFirstResponder(command) {
    if (process.platform !== "darwin") return false;

    switch (command) {
      case "core:undo":
        Menu.sendActionToFirstResponder("undo:");
        break;
      case "core:redo":
        Menu.sendActionToFirstResponder("redo:");
        break;
      case "core:copy":
        Menu.sendActionToFirstResponder("copy:");
        break;
      case "core:cut":
        Menu.sendActionToFirstResponder("cut:");
        break;
      case "core:paste":
        Menu.sendActionToFirstResponder("paste:");
        break;
      case "core:select-all":
        Menu.sendActionToFirstResponder("selectAll:");
        break;
      default:
        return false;
    }
    return true;
  }

  /**
   * @public
   * @status public
   *
   * Open the given path in the focused window when the event is
   * triggered.
   *
   * A new window will be created if there is no currently focused window.
   *
   * eventName - The event to listen for.
   * pathToOpen - The path to open when the event is triggered.
   */
  openPathOnEvent(eventName, pathToOpen) {
    this.on(eventName, () => {
      const window = this.focusedWindow();
      if (window) {
        return window.openPath(pathToOpen);
      } else {
        return this.openPath({ pathToOpen });
      }
    });
  }

  // Returns the `LumineWindow` for the given locations.
  windowForLocations(locationsToOpen, devMode, safeMode) {
    return this.getLastFocusedWindow(
      (window) =>
        !window.isSpec &&
        window.devMode === devMode &&
        window.safeMode === safeMode &&
        window.containsLocations(locationsToOpen),
    );
  }

  // Returns the `LumineWindow` for the given ipcMain event.
  lumineWindowForEvent({ sender }) {
    return this.lumineWindowForSender(sender);
  }

  lumineWindowForSender(sender) {
    const lumineWindow = sender && this.lumineWindowsByWebContentsId.get(sender.id);
    if (
      !lumineWindow ||
      lumineWindow.browserWindow.webContents !== sender ||
      sender.isDestroyed?.() ||
      lumineWindow.browserWindow.isDestroyed?.()
    ) {
      throw new Error("IPC sender is not a registered Lumine window");
    }
    return lumineWindow;
  }

  lumineWindowForBrowserWindow(browserWindow) {
    return this.getAllWindows().find(
      (lumineWindow) => lumineWindow.browserWindow === browserWindow,
    );
  }

  /**
   * @public
   * @status public
   *
   * @returns {LumineWindow|undefined} currently focused `LumineWindow` or undefined if none.
   */
  focusedWindow() {
    return this.getAllWindows().find((window) => !window.isClosing() && window.isFocused());
  }

  async reloadAllWindows() {
    await Promise.all(
      this.getAllWindows().map(async (window) => {
        if (window.browserWindow.isDestroyed()) return;
        try {
          await window.reload();
        } catch (error) {
          console.error("Failed to reload window", error);
        }
      }),
    );
  }

  // Keep the native window and its persisted identity while replacing only
  // the renderer generation. Electron window names cannot overlap.
  async restartWindowInDeveloperMode() {
    const sourceWindow = this.focusedWindow();
    if (!sourceWindow) return;
    if (sourceWindow.devMode) return sourceWindow.reload();

    try {
      await this.saveCurrentWindowOptions(false);
    } catch (error) {
      console.error("Failed to save the current window before development mode", error);
      return;
    }
    sourceWindow.unloading = true;
    let canUnload;
    try {
      canUnload = await sourceWindow.prepareToUnload({ reason: "replace" });
    } catch (error) {
      sourceWindow.unloading = false;
      console.error("Failed to prepare the window for development mode", error);
      return;
    }
    if (!canUnload) {
      sourceWindow.unloading = false;
      return;
    }
    if (sourceWindow.isClosing()) {
      return;
    }

    const previousSettings = { ...sourceWindow.loadSettings };
    try {
      let resourcePath = this.resourcePath;
      let windowInitializationScript = require.resolve("./initialize-application-window");
      if (this.devResourcePath) {
        try {
          windowInitializationScript = require.resolve(
            path.join(this.devResourcePath, "src", "initialize-application-window"),
          );
          resourcePath = this.devResourcePath;
        } catch {
          // An installed build can enter development mode without a checkout.
        }
      }
      await sourceWindow.reload({
        skipPrepareToUnload: true,
        loadSettings: { devMode: true, safeMode: false, resourcePath, windowInitializationScript },
      });
      if (sourceWindow.isClosing()) return;
    } catch (error) {
      if (sourceWindow.isClosing() || sourceWindow.browserWindow.isDestroyed?.()) return;
      sourceWindow.unloading = false;
      try {
        await sourceWindow.reload({ skipPrepareToUnload: true, loadSettings: previousSettings });
      } catch (reloadError) {
        console.error("Failed to restore the original window", reloadError);
      }
      console.error("Failed to restart the window in developer mode", error);
      return;
    }

    return sourceWindow;
  }

  // Get the platform-specific window offset for new windows.
  getWindowOffsetForCurrentPlatform() {
    const offsetByPlatform = {
      darwin: 22,
      win32: 26,
    };
    return offsetByPlatform[process.platform] || 0;
  }

  // Get the dimensions for opening a new window by cascading as appropriate to
  // the platform.
  getDimensionsForNewWindow() {
    const window = this.focusedWindow() || this.getLastFocusedWindow();
    if (!window || window.isMaximized()) return;
    const dimensions = window.getDimensions();
    if (dimensions) {
      const offset = this.getWindowOffsetForCurrentPlatform();
      dimensions.x += offset;
      dimensions.y += offset;
      return dimensions;
    }
  }

  getWindowGeometryIdForNewWindow(windowStateId) {
    // A fresh document session still inherits the last desktop window's
    // geometry. Reusing its session identity would also reopen its documents.
    if (!windowStateId && this.getAllWindows().length === 0) return this.lastWindowGeometryId;
  }

  /**
   * @public
   * @status public
   *
   * Opens a single path, in an existing window if possible.
   *
   * options -
   *   :pathToOpen - The file path to open
   *   :pidToKillWhenClosed - The integer of the pid to kill
   *   :newWindow - Boolean of whether this should be opened in a new window.
   *   :devMode - Boolean to control the opened window's dev mode.
   *   :safeMode - Boolean to control the opened window's safe mode.
   *   :profileStartup - Boolean to control creating a profile of the startup time.
   *   :window - `LumineWindow` to open file paths in.
   *   :addToLastWindow - Boolean of whether this should be opened in last focused window.
   */
  openPath({
    pathToOpen,
    windowStateId,
    windowGeometryId,
    pidToKillWhenClosed,
    newWindow,
    devMode,
    safeMode,
    profileStartup,
    window,
    clearWindowState,
    addToLastWindow,
    env,
  } = {}) {
    return this.openPaths({
      pathsToOpen: [pathToOpen],
      windowStateId,
      windowGeometryId,
      pidToKillWhenClosed,
      newWindow,
      devMode,
      safeMode,
      profileStartup,
      window,
      clearWindowState,
      addToLastWindow,
      env,
    });
  }

  /**
   * @public
   * @status public
   *
   * Opens multiple paths, in existing windows if possible.
   *
   * options -
   *   :pathsToOpen - The array of file paths to open
   *   :foldersToOpen - An array of additional paths to open that must be existing directories
   *   :pidToKillWhenClosed - The integer of the pid to kill
   *   :newWindow - Boolean of whether this should be opened in a new window.
   *   :devMode - Boolean to control the opened window's dev mode.
   *   :safeMode - Boolean to control the opened window's safe mode.
   *   :windowDimensions - Object with height and width keys.
   *   :window - `LumineWindow` to open file paths in.
   *   :addToLastWindow - Boolean of whether this should be opened in last focused window.
   */
  async openPaths(options = {}) {
    return this.#runWindowOpen(() => this.#openPaths(options));
  }

  async #runWindowOpen(operation) {
    this.pendingWindowOpenCount++;
    try {
      return await operation();
    } finally {
      this.pendingWindowOpenCount--;
      if (this.pendingWindowOpenCount === 0 && this.quitAfterOpening) {
        this.quitAfterOpening = false;
        if (this.getAllWindows().length === 0) app.quit();
      }
    }
  }

  async #openPaths({
    pathsToOpen,
    opener,
    openerPath,
    initialLine,
    initialColumn,
    uriFragment,
    foldersToOpen,
    windowStateId,
    windowGeometryId,
    executedFrom,
    pidToKillWhenClosed,
    newWindow,
    reuseEmptyWindow = true,
    devMode,
    safeMode,
    windowDimensions,
    profileStartup,
    window,
    clearWindowState,
    addToLastWindow,
    preserveFocus,
    env,
    paneItemTransfer,
  } = {}) {
    if (!env) env = process.env;
    if (!pathsToOpen) pathsToOpen = [];
    if (!foldersToOpen) foldersToOpen = [];

    devMode = process.env.LUMINE_DEV_MODE === "1" || Boolean(devMode);
    safeMode = Boolean(safeMode);
    clearWindowState = Boolean(clearWindowState);

    const locationsToOpen = await Promise.all(
      pathsToOpen.map((pathToOpen) =>
        this.parsePathToOpen(pathToOpen, executedFrom, {
          hasWaitSession: pidToKillWhenClosed != null,
        }),
      ),
    );

    if (opener != null || initialLine != null || initialColumn != null || uriFragment != null) {
      for (const [index, location] of locationsToOpen.entries()) {
        // A directory's original spelling can include a trailing separator lost during parsing.
        const matchesOpener =
          openerPath == null
            ? !location.isDirectory
            : location.pathToOpen === openerPath ||
              (location.isDirectory && pathsToOpen[index] === openerPath);
        if (matchesOpener) {
          if (opener != null) location.opener = opener;
          if (Number.isInteger(initialLine) && initialLine >= 0) location.initialLine = initialLine;
          if (Number.isInteger(initialColumn) && initialColumn >= 0)
            location.initialColumn = initialColumn;
          if (typeof uriFragment === "string") location.uriFragment = uriFragment;
        }
      }
    }

    for (const folderToOpen of foldersToOpen) {
      locationsToOpen.push({
        pathToOpen: folderToOpen,
        initialLine: null,
        initialColumn: null,
        exists: true,
        isDirectory: true,
        hasWaitSession: pidToKillWhenClosed != null,
      });
    }

    if (locationsToOpen.length === 0) {
      return;
    }

    const hasNonEmptyPath = locationsToOpen.some((location) => location.pathToOpen);

    let existingWindow;

    if (hasNonEmptyPath && newWindow) {
      if (!windowStateId && reuseEmptyWindow) {
        // `newWindow` keeps the request out of windows that already own a
        // project, but a compatible project-less window is equivalent to a new
        // one and can be claimed without paying for another renderer.
        existingWindow = this.getLastFocusedWindow((win) => {
          return (
            !win.isSpec &&
            !win.hasProjectPaths() &&
            win.devMode === devMode &&
            win.safeMode === safeMode
          );
        });
      }
    } else if (hasNonEmptyPath) {
      // An explicitly provided LumineWindow has precedence.
      existingWindow = window?.isClosing() ? undefined : window;

      // If no window is specified and at least one path is provided, locate an existing window that contains all
      // provided paths.
      if (!existingWindow && hasNonEmptyPath) {
        existingWindow = this.windowForLocations(locationsToOpen, devMode, safeMode);
      }

      // No window specified, no existing window found, and addition to the last window requested. Find the last
      // focused window that matches the requested dev and safe modes.
      if (!existingWindow && addToLastWindow) {
        existingWindow = this.getLastFocusedWindow((win) => {
          return !win.isSpec && win.devMode === devMode && win.safeMode === safeMode;
        });
      }

      // Fall back to the last focused window that has no project roots.
      if (!existingWindow) {
        existingWindow = this.getLastFocusedWindow((win) => !win.isSpec && !win.hasProjectPaths());
      }

      // One last case: if *no* paths are directories, add to the last focused window.
      if (!existingWindow) {
        const noDirectories = locationsToOpen.every((location) => !location.isDirectory);
        if (noDirectories) {
          existingWindow = this.getLastFocusedWindow((win) => {
            return !win.isSpec && win.devMode === devMode && win.safeMode === safeMode;
          });
        }
      }
    }

    let openedWindow;
    if (existingWindow) {
      const accepted = await existingWindow.openLocations(locationsToOpen);
      if (accepted !== true || existingWindow.isClosing()) existingWindow = undefined;
    }
    if (existingWindow) {
      openedWindow = existingWindow;
      StartupTime.addMarker("main-process:lumine-application:open-in-existing");
      if (!preserveFocus) {
        if (openedWindow.isMinimized()) {
          openedWindow.restore();
          // Explicitly focus the restored window on Windows.
          if (process.platform === "win32") openedWindow.focus();
        } else {
          openedWindow.focus();
        }
        // On macOS, focusing the window does not necessarily activate Lumine.
        // Do not call `app.focus()` on Windows: Electron implements it by
        // focusing the application's first window, which may be unrelated.
        if (process.platform === "darwin") {
          app.focus({ steal: true });
        }
      }
      openedWindow.replaceEnvironment(env);
    } else {
      let resourcePath, windowInitializationScript;
      if (devMode) {
        try {
          windowInitializationScript = require.resolve(
            path.join(this.devResourcePath, "src", "initialize-application-window"),
          );
          resourcePath = this.devResourcePath;
        } catch {
          /* ignore */
        }
      }

      if (!windowInitializationScript) {
        windowInitializationScript = require.resolve("./initialize-application-window");
      }
      if (!resourcePath) resourcePath = this.resourcePath;
      if (!windowDimensions) windowDimensions = this.getDimensionsForNewWindow();

      StartupTime.addMarker("main-process:lumine-application:create-window");
      openedWindow = this.createWindow({
        locationsToOpen,
        windowStateId,
        windowGeometryId: windowGeometryId ?? this.getWindowGeometryIdForNewWindow(windowStateId),
        windowInitializationScript,
        resourcePath,
        devMode,
        safeMode,
        windowDimensions,
        profileStartup,
        clearWindowState,
        env,
        paneItemTransfer,
      });
      openedWindow.preserveFocus = preserveFocus;
      this.addWindow(openedWindow);
      openedWindow.focus();
    }

    if (pidToKillWhenClosed != null) {
      let sessions = this.waitSessionsByWindow.get(openedWindow);
      if (!sessions) {
        sessions = new Set();
        this.waitSessionsByWindow.set(openedWindow, sessions);
      }
      sessions.add({
        pid: pidToKillWhenClosed,
        remainingPaths: new Set(
          locationsToOpen.map((location) => location.pathToOpen).filter(Boolean),
        ),
      });
    }

    return openedWindow;
  }

  // Kill all processes associated with opened windows.
  killAllProcesses() {
    for (const window of this.waitSessionsByWindow.keys()) {
      this.killProcessesForWindow(window);
    }
  }

  killProcessesForWindow(window) {
    const sessions = this.waitSessionsByWindow.get(window);
    if (!sessions) return;
    this.waitSessionsByWindow.delete(window);
    for (const session of sessions) {
      this.killProcess(session.pid);
    }
  }

  windowDidClosePathWithWaitSession(window, initialPath) {
    const sessions = this.waitSessionsByWindow.get(window);
    if (!sessions) return;
    for (const session of sessions) {
      if (session.remainingPaths.delete(initialPath) && session.remainingPaths.size === 0) {
        sessions.delete(session);
        this.killProcess(session.pid);
      }
    }
    if (sessions.size === 0) this.waitSessionsByWindow.delete(window);
  }

  // Kill the process with the given pid.
  killProcess(pid) {
    try {
      const parsedPid = parseInt(pid);
      if (isFinite(parsedPid)) this._killProcess(parsedPid);
    } catch (error) {
      if (error.code !== "ESRCH") {
        console.log(
          `Killing process ${pid} failed: ${error.code != null ? error.code : error.message}`,
        );
      }
    }
  }

  async saveCurrentWindowOptions(allowEmpty = false) {
    if (this.quitting) return;

    const windows = this.getAllWindows();
    const hasASpecWindow = windows.some((window) => window.isSpec);

    if (windows.length === 1 && hasASpecWindow) return;

    const windowsByStateId = new Map();
    for (const window of windows.filter((candidate) => !candidate.isSpec)) {
      const previous = windowsByStateId.get(window.windowStateId);
      if (!previous || previous.windowStateTransferPending) {
        windowsByStateId.set(window.windowStateId, window);
      }
    }

    const state = {
      version: APPLICATION_STATE_VERSION,
      lastWindowGeometryId:
        windowsByStateId.values().next().value?.windowGeometryId ?? this.lastWindowGeometryId,
      windows: Array.from(windowsByStateId.values()).map((window) => ({
        projectRoots: window.projectRoots,
        windowStateId: window.windowStateId,
        windowGeometryId: window.windowGeometryId,
      })),
    };
    state.windows.reverse();

    if (state.windows.length > 0 || allowEmpty) {
      await this.storageFolder.store("application.json", state);
      this.emit("application:did-save-state");
    }
  }

  async loadPreviousWindowOptions() {
    const state = await this.storageFolder.load("application.json");
    if (!state) {
      return [];
    }

    if (state.version === APPLICATION_STATE_VERSION) {
      // Lumine >=1.36.1
      // Geometry identities are independent of document sessions. Older records
      // used the session identity for both.
      if (this.getAllWindows().length === 0) {
        const lastWindow = state.windows.at(-1);
        this.lastWindowGeometryId =
          state.lastWindowGeometryId ?? lastWindow?.windowGeometryId ?? lastWindow?.windowStateId;
      }
      return state.windows.map((each) => ({
        foldersToOpen: each.projectRoots,
        windowStateId: each.windowStateId,
        windowGeometryId: each.windowGeometryId ?? each.windowStateId,
        devMode: this.devMode,
        safeMode: this.safeMode,
        newWindow: true,
      }));
    } else if (state.version === undefined) {
      // Lumine <= 1.36.0
      // Schema: [{initialPaths: ['<root-dir>', ...]}, ...]
      return Promise.all(
        state.map(async (windowState) => {
          // Classify each window's initialPaths as directories or non-directories
          const classifiedPaths = await Promise.all(
            windowState.initialPaths.map(
              (initialPath) =>
                new Promise((resolve) => {
                  fs.isDirectory(initialPath, (isDir) => resolve({ initialPath, isDir }));
                }),
            ),
          );

          // Only accept initialPaths that are existing directories
          return {
            foldersToOpen: classifiedPaths
              .filter(({ isDir }) => isDir)
              .map(({ initialPath }) => initialPath),
            devMode: this.devMode,
            safeMode: this.safeMode,
            newWindow: true,
          };
        }),
      );
    } else {
      // Unrecognized version (from a newer Lumine?)
      return [];
    }
  }

  // Open an lumine:// url.
  //
  // The host of the URL being opened is assumed to be the package name
  // responsible for opening the URL.  A new window will be created with
  // that package's `urlMain` as the bootstrap script.
  //
  // options -
  //   :urlToOpen - The lumine:// url to open.
  //   :devMode - Boolean to control the opened window's dev mode.
  //   :safeMode - Boolean to control the opened window's safe mode.
  openUrl({ urlToOpen, devMode, safeMode, env }) {
    const parsedUrl = parseUri(urlToOpen);
    if (!parsedUrl || parsedUrl.protocol !== "lumine:") return;

    const pack = this.findPackageWithName(parsedUrl.host, devMode);
    if (pack && pack.urlMain) {
      return this.openPackageUrlMain(
        parsedUrl.host,
        pack.urlMain,
        urlToOpen,
        devMode,
        safeMode,
        env,
      );
    } else {
      return this.openPackageUriHandler(urlToOpen, parsedUrl, devMode, safeMode, env);
    }
  }

  openPackageUriHandler(url, parsedUrl, devMode, safeMode, env) {
    return this.#runWindowOpen(() =>
      this.#openPackageUriHandler(url, parsedUrl, devMode, safeMode, env),
    );
  }

  async #openPackageUriHandler(url, parsedUrl, devMode, safeMode, env) {
    let bestWindow;

    if (parsedUrl.host === "core") {
      const predicate = require("./core-uri-handlers").windowPredicate(parsedUrl);
      bestWindow = this.getLastFocusedWindow((win) => !win.isSpecWindow() && predicate(win));
    }

    if (!bestWindow) bestWindow = this.getLastFocusedWindow((win) => !win.isSpecWindow());

    if (bestWindow) {
      const accepted = await bestWindow.sendURIMessage(url);
      if (accepted === true && !bestWindow.isClosing()) {
        bestWindow.focus();
        return bestWindow;
      }
    }
    let windowInitializationScript;
    let { resourcePath } = this;
    if (devMode) {
      try {
        windowInitializationScript = require.resolve(
          path.join(this.devResourcePath, "src", "initialize-application-window"),
        );
        resourcePath = this.devResourcePath;
      } catch {
        /* ignore */
      }
    }

    if (!windowInitializationScript) {
      windowInitializationScript = require.resolve("./initialize-application-window");
    }

    const windowDimensions = this.getDimensionsForNewWindow();
    const window = this.createWindow({
      resourcePath,
      windowInitializationScript,
      devMode,
      safeMode,
      windowDimensions,
      windowGeometryId: this.getWindowGeometryIdForNewWindow(),
      env,
    });
    this.addWindow(window);
    window.on("window:loaded", () => {
      if (!window.isClosing()) window.sendURIMessage(url);
    });
    return window;
  }

  findPackageWithName(packageName, devMode) {
    return this.getPackageManager(devMode)
      .getAvailablePackageMetadata()
      .find(({ name }) => name === packageName);
  }

  openPackageUrlMain(packageName, packageUrlMain, urlToOpen, devMode, safeMode, env) {
    const packagePath = this.getPackageManager(devMode).resolvePackagePath(packageName);
    const windowInitializationScript = path.resolve(packagePath, packageUrlMain);
    const windowDimensions = this.getDimensionsForNewWindow();
    const window = this.createWindow({
      windowInitializationScript,
      resourcePath: this.resourcePath,
      devMode,
      safeMode,
      urlToOpen,
      windowDimensions,
      windowGeometryId: this.getWindowGeometryIdForNewWindow(),
      env,
    });
    this.addWindow(window);
    return window;
  }

  getPackageManager(devMode) {
    if (this.packages == null) {
      const PackageManager = require("./package-manager");
      this.packages = new PackageManager({});
      this.packages.initialize({
        configDirPath: process.env.LUMINE_HOME,
        devMode,
        resourcePath: this.resourcePath,
      });
    }

    return this.packages;
  }

  // Opens up a new `LumineWindow` to run specs within.
  //
  // options -
  //   :headless - A Boolean that, if true, will close the window upon
  //                   completion.
  //   :resourcePath - The path to include specs from.
  //   :specPath - The directory to load specs from.
  //   :safeMode - A Boolean that, if true, won't run specs from ~/.lumine/packages
  //               and ~/.lumine/packages-dev, defaults to false.
  runTests({ headless, resourcePath, executedFrom, pathsToOpen, logFile, safeMode, timeout, env }) {
    let windowInitializationScript;
    if (resourcePath !== this.resourcePath && !fs.existsSync(resourcePath)) {
      ({ resourcePath } = this);
    }

    const timeoutInSeconds = Number.parseFloat(timeout);
    if (!Number.isNaN(timeoutInSeconds)) {
      const timeoutHandler = () => {
        console.log(
          `The test suite has timed out because it has been running for more than ${timeoutInSeconds} seconds.`,
        );
        this.exit(124); // Use the same exit code as the UNIX timeout util.
      };
      setTimeout(timeoutHandler, timeoutInSeconds * 1000);
    }

    try {
      windowInitializationScript = require.resolve(
        path.resolve(this.devResourcePath, "src", "initialize-test-window"),
      );
    } catch {
      windowInitializationScript = require.resolve(
        path.resolve(__dirname, "..", "src", "initialize-test-window"),
      );
    }

    const testPaths = [];
    if (pathsToOpen != null) {
      for (let pathToOpen of pathsToOpen) {
        testPaths.push(path.resolve(executedFrom, fs.normalize(pathToOpen)));
      }
    }

    // `exit()` hands the process to Electron, which does not unwind this stack
    // the way `process.exit()` is assumed to, so every failure below returns as
    // well. Otherwise the run carries a null path into `createWindow` and dies
    // on a type error instead of on the message it just printed.
    if (testPaths.length === 0) {
      process.stderr.write("Error: Specify at least one test path.\n\n");
      this.exit(1);
      return null;
    }

    const legacyTestRunnerPath = this.resolveLegacyTestRunnerPath();
    const testRunnerPath = this.resolveTestRunnerPath(testPaths[0]);
    if (testRunnerPath == null) return null;

    const devMode = true;
    const isSpec = true;
    // Local command-line runs on Windows must not cover the developer's
    // workspace with a native window. Electron's Linux offscreen compositor
    // does not deliver animation frames reliably, so other platforms retain
    // showInactive(). CI still uses a visible, focused window so specs that
    // assert real focus behaviour keep their coverage there.
    const offscreen = Boolean(headless && !process.env.CI && process.platform === "win32");
    if (safeMode == null) {
      safeMode = false;
    }
    const window = this.createWindow({
      windowInitializationScript,
      resourcePath,
      headless,
      offscreen,
      isSpec,
      devMode,
      testRunnerPath,
      legacyTestRunnerPath,
      testPaths,
      logFile,
      safeMode,
      env,
    });
    this.addWindow(window);
    if (env) window.replaceEnvironment(env);
    return window;
  }

  resolveTestRunnerPath(testPath) {
    FindParentDir ||= require("./find-parent-dir");

    let packageRoot = FindParentDir.sync(testPath, "package.json");

    if (!packageRoot) {
      process.stderr.write(
        `Error: Could not find a package.json in '${testPath}' or any directory above it.\n`,
      );
      this.exit(1);
      return null;
    }

    const packageMetadata = require(path.join(packageRoot, "package.json"));
    const defaultRunner = "runners/jasmine-test-runner";
    const useNode = /(?:^|[\\/])test[\\/]integration(?:[\\/]|$)|\.test\.jsx?$/.test(testPath);
    const declared = packageMetadata.lumineTestRunner;
    const lumineTestRunner =
      useNode && (!declared || declared === defaultRunner)
        ? "runners/renderer-test-runner"
        : declared || defaultRunner;

    process.stdout.write(`Using test runner: ${lumineTestRunner}\n`);

    // First try to run with local runners (e.g: `./test/runner.js`) or
    // packages (e.g.: `lumine-mocha-test-runner`)
    try {
      const resolve = createRequire(path.join(packageRoot, "package.json")).resolve;
      // Honor legacy main entries and runner files before consulting package exports.
      for (const root of resolve.paths(lumineTestRunner) ?? []) {
        try {
          return resolve(path.resolve(root, lumineTestRunner));
        } catch (error) {
          if (error.code !== "MODULE_NOT_FOUND") throw error;
        }
      }
      return resolve(lumineTestRunner);
    } catch {
      // Nothing to do, try the next strategy
    }

    // Then try to use one of the runners defined in Lumine
    try {
      return require.resolve(path.join(this.devResourcePath, "spec", lumineTestRunner));
    } catch {
      // Nothing to do, try the next strategy
    }

    process.stderr.write(`Error: Could not resolve test runner path '${lumineTestRunner}'.\n`);
    this.exit(1);
    return null;
  }

  resolveLegacyTestRunnerPath() {
    try {
      return require.resolve(path.resolve(this.devResourcePath, "spec", "jasmine-test-runner.js"));
    } catch {
      return require.resolve(path.resolve(__dirname, "..", "spec", "jasmine-test-runner.js"));
    }
  }

  async parsePathToOpen(pathToOpen, executedFrom, extra) {
    const result = Object.assign(
      {
        pathToOpen,
        initialColumn: null,
        initialLine: null,
        exists: false,
        isDirectory: false,
        isFile: false,
      },
      extra,
    );

    if (!pathToOpen) {
      return result;
    }

    result.pathToOpen = result.pathToOpen.replace(/[:\s]+$/, "");
    const match = result.pathToOpen.match(LocationSuffixRegExp);

    if (match != null) {
      result.pathToOpen = result.pathToOpen.slice(0, -match[0].length);
      if (match[1]) {
        result.initialLine = Math.max(0, parseInt(match[1].slice(1), 10) - 1);
      }
      if (match[2]) {
        result.initialColumn = Math.max(0, parseInt(match[2].slice(1), 10) - 1);
      }
    }

    const normalizedPath = path.normalize(
      path.resolve(executedFrom, fs.normalize(result.pathToOpen)),
    );

    if (path.isAbsolute(result.pathToOpen) || !URL.canParse(result.pathToOpen)) {
      // Absolute Windows paths also parse as URLs with a drive-letter scheme.
      // Normalize them as file paths so trailing separators and parent segments
      // do not prevent the renderer from recognizing an exact project root.
      result.pathToOpen = normalizedPath;
      if (process.platform === "win32") {
        result.pathToOpen = result.pathToOpen.replace(/^[a-z]:/, (drive) => drive.toUpperCase());
      }
    }

    await new Promise((resolve, reject) => {
      fs.stat(result.pathToOpen, (err, st) => {
        if (err) {
          if (err.code === "ENOENT" || err.code === "EACCES") {
            result.exists = false;
            resolve();
          } else {
            reject(err);
          }
          return;
        }

        result.exists = true;
        result.isFile = st.isFile();
        result.isDirectory = st.isDirectory();
        resolve();
      });
    });

    return result;
  }

  // Opens a native dialog to prompt the user for a path.
  //
  // Once paths are selected, they're opened in a new or existing `LumineWindows`.
  //
  // options -
  //   :type - A String which specifies the type of the dialog, could be 'file',
  //           'folder' or 'all'. The 'all' is only available on macOS.
  //   :devMode - A Boolean which controls whether any newly opened windows
  //              should be in dev mode or not.
  //   :safeMode - A Boolean which controls whether any newly opened windows
  //               should be in safe mode or not.
  //   :window - An `LumineWindow` to use for opening selected file paths as long as
  //             all are files.
  //   :path - An optional String which controls the default path to which the
  //           file dialog opens.
  promptForPathToOpen(type, { devMode, safeMode, window }, path = null) {
    return this.promptForPath(
      type,
      async (pathsToOpen) => {
        let targetWindow;

        // Open in :window as long as no chosen paths are folders. If any chosen path is a folder, open in a
        // new window instead.
        if (type === "folder") {
          targetWindow = null;
        } else if (type === "file") {
          targetWindow = window;
        } else if (type === "all") {
          const areDirectories = await Promise.all(
            pathsToOpen.map(
              (pathToOpen) => new Promise((resolve) => fs.isDirectory(pathToOpen, resolve)),
            ),
          );
          if (!areDirectories.some(Boolean)) {
            targetWindow = window;
          }
        }

        return this.openPaths({
          pathsToOpen,
          devMode,
          safeMode,
          window: targetWindow,
        });
      },
      path,
    );
  }

  promptForPath(type, callback, path) {
    const properties = (() => {
      switch (type) {
        case "file":
          return ["openFile"];
        case "folder":
          return ["openDirectory"];
        case "all":
          return ["openFile", "openDirectory"];
        default:
          throw new Error(`${type} is an invalid type for promptForPath`);
      }
    })();

    // Show the open dialog as child window on Windows and Linux, and as an independent dialog on macOS. This matches
    // most native apps.
    const parentWindow = process.platform === "darwin" ? null : BrowserWindow.getFocusedWindow();

    const openOptions = {
      properties: properties.concat(["multiSelections", "createDirectory"]),
      title: (() => {
        switch (type) {
          case "file":
            return "Open File";
          case "folder":
            return "Open Folder";
          default:
            return "Open";
        }
      })(),
    };

    // File dialog defaults to project directory of currently active editor
    if (path) openOptions.defaultPath = path;
    dialog.showOpenDialog(parentWindow, openOptions).then(({ filePaths, bookmarks }) => {
      if (typeof callback === "function") {
        callback(filePaths, bookmarks);
      }
    });
  }

  async promptForRestart() {
    const result = await dialog.showMessageBox(BrowserWindow.getFocusedWindow(), {
      type: "warning",
      title: "Restart required",
      message: "You will need to restart Lumine for this change to take effect.",
      buttons: ["Restart Lumine", "Cancel"],
    });
    if (result.response === 0) this.restart();
  }

  restart() {
    const args = [];
    if (this.safeMode) args.push("--safe");
    if (this.logFile != null) args.push(`--log-file=${this.logFile}`);
    if (this.userDataDir != null) args.push(`--user-data-dir=${this.userDataDir}`);
    if (this.devMode) {
      args.push("--dev");
      args.push(`--resource-path=${this.resourcePath}`);
    }
    app.relaunch({ args });
    app.quit();
  }

  disableVisualZoomOnDisplayChange() {
    const callback = () => {
      this.getAllWindows().forEach((window) => window.disableVisualZoom());
    };

    // Set the limits every time a display is added or removed, otherwise the
    // configuration gets reset to the default, which allows pinch zooming.
    screen.on("display-added", callback);
    screen.on("display-removed", callback);
    return new Disposable(() => {
      screen.removeListener("display-added", callback);
      screen.removeListener("display-removed", callback);
    });
  }
};

class WindowStack {
  constructor(windows = []) {
    this.addWindow = this.addWindow.bind(this);
    this.touch = this.touch.bind(this);
    this.removeWindow = this.removeWindow.bind(this);
    this.getLastFocusedWindow = this.getLastFocusedWindow.bind(this);
    this.all = this.all.bind(this);
    this.windows = windows;
  }

  addWindow(window) {
    this.removeWindow(window);
    return this.windows.unshift(window);
  }

  touch(window) {
    return this.addWindow(window);
  }

  removeWindow(window) {
    const currentIndex = this.windows.indexOf(window);
    if (currentIndex > -1) {
      return this.windows.splice(currentIndex, 1);
    }
  }

  getLastFocusedWindow(predicate) {
    if (predicate == null) {
      predicate = (_win) => true;
    }
    return this.windows.find(predicate);
  }

  all() {
    return this.windows;
  }
}

Object.assign(module.exports, applicationIpcHandlers);
