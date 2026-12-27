"use strict";

const { applicationCommands, macOSCommands } = require("./application");
const workspaceCommands = require("./workspace");
const { paneNavigationCommands, paneCommands } = require("./panes");
const registerDockCommands = require("./docks");
const registerEditorCommands = require("./editor");
const registerDocumentEditorCommands = require("./document-editor");

// Install synchronously in dispatch order. Environment resets clear the registry
// before reinstalling the defaults.
module.exports = function registerDefaultCommands(services) {
  const { commandRegistry } = services;
  commandRegistry.add(
    "lumine-workspace",
    {
      ...paneNavigationCommands(),
      ...applicationCommands(services),
      ...workspaceCommands(services),
    },
    false,
  );
  if (process.platform === "darwin") {
    commandRegistry.add("lumine-workspace", macOSCommands(services), false);
  }
  registerDockCommands(commandRegistry);
  commandRegistry.add("lumine-pane", paneCommands(), false);
  registerEditorCommands(services);
  return registerDocumentEditorCommands(services);
};
