"use strict";

const { app, ipcMain } = require("electron");
const ipcHelpers = require("../../platform/ipc-helpers");
const ConfigFile = require("../../config/config-file");

function registerWindowUpdates(application) {
  application.disposable.add(
    ipcHelpers.on(ipcMain, "resolve-proxy", async (event, requestId, url) => {
      const proxy = await event.sender.session.resolveProxy(url);
      if (!event.sender.isDestroyed()) event.sender.send("did-resolve-proxy", requestId, proxy);
    }),
  );

  application.disposable.add(
    ipcHelpers.on(ipcMain, "did-change-history-manager", (event) => {
      for (let lumineWindow of application.getAllWindows()) {
        if (lumineWindow.browserWindow.webContents !== event.sender) {
          lumineWindow.sendToRenderer("did-change-history-manager");
        }
      }
    }),
    ipcHelpers.on(ipcMain, "did-change-package-storage", (event, change) => {
      if (!change || typeof change.scopeId !== "string" || typeof change.sourceId !== "string")
        return;
      if (change.revision != null && !Number.isFinite(change.revision)) return;
      for (const window of application.getAllWindows()) {
        if (window.browserWindow.webContents !== event.sender)
          window.sendToRenderer("did-change-package-storage", change);
      }
    }),
  );
}

function registerOpenRequests(application, createOpenSettings) {
  // A request from the associated render process to open a set of paths using the standard window location logic.
  // Used for application:reopen-project.
  application.disposable.add(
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
          options.window = application.lumineWindowForEvent(event);
        }

        if (options.pathsToOpen && options.pathsToOpen.length > 0) {
          application.openPaths(options);
        } else {
          application.openPaths({ ...options, pathsToOpen: [null] });
        }
      } else {
        application.promptForPathToOpen("all", {});
      }
    }),
  );

  // Prompt for a file, folder, or either, then open the chosen paths. Files will be opened in the originating
  // window; folders will be opened in a new window unless an existing window exactly contains all of them.
  application.disposable.add(
    ipcHelpers.on(ipcMain, "open-chosen-any", (event, defaultPath) => {
      application.promptForPathToOpen(
        "all",
        createOpenSettings({ event, sameWindow: true }),
        defaultPath,
      );
    }),
  );
  application.disposable.add(
    ipcHelpers.on(ipcMain, "open-chosen-file", (event, defaultPath) => {
      application.promptForPathToOpen(
        "file",
        createOpenSettings({ event, sameWindow: true }),
        defaultPath,
      );
    }),
  );
  application.disposable.add(
    ipcHelpers.on(ipcMain, "open-chosen-folder", (event, defaultPath) => {
      application.promptForPathToOpen("folder", createOpenSettings({ event }), defaultPath);
    }),
  );
}

function registerApplicationRequests(application) {
  application.disposable.add(
    ipcHelpers.on(ipcMain, "run-package-specs", (event, packageSpecPath, options = {}) => {
      application.runTests(
        Object.assign(
          {
            resourcePath: application.devResourcePath,
            pathsToOpen: [packageSpecPath],
            headless: false,
          },
          options,
        ),
      );
    }),
  );

  application.disposable.add(
    ipcHelpers.on(ipcMain, "command", (event, command) => {
      application.emit(command);
    }),
  );

  application.disposable.add(
    ipcHelpers.respondTo("set-user-settings", (window, settings, filePath) => {
      if (!application.quitting) {
        return ConfigFile.at(
          filePath || application.configFilePath,
          application.mainFileWatchClient,
        ).update(JSON.parse(settings));
      }
    }),
  );

  // Electron 44 exposes its Promise-based clipboard only in the main process.
  // `src/platform/os/clipboard-bridge.js` reaches this allow list through asynchronous IPC.
  // Return an envelope so a rejected clipboard operation cannot strand the
  // renderer waiting for a response.
  application.disposable.add(
    ipcHelpers.respondTo("clipboard", async (window, method, args) => {
      try {
        return { ok: true, value: await application.handleClipboardRequest(method, args || []) };
      } catch (error) {
        console.error(`Clipboard request '${method}' failed`, error);
        return { ok: false, error: error?.message || String(error) };
      }
    }),
  );

  application.disposable.add(
    ipcHelpers.on(ipcMain, "add-recent-document", (event, filename) =>
      app.addRecentDocument(filename),
    ),
  );

  application.disposable.add(
    ipcHelpers.respondTo("will-save-path", (window, path) =>
      application.fileRecoveryService.willSavePath(window, path),
    ),
  );

  application.disposable.add(
    ipcHelpers.respondTo("did-save-path", (window, path, lease) =>
      application.fileRecoveryService.didSavePath(window, path, lease),
    ),
  );
}

// These listeners live as long as their owning application. The global
// application IPC dispatcher is installed once by application-ipc.js.
module.exports = function registerRendererRequests(application, createOpenSettings) {
  registerWindowUpdates(application);
  registerOpenRequests(application, createOpenSettings);
  registerApplicationRequests(application);
};
