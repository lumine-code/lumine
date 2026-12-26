"use strict";

const { app, Menu } = require("electron");
const fs = require("@lumine-code/fs-plus");
const path = require("node:path");
const resourceRoot = require("../../platform/resource-root");

function registerMacCommands(application, createOpenSettings) {
  application.on("application:reopen-project", ({ paths }) => {
    const focusedWindow = application.focusedWindow();
    if (focusedWindow) {
      const { safeMode, devMode } = focusedWindow;
      application.openPaths({ pathsToOpen: paths, safeMode, devMode });
      return;
    }
    application.openPaths({ pathsToOpen: paths });
  });

  // A focused editor handles these commands itself. The application menu
  // remains usable with no open editor on macOS.
  for (const [command, kind] of [
    ["application:open", "all"],
    ["application:open-file", "file"],
    ["application:open-folder", "folder"],
  ]) {
    application.on(command, () => {
      const win = application.focusedWindow();
      if (win) win.sendCommand(command);
      else application.promptForPathToOpen(kind, createOpenSettings({ sameWindow: true }));
    });
  }
  application.on("application:bring-all-windows-to-front", () =>
    Menu.sendActionToFirstResponder("arrangeInFront:"),
  );
  application.on("application:hide", () => Menu.sendActionToFirstResponder("hide:"));
  application.on("application:hide-other-applications", () =>
    Menu.sendActionToFirstResponder("hideOtherApplications:"),
  );
  application.on("application:minimize", () =>
    Menu.sendActionToFirstResponder("performMiniaturize:"),
  );
  application.on("application:unhide-all-applications", () =>
    Menu.sendActionToFirstResponder("unhideAllApplications:"),
  );
  application.on("application:zoom", () => Menu.sendActionToFirstResponder("zoom:"));
}

function registerWindowCommands(application) {
  application.on("application:minimize", () => {
    const window = application.focusedWindow();
    if (window) (window.getFocusedNativeWindow?.() ?? window).minimize();
  });
  application.on("application:zoom", () => {
    const window = application.focusedWindow();
    if (window) (window.getFocusedNativeWindow?.() ?? window).maximize();
  });
}

module.exports = function registerApplicationCommands(
  application,
  shellInvoker,
  createOpenSettings,
) {
  application.on("application:quit", () => app.quit());
  application.on("application:new-window", () => application.openPath(createOpenSettings({})));
  application.on("application:new-file", () =>
    (application.focusedWindow() || application).openPath(),
  );
  application.on("application:open-dev", () =>
    application.promptForPathToOpen("all", { devMode: true }),
  );
  application.on("application:restart-window-in-developer-mode", () =>
    application.restartWindowInDeveloperMode(),
  );
  application.on("application:reload-all-windows", () => application.reloadAllWindows());
  application.on("application:open-safe", () =>
    application.promptForPathToOpen("all", { safeMode: true }),
  );

  application.on("application:open-documentation", () =>
    shellInvoker.invoke("openExternal", "https://lumine-code.github.io/"),
  );
  application.on("application:open-api-reference", () =>
    shellInvoker.invoke("openExternal", "https://lumine-code.github.io/api/"),
  );
  application.on("application:report-issue", () =>
    shellInvoker.invoke("openExternal", "https://github.com/lumine-code/lumine/issues/new/choose"),
  );
  application.on("application:search-issues", () =>
    shellInvoker.invoke(
      "openExternal",
      "https://github.com/lumine-code/lumine/issues?q=is%3Aissue+is%3Aopen+sort%3Aupdated-desc",
    ),
  );

  if (process.platform === "darwin") registerMacCommands(application, createOpenSettings);
  else registerWindowCommands(application);

  application.openPathOnEvent("application:about", "lumine://about");
  application.openPathOnEvent("application:show-settings", "lumine://config");
  application.openPathOnEvent("application:open-your-config", "lumine://.lumine/config");
  application.openPathOnEvent("application:open-your-init-script", "lumine://.lumine/init-script");
  application.openPathOnEvent("application:open-your-keymap", "lumine://.lumine/keymap");
  application.openPathOnEvent("application:open-your-snippets", "lumine://.lumine/snippets");
  application.openPathOnEvent("application:open-your-stylesheet", "lumine://.lumine/stylesheet");
  const legalPath = (name) => {
    const source = path.join(resourceRoot, name);
    return fs.existsSync(source) ? source : path.join(process.resourcesPath, name);
  };
  application.openPathOnEvent("application:open-license", legalPath("LICENSE"));
  application.openPathOnEvent(
    "application:open-third-party-notices",
    legalPath("THIRD_PARTY_NOTICES"),
  );
};
