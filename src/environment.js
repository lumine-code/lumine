const crypto = require("crypto");
const path = require("path");
const util = require("util");
const { setTimeout: delay } = require("node:timers/promises");

const _ = require("@lumine-code/underscore-plus");
const { CompositeDisposable, Disposable, Emitter } = require("@lumine-code/event-kit");
const fs = require("@lumine-code/fs-plus");
const { mapSourcePosition } = require("source-map-support");
const WindowEventHandler = require("./window-event-handler");
const StateStore = require("./state-store");
const {
  cloneSessionSnapshot,
  portableSessionSnapshot,
  sessionSnapshotsEqual,
} = require("./serialized-text");
const PackageStorage = require("./package-storage");
const { SESSION_STATE_VERSION } = require("./session-state-schema");
const { getProjectStateKey } = require("./project-state-keys");
const { saveProjectSession, loadProjectSession } = require("./project-session-storage");
const ProjectStateController = require("./project-state-controller");
const SessionSaveScheduler = require("./session-save-scheduler");
const {
  appendLifecycleError,
  awaitLifecycleCleanup,
  captureLifecycleError,
  throwLifecycleErrors,
} = require("./package-lifecycle-errors");
const registerDefaultCommands = require("./register-default-commands");
const { updateProcessEnv } = require("./update-process-env");
const ConfigSchema = require("./config-schema");

const DeserializerManager = require("./deserializer-manager");
const ViewRegistry = require("./view-registry");
const ScrollbarManager = require("./scrollbar-manager");
const NotificationManager = require("./notification-manager");
const Config = require("./config");
const KeymapManager = require("./keymap-extensions");
const TooltipManager = require("./tooltip-manager");
const CommandRegistry = require("./command-registry");
const URIHandlerRegistry = require("./uri-handler-registry");
const GrammarRegistry = require("./grammar-registry");
const { HistoryManager } = require("./history-manager");
const ReopenProjectMenuManager = require("./reopen-project-menu-manager");
const StyleManager = require("./style-manager");
const PackageManager = require("./package-manager");
const ThemeManager = require("./theme-manager");
const MenuManager = require("./menu-manager");
const ContextMenuManager = require("./context-menu-manager");
const CommandInstaller = require("./command-installer");
const CoreURIHandlers = require("./core-uri-handlers");
const ProtocolHandlerInstaller = require("./protocol-handler-installer");
const Project = require("./project");
const RepositoryRegistry = require("./repository-registry");
const GitRepositoryOperationProvider = require("./git-repository-operation-provider");
const GitAuthBroker = require("./git-auth-broker");
const { promptForGitCredential } = require("./git-credential-dialog");
const SecretStore = require("./secret-store");
const WindowService = require("./window-service");
const ApplicationService = require("./application-service");
const ShellService = require("./shell-service");
const RuntimeService = require("./runtime-service");
const Workspace = require("./workspace");
const WorkspaceDropManager = require("./workspace-drop-manager");
const PaneItemTransferService = require("./pane-item-transfer-service");
const AuxiliaryWindowHost = require("./auxiliary-window-host");
const PaneContainer = require("./pane-container");
const PaneAxis = require("./pane-axis");
const Pane = require("./pane");
const Dock = require("./dock");
const TextEditor = require("./text-editor");
const TextBuffer = require("./text-buffer");
const TextEditorRegistry = require("./text-editor-registry");
const TextEditorFactory = require("./text-editor-factory");
const PasteProviderRegistry = require("./paste-provider-registry");
const StartupTime = require("./startup-time");
const Tools = require("./tools");
const IconRegistry = require("./icon-registry");
const packagejson = require("../package.json");

const createFileWatchClient = require("./file-watch-renderer");
const GitHost = require("./git-host");
const stat = util.promisify(fs.stat);

// How long any one package may take to deactivate while the window is going
// away. Generous, because a package doing real work on the way out — writing a
// file, asking a language server to leave — should be allowed to finish; the
// bound exists so that one which never finishes cannot hold the window open.
const UNLOAD_DEACTIVATION_TIMEOUT_MS = 2000;
const UNLOAD_PREPARATION_TIMEOUT_MS = 8000;
const FINAL_CLOSE_SNAPSHOT = Symbol("final close snapshot");
const FINAL_CLOSE_SNAPSHOT_ATTEMPTS = 3;

let nextId = 0;

/**
 * @public
 * @status public
 *
 * @class Environment
 * @classdesc Lumine global for dealing with packages, themes, menus, and the window.
 *
 * An instance of this class is always available as the `lumine` global.
 */
class Environment {
  // Wiring the environment owns and nothing outside it may reach. Everything a
  // package is meant to use is a namespace carrying a `@type` annotation below;
  // these helpers are the machinery behind them, so they are hard-private rather
  // than merely undocumented.
  #commandInstaller;
  #protocolHandlerInstaller;
  #gitAuthBroker;
  #windowEventHandler;
  #projectStateController;
  #applicationMenuTooltipSuspension = null;
  #resetting = 0;
  #sessionSaves;
  #initialSession = "ready";
  #destroyed = false;
  #storageReady = Promise.resolve();

