"use strict";

const { app } = require("electron");
const ipcHelpers = require("../../platform/ipc-helpers");

function observeSettings(application) {
  application.disposable.add(
    application.configFile.onDidChange((settings) => {
      for (const window of application.getAllWindows()) {
        window.didChangeUserSettings(settings);
      }
      application.config.resetUserSettings(settings);
    }),
    application.config.onDidChange("core.zoomFactor", ({ newValue }) => {
      for (const window of application.getAllWindows()) {
        if (!window.isSpec) window.applyDefaultZoomFactor(newValue);
      }
    }),
    application.configFile.onDidError((notification) => {
      // A window can exist before its renderer can receive notifications.
      console.error(notification.message, notification.detail);
      const window = application.focusedWindow() || application.getLastFocusedWindow();
      window?.didFailToReadUserSettings(notification);
    }),
  );
}

function observeShutdown(application) {
  application.disposable.add(
    ipcHelpers.on(app, "before-quit", async (event) => {
      let resolveBeforeQuitPromise;
      application.lastBeforeQuitPromise = new Promise((resolve) => {
        resolveBeforeQuitPromise = resolve;
      });

      if (!application.quitting) {
        if (application.pendingWindowOpenCount > 0 && application.getAllWindows().length === 0) {
          event.preventDefault();
          application.quitAfterOpening = true;
          resolveBeforeQuitPromise();
          return;
        }
        application.quitting = true;
        event.preventDefault();
        const windowUnloadPromises = application.getAllWindows().map(async (window) => {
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
          application.getAllWindows().length === 0 &&
          application.pendingWindowOpenCount === 0
        ) {
          // Commit to process exit synchronously. Closing shared services
          // earlier would let a new file request open against a dead service
          // while their asynchronous cleanup was still finishing.
          app.quit();
        } else {
          application.quitting = false;
        }
      }

      resolveBeforeQuitPromise();
    }),
  );

  application.disposable.add(
    ipcHelpers.on(app, "will-quit", () => {
      void application.sessionStateMaintenance.close();
      void application.fileWatchService.close({ force: true });
      application.killAllProcesses();

      return Promise.all([application.deleteSocketFile(), application.deleteSocketSecretFile()]);
    }),
  );

  // See: https://www.electronjs.org/docs/api/app#event-window-all-closed
  application.disposable.add(
    ipcHelpers.on(app, "window-all-closed", () => {
      if (application.applicationMenu != null) {
        application.applicationMenu.enableWindowSpecificItems(false);
      }
      // Don't quit when the last window is closed on macOS.
      if (process.platform !== "darwin") {
        if (application.pendingWindowOpenCount > 0) application.quitAfterOpening = true;
        else app.quit();
      }
    }),
  );
}

function observeActivation(application) {
  // Triggered by the 'open-file' event from Electron:
  // https://electronjs.org/docs/api/app#event-open-file-macos
  // For example, this is fired when a file is dragged and dropped onto the Lumine application icon in the dock.
  application.disposable.add(
    ipcHelpers.on(app, "open-file", (event, pathToOpen) => {
      event.preventDefault();
      application.openPath({ pathToOpen });
    }),
  );

  application.disposable.add(
    ipcHelpers.on(app, "open-url", (event, urlToOpen) => {
      event.preventDefault();
      application.openUrl({
        urlToOpen,
        devMode: application.devMode,
        safeMode: application.safeMode,
      });
    }),
  );

  application.disposable.add(
    ipcHelpers.on(app, "activate", (event, hasVisibleWindows) => {
      if (hasVisibleWindows) return;
      if (event) event.preventDefault();
      application.emit("application:new-window");
    }),
  );
}

module.exports = function registerApplicationEvents(application) {
  observeSettings(application);
  observeShutdown(application);
  observeActivation(application);
};
