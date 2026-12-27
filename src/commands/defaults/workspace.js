"use strict";

const Grim = require("@lumine-code/grim");
const { paneLayoutCommands } = require("./panes");
const { settleSaveCommand, canSaveItem, documentItemForCommand } = require("./save");

module.exports = function workspaceCommands({ notificationManager, config }) {
  return {
    "window:run-package-specs": {
      description: "Run the spec suite of the package this window has open.",
      didDispatch: function () {
        return this.runPackageSpecs();
      },
    },
    "window:toggle-left-dock": function () {
      return this.getModel().getLeftDock().toggle();
    },
    "window:toggle-right-dock": function () {
      return this.getModel().getRightDock().toggle();
    },
    "window:toggle-bottom-dock": function () {
      return this.getModel().getBottomDock().toggle();
    },
    "window:focus-next-pane": function (event) {
      return (
        event.context?.pane.getContainer() ?? this.getModel().getActivePaneContainer()
      ).activateNextPane();
    },
    "window:focus-previous-pane": function (event) {
      return (
        event.context?.pane.getContainer() ?? this.getModel().getActivePaneContainer()
      ).activatePreviousPane();
    },
    ...paneLayoutCommands(notificationManager),
    "window:attach-to-main-window": {
      description: "Move every pane of this editor window back into the main window.",
      isAvailable: ({ context }) => Boolean(context?.window && !context.window.isMain()),
      didDispatch: function (event) {
        const window = event?.context?.window;
        if (!window || window.isMain()) return;
        return this.getModel()
          .attachWindow(window)
          .catch((error) =>
            notificationManager.addWarning("Unable to attach this window.", {
              detail: error.message,
            }),
          );
      },
    },
    "window:save-all": {
      isAvailable() {
        return this.getModel()
          .getPaneContainers()
          .some(
            (container) =>
              container.hasPaneItems() &&
              container.getPanes().some((pane) => pane.getItemsToSave().length > 0),
          );
      },
      didDispatch() {
        return settleSaveCommand(this.getModel().saveAll());
      },
    },
    "window:toggle-invisibles": {
      description: "Show or hide the marks standing for spaces, tabs and line ends.",
      didDispatch: function () {
        return config.set("editor.showInvisibles", !config.get("editor.showInvisibles"));
      },
    },
    "git:colorize-toggle": {
      description: "Turn the Git status colouring off across this window.",
      didDispatch: function () {
        document.body.classList.toggle("git-colorize-disabled");
      },
    },
    "window:log-deprecation-warnings": {
      description: "Print the deprecated API calls made so far to the console.",
      didDispatch: function () {
        return Grim.logDeprecations();
      },
    },
    "window:toggle-auto-indent": {
      description: "Turn automatic indentation of newly typed lines on or off.",
      didDispatch: function () {
        return config.set("editor.autoIndent", !config.get("editor.autoIndent"));
      },
    },
    "pane:reopen-closed-item": {
      description: "Open the tab that was closed most recently.",
      didDispatch: function () {
        return this.getModel().reopenItem();
      },
    },
    "core:close": {
      description: "Close the active center tab, or its empty pane, or the window.",
      didDispatch: function (event) {
        return this.getModel().closeActivePaneItemOrEmptyPaneOrWindow(event?.context);
      },
    },
    "core:save": {
      isAvailable(event) {
        return canSaveItem(documentItemForCommand(this.getModel(), event));
      },
      didDispatch(event) {
        return settleSaveCommand(this.getModel().saveActivePaneItem(event?.context));
      },
    },
    "core:save-as": {
      isAvailable(event) {
        return canSaveItem(documentItemForCommand(this.getModel(), event), true);
      },
      didDispatch(event) {
        return this.getModel().saveActivePaneItemAs(event?.context);
      },
    },
    "modal:go-back": {
      hiddenInCommandPalette: true,
      didDispatch(event) {
        return this.getModel().popModal(event?.context?.window);
      },
    },
  };
};
