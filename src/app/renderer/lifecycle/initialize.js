"use strict";

const path = require("node:path");
const { Disposable } = require("@lumine-code/event-kit");
const CoreURIHandlers = require("../core-uri-handlers");

function initializeWindow(
  env,
  session,
  params,
  commandInstaller,
  protocolHandlerInstaller,
  windowEventHandler,
) {
  let tooltipSuspension;
  // This will force TextEditorElement to register the custom element, so that
  // using `document.createElement('lumine-text-editor')` works if it's called
  // before opening a buffer.
  require("../../../editor/view/text-editor-element");

  env.isDestroying = false;

  env.domWindow = params.window;
  env.document = params.document;
  env.blobStore = params.blobStore;
  env.configDirPath = params.configDirPath;

  const {
    configFilePath,
    devMode,
    safeMode,
    resourcePath,
    userSettings,
    projectSpecification,
    packageResourceGeneration,
  } = env.applicationDelegate.getWindowLoadSettings();

  env.stateStore.initialize({
    configDirPath: env.getConfigDirPath(),
  });
  env.projectStateIndex.initialize({
    configDirPath: env.getConfigDirPath(),
  });
  session.storageReady = env.packages.storage.initialize({
    configDirPath: env.getConfigDirPath(),
    projectPaths:
      env.applicationDelegate.getWindowLoadSettings().initialProjectRoots ?? env.project.getPaths(),
    windowStateId: env.windowStateId,
    enabled: Boolean(env.enablePersistence),
  });
  session.storageReady.catch(() => {});
  env.observeProjectStorage();

  env.config.initialize({
    mainSource:
      env.enablePersistence && (configFilePath || path.join(env.configDirPath, "config.json")),
  });
  env.config.resetUserSettings(userSettings);

  if (projectSpecification != null && projectSpecification.config != null) {
    env.project.replace(projectSpecification);
  }

  env.menu.initialize({ resourcePath });
  env.contextMenu.initialize({ resourcePath, devMode });

  env.keymaps.configDirPath = env.configDirPath;
  env.keymaps.resourcePath = resourcePath;
  env.keymaps.devMode = devMode;
  if (!env.keymaps.canLoadBundledKeymapsFromMemory()) {
    env.keymaps.loadBundledKeymaps();
  }

  env.commands.attach(env.domWindow);

  env.styles.initialize({ configDirPath: env.configDirPath });
  env.packages.initialize({
    devMode,
    configDirPath: env.configDirPath,
    resourcePath,
    safeMode,
    resourceProtocol: packageResourceGeneration
      ? (request) =>
          env.applicationDelegate.updatePackageResource({
            ...request,
            generation: packageResourceGeneration,
          })
      : undefined,
  });
  env.themes.initialize({
    configDirPath: env.configDirPath,
    resourcePath,
    safeMode,
    devMode,
  });

  commandInstaller.initialize(env.application.getVersion());
  env.uriHandlers.registerHostHandler("core", CoreURIHandlers.create(env));

  protocolHandlerInstaller.initialize(env.config, env.notifications, devMode);

  env.themes.loadBaseStylesheets();
  env.initialStyleElements = env.styles.getSnapshot();
  if (params.onlyLoadBaseStyleSheets) env.themes.initialLoadComplete = true;
  env.setBodyPlatformClass();

  env.stylesElement = env.styles.buildStylesElement();
  env.document.head.appendChild(env.stylesElement);

  env.keymaps.subscribeToFileReadFailure();

  env.installUncaughtErrorHandler();
  // Specs retain synchronous exceptions unless they explicitly opt in.
  if (!env.window.isSpecMode()) {
    env.disposables.add(env.installEventHandlerExceptionHandler());
  }
  windowEventHandler.initialize(env.domWindow, env.document);

  env.workspace.initialize({ configDirPath: env.getConfigDirPath() });
  env.attachSaveStateListeners();
  env.workspace.getMainWindow().setPresentation(env.domWindow, env.workspace.getElement());
  env.scrollbars.initialize();
  env.menu.attachWorkspace(env.workspace);
  env.workspaceDrops.initialize();

  const didChangeStyles = env.didChangeStyles.bind(env);
  env.disposables.add(env.styles.onDidAddStyleElement(didChangeStyles));
  env.disposables.add(env.styles.onDidUpdateStyleElement(didChangeStyles));
  env.disposables.add(env.styles.onDidRemoveStyleElement(didChangeStyles));
  env.observeGitSettings();

  env.disposables.add(
    env.applicationDelegate.onDidChangeHistoryManager(() => env.history.loadState()),
    env.applicationDelegate.onDidChangePackageStorage((change) => {
      void env.packages.storage
        .reloadScope(change)
        .catch((error) => console.error("Unable to refresh package storage", error));
    }),
    env.applicationDelegate.onDidChangeApplicationMenuVisibility(({ visible, windowId }) => {
      if (visible) {
        const presentation = env.workspace
          .getWindows()
          .find((window) => window.getId() === windowId);
        const document =
          presentation?.getDocument() ??
          env.workspace.getFocusedWindow()?.getDocument() ??
          env.document;
        env.menu.beginNativeMenu(document);
        tooltipSuspension ??= env.tooltips.suspend(document);
      } else {
        env.menu.endNativeMenu();
        tooltipSuspension?.dispose();
        tooltipSuspension = null;
      }
    }),
    new Disposable(() => {
      tooltipSuspension?.dispose();
      tooltipSuspension = null;
    }),
  );
}

module.exports = initializeWindow;
