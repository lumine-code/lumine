"use strict";

const { ipcRenderer } = require("electron");

function applicationCommands({
  workspace,
  project,
  notificationManager,
  addProjectFolder,
  config,
  repositories,
}) {
  function choosePath(channel) {
    const defaultPath = workspace.getActiveTextEditor()?.getPath() ?? project.getPaths()?.[0];
    return ipcRenderer.send(channel, defaultPath);
  }

  return {
    "window:zoom-in": {
      description: "Scale up the interface and content of this window.",
      didDispatch(event) {
        return event.context?.window?.zoomIn();
      },
    },
    "window:zoom-out": {
      description: "Scale down the interface and content of this window.",
      didDispatch(event) {
        return event.context?.window?.zoomOut();
      },
    },
    "window:reset-zoom": {
      description: "Restore this window's zoom to the configured default.",
      didDispatch(event) {
        return event.context?.window?.resetZoom();
      },
    },
    "application:about": function () {
      return ipcRenderer.send("command", "application:about");
    },
    "application:show-settings": function () {
      return ipcRenderer.send("command", "application:show-settings");
    },
    "application:quit": function () {
      return ipcRenderer.send("command", "application:quit");
    },
    "application:new-window": function () {
      return ipcRenderer.send("command", "application:new-window");
    },
    "window:new-detached-window": {
      description: "Open an empty additional editor window in this workspace.",
      didDispatch: async function () {
        try {
          const window = await this.getModel().openEditorWindow();
          await window.focus();
        } catch (error) {
          notificationManager.addError("Unable to open a detached window.", {
            detail: error.message,
            dismissable: true,
          });
        }
      },
    },
    "application:new-file": function () {
      return ipcRenderer.send("command", "application:new-file");
    },
    "application:open": () => choosePath("open-chosen-any"),
    "application:open-file": () => choosePath("open-chosen-file"),
    "application:open-folder": () => choosePath("open-chosen-folder"),
    "application:open-dev": {
      description: "Choose a file or folder and open it in a dev-mode window.",
      didDispatch: function () {
        return ipcRenderer.send("command", "application:open-dev");
      },
    },
    "application:restart-window-in-developer-mode": {
      description: "Restart the current window in developer mode.",
      didDispatch: function () {
        return ipcRenderer.send("command", "application:restart-window-in-developer-mode");
      },
    },
    "application:reload-all-windows": function () {
      return ipcRenderer.send("command", "application:reload-all-windows");
    },
    "application:open-safe": {
      description: "Choose a file or folder and open it without your packages.",
      didDispatch: function () {
        return ipcRenderer.send("command", "application:open-safe");
      },
    },
    "application:add-project-folder": () => addProjectFolder(),
    "git:update-repositories": {
      description: "Look for Git repositories again and reread what each one holds.",
      isAvailable: () => project.getPaths().length > 0 || repositories.getRepositories().length > 0,
      didDispatch: function () {
        return repositories.update();
      },
    },
    "core:toggle-vcs-ignored-paths": {
      description: "Include VCS-ignored paths in project discovery, or exclude them again.",
      displayName: "Core: Toggle VCS Ignored Paths",
      didDispatch: function () {
        const keyPath = "core.excludeVcsIgnoredPaths";
        return config.set(keyPath, !config.get(keyPath));
      },
    },
    "core:toggle-local-vcs-ignored-paths": {
      description: "Include VCS-ignored paths in this window, or exclude them again.",
      displayName: "Core: Toggle Local VCS Ignored Paths",
      didDispatch: function () {
        const keyPath = "core.excludeVcsIgnoredPaths";
        return config.set(keyPath, !config.get(keyPath), { local: true });
      },
    },
    "core:refresh-file-index": {
      description: "Crawl the project again and update the shared file index.",
      didDispatch: function () {
        return project.refreshFilePaths();
      },
    },
    "application:minimize": function () {
      return ipcRenderer.send("command", "application:minimize");
    },
    "application:zoom": {
      description: "Switch the window between its zoomed and its restored size.",
      didDispatch: function () {
        return ipcRenderer.send("command", "application:zoom");
      },
    },
    "application:open-your-config": function () {
      return ipcRenderer.send("command", "application:open-your-config");
    },
    "application:open-your-init-script": function () {
      return ipcRenderer.send("command", "application:open-your-init-script");
    },
    "application:open-your-keymap": function () {
      return ipcRenderer.send("command", "application:open-your-keymap");
    },
    "application:open-your-snippets": function () {
      return ipcRenderer.send("command", "application:open-your-snippets");
    },
    "application:open-your-stylesheet": function () {
      return ipcRenderer.send("command", "application:open-your-stylesheet");
    },
    "application:open-license": function () {
      return this.getModel().openLicense();
    },
    "application:open-third-party-notices": function () {
      return this.getModel().openThirdPartyNotices();
    },
    "application:open-documentation": function () {
      return ipcRenderer.send("command", "application:open-documentation");
    },
    "application:open-api-reference": function () {
      return ipcRenderer.send("command", "application:open-api-reference");
    },
    "application:report-issue": function () {
      return ipcRenderer.send("command", "application:report-issue");
    },
    "application:search-issues": function () {
      return ipcRenderer.send("command", "application:search-issues");
    },
  };
}

function macOSCommands({ commandInstaller }) {
  return {
    "application:hide": function () {
      return ipcRenderer.send("command", "application:hide");
    },
    "application:hide-other-applications": function () {
      return ipcRenderer.send("command", "application:hide-other-applications");
    },
    "application:unhide-all-applications": function () {
      return ipcRenderer.send("command", "application:unhide-all-applications");
    },
    "application:bring-all-windows-to-front": function () {
      return ipcRenderer.send("command", "application:bring-all-windows-to-front");
    },
    "window:install-shell-commands": {
      description: "Put the lumine and lumine-code commands on your shell path.",
      didDispatch: function () {
        return commandInstaller.installShellCommandsInteractively();
      },
    },
  };
}

module.exports = { applicationCommands, macOSCommands };
