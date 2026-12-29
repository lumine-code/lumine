"use strict";

const {
  appendLifecycleError,
  awaitLifecycleCleanup,
  captureLifecycleError,
  throwLifecycleErrors,
} = require("../../../base/lifecycle-errors");
const ConfigSchema = require("../../../config/schema");
const { resetTools } = require("../../../tools/tools");

async function resetEnvironment(env, session, startup) {
  if (session.destroyed) {
    throw Object.assign(new Error("Environment reset was cancelled"), { code: "ABORT_ERR" });
  }
  const failures = [];
  const capture = (callback) => {
    if (!session.destroyed) return captureLifecycleError(failures, callback);
  };
  const cleanup = async (callback) => {
    if (!session.destroyed) return awaitLifecycleCleanup(failures, callback);
  };
  const workspace = env.workspace;
  const windowCleanup = workspace.beginWindowCleanup();
  session.resetting++;
  session.initialState = "ready";
  try {
    capture(() => env.packages.cancelInitialDiscovery());
    capture(() => startup.cancelIdle());
    capture(() => env.paneItemTransfers.cancelAll());
    // Window recovery may still own the main container after its lost native
    // source has disappeared. Finish it before destroying package/view state.
    await cleanup(() => workspace.whenWindowOperationsIdle({ prepareToUnload: false }));
    capture(() => session.controller.reset());
    // Config::clear replaces its emitter, so observers held by ThemeManager
    // must be disposed before the reset and recreated on the next activation.
    capture(() => env.themes.stopObservingThemeChanges());
    await cleanup(() => env.themes.unwatchUserStylesheet());
    capture(() => env.deserializers.clear());
    capture(() => env.registerDefaultDeserializers());

    capture(() => env.config.clear());
    capture(() =>
      env.config.setSchema(null, {
        type: "object",
        properties: { ...ConfigSchema },
      }),
    );

    // Clear all three registries before rebuilding them. KeymapManager::clear
    // replaces its emitter, so the menu managers' startup subscriptions no
    // longer receive `did-load-bundled-keymaps`; reload their platform items
    // explicitly after the key bindings they derive accelerators from.
    capture(() => env.keymaps.clear());
    capture(() => env.menu.clear());
    capture(() => env.contextMenu.clear());
    capture(() => env.keymaps.loadBundledKeymaps());
    capture(() => env.menu.loadPlatformItems());
    capture(() => env.contextMenu.loadPlatformItems());

    capture(() => env.commands.clear());
    capture(() => env.history.registerCommands());
    capture(() => env.registerDefaultCommands());

    capture(() => env.styles.restoreSnapshot(env.initialStyleElements));

    capture(() => env.clipboard.reset());

    capture(() => env.notifications.clear());

    await cleanup(() => env.packages.reset());
    capture(() => resetTools(env.tools));
    await cleanup(() => env.workspace.discardEditorWindows());
    capture(() => env.hooks.clear());
    capture(() => env.workspace.reset(env.packages));
    capture(() => env.registerDefaultOpeners());
    capture(() => env.project.reset(env.packages));
    await cleanup(() => env.packages.storage.reset());
    await cleanup(() => env.packages.storage.switchProject(env.project.getPaths()));
    capture(() => env.stateStore.close());
    capture(() => env.projectStateIndex.close());
    capture(() => env.observeProjectStorage());
    capture(() => env.workspace.observeFileDocuments());
    // The reset recreated the pane containers, so the registry's active-item
    // subscription must be rebuilt against the new center.
    capture(() => env.repositories.attachWorkspace(env.workspace));
    capture(() => env.repositories.consumeServices(env.packages));
    capture(() => env.icons.clear());
    capture(() => env.icons.attachProject(env.project));
    capture(() => env.grammars.clear());
    capture(() => env.textEditorFactory.clear());
    capture(() => env.textEditors.clear());
    // TextEditorRegistry::clear replaces its emitter. Reattach workspace
    // observers only after that reset so fragment and viewer registrations
    // remain visible for the duration of the next window lifecycle.
    capture(() => env.workspace.initialize({ configDirPath: env.getConfigDirPath() }));
    capture(() => env.attachSaveStateListeners());
    capture(() => env.pasteProviders.clear());
    capture(() => env.views.clear());
    capture(() => env.scrollbars.initialize());
    capture(() => env.pathsWithWaitSessions.clear());
    if (session.destroyed) {
      appendLifecycleError(
        failures,
        Object.assign(new Error("Environment reset was cancelled"), { code: "ABORT_ERR" }),
      );
    }
  } finally {
    captureLifecycleError(failures, () => windowCleanup.dispose());
    session.resetting--;
  }
  throwLifecycleErrors(failures, "Unable to reset the environment cleanly");
}

function destroyEnvironment(env, session, startup) {
  if (session.destroyed) return;
  session.destroyed = true;
  const failures = [];
  const capture = (callback) => captureLifecycleError(failures, callback);
  const destroyField = (name) => {
    const object = env[name];
    capture(() => object?.destroy());
    // Later stages can read the environment while a preceding object's
    // callbacks run. Drop its reference only after its own attempt finishes.
    env[name] = null;
  };

  // Set this flag and then don't reset it after `destroy` is done, since we
  // need other disposing objects to be able to check it. We won't need to
  // reset it because another environment will be created.
  env.isDestroying = true;
  capture(() => env.packages.cancelInitialDiscovery());
  capture(() => startup.cancelIdle());
  capture(() => session.controller.destroy());
  capture(() => env.emitter.emit("will-destroy"));
  capture(() => env.hooks.clear());

  capture(() => startup.disposeMenu());
  capture(() => env.menu.destroy());
  capture(() => env.tooltips.destroy());
  capture(() => env.uninstallUncaughtErrorHandler());
  capture(() => env.disposables.dispose());
  capture(() => resetTools(env.tools));
  destroyField("themes");
  destroyField("scrollbars");
  destroyField("paneItemTransfers");
  destroyField("workspaceDrops");
  destroyField("workspace");
  capture(() => env.views.clear());
  destroyField("textEditorFactory");
  destroyField("textEditors");
  destroyField("project");
  destroyField("repositories");
  destroyField("icons");
  capture(() => env.commands.clear());
  capture(() => env.stylesElement?.remove());
  capture(() => env.uriHandlers.destroy());

  capture(() => env.secrets?.dispose());
  capture(() => {
    const closing = env.fileWatchClient.close();
    void closing?.catch((error) =>
      console.error("Failed to close environment file watchers", error),
    );
  });
  capture(() => env.stateStore.close());
  capture(() => env.projectStateIndex.close());
  capture(() => {
    void env.packages.storage
      .close()
      .catch((error) => console.error("Unable to close package storage", error));
  });

  capture(() => env.uninstallWindowEventHandler());
  throwLifecycleErrors(failures, "Unable to destroy the environment cleanly");
}

module.exports = { resetEnvironment, destroyEnvironment };