  #getLoadSettings() {
    return this.applicationDelegate.getWindowLoadSettings();
  }

  constructor(params = {}) {
    this.id = params.id != null ? params.id : nextId++;

    /**
     * @public
     * @status public
     *
     * @type {Clipboard}
     */
    this.clipboard = params.clipboard;
    this.updateProcessEnv = params.updateProcessEnv || updateProcessEnv;
    this.enablePersistence = params.enablePersistence;
    this.applicationDelegate = params.applicationDelegate;
    let windowStateId = params.windowStateId;
    if (!windowStateId) {
      try {
        windowStateId = this.#getLoadSettings().windowStateId;
      } catch {
        // Standalone environments in specs have no bootstrapped window.
      }
    }
    this.windowStateId = windowStateId || crypto.randomUUID();
    /** @private Observations owned by this environment alone. */
    this.fileWatchClient =
      params.fileWatchClient || createFileWatchClient(this.applicationDelegate);
    /**
     * @public
     * @status public
     *
     * @type {WindowService}
     */
    this.window = new WindowService(this.applicationDelegate, this);
    /**
     * @public
     * @status public
     *
     * @type {ApplicationService}
     */
    this.application = new ApplicationService(this.applicationDelegate);
    /**
     * @public
     * @status public
     *
     * @type {ShellService}
     */
    this.shell = new ShellService(this.applicationDelegate);
    /**
     * @public
     * @status public
     *
     * @type {RuntimeService}
     */
    this.runtime = new RuntimeService(this);

    this.nextProxyRequestId = 0;
    this.unloading = false;
    this.loadTime = null;
    /** @private Reachable only because specs fake `will-destroy` through it;
     * packages subscribe with `window.onWillDestroy()` and never touch this. */
    this.emitter = new Emitter();
    /** @private */
    this.disposables = new CompositeDisposable();
    this.pathsWithWaitSessions = new Set();

    /**
     * @public
     * @status public
     *
     * @type {DeserializerManager}
     */
    this.deserializers = new DeserializerManager(this);

    /**
     * @public
     * @status public
     *
     * @type {Object<string, number>}
     */
    this.deserializeTimings = {};

    /**
     * @public
     * @status public
     *
     * @type {ViewRegistry}
     */
    this.views = new ViewRegistry(this);
    /**
     * @public
     * @status public
     *
     * Shared overlay scrollbar presentation and local geometry.
     * @type {ScrollbarManager}
     */
    this.scrollbars = new ScrollbarManager(this);

    /**
     * @public
     * @status public
     *
     * @type {NotificationManager}
     */
    this.notifications = new NotificationManager();

    /**
     * @public
     * @status public
     *
     * @type {Config}
     */
    this.config = new Config({
      saveCallback: (settings) => {
        if (this.enablePersistence) {
          return this.applicationDelegate
            .setUserSettings(settings, this.config.getUserConfigPath())
            .catch((error) => console.error("Failed to save user settings", error));
        }
      },
    });
    this.config.setSchema(null, {
      type: "object",
      properties: _.clone(ConfigSchema),
    });

    /** @private Window-state persistence. `TextEditor` consults it before
     * prompting to save, and specs stub it; not a package-facing namespace. */
    this.stateStore = new StateStore("Environments", SESSION_STATE_VERSION);
    /** @private Maps a project identity to its most recently saved private state. */
    this.projectStateIndex = new StateStore("ProjectStateIndex", SESSION_STATE_VERSION);

    /**
     * @public
     * @status public
     *
     * @type {KeymapManager}
     */
    this.keymaps = new KeymapManager({
      fileWatchClient: this.fileWatchClient,
      notificationManager: this.notifications,
    });

    /**
     * @public
     * @status public
     *
     * @type {TooltipManager}
     */
    this.tooltips = new TooltipManager({
      keymapManager: this.keymaps,
      viewRegistry: this.views,
    });

    /**
     * @public
     * @status public
     *
     * @type {CommandRegistry}
     */
    this.commands = new CommandRegistry({ keymapManager: this.keymaps });

    /**
     * @public
     * @status public
     *
     * @type {URIHandlerRegistry}
     */
    this.uriHandlers = new URIHandlerRegistry();

    /**
     * @public
     * @status public
     *
     * @type {GrammarRegistry}
     */
    this.grammars = new GrammarRegistry({
      config: this.config,
      notificationManager: this.notifications,
      fileWatchClient: this.fileWatchClient,
      syntaxExecution: params.syntaxExecution ?? "worker",
    });

    /**
     * @public
     * @status public
     *
     * @type {StyleManager}
     */
    this.styles = new StyleManager();

    /**
     * @public
     * @status public
     *
     * @type {PackageManager}
     */
    this.packages = new PackageManager({
      config: this.config,
      styleManager: this.styles,
      commandRegistry: this.commands,
      keymapManager: this.keymaps,
      notificationManager: this.notifications,
      grammarRegistry: this.grammars,
      deserializerManager: this.deserializers,
      viewRegistry: this.views,
      uriHandlerRegistry: this.uriHandlers,
      storage: new PackageStorage({
        onDidCommit: (change) => this.applicationDelegate?.didChangePackageStorage?.(change),
      }),
    });

    /**
     * @public
     * @status extended
     *
     * @type {Object}
     */
    this.hooks = this.packages.hooks;

    /**
     * @public
     * @status public
     *
     * @type {ThemeManager}
     */
    this.themes = new ThemeManager({
      fileWatchClient: this.fileWatchClient,
      packageManager: this.packages,
      config: this.config,
      styleManager: this.styles,
      notificationManager: this.notifications,
      viewRegistry: this.views,
      applicationDelegate: this.applicationDelegate,
    });

    /**
     * @public
     * @status public
     *
     * @type {MenuManager}
     */
    this.menu = new MenuManager({
      keymapManager: this.keymaps,
      packageManager: this.packages,
      commandRegistry: this.commands,
    });

    /**
     * @public
     * @status public
     *
     * @type {ContextMenuManager}
     */
    this.contextMenu = new ContextMenuManager({
      keymapManager: this.keymaps,
      menuManager: this.menu,
    });

    this.packages.setMenuManager(this.menu);
    this.packages.setContextMenuManager(this.contextMenu);
    this.packages.setThemeManager(this.themes);

    // The single source of every icon the editor renders. Built before the
    // project and the workspace so a package activating early can register a
    // provider before anything asks for an icon. Repository routing is attached
    // immediately after its registry is constructed below.
    /**
     * @public
     * @status public
     *
     * @type {IconRegistry}
     */
    this.icons = new IconRegistry({
      config: this.config,
      themeManager: this.themes,
      grammarRegistry: this.grammars,
      packageManager: this.packages,
    });

    /**
     * @public
     * @status public
     *
     * @type {RepositoryRegistry}
     */
    this.repositories = new RepositoryRegistry({
      config: this.config,
      notificationManager: this.notifications,
      packageManager: this.packages,
      confirm: (options) => this.applicationDelegate.confirm(options),
    });
    this.disposables.add(
      this.config.onDidChangeConfiguration(() => this.commands.invalidateAvailability()),
      this.repositories.onDidChange(() => this.commands.invalidateAvailability()),
      this.repositories.onDidChangeActiveRepository(() => this.commands.invalidateAvailability()),
      this.repositories.onDidChangeRepositoryState(() => this.commands.invalidateAvailability()),
      this.repositories.onDidFinishOperation(() => this.commands.invalidateAvailability()),
    );
    this.icons.attachRepositories(this.repositories);
    // Interactive credential/passphrase prompting for git operations that run in
    // the git-host worker, so the user's system git credential helpers stay the
    // source of truth and this only supplies the GUI fallback.
    this.#gitAuthBroker = new GitAuthBroker({ promptForInput: promptForGitCredential });
    this.repositories.addOperationProvider(
      new GitRepositoryOperationProvider({ authBroker: this.#gitAuthBroker }),
      { fallback: true },
    );
    // A forge-agnostic, OS-encrypted secret store (VS Code SecretStorage-style)
    // for tokens and other sensitive strings packages must persist. Exposed as
    // `lumine.secrets`.
    /**
     * @public
     * @status public
     *
     * @type {SecretStore}
     */
    this.secrets = new SecretStore({
      fileWatchClient: this.fileWatchClient,
      applicationDelegate: this.applicationDelegate,
      storagePath: path.join(this.getConfigDirPath(), "secret-store.json"),
      notify: (message, options) =>
        this.notifications.addWarning(message, { ...options, dismissable: true }),
    });
    /**
     * @public
     * @status public
     *
     * @type {Project}
     */
    this.project = new Project({
      fileWatchClient: this.fileWatchClient,
      notificationManager: this.notifications,
      packageManager: this.packages,
      grammarRegistry: this.grammars,
      config: this.config,
      applicationDelegate: this.applicationDelegate,
      repositoryRegistry: this.repositories,
      // `Project::setState` delegates to the transition controller wired after
      // the workspace below. Persistence remains owned by the environment.
      restoreState: (projectPaths) => this.restoreProjectState(projectPaths),
    });
    // A Git window will need the worker for its first snapshot. Fork it only
    // after a repository exists and the renderer is idle, so neither a
    // repository-free window nor the first interactive refresh pays startup.
    this.disposables.add(this.repositories.onDidAddRepository(() => this.scheduleGitHostWarmup()));
    this.icons.attachProject(this.project);
    this.#commandInstaller = new CommandInstaller(this.applicationDelegate);
    this.#protocolHandlerInstaller = new ProtocolHandlerInstaller();

    /**
     * @public
     * @status public
     *
     * @type {TextEditorRegistry}
     */
    this.textEditors = new TextEditorRegistry();
    this.textEditorFactory = new TextEditorFactory({
      fileWatchClient: this.fileWatchClient,
      config: this.config,
      assert: this.assert.bind(this),
      packageManager: this.packages,
      grammarRegistry: this.grammars,
    });
    /**
     * @public
     * @status public
     *
     * @type {PasteProviderRegistry}
     */
    this.pasteProviders = new PasteProviderRegistry();
    TextEditor.setPasteProviderRegistry(this.pasteProviders);

    /**
     * @public
     * @status public
     *
     * @type {Workspace}
     */
    this.workspace = new Workspace({
      menuManager: this.menu,
      config: this.config,
      project: this.project,
      packageManager: this.packages,
      grammarRegistry: this.grammars,
      deserializerManager: this.deserializers,
      notificationManager: this.notifications,
      commandRegistry: this.commands,
      keymapManager: this.keymaps,
      tooltipManager: this.tooltips,
      applicationDelegate: this.applicationDelegate,
      viewRegistry: this.views,
      assert: this.assert.bind(this),
      textEditorRegistry: this.textEditors,
      textEditorFactory: this.textEditorFactory,
      styleManager: this.styles,
      scrollbarManager: this.scrollbars,
      enablePersistence: this.enablePersistence,
    });

    this.workspace.initializeEditorWindows(this.window);
    this.commands.resolveContext = (event) => this.workspace?.resolveCommandContext(event);
    this.auxiliaryWindowHost = new AuxiliaryWindowHost(this);
    this.workspace.editorWindowHost = this.auxiliaryWindowHost;

    this.#projectStateController = new ProjectStateController({
      project: this.project,
      workspace: this.workspace,
      config: this.config,
      packages: this.packages,
      saveState: (options, snapshot, assertCurrent) =>
        this.persistState(options, snapshot, assertCurrent),
      serialize: (options) => this.captureState({ ...options, retainTextSnapshots: true }),
      serializeCurrent: (options) =>
        cloneSessionSnapshot(this.serialize({ ...options, retainTextSnapshots: true })),
      loadProjectState: (projectPaths) => this.loadProjectState(projectPaths),
      restoreState: (state, options, assertCurrent) =>
        this.restoreStateIntoThisEnvironment(state, options, assertCurrent),
      switchProjectStorage: (paths) => this.packages.storage.switchProject(paths),
      releaseReservation: (id, projectPaths) =>
        this.releaseUnusedProjectStateReservation(id, projectPaths),
      isAvailable: () =>
        !this.isDestroying &&
        !this.unloading &&
        this.#resetting === 0 &&
        this.#initialSession === "ready",
    });

    /**
     * @public
     * @status extended
     *
     * @type {WorkspaceDropManager}
     */
    this.workspaceDrops = new WorkspaceDropManager({
      workspace: this.workspace,
      applicationDelegate: this.applicationDelegate,
      windowService: this.window,
    });
    this.workspace.workspaceDropManager = this.workspaceDrops;

    /**
     * @public
     * @status extended
     *
     * @type {PaneItemTransferService}
     */
    this.paneItemTransfers = new PaneItemTransferService({
      workspace: this.workspace,
      workspaceDrops: this.workspaceDrops,
      windowService: this.window,
      applicationDelegate: this.applicationDelegate,
    });
    this.workspace.paneItemTransferService = this.paneItemTransfers;

    this.themes.workspace = this.workspace;
    this.repositories.attachWorkspace(this.workspace);

    if (this.keymaps.canLoadBundledKeymapsFromMemory()) {
      this.keymaps.loadBundledKeymaps();
    }

    this.registerDefaultCommands();
    this.registerDefaultOpeners();
    this.registerDefaultDeserializers();

    this.#windowEventHandler = new WindowEventHandler({
      lumineEnvironment: this,
      applicationDelegate: this.applicationDelegate,
    });

    /**
     * @public
     * @status public
     *
     * @type {HistoryManager}
     */
    this.history = new HistoryManager({
      project: this.project,
      commands: this.commands,
      stateStore: this.stateStore,
    });

    this.branding = {
      id: packagejson.branding.id,
      name: packagejson.branding.name,
      urlWeb: packagejson.branding.urlWeb,
      urlGH: packagejson.branding.urlGH,
      urlForum: packagejson.branding.urlForum,
      urlCoreRepo: packagejson.repository.url,
    };

    /**
     * @public
     * @status public
     *
     * @type {Object}
     */
    this.tools = Tools;

    // Keep instances of HistoryManager in sync
    this.disposables.add(
      this.history.onDidChangeProjects((event) => {
        if (!event.reloaded) this.applicationDelegate.didChangeHistoryManager();
      }),
    );
  }

  initialize(params = {}) {
    // This will force TextEditorElement to register the custom element, so that
    // using `document.createElement('lumine-text-editor')` works if it's called
    // before opening a buffer.
    require("./text-editor-element");

    this.isDestroying = false;

    this.domWindow = params.window;
    this.document = params.document;
    this.blobStore = params.blobStore;
    this.configDirPath = params.configDirPath;

    const {
      configFilePath,
      devMode,
      safeMode,
      resourcePath,
      userSettings,
      projectSpecification,
      packageResourceGeneration,
    } = this.#getLoadSettings();

    this.stateStore.initialize({
      configDirPath: this.getConfigDirPath(),
    });
    this.projectStateIndex.initialize({
      configDirPath: this.getConfigDirPath(),
    });
    this.#storageReady = this.packages.storage.initialize({
      configDirPath: this.getConfigDirPath(),
      projectPaths: this.#getLoadSettings().initialProjectRoots ?? this.project.getPaths(),
      windowStateId: this.windowStateId,
      enabled: Boolean(this.enablePersistence),
    });
    this.#storageReady.catch(() => {});
    this.observeProjectStorage();

    this.config.initialize({
      mainSource:
        this.enablePersistence && (configFilePath || path.join(this.configDirPath, "config.json")),
    });
    this.config.resetUserSettings(userSettings);

    if (projectSpecification != null && projectSpecification.config != null) {
      this.project.replace(projectSpecification);
    }

    this.menu.initialize({ resourcePath });
    this.contextMenu.initialize({ resourcePath, devMode });

    this.keymaps.configDirPath = this.configDirPath;
    this.keymaps.resourcePath = resourcePath;
    this.keymaps.devMode = devMode;
    if (!this.keymaps.canLoadBundledKeymapsFromMemory()) {
      this.keymaps.loadBundledKeymaps();
    }

    this.commands.attach(this.domWindow);

    this.styles.initialize({ configDirPath: this.configDirPath });
    this.packages.initialize({
      devMode,
      configDirPath: this.configDirPath,
      resourcePath,
      safeMode,
      resourceProtocol: packageResourceGeneration
        ? (request) =>
            this.applicationDelegate.updatePackageResource({
              ...request,
              generation: packageResourceGeneration,
            })
        : undefined,
    });
    this.themes.initialize({
      configDirPath: this.configDirPath,
      resourcePath,
      safeMode,
      devMode,
    });

    this.#commandInstaller.initialize(this.application.getVersion());
    this.uriHandlers.registerHostHandler("core", CoreURIHandlers.create(this));

    this.#protocolHandlerInstaller.initialize(this.config, this.notifications, devMode);

    this.themes.loadBaseStylesheets();
    this.initialStyleElements = this.styles.getSnapshot();
    if (params.onlyLoadBaseStyleSheets) this.themes.initialLoadComplete = true;
    this.setBodyPlatformClass();

    this.stylesElement = this.styles.buildStylesElement();
    this.document.head.appendChild(this.stylesElement);

    this.keymaps.subscribeToFileReadFailure();

    this.installUncaughtErrorHandler();
    // Specs retain synchronous exceptions unless they explicitly opt in.
    if (!this.window.isSpecMode()) {
      this.disposables.add(this.installEventHandlerExceptionHandler());
    }
    this.#windowEventHandler.initialize(this.domWindow, this.document);

    this.workspace.initialize({ configDirPath: this.getConfigDirPath() });
    this.attachSaveStateListeners();
    this.workspace.getMainWindow().setPresentation(this.domWindow, this.workspace.getElement());
    this.scrollbars.initialize();
    this.menu.attachWorkspace(this.workspace);
    this.workspaceDrops.initialize();

    const didChangeStyles = this.didChangeStyles.bind(this);
    this.disposables.add(this.styles.onDidAddStyleElement(didChangeStyles));
    this.disposables.add(this.styles.onDidUpdateStyleElement(didChangeStyles));
    this.disposables.add(this.styles.onDidRemoveStyleElement(didChangeStyles));
    this.observeGitSettings();

    this.disposables.add(
      this.applicationDelegate.onDidChangeHistoryManager(() => this.history.loadState()),
      this.applicationDelegate.onDidChangePackageStorage((change) => {
        void this.packages.storage
          .reloadScope(change)
          .catch((error) => console.error("Unable to refresh package storage", error));
      }),
      this.applicationDelegate.onDidChangeApplicationMenuVisibility(({ visible, windowId }) => {
        if (visible) {
          const presentation = this.workspace
            .getWindows()
            .find((window) => window.getId() === windowId);
          const document =
            presentation?.getDocument() ??
            this.workspace.getFocusedWindow()?.getDocument() ??
            this.document;
          this.menu.beginNativeMenu(document);
          this.#applicationMenuTooltipSuspension ??= this.tooltips.suspend(document);
        } else {
          this.menu.endNativeMenu();
          this.#applicationMenuTooltipSuspension?.dispose();
          this.#applicationMenuTooltipSuspension = null;
        }
      }),
      new Disposable(() => {
        this.#applicationMenuTooltipSuspension?.dispose();
        this.#applicationMenuTooltipSuspension = null;
      }),
    );
  }

  // Remove what an interrupted package install left in the packages directory.
  // Failures are the normal case for a file another process still holds, and
  // the next launch tries again, so nothing here is reported.
  sweepInterruptedInstalls() {
    const packagesPath = this.packages.userPackagesPath;
    if (!packagesPath) return;
    const PackageInstallationService = require("./package-installation-service");
    PackageInstallationService.sweep(packagesPath).catch(() => {});
  }

  attachSaveStateListeners() {
    if (this.saveStateListeners) {
      this.disposables.remove(this.saveStateListeners);
      this.saveStateListeners.dispose();
    }
    if (!this.document || !this.domWindow) return;
    const owner = new CompositeDisposable();
    this.saveStateListeners = owner;
    this.disposables.add(owner);
    const scheduler = new SessionSaveScheduler(this.domWindow, () => {
      if (!this.unloading && !this.#destroyed && !this.#resetting)
        return this.saveState({ isUnloading: false });
    });
    this.#sessionSaves = scheduler;
    owner.add(scheduler);
    const listen = (document, editorWindow) => {
      const source = document.defaultView ?? this.domWindow;
      const saveState = () => scheduler.request(source, this.saveStateDebounceInterval);
      document.addEventListener("mousedown", saveState, { capture: true });
      document.addEventListener("keydown", saveState, { capture: true });
      const lease = new CompositeDisposable(
        new Disposable(() => {
          document.removeEventListener("mousedown", saveState, { capture: true });
          document.removeEventListener("keydown", saveState, { capture: true });
        }),
      );
      if (editorWindow)
        lease.add(
          editorWindow.onWillDestroy(() => {
            scheduler.releaseWindow(source);
            owner.remove(lease);
            lease.dispose();
          }),
        );
      owner.add(lease);
    };
    listen(this.document);
    owner.add(
      this.workspace.observeWindows((window) => {
        if (!window.isMain() && window.getDocument()) listen(window.getDocument(), window);
      }),
    );
    // Commands and package edits can land long after the last input event.
    // Observe the document once even if it is displayed in several windows.
    if (this.enablePersistence) {
      owner.add(
        this.workspace.observeTextEditorBuffers((buffer, getEditor) =>
          buffer.onDidStopChanging(() => {
            const editor = getEditor();
            const source =
              editor &&
              this.workspace.paneForItem(editor)?.getContainer()?.getWindow()?.getDOMWindow();
            scheduler.request(source, this.saveStateDebounceInterval);
          }),
        ),
      );
    }
  }

  observeProjectStorage() {
    if (this.projectStorageSubscription) {
      this.disposables.remove(this.projectStorageSubscription);
      this.projectStorageSubscription.dispose();
    }
    this.projectStorageSubscription = this.project.onDidChangePaths((paths) => {
      void this.packages.storage
        .switchProject(paths)
        .catch((error) => console.error("Unable to switch package project storage", error));
    });
    this.disposables.add(this.projectStorageSubscription);
  }

  registerDefaultDeserializers() {
    this.deserializers.add(Workspace);
    this.deserializers.add(PaneContainer);
    this.deserializers.add(PaneAxis);
    this.deserializers.add(Pane);
    this.deserializers.add(Dock);
    this.deserializers.add(Project);
    this.deserializers.add(TextEditor);
    this.deserializers.add(TextBuffer);
  }

  registerDefaultCommands() {
    registerDefaultCommands({
      commandRegistry: this.commands,
      config: this.config,
      commandInstaller: this.#commandInstaller,
      notificationManager: this.notifications,
      project: this.project,
      repositories: this.repositories,
      clipboard: this.clipboard,
    });
  }

  registerDefaultOpeners() {
    this.workspace.addOpener((uri) => {
      switch (uri) {
        case "lumine://.lumine/stylesheet":
          return this.workspace.openTextFile(this.styles.getUserStyleSheetPath());
        case "lumine://.lumine/keymap":
          return this.workspace.openTextFile(this.keymaps.getUserKeymapPath());
        case "lumine://.lumine/config":
          return this.workspace.openTextFile(this.config.getUserConfigPath());
        case "lumine://.lumine/init-script":
          return this.workspace.openTextFile(this.getUserInitScriptPath());
      }
    });
  }

  registerDefaultTargetForKeymaps() {
    this.keymaps.defaultTarget = this.workspace.getElement();
  }

  observeGitSettings() {
    // The git-host worker reads git.* settings from its fork environment,
    // so restart it when they change; the next Git command lazily re-forks with
    // the new values.
    this.disposables.add(
      this.config.onDidChange("git.path", () => {
        GitHost.reset();
        this.gitHostWarmupComplete = false;
        this.scheduleGitHostWarmup();
      }),
    );
  }

  scheduleGitHostWarmup() {
    if (
      this.unloading ||
      this.window.isSpecMode() ||
      this.gitHostWarmupComplete ||
      this.gitHostWarmupPending ||
      this.repositories.getRepositories().length === 0
    ) {
      return;
    }

    const start = () => {
      this.gitHostWarmupPending = null;
      if (this.unloading || this.repositories.getRepositories().length === 0) return;
      this.gitHostWarmupComplete = true;
      GitHost.instance()
        .ensureStarted()
        .catch((error) => {
          this.gitHostWarmupComplete = false;
          console.error("Unable to warm the Git worker", error);
        });
    };
    const idleId = this.domWindow.requestIdleCallback(start, { timeout: 1000 });
    this.gitHostWarmupPending = { idleId };
    this.disposables.add(
      new Disposable(() => {
        if (this.gitHostWarmupPending?.idleId !== idleId) return;
        this.domWindow.cancelIdleCallback(idleId);
        this.gitHostWarmupPending = null;
      }),
    );
  }

  async reset() {
    if (this.#destroyed) {
      throw Object.assign(new Error("Environment reset was cancelled"), { code: "ABORT_ERR" });
    }
    const failures = [];
    const capture = (callback) => {
      if (!this.#destroyed) return captureLifecycleError(failures, callback);
    };
    const cleanup = async (callback) => {
      if (!this.#destroyed) return awaitLifecycleCleanup(failures, callback);
    };
    const workspace = this.workspace;
    const windowCleanup = workspace.beginWindowCleanup();
    this.#resetting++;
    this.#initialSession = "ready";
    try {
      capture(() => this.paneItemTransfers.cancelAll());
      // Window recovery may still own the main container after its lost native
      // source has disappeared. Finish it before destroying package/view state.
      await cleanup(() => workspace.whenWindowOperationsIdle({ prepareToUnload: false }));
      capture(() => this.#projectStateController.reset());
      // Config::clear replaces its emitter, so observers held by ThemeManager
      // must be disposed before the reset and recreated on the next activation.
      capture(() => this.themes.stopObservingThemeChanges());
      await cleanup(() => this.themes.unwatchUserStylesheet());
      capture(() => this.deserializers.clear());
      capture(() => this.registerDefaultDeserializers());

      capture(() => this.config.clear());
      capture(() =>
        this.config.setSchema(null, {
          type: "object",
          properties: _.clone(ConfigSchema),
        }),
      );

      // Clear all three registries before rebuilding them. KeymapManager::clear
      // replaces its emitter, so the menu managers' startup subscriptions no
      // longer receive `did-load-bundled-keymaps`; reload their platform items
      // explicitly after the key bindings they derive accelerators from.
      capture(() => this.keymaps.clear());
      capture(() => this.menu.clear());
      capture(() => this.contextMenu.clear());
      capture(() => this.keymaps.loadBundledKeymaps());
      capture(() => this.menu.loadPlatformItems());
      capture(() => this.contextMenu.loadPlatformItems());

      capture(() => this.commands.clear());
      capture(() => this.history.registerCommands());
      capture(() => this.registerDefaultCommands());

      capture(() => this.styles.restoreSnapshot(this.initialStyleElements));

      capture(() => this.clipboard.reset());

      capture(() => this.notifications.clear());

      await cleanup(() => this.packages.reset());
      await cleanup(() => this.workspace.discardEditorWindows());
      capture(() => this.hooks.clear());
      capture(() => this.workspace.reset(this.packages));
      capture(() => this.registerDefaultOpeners());
      capture(() => this.project.reset(this.packages));
      await cleanup(() => this.packages.storage.reset());
      await cleanup(() => this.packages.storage.switchProject(this.project.getPaths()));
      capture(() => this.stateStore.close());
      capture(() => this.projectStateIndex.close());
      capture(() => this.observeProjectStorage());
      capture(() => this.workspace.observeFileDocuments());
      // The reset recreated the pane containers, so the registry's active-item
      // subscription must be rebuilt against the new center.
      capture(() => this.repositories.attachWorkspace(this.workspace));
      capture(() => this.repositories.consumeServices(this.packages));
      capture(() => this.icons.clear());
      capture(() => this.icons.attachProject(this.project));
      capture(() => this.grammars.clear());
      capture(() => this.textEditorFactory.clear());
      capture(() => this.textEditors.clear());
      // TextEditorRegistry::clear replaces its emitter. Reattach workspace
      // observers only after that reset so fragment and viewer registrations
      // remain visible for the duration of the next window lifecycle.
      capture(() => this.workspace.initialize({ configDirPath: this.getConfigDirPath() }));
      capture(() => this.attachSaveStateListeners());
      capture(() => this.pasteProviders.clear());
      capture(() => this.views.clear());
      capture(() => this.scrollbars.initialize());
      capture(() => this.pathsWithWaitSessions.clear());
      if (this.#destroyed) {
        appendLifecycleError(
          failures,
          Object.assign(new Error("Environment reset was cancelled"), { code: "ABORT_ERR" }),
        );
      }
    } finally {
      windowCleanup.dispose();
      this.#resetting--;
    }
    throwLifecycleErrors(failures, "Unable to reset the environment cleanly");
  }

  destroy() {
    if (this.#destroyed) return;
    this.#destroyed = true;
    const failures = [];
    const capture = (callback) => captureLifecycleError(failures, callback);
    const destroyField = (name) => {
      const object = this[name];
      capture(() => object?.destroy());
      // Later stages can read the environment while a preceding object's
      // callbacks run. Drop its reference only after its own attempt finishes.
      this[name] = null;
    };

    // Set this flag and then don't reset it after `destroy` is done, since we
    // need other disposing objects to be able to check it. We won't need to
    // reset it because another environment will be created.
    this.isDestroying = true;
    capture(() => this.#projectStateController.destroy());
    capture(() => this.emitter.emit("will-destroy"));
    capture(() => this.hooks.clear());

    capture(() => this.menu.destroy());
    capture(() => this.tooltips.destroy());
    capture(() => this.disposables.dispose());
    destroyField("themes");
    destroyField("scrollbars");
    destroyField("paneItemTransfers");
    destroyField("workspaceDrops");
    destroyField("workspace");
    capture(() => this.views.clear());
    destroyField("textEditorFactory");
    destroyField("textEditors");
    destroyField("project");
    destroyField("repositories");
    destroyField("icons");
    capture(() => this.commands.clear());
    capture(() => this.stylesElement?.remove());
    capture(() => this.uriHandlers.destroy());

    capture(() => this.secrets?.dispose());
    capture(() => {
      const closing = this.fileWatchClient.close();
      void closing?.catch((error) =>
        console.error("Failed to close environment file watchers", error),
      );
    });
    capture(() => this.stateStore.close());
    capture(() => this.projectStateIndex.close());
    capture(() => {
      void this.packages.storage
        .close()
        .catch((error) => console.error("Unable to close package storage", error));
    });

    capture(() => this.uninstallWindowEventHandler());
    throwLifecycleErrors(failures, "Unable to destroy the environment cleanly");
  }

  // TODO: Make this part of the public API. We should make onDidThrowError
  // match the interface by only yielding an exception object to the handler
  // and deprecating the old behavior.
  onDidFailAssertion(callback) {
    return this.emitter.on("did-fail-assertion", callback);
  }

  // Record how long the window took to load and notify anything waiting on it.
  // Called once by the window entry point, after the window is set up.
  setWindowLoadTime(loadTime) {
    this.loadTime = loadTime;
    this.emitter.emit("window-loaded", loadTime);
  }

  // Geometry and display mode are restored by the native window before loading.
  async displayWindow() {
    await Promise.all([this.restoreWindowBackground(), this.window.show(), this.window.focus()]);
  }

  // Get the dimensions of this window.
  //
  // Returns an `Object` with the following keys:
  //   * `x`      The window's x-position `Number`.
  //   * `y`      The window's y-position `Number`.
  //   * `width`  The window's width `Number`.
  //   * `height` The window's height `Number`.
  async getWindowDimensions() {
    const state = await this.window.getState();
    return {
      x: state.position.x,
      y: state.position.y,
      width: state.size.width,
      height: state.size.height,
      maximized: state.maximized,
      fullScreen: state.fullScreen,
    };
  }

  // Set the dimensions of the window.
  //
  // The window will be centered if either the x or y coordinate is not set
  // in the dimensions parameter. If x or y are omitted the window will be
  // centered. If height or width are omitted only the position will be changed.
  //
  // * `dimensions` An `Object` with the following keys:
  //   * `x` The new x coordinate.
  //   * `y` The new y coordinate.
  //   * `width` The new width.
  //   * `height` The new height.
  setWindowDimensions({ x, y, width, height }) {
    const steps = [];
    if (width != null && height != null) {
      steps.push(this.window.setSize(width, height));
    }
    if (x != null && y != null) {
      steps.push(this.window.setPosition(x, y));
    } else {
      steps.push(this.window.center());
    }
    return Promise.all(steps);
  }

  restoreWindowBackground() {
    const backgroundColor = window.localStorage.getItem("lumine:window-background-color");
    if (backgroundColor) {
      this.backgroundStylesheet = document.createElement("style");
      this.backgroundStylesheet.type = "text/css";
      this.backgroundStylesheet.innerText = `html, body { background: ${backgroundColor} !important; }`;
      document.head.appendChild(this.backgroundStylesheet);
    }
  }

  storeWindowBackground() {
    if (this.window.isSpecMode()) return;

    const backgroundColor = this.domWindow.getComputedStyle(this.workspace.getElement())[
      "background-color"
    ];
    this.domWindow.localStorage.setItem("lumine:window-background-color", backgroundColor);
  }

  // Call this method when establishing a real application window.
  async startEditorWindow() {
    StartupTime.addMarker("window:environment:start-editor-window:start");
    // The window accepts input while packages and document owners are still
    // restoring. A partial layout must never replace its recovery snapshot.
    const scheduler = this.#sessionSaves;
    this.#initialSession = "restoring";
    scheduler?.pause();

    this.disposables.add(
      this.applicationDelegate.onDidChangeUserSettings((settings) =>
        this.config.resetUserSettings(settings),
      ),
      this.applicationDelegate.onDidFailToReadUserSettings(({ message, ...options }) =>
        this.notifications.addError(message, options),
      ),
    );

    if (this.#getLoadSettings().clearWindowState) {
      await Promise.all([this.stateStore.clear(), this.projectStateIndex.clear()]);
    }

    this.unloading = false;
    await this.#storageReady;

    const updateProcessEnvPromise = this.updateProcessEnvAndTriggerHooks();

    const loadStatePromise = this.loadState().then(async (state) => {
      if (!this.window.isHeadless()) {
        StartupTime.addMarker("window:environment:start-editor-window:display-window");
        await this.displayWindow();
      }
      this.#commandInstaller.installLumineCommand(false, (error) => {
        if (error) console.warn(error.message);
      });

      this.disposables.add(
        this.applicationDelegate.onDidOpenLocations(this.openLocations.bind(this)),
      );
      this.disposables.add(
        this.applicationDelegate.onApplicationMenuCommand(
          this.dispatchApplicationMenuCommand.bind(this),
        ),
      );
      this.disposables.add(
        this.applicationDelegate.onAuxiliaryWindowCommand(({ id, command, args }) => {
          const presentation = this.workspace.getWindows().find((window) => window.getId() === id);
          if (presentation)
            this.dispatchApplicationMenuCommand(command, args?.[0], presentation, args?.[1]);
        }),
      );
      this.disposables.add(
        this.applicationDelegate.onURIMessage(this.dispatchURIMessage.bind(this)),
      );
      this.disposables.add(
        this.applicationDelegate.onDidRequestUnload(this.prepareToUnloadEditorWindow.bind(this)),
      );

      this.registerDefaultTargetForKeymaps();

      // An install interrupted by a crash or a quit leaves its staging and
      // backup directories behind, and a backup holding a native module can
      // only be deleted before anything loads it.
      this.sweepInterruptedInstalls();

      StartupTime.addMarker("window:environment:start-editor-window:load-packages");
      // Document recovery is staged before synchronous bootstrap. Preferences
      // are already loaded in their global and project storage scopes.
      await this.packages.storage.switchProject(
        state?.project?.paths ?? this.#getLoadSettings().initialProjectRoots ?? [],
      );
      if (state) this.packages.restoreDocumentStates(state.documentStates ?? {});
      else this.packages.documentStates = {};
      this.packages.loadPackages({ initialize: true });
      StartupTime.addMarker("window:environment:start-editor-window:load-packages:end");

      // The main process already classified the folders supplied at launch,
      // but open-locations is delivered only after the renderer reports that
      // it has loaded. Seed those roots before activation so every package's
      // synchronous facade sees the real project instead of an empty one.
      this.project.addPaths(this.#getLoadSettings().initialProjectRoots ?? [], { exact: true });

      // Reserve the saved dock geometry before package activation can open a
      // default item. Dock contents stay hidden until deserialization chooses
      // their final active items, while the center remains visible throughout.
      this.workspace.beginInitialDockRestore(state?.workspace);
      this.document.body.appendChild(this.workspace.getElement());
      if (this.backgroundStylesheet) this.backgroundStylesheet.remove();

      let previousProjectPaths = this.project.getPaths();
      this.disposables.add(
        this.project.onDidChangePaths((newPaths) => {
          for (let path of previousProjectPaths) {
            if (this.pathsWithWaitSessions.has(path) && !newPaths.includes(path)) {
              this.applicationDelegate.didClosePathWithWaitSession(path);
            }
          }
          previousProjectPaths = newPaths;
          this.applicationDelegate.setProjectRoots(newPaths);
        }),
      );
      this.disposables.add(
        this.workspace.onDidDestroyPaneItem(({ item }) => {
          const path = item.getPath && item.getPath();
          if (this.pathsWithWaitSessions.has(path)) {
            this.applicationDelegate.didClosePathWithWaitSession(path);
          }
        }),
      );

      try {
        StartupTime.addMarker("window:environment:start-editor-window:activate-packages");
        const activation = this.packages.activate();
        const shellReady = this.packages.getInitialShellReadiness() ?? activation;
        if (shellReady !== activation) {
          void activation.catch((error) =>
            console.error("Initial package resources failed", error),
          );
        }
        StartupTime.addMarker("window:environment:start-editor-window:activate-packages:end");
        const loadSettings = this.#getLoadSettings();
        const initialDockContext = {
          hasProject: (loadSettings.initialProjectRoots?.length ?? 0) > 0,
          hasOpenFiles: loadSettings.hasOpenFiles,
          hasPaneItemTransfer: Boolean(loadSettings.paneItemTransfer),
        };
        this.workspace.prepareDefaultDockItems(initialDockContext);

        const startTime = Date.now();
        StartupTime.addMarker("window:environment:start-editor-window:deserialize-state");
        const readiness = await Promise.allSettled([
          shellReady,
          this.deserialize(state, { documentStatesStaged: true }),
        ]);
        for (const result of readiness) if (result.status === "rejected") throw result.reason;
        this.deserializeTimings.lumine = Date.now() - startTime;
        // Saved project paths can omit roots requested for this launch. Restore
        // that intent before revealing dock contents, rather than waiting for
        // the open-locations message delivered after the window reports loaded.
        this.project.addPaths(loadSettings.initialProjectRoots ?? [], { exact: true });
        await this.workspace.openDefaultDockItems(initialDockContext);
      } finally {
        this.workspace.endInitialDockRestore();
      }

      if (scheduler === this.#sessionSaves) {
        this.#initialSession = "ready";
        scheduler?.resume();
      }
      this.keymaps.loadUserKeymap();
      if (!this.window.isSafeMode() && fs.isFileSync(this.getUserInitScriptPath())) {
        const startup = this.packages.getPendingInitialActivation();
        if (startup) await startup;
        this.requireUserInitScript();
      }

      this.menu.update();

      StartupTime.addMarker("window:environment:start-editor-window:open-editor");
      const initialTransfer = this.#getLoadSettings().paneItemTransfer;
      if (initialTransfer) {
        try {
          const startup = this.packages.getPendingInitialActivation();
          if (startup) await startup;
          await this.paneItemTransfers.acceptInitialTransfer(initialTransfer);
        } catch (error) {
          this.notifications.addWarning("Unable to restore the transferred pane item", {
            detail: error.message,
          });
        }
      }
      await this.openInitialEmptyEditorIfNecessary();
    });

    const loadHistoryPromise = this.history.loadState().then(() => {
      this.reopenProjectMenuManager = new ReopenProjectMenuManager({
        menu: this.menu,
        commands: this.commands,
        history: this.history,
        config: this.config,
        open: (paths) =>
          this.application.openWindow({
            pathsToOpen: paths,
            safeMode: this.window.isSafeMode(),
            devMode: this.window.isDevMode(),
          }),
      });
      this.reopenProjectMenuManager.update();
    });

    const output = await Promise.all([
      loadStatePromise.catch((error) => {
        if (scheduler === this.#sessionSaves && this.#initialSession === "restoring")
          this.#initialSession = "failed";
        throw error;
      }),
      loadHistoryPromise,
      updateProcessEnvPromise,
    ]);

    StartupTime.addMarker("window:environment:start-editor-window:end");

    return output;
  }

  serialize(options) {
    const state = {
      version: this.constructor.version,
      project: this.project.serialize(options),
      workspace: this.workspace.serialize(),
      documentStates: this.packages.serializeSessionState(),
      grammars: this.grammars.serialize(),
      uriHistory: this.uriHandlers.serialize(),
    };
    return options?.retainTextSnapshots ? state : portableSessionSnapshot(state);
  }

  /**
   * Prepare document payloads and return a detached, portable workspace state.
   * Internal persistence sets retainTextSnapshots to retain immutable roots;
   * ordinary callers receive JSON-compatible text snapshots and history.
   */
  async captureState(options) {
    const captureOptions = { ...options, retainTextSnapshots: true };
    for (let attempt = 0; attempt < 3; attempt++) {
      await this.workspace.whenWindowOperationsIdle({ prepareToUnload: false });
      const transitions = [];
      for (const pack of this.packages.getLoadedPackages()) {
        const state = this.packages.getPackageLifecycleState(pack.name);
        if (state === "deactivating") transitions.push(this.packages.deactivatePackage(pack.name));
        if (state === "activating") transitions.push(this.packages.activatePackage(pack.name));
      }
      if (transitions.length) await Promise.all(transitions);
      await this.workspace.whenFileMovesSettled();
      const prepared = new Map();
      const preparations = [];
      const failures = [];
      for (const pack of this.packages.getLoadedPackages()) {
        if (!pack.mainInitialized) continue;
        const generation = this.packages.getPackageLifecycleRecord(pack.name)?.generation;
        prepared.set(pack, { generation, module: pack.mainModule });
        if (typeof pack.mainModule?.prepareToSerialize === "function")
          preparations.push(
            awaitLifecycleCleanup(failures, () => pack.mainModule.prepareToSerialize(options)),
          );
      }
      if (preparations.length) await Promise.all(preparations);
      await this.workspace.whenWindowOperationsIdle({ prepareToUnload: false });
      const current = this.#canCapture(prepared);
      if (current || failures.some((error) => error?.code !== "ABORT_ERR"))
        throwLifecycleErrors(failures, "Failed to prepare workspace state");
      if (!current) continue;
      try {
        const state = this.serialize(captureOptions);
        const snapshot = options?.retainTextSnapshots
          ? cloneSessionSnapshot(state)
          : portableSessionSnapshot(state);
        if (this.#canCapture(prepared)) return snapshot;
      } catch (error) {
        if (error.code !== "STATE_SNAPSHOT_CHANGED" || attempt === 2) throw error;
      }
    }
    throw new Error("The workspace changed while its snapshot was being prepared.");
  }

  #canCapture(prepared) {
    if (this.workspace.hasPendingFileMoves()) return false;
    let count = 0;
    for (const pack of this.packages.getLoadedPackages()) {
      const record = this.packages.getPackageLifecycleRecord(pack.name);
      if (record?.state === "activating" || record?.state === "deactivating") return false;
      if (!pack.mainInitialized) continue;
      const original = prepared.get(pack);
      if (
        !original ||
        original.module !== pack.mainModule ||
        original.generation !== record?.generation
      )
        return false;
      count++;
    }
    return count === prepared.size;
  }

  async #preparePackagesToUnloadWindow(signal) {
    const packages = this.packages
      .getActivePackages()
      .filter((pack) => typeof pack.mainModule?.prepareToUnloadWindow === "function");
    if (!packages.length && !this.project.writes.pending) return true;
    const deadline = new AbortController();
    try {
      await Promise.race([
        Promise.all(
          packages.map(async (pack) => pack.mainModule.prepareToUnloadWindow(signal)),
        ).then(() => this.project.writes.whenIdle()),
        delay(UNLOAD_PREPARATION_TIMEOUT_MS, undefined, { signal: deadline.signal }).then(() => {
          throw new Error("Timed out waiting for background operations to stop.");
        }),
      ]);
      return true;
    } catch (error) {
      console.error(error);
      this.notifications.addError("Unable to finish background operations before closing", {
        detail: error?.message ?? String(error),
        dismissable: true,
      });
      return false;
    } finally {
      deadline.abort();
    }
  }

  #suspendInputForNativeUnload(suspension) {
    const presentations = this.workspace?.getWindows() ?? [];
    const documents = new Set([
      this.document,
      ...presentations.map((window) => window.getDocument()),
    ]);
    for (const document of documents) {
      const body = document?.body;
      if (!body || body.inert) continue;
      const focus = document.hasFocus() ? document.activeElement : null;
      suspension.add(
        new Disposable(() => {
          body.inert = false;
          if (focus?.isConnected) focus.focus({ preventScroll: true });
        }),
      );
      body.inert = true;
    }
  }

  async prepareToUnloadEditorWindow({ id }) {
    if (this.#initialSession === "restoring" || this.#resetting || this.#destroyed) return false;
    const scheduler = this.#sessionSaves;
    const current = () => scheduler === this.#sessionSaves && !this.#resetting && !this.#destroyed;
    const canPersist = this.#initialSession === "ready";
    scheduler?.pause();
    const preparation = new AbortController();
    const save = async (final = false) => {
      if (!current()) return false;
      // Failed startup leaves the previous session intact. Use normal
      // document prompts for any edits still present in the visible window.
      if (!canPersist) return true;
      try {
        const options = { isUnloading: true };
        if (final) options[FINAL_CLOSE_SNAPSHOT] = true;
        await this.saveState(options);
        return current();
      } catch (error) {
        if (!current()) return false;
        console.error(error);
        this.notifications.addError("Unable to save the workspace before closing", {
          detail: error.message,
          dismissable: true,
        });
        return false;
      }
    };
    try {
      await this.workspace?.whenWindowOperationsIdle();
      if (!(await save())) return false;

      const closing =
        !this.workspace ||
        (await this.workspace.confirmClose({
          windowCloseRequested: canPersist,
          projectHasPaths: this.project.getPaths().length > 0,
        }));

      if (!current()) return false;
      if (closing) {
        // Let opt-in packages drain external writers while close can still be
        // declined. After commit, the native window may force teardown.
        if (!(await this.#preparePackagesToUnloadWindow(preparation.signal))) return false;
        // Confirmation can save or rename documents. Preserve that final state
        // before deactivation can release their shared recovery payloads.
        if (!(await save(true))) return false;
        // The native window remains visible until it acknowledges the close.
        // Keep the durable checkpoint ahead of any further interactive input.
        const suspension = new CompositeDisposable();
        this.unloading = true;
        try {
          this.#suspendInputForNativeUnload(suspension);
          await this.applicationDelegate.commitWindowUnload(id);
          if (!current()) {
            suspension.dispose();
            return false;
          }
        } catch (error) {
          this.unloading = false;
          const failures = [error];
          captureLifecycleError(failures, () => suspension.dispose());
          throwLifecycleErrors(failures, "Unable to commit window unload");
        }
        const failures = [];
        captureLifecycleError(failures, () => this.grammars.beginWindowUnload());
        // Package deactivation removes themes and UI before navigation. Conceal
        // the document first so the surviving editor cannot paint without its
        // layout and styles.
        captureLifecycleError(failures, () => {
          this.document.body.classList.add("is-unloading");
          this.#hideWindowContent();
        });
        // Every orderly unload deactivates, reload included. Skipping it there
        // used to be how a package that would not finish deactivating was kept
        // from hanging the reload; `timeout` is that guarantee now, and it holds
        // for every package rather than for the one that misbehaved. The cost is
        // the slowest single deactivation, since they run concurrently.
        //
        // What this buys is a teardown that happens while the environment is
        // still whole: deactivation finishes, the reply crosses to the main
        // process, and only then does the window navigate. Anything a package
        // deferred to a later frame on its way out therefore runs before
        // `destroy()` takes the workspace away.
        await awaitLifecycleCleanup(failures, () =>
          this.packages.deactivatePackages({ timeout: UNLOAD_DEACTIVATION_TIMEOUT_MS }),
        );
        await awaitLifecycleCleanup(failures, () => this.packages.storage.close());
        // Watchers are not package-owned, and stopping them only from the later
        // DOM unload hook is too late for a caller that must release a project or
        // configuration directory before the renderer disappears. In
        // particular, Windows keeps the directory undeletable until the watcher
        // worker confirms its handles are closed.
        await awaitLifecycleCleanup(failures, () => this.fileWatchClient.close());
        captureLifecycleError(failures, () => this.stateStore.close());
        captureLifecycleError(failures, () => this.projectStateIndex.close());
        captureLifecycleError(failures, () => this.workspace.closeStateStore());
        // The saved session has committed to unloading. Cleanup errors cannot
        // return the partially deactivated, concealed document to active use.
        for (const error of failures) console.error("Failed to finish window cleanup", error);
      } else if (this.workspace) this.workspace.windowLifecycleChanging = false;
      return closing;
    } finally {
      if (!this.unloading) {
        preparation.abort();
        if (current()) {
          if (this.workspace) this.workspace.windowLifecycleChanging = false;
          if (canPersist) scheduler?.resume();
        }
      }
    }
  }

  unloadEditorWindow() {
    this.#hideWindowContent();
    // By the time this runs the window is going away for certain, including on
    // paths that never reached `prepareToUnloadEditorWindow`. Workers and
    // background tasks read this flag to stop starting — and stop settling —
    // work that nothing is left to observe.
    this.unloading = true;
    void this.fileWatchClient.close();
    this.stateStore.close();
    this.projectStateIndex.close();
    void this.packages.storage
      .close()
      .catch((error) => console.error("Unable to close package storage", error));
    this.workspace.closeStateStore();
    GitHost.reset();
    const closingGitAuth = this.#gitAuthBroker?.terminate();
    void closingGitAuth?.catch((error) =>
      console.error("Failed to close Git credential broker", error),
    );
    if (this.secrets) this.secrets.dispose();
    if (!this.project) return;

    this.storeWindowBackground();
    this.saveBlobStoreSync();
  }

  #hideWindowContent() {
    // Inline styles survive stylesheet teardown. Keep layout intact for cleanup
    // and suppress transitions so no partially dismantled frame can appear.
    this.document.body.style.setProperty("transition", "none", "important");
    this.document.body.style.setProperty("opacity", "0", "important");
  }

  saveBlobStoreSync() {
    if (this.enablePersistence) {
      this.blobStore.save();
    }
  }

  openInitialEmptyEditorIfNecessary() {
    if (!this.config.get("core.openEmptyEditorOnStart")) return;
    const { hasOpenFiles } = this.#getLoadSettings();
    if (!hasOpenFiles && !this.workspace.hasPaneItems()) {
      return this.workspace.open(null, { pending: true });
    }
  }

  installUncaughtErrorHandler() {
    this.previousWindowErrorHandler = this.domWindow.onerror;
    this.domWindow.onerror = (message, url, line, column, originalError) => {
      if (isBenignResizeObserverNotification(message)) return;

      const mapping = mapSourcePosition({ source: url, line, column });
      line = mapping.line;
      column = mapping.column;

      this.reportUncaughtError({
        message,
        url,
        line,
        column,
        // Chromium hands over no error object at all for one it could not
        // marshal — thrown across an origin, or an `ErrorEvent` dispatched
        // without one — and every handler downstream reads this without
        // asking. A value that merely is not an Error is left alone: whatever
        // was thrown still describes the fault better than anything made up
        // here would.
        originalError: originalError ?? untraceableError(message),
      });
    };

    // A promise nobody handled is as much a fault as a thrown one, and on its
    // own it reaches no one: no notification, and no dev tools unless the
    // window already had them open. Where it came from has to be read back out
    // of the stack, since a rejection carries no position of its own.
    this.previousWindowRejectionHandler = this.domWindow.onunhandledrejection;
    this.domWindow.onunhandledrejection = (event) => {
      const { reason } = event;
      if (isAbortError(reason)) {
        // AbortError is the completion signal for work deliberately cancelled
        // during teardown or superseded by newer work. It is not a fault, and
        // preventing the browser's default handling keeps that expected
        // cancellation out of both the notification system and the console.
        event.preventDefault?.();
        return;
      }
      const originalError = asError(reason);
      const origin = firstStackFrame(originalError.stack);
      const { source, line, column } = origin
        ? mapSourcePosition(origin)
        : { source: undefined, line: undefined, column: undefined };

      this.reportUncaughtError({
        message: `Uncaught (in promise) ${originalError}`,
        url: source,
        line,
        column,
        originalError,
      });
    };
  }

  /** @private */
  installEventHandlerExceptionHandler() {
    // Report through the browser without interrupting the remaining listeners.
    return Emitter.onEventHandlerException((error) => this.domWindow.reportError(error));
  }

  reportUncaughtError(eventObject) {
    let openDevTools = true;
    eventObject.preventDefault = () => {
      openDevTools = false;
    };

    this.emitter.emit("will-throw-error", eventObject);

    if (openDevTools) {
      // Swallowed deliberately: an unhandled rejection here would come straight
      // back through this same reporter, and open the dev tools forever.
      this.window
        .openDevTools()
        .then(() => this.window.executeJavaScriptInDevTools('DevToolsAPI.showPanel("console")'))
        .catch(() => {});
    }

    const { message, url, line, column, originalError } = eventObject;
    this.emitter.emit("did-throw-error", {
      message,
      url,
      line,
      column,
      originalError,
    });
  }

  uninstallUncaughtErrorHandler() {
    this.domWindow.onerror = this.previousWindowErrorHandler;
    this.domWindow.onunhandledrejection = this.previousWindowRejectionHandler;
  }

  installWindowEventHandler() {
    this.#windowEventHandler = new WindowEventHandler({
      lumineEnvironment: this,
      applicationDelegate: this.applicationDelegate,
    });
    this.#windowEventHandler.initialize(this.domWindow, this.document);
  }

  uninstallWindowEventHandler() {
    if (this.#windowEventHandler) {
      this.#windowEventHandler.unsubscribe();
    }
    this.#windowEventHandler = null;
  }

  didChangeStyles(styleElement) {
    TextEditor.didUpdateStyles();
    if (styleElement.textContent.indexOf("scrollbar") >= 0) {
      TextEditor.didUpdateScrollbarStyles();
    }
  }

  async updateProcessEnvAndTriggerHooks() {
    await this.updateProcessEnv(this.#getLoadSettings().env);
    this.shellEnvironmentLoaded = true;
    this.emitter.emit("loaded-shell-environment");
    await this.hooks.trigger("core:loaded-shell-environment");
  }

  /**
   * @category Private
   */

  assert(condition, message, callbackOrMetadata) {
    if (condition) return true;

    const error = new Error(`Assertion failed: ${message}`);
    Error.captureStackTrace(error, this.assert);

    if (callbackOrMetadata) {
      if (typeof callbackOrMetadata === "function") {
        callbackOrMetadata(error);
      } else {
        error.metadata = callbackOrMetadata;
      }
    }

    this.emitter.emit("did-fail-assertion", error);
    // A broken invariant is a hard error while developing and under test, and
    // telemetry in a build a user is running. That distinction is about who is
    // at the keyboard, not about what the version string says — keying it on
    // the release channel meant a dev build silently swallowed assertions the
    // moment master stopped carrying a prerelease suffix.
    if (this.window.isDevMode() || this.window.isSpecMode()) throw error;

    return false;
  }

  loadThemes() {
    return this.themes.load();
  }

  setDocumentEdited(edited) {
    if (typeof this.applicationDelegate.setWindowDocumentEdited === "function") {
      this.applicationDelegate.setWindowDocumentEdited(edited);
    }
  }

  setRepresentedFilename(filename) {
    if (typeof this.applicationDelegate.setWindowRepresentedFilename === "function") {
      this.applicationDelegate.setWindowRepresentedFilename(filename);
    }
  }

  async addProjectFolder() {
    const selectedPaths = await this.window.pickFolder();
    return this.addToProject(selectedPaths || []);
  }

  async addToProject(projectPaths) {
    const loaded = await this.loadProjectState(projectPaths);
    try {
      if (loaded.state && this.project.getPaths().length === 0) {
        return await this.attemptRestoreProjectStateForPaths(loaded.state, projectPaths);
      } else {
        return this.project.addPaths(projectPaths);
      }
    } finally {
      await this.releaseUnusedProjectStateReservation(loaded.reservationId, projectPaths);
    }
  }

  async attemptRestoreProjectStateForPaths(state, projectPaths, filesToOpen = []) {
    const center = this.workspace.getCenter();
    const windowIsUnused = () => {
      for (let container of this.workspace.getPaneContainers()) {
        for (let item of container.getPaneItems()) {
          if (item instanceof TextEditor) {
            if (item.getPath() || item.getFileState() !== "unmodified") return false;
          } else {
            if (container === center) return false;
          }
        }
      }
      return true;
    };

    if (windowIsUnused()) {
      await this.restoreStateIntoThisEnvironment(state);
      return Promise.all(filesToOpen.map((file) => this.workspace.open(file)));
    } else {
      const nouns = projectPaths.length === 1 ? "folder" : "folders";
      const response = await this.window.confirm({
        message: "Previous automatically-saved project state detected",
        detail:
          `There is previously saved state for the selected ${nouns}. ` +
          `Would you like to add the ${nouns} to this window, permanently discarding the saved state, ` +
          `or open the ${nouns} in a new window, restoring the saved state?`,
        buttons: ["&Open in new window and recover state", "&Add to this window and discard state"],
      });

      if (response === 0) {
        this.application.openWindow({
          pathsToOpen: projectPaths.concat(filesToOpen),
          newWindow: true,
          devMode: this.window.isDevMode(),
          safeMode: this.window.isSafeMode(),
        });
        return null;
      }
      if (response === 1) {
        this.project.addPaths(projectPaths);
        return Promise.all(filesToOpen.map((file) => this.workspace.open(file)));
      }
    }
  }

  async restoreStateIntoThisEnvironment(state, options, assertCurrent = () => {}) {
    assertCurrent();
    // The current panes are destroyed by Workspace::deserialize, which carries
    // persistent items over to the restored layout without flicker.
    return this.deserialize(state, options, assertCurrent);
  }

  /**
   * Delegate {@link Project#setState} to the private transition controller.
   *
   * @returns {Promise} that resolves to whether the window changed.
   * @private
   */
  restoreProjectState(projectPaths) {
    return this.#projectStateController.setState(projectPaths);
  }

  saveState(options) {
    return this.#projectStateController.saveState(options);
  }

  async persistState(options, snapshot, assertCurrent = () => {}) {
    assertCurrent();
    if (!this.enablePersistence || !this.project) return;

    const { [FINAL_CLOSE_SNAPSHOT]: final, ...stateOptions } = options ?? {};
    const captureOptions = { ...stateOptions, retainTextSnapshots: true };
    const initialPaths = this.project.getPaths().slice();
    for (let attempt = 1; ; attempt++) {
      const state = snapshot ?? (await this.captureState(captureOptions));
      assertCurrent();
      try {
        return await saveProjectSession({
          stateStore: this.stateStore,
          projectStateIndex: this.projectStateIndex,
          windowStateId: this.windowStateId,
          projectPaths: state.project?.paths ?? initialPaths,
          state,
          flushPackages: () => this.packages.storage.flush(),
          beforeCommit: assertCurrent,
          verifySnapshot: final
            ? () => this.#verifyCloseSnapshot(state, captureOptions)
            : undefined,
        });
      } catch (error) {
        if (
          !final ||
          error?.code !== "STATE_SNAPSHOT_CHANGED" ||
          attempt >= FINAL_CLOSE_SNAPSHOT_ATTEMPTS
        )
          throw error;
        snapshot = undefined;
      }
    }
  }

  #verifyCloseSnapshot(state, options) {
    // Text edits are still possible until the window commits to unloading.
    // Recheck synchronously after SQLite prepares the snapshot's text nodes.
    if (!this.workspace.hasPendingFileMoves() && !this.project.writes.pending) {
      const current = cloneSessionSnapshot(this.serialize(options));
      if (
        !this.workspace.hasPendingFileMoves() &&
        !this.project.writes.pending &&
        sessionSnapshotsEqual(state, current, { compareTextByContent: true })
      )
        return;
    }
    throw Object.assign(new Error("The workspace changed while committing its close snapshot."), {
      code: "STATE_SNAPSHOT_CHANGED",
    });
  }

  async loadState(projectPaths = this.#getLoadSettings().initialProjectRoots) {
    return (await this.loadProjectState(projectPaths)).state;
  }

  loadProjectState(projectPaths) {
    if (!this.enablePersistence) return Promise.resolve({ state: null, reservationId: null });
    return loadProjectSession({
      stateStore: this.stateStore,
      projectStateIndex: this.projectStateIndex,
      windowStateId: this.windowStateId,
      projectPaths,
      applicationDelegate: this.applicationDelegate,
    });
  }

  async releaseUnusedProjectStateReservation(reservationId, projectPaths) {
    if (!reservationId || !this.applicationDelegate.releaseProjectStateAdoption) return;
    if (getProjectStateKey(this.project?.getPaths()) !== getProjectStateKey(projectPaths)) {
      await this.applicationDelegate.releaseProjectStateAdoption(reservationId);
    }
  }

  // * `options` An optional `Object` passed on to {@link Workspace#deserialize},
  //   which reads `locations` from it. Startup already staged package state
  //   before initialization so the package can derive runtime state from it.
  async deserialize(state, options = {}, assertCurrent = () => {}) {
    assertCurrent();
    if (!state) return Promise.resolve();

    await this.#storageReady;
    assertCurrent();
    await this.packages.storage.switchProject(state.project?.paths ?? this.project.getPaths());
    assertCurrent();
    if (!options.documentStatesStaged)
      this.packages.restoreDocumentStates(state.documentStates ?? {});
    if (this.packages.hasLoadedInitialPackages()) this.packages.initializePackages();
    assertCurrent();
    this.uriHandlers.deserialize(state.uriHistory);

    // Apply explicit choices before project restoration maintains its buffers.
    // In particular, None must never briefly construct a parser during restore.
    if (state.grammars) this.grammars.deserialize(state.grammars);
    assertCurrent();

    let startTime = Date.now();
    if (state.project) {
      try {
        await this.project.deserialize(state.project, this.deserializers, options, assertCurrent);
        assertCurrent();
      } catch (error) {
        assertCurrent(error);
        if (options.throwProjectErrors) throw error;
        // We handle the missingProjectPaths case in openLocations().
        if (!error.missingProjectPaths) {
          this.notifications.addError("Unable to deserialize project", {
            detail: error.message,
            stack: error.stack,
          });
        }
      }
    }

    assertCurrent();
    this.deserializeTimings.project = Date.now() - startTime;

    startTime = Date.now();
    if (state.workspace) {
      // Pane deserializers may synchronously construct editors outside the
      // restored project buffers and still need the same grammar registry.
      const startup = this.packages.getPendingInitialActivation();
      if (startup && this.workspace.hasPaneItemsToRestore(state.workspace, options)) await startup;
      assertCurrent();
      const prepared = await this.workspace.prepareEditorWindowRestore(
        state.workspace,
        options,
        assertCurrent,
      );
      this.workspace.deserialize(prepared.state, this.deserializers, options, assertCurrent);
      await this.workspace.restoreEditorWindows(prepared, this.deserializers, assertCurrent);
    }
    assertCurrent();
    this.deserializeTimings.workspace = Date.now() - startTime;
  }

  getConfigDirPath() {
    if (!this.configDirPath) this.configDirPath = process.env.LUMINE_HOME;
    return this.configDirPath;
  }

  getUserInitScriptPath() {
    const initScriptPath = fs.resolve(this.getConfigDirPath(), "init", ["js"]);
    return initScriptPath || path.join(this.getConfigDirPath(), "init.js");
  }

  requireUserInitScript() {
    const userInitScriptPath = this.getUserInitScriptPath();
    if (userInitScriptPath) {
      try {
        if (fs.isFileSync(userInitScriptPath)) require(userInitScriptPath);
      } catch (error) {
        this.notifications.addError("Failed to load the user init script", {
          detail: `Path: ${userInitScriptPath}\n${error.message}`,
          dismissable: true,
        });
      }
    }
  }

  setBodyPlatformClass() {
    this.document.body.classList.add(`platform-${process.platform}`);
  }

  dispatchApplicationMenuCommand(command, arg, presentationOrOptions, menuOptions) {
    const presentation =
      typeof presentationOrOptions?.getDocument === "function"
        ? presentationOrOptions
        : (this.workspace.getFocusedWindow() ?? this.workspace.getMainWindow());
    if (presentationOrOptions?.applicationMenu) menuOptions = presentationOrOptions;
    const document = presentation?.getDocument() ?? this.document;
    if (menuOptions?.applicationMenu)
      return this.menu.dispatchNativeMenuCommand(command, arg, menuOptions, document);
    let { activeElement } = document;
    // Use the workspace element if body has focus
    if (activeElement === document.body) {
      activeElement = presentation?.getElement() ?? this.workspace.getElement();
    }
    return this.commands.dispatch(activeElement, command, arg);
  }

  dispatchURIMessage(uri) {
    if (this.packages.hasLoadedInitialPackages()) {
      this.uriHandlers.handleURI(uri);
    } else {
      let subscription = this.packages.onDidLoadInitialPackages(() => {
        subscription.dispose();
        this.uriHandlers.handleURI(uri);
      });
    }
  }

  // Caps how many files one bulk open — a drop of many files, or a command
  // line naming them — will add, at `core.maxTextEditors`. The files past the
  // cap are never opened, rather than opened and closed again, which would cost
  // strictly more than opening them and stopping.
  //
  // The cap counts the whole workspace rather than the pane the files land in.
  // Splitting the same editors across panes was measured to leave the costs
  // that actually hurt almost untouched — with 200 editors open, opening one
  // more file took 535ms in a single pane against 485ms across four, and the
  // heap 242MB against 228MB — because buffers, repository subscriptions and
  // long titles all belong to the workspace. Only the tab bar's own work is
  // per pane.
  //
  // Two things are never capped. A single file, because a deliberate open must
  // land. And a file the command line is waiting on: `--wait` resolves when the
  // item is destroyed, so a file that never opens would leave the caller
  // waiting forever.
  limitFileLocationsToOpen(fileLocations) {
    const maxTextEditors = this.config?.get("core.maxTextEditors") ?? 0;
    if (!maxTextEditors || fileLocations.length <= 1 || !this.workspace) return fileLocations;

    const waited = fileLocations.filter((location) => location.hasWaitSession);
    const cappable = fileLocations.filter((location) => !location.hasWaitSession);

    const alreadyOpen = this.workspace.getTextEditors().length;
    const room = Math.max(0, maxTextEditors - alreadyOpen - waited.length);
    if (cappable.length <= room) return fileLocations;

    const opening = waited.concat(cappable.slice(0, room));
    const skippedLocations = cappable.slice(room);
    const skipped = skippedLocations.length;
    const files = skipped === 1 ? "file" : "files";
    this.notifications.addWarning(
      opening.length > 0
        ? `Opened ${opening.length} of ${fileLocations.length} files`
        : `Opened none of ${fileLocations.length} files`,
      {
        description:
          `${skipped} ${files} ${skipped === 1 ? "was" : "were"} left unopened: the limit of ` +
          `${maxTextEditors} open editors set by \`core.maxTextEditors\` was reached. Raise that ` +
          `setting, or set it to 0 for no limit.`,
        dismissable: true,
        buttons: [
          {
            text: skipped === 1 ? "Open it anyway" : `Open the other ${skipped} anyway`,
            onDidClick: () => this.openFileLocations(skippedLocations, { bypassLimit: true }),
          },
        ],
      },
    );
    return opening;
  }

  // Opens each location, activating only the last: activating every one costs a
  // full fan-out per file, and a pane keeps every view it has ever shown
  // mounted, so a bulk open would otherwise leave the window carrying an editor
  // component for each.
  openFileLocations(fileLocations, { bypassLimit = false } = {}) {
    const lastIndex = fileLocations.length - 1;
    return Promise.all(
      fileLocations.map(
        ({ pathToOpen, initialLine, initialColumn, opener, uriFragment }, index) => {
          const activate = index === lastIndex;
          return (
            this.workspace &&
            this.workspace.open(pathToOpen, {
              initialLine,
              initialColumn,
              ...(opener == null ? {} : { opener }),
              ...(uriFragment == null ? {} : { uriFragment }),
              activateItem: activate,
              activatePane: activate,
              bypassTextEditorLimit: bypassLimit,
            })
          );
        },
      ),
    );
  }

  async openLocations(locations) {
    const needsProjectPaths = this.project && this.project.getPaths().length === 0;
    const foldersToAddToProject = new Set();
    const fileLocationsToOpen = [];
    const missingFolders = [];

    // Asynchronously fetch stat information about each requested path to open.
    const locationStats = await Promise.all(
      locations.map(async (location) => {
        const stats = location.pathToOpen
          ? await stat(location.pathToOpen).catch(() => null)
          : null;
        return { location, stats };
      }),
    );

    for (const { location, stats } of locationStats) {
      const { pathToOpen } = location;
      if (!pathToOpen) {
        // Untitled buffer
        fileLocationsToOpen.push(location);
        continue;
      }

      if (stats !== null) {
        // Path exists
        if (stats.isDirectory()) {
          if (location.opener != null && location.opener !== "project-folder") {
            // An explicitly selected directory viewer owns the path.
            fileLocationsToOpen.push(location);
          } else {
            // Directory: add as a project folder
            foldersToAddToProject.add(
              this.project.getDirectoryForProjectPath(pathToOpen).getPath(),
            );
          }
        } else if (stats.isFile()) {
          if (location.isDirectory) {
            // File: no longer a directory
            missingFolders.push(location);
          } else {
            // File: add as a file location
            fileLocationsToOpen.push(location);
          }
        }
      } else {
        // Path does not exist
        // Attempt to interpret as a URI from a non-default directory provider
        const directory = this.project.getProvidedDirectoryForProjectPath(pathToOpen);
        if (directory) {
          // Found: add as a project folder
          foldersToAddToProject.add(directory.getPath());
        } else if (location.isDirectory) {
          // Not found and must be a directory: add to missing list and use to derive state key
          missingFolders.push(location);
        } else {
          // Not found: open as a new file
          fileLocationsToOpen.push(location);
        }
      }

      if (location.hasWaitSession) this.pathsWithWaitSessions.add(pathToOpen);
    }

    let restoredState = false;
    if (foldersToAddToProject.size > 0 || missingFolders.length > 0) {
      // Include missing folders in the state key so that sessions restored with no-longer-present project root folders
      // don't lose data.
      const foldersForStateKey = Array.from(foldersToAddToProject).concat(
        missingFolders.map((location) => location.pathToOpen),
      );
      const projectPaths = Array.from(foldersForStateKey);
      const loaded = await this.loadProjectState(projectPaths);
      try {
        // only restore state if this is the first path added to the project
        if (loaded.state && needsProjectPaths) {
          const files = fileLocationsToOpen.map((location) => location.pathToOpen);
          await this.attemptRestoreProjectStateForPaths(
            loaded.state,
            Array.from(foldersToAddToProject),
            files,
          );
          restoredState = true;
        } else {
          this.project.addPaths(foldersToAddToProject);
        }
      } finally {
        await this.releaseUnusedProjectStateReservation(loaded.reservationId, projectPaths);
      }
    }

    if (!restoredState) {
      // These have already been decided against the limit, so opening them must
      // not be refused a second time by the check inside `Workspace.open`.
      await this.openFileLocations(this.limitFileLocationsToOpen(fileLocationsToOpen), {
        bypassLimit: true,
      });
    }

    if (missingFolders.length > 0) {
      let message = "Unable to open project folder";
      if (missingFolders.length > 1) {
        message += "s";
      }

      let notification;

      let removeMissingPaths = async () => {
        this.applicationDelegate.setProjectRoots(this.project.getPaths());

        if (notification) {
          notification.dismiss();
        }
      };

      let skipRemove = () => {
        if (notification) {
          notification.dismiss();
        }
      };

      notification = this.notifications.addWarning(message, {
        detail: missingFolders.map((location) => `Path: ${location.pathToOpen}`).join("\n"),
        description:
          missingFolders.length === 1
            ? "The directory does not exist."
            : "The directories do not exist.",
        dismissable: true,
        buttons: [
          { text: "Remove all", onDidClick: removeMissingPaths },
          { text: "Skip for now", onDidClick: skipRemove },
        ],
      });
    }

    void this.applicationDelegate.invokeWindow("locationsOpened");
  }

  resolveProxy(url) {
    return new Promise((resolve, _reject) => {
      const requestId = this.nextProxyRequestId++;
      const disposable = this.applicationDelegate.onDidResolveProxy((id, proxy) => {
        if (id === requestId) {
          disposable.dispose();
          resolve(proxy);
        }
      });

      return this.applicationDelegate.resolveProxy(requestId, url);
    });
  }
}

// A promise can be rejected with anything at all, but everything downstream of
// an uncaught error — the notifications package first — expects an Error.
function asError(reason) {
  if (reason instanceof Error) return reason;
  return untraceableError(`Promise rejected with ${util.inspect(reason)}`);
}

function isAbortError(reason) {
  return reason?.name === "AbortError" || reason?.code === "ABORT_ERR";
}

// The two notifications a browser raises when a ResizeObserver still had
// observations to deliver at the end of a delivery cycle.
const RESIZE_OBSERVER_NOTIFICATIONS = [
  "ResizeObserver loop completed with undelivered notifications.",
  "ResizeObserver loop limit exceeded",
];

// Whether a window error is the browser saying a ResizeObserver ran out of
// delivery passes this frame. It is informational, not a fault: the browser
// breaks the cycle itself and delivers what is left on the next frame, and
// nothing was lost. It carries no error object, no source position and no
// console output, so reporting it opens the dev tools on an empty console with
// nothing to act on — which is what any editor holding block decorations did
// on every resize, since the component observes each decoration's element.
function isBenignResizeObserverNotification(message) {
  return RESIZE_OBSERVER_NOTIFICATIONS.some((notification) =>
    String(message ?? "").includes(notification),
  );
}

// An Error standing in for one there is nothing more to say about. It carries
// no stack: a synthesized one would describe this reporter rather than
// whatever went wrong, and a handler that decides by stack would read that as
// a fault in core.
function untraceableError(message) {
  const error = new Error(message);
  error.stack = undefined;
  return error;
}

const STACK_FRAME = /^\s*at (?:.*\()?(.+?):(\d+):(\d+)\)?$/;

// Where a stack says the error came from, in the shape `window.onerror` would
// have reported it. Returns undefined when the stack says nothing usable.
function firstStackFrame(stack) {
  for (const frame of String(stack || "").split("\n")) {
    const match = STACK_FRAME.exec(frame);
    if (match) return { source: match[1], line: Number(match[2]), column: Number(match[3]) };
  }
}

Environment.version = SESSION_STATE_VERSION;
Environment.prototype.saveStateDebounceInterval = 1000;
module.exports = Environment;
