"use strict";

function dockForPane(pane) {
  const container = pane.getContainer();
  return container?.workspace?.paneContainers[container.getLocation()];
}

module.exports = function registerDockCommands(commandRegistry) {
  commandRegistry.add(
    "lumine-dock",
    {
      "dock:hide": {
        description: "Hide this dock.",
        didDispatch: function () {
          const workspace = this.closest("lumine-workspace")?.getModel?.();
          const dock = [
            workspace?.getLeftDock(),
            workspace?.getRightDock(),
            workspace?.getBottomDock(),
          ].find((candidate) => candidate?.getElement() === this);
          return dock?.hide();
        },
      },
    },
    false,
  );
  commandRegistry.add(
    "lumine-dock lumine-pane",
    {
      "dock:close-pane-and-shrink": {
        description: "Close every tab in this pane and return its space to the editor.",
        isAvailable() {
          const pane = this.getModel();
          return dockForPane(pane)?.canClosePaneAndShrink(pane) ?? false;
        },
        didDispatch() {
          const pane = this.getModel();
          return dockForPane(pane)?.closePaneAndShrink(pane);
        },
      },
    },
    false,
  );
};
