"use strict";

const PANE_ITEM_COMMANDS = require("../pane-item-command-definitions");
const { settleSaveCommand } = require("./save");

function paneForCommand(workspace, event) {
  if (event?.context?.pane && !event.context.pane.isDestroyed()) return event.context.pane;
  let element = event?.target;
  if (element?.nodeType !== 1) element = element?.parentElement;
  for (
    let paneElement = element?.closest?.("lumine-pane");
    paneElement;
    paneElement = paneElement.parentElement?.closest("lumine-pane")
  ) {
    const pane = paneElement.getModel?.();
    if (workspace.getPanes().includes(pane) && !pane.isDestroyed()) return pane;
  }
  return workspace.getActivePane();
}

function paneNavigationCommands() {
  return {
    "pane:show-next-recently-used-item": {
      description: "Step through the pane's tabs in the order they were last used.",
      didDispatch: function (event) {
        return paneForCommand(this.getModel(), event).activateNextRecentlyUsedItem();
      },
    },
    "pane:show-previous-recently-used-item": {
      description: "Step back through the pane's tabs in the order they were last used.",
      didDispatch: function (event) {
        return paneForCommand(this.getModel(), event).activatePreviousRecentlyUsedItem();
      },
    },
    "pane:move-active-item-to-top-of-stack": {
      description: "Mark the active tab as the most recently used one.",
      didDispatch: function (event) {
        return paneForCommand(this.getModel(), event).moveActiveItemToTopOfStack();
      },
    },
    "pane:show-next-item": function (event) {
      return paneForCommand(this.getModel(), event).activateNextItem();
    },
    "pane:show-previous-item": function (event) {
      return paneForCommand(this.getModel(), event).activatePreviousItem();
    },
    "pane:show-item-1": function (event) {
      return paneForCommand(this.getModel(), event).activateItemAtIndex(0);
    },
    "pane:show-item-2": function (event) {
      return paneForCommand(this.getModel(), event).activateItemAtIndex(1);
    },
    "pane:show-item-3": function (event) {
      return paneForCommand(this.getModel(), event).activateItemAtIndex(2);
    },
    "pane:show-item-4": function (event) {
      return paneForCommand(this.getModel(), event).activateItemAtIndex(3);
    },
    "pane:show-item-5": function (event) {
      return paneForCommand(this.getModel(), event).activateItemAtIndex(4);
    },
    "pane:show-item-6": function (event) {
      return paneForCommand(this.getModel(), event).activateItemAtIndex(5);
    },
    "pane:show-item-7": function (event) {
      return paneForCommand(this.getModel(), event).activateItemAtIndex(6);
    },
    "pane:show-item-8": function (event) {
      return paneForCommand(this.getModel(), event).activateItemAtIndex(7);
    },
    "pane:show-item-9": {
      description: "Show the last tab in the pane, however many there are.",
      didDispatch: function (event) {
        return paneForCommand(this.getModel(), event).activateLastItem();
      },
    },
    "pane:move-item-right": {
      description: "Move the active tab one place along, within its own pane.",
      didDispatch: function (event) {
        return paneForCommand(this.getModel(), event).moveItemRight();
      },
    },
    "pane:move-item-left": {
      description: "Move the active tab one place back, within its own pane.",
      didDispatch: function (event) {
        return paneForCommand(this.getModel(), event).moveItemLeft();
      },
    },
    "pane:toggle-pending-item": {
      description: "Keep a previewed tab open, or hand it back to preview.",
      didDispatch: function (event) {
        return paneForCommand(this.getModel(), event).togglePendingItem();
      },
    },
  };
}

function paneLayoutCommands(notificationManager) {
  return {
    ...paneItemCommands(notificationManager),
    "pane:detach": {
      description: "Move this pane and its tabs into an additional editor window.",
      isAvailable(event) {
        return paneForCommand(this.getModel(), event)?.getContainer().getLocation() === "center";
      },
      didDispatch: function (event) {
        const workspace = this.getModel();
        const pane = paneForCommand(workspace, event);
        if (!pane) return;
        return workspace.detachPane(pane).catch((error) =>
          notificationManager.addWarning("Unable to detach this pane.", {
            detail: error.message,
          }),
        );
      },
    },
  };
}

function paneItemCommands(notifications) {
  const commands = {};
  const report = (error) => {
    if (error?.code === "ABORT_ERR" || error?.name === "AbortError") return;
    const message = error?.message ?? String(error);
    if (error?.name === "PaneItemOperationError") notifications.addWarning(message);
    else
      notifications.addError("Unable to complete the pane operation.", {
        detail: message,
        dismissable: true,
      });
  };
  const settle = (work) => {
    // Capture the exact source document during dispatch, before another queued
    // navigation can replace the item that this command is about.
    try {
      return Promise.resolve(work()).catch(report);
    } catch (error) {
      report(error);
      return Promise.resolve();
    }
  };
  for (const [name, definition] of Object.entries(PANE_ITEM_COMMANDS)) {
    const { direction, action, split, description } = definition;
    commands[name] = {
      ...(description ? { description } : {}),
      ...(action === "focus"
        ? {}
        : {
            isAvailable(event) {
              const pane = paneForCommand(this.getModel(), event);
              if (!pane || pane.isDestroyed?.()) return false;
              const item = pane.getActiveItem();
              if (!item) return Boolean(split);
              return Boolean(
                !item.isDestroyed?.() &&
                (action !== "copy" ||
                  (typeof item.copy === "function" && item.canCopy?.() !== false)),
              );
            },
          }),
      didDispatch(event) {
        const workspace = this.getModel();
        const sourcePane = paneForCommand(workspace, event);
        if (action === "focus") return workspace.focusPaneInDirection(direction, { sourcePane });
        const item = sourcePane?.getActiveItem();
        if (!item) {
          if (split && sourcePane && !sourcePane.isDestroyed?.()) {
            const method = `split${direction[0].toUpperCase()}${direction.slice(1)}`;
            return settle(() => sourcePane[method]());
          }
          return;
        }
        const options = { sourcePane };
        if (split) options.splitDirection = direction;
        else {
          options.targetPane = workspace
            .getWindowForElement(event.target)
            ?.getElement()
            ?.nearestVisiblePaneInDirection(direction, sourcePane, { item })
            ?.getModel();
          if (!options.targetPane)
            options.targetPane = workspace
              .getElement()
              .nearestVisiblePaneInDirection(direction, sourcePane, { item })
              ?.getModel();
          if (!options.targetPane) return;
        }
        return settle(() =>
          workspace[action === "move" ? "movePaneItem" : "copyPaneItem"](item, options),
        );
      },
    };
  }
  return commands;
}

function paneCommands() {
  return {
    "pane:save-items": {
      description: "Save every unsaved tab in this pane.",
      isAvailable() {
        return this.getModel().getItemsToSave().length > 0;
      },
      didDispatch: function () {
        return settleSaveCommand(this.getModel().saveItems());
      },
    },
    "pane:split-left": {
      description: "Open an empty pane to the left of this one.",
      didDispatch: function () {
        return this.getModel().splitLeft();
      },
    },
    "pane:split-right": {
      description: "Open an empty pane to the right of this one.",
      didDispatch: function () {
        return this.getModel().splitRight();
      },
    },
    "pane:split-up": {
      description: "Open an empty pane above this one.",
      didDispatch: function () {
        return this.getModel().splitUp();
      },
    },
    "pane:split-down": {
      description: "Open an empty pane below this one.",
      didDispatch: function () {
        return this.getModel().splitDown();
      },
    },
    "pane:close": {
      description: "Close every tab in this pane, and the pane with them.",
      didDispatch: function () {
        return this.getModel().close();
      },
    },
    "pane:close-other-items": {
      description: "Close every tab in this pane except the active one.",
      didDispatch: function () {
        return this.getModel().destroyInactiveItems();
      },
    },
    "pane:increase-size": {
      description: "Grow this pane, taking the space from the panes beside it.",
      didDispatch: function () {
        return this.getModel().increaseSize();
      },
    },
    "pane:decrease-size": {
      description: "Shrink this pane, giving the space to the panes beside it.",
      didDispatch: function () {
        return this.getModel().decreaseSize();
      },
    },
  };
}

module.exports = { paneNavigationCommands, paneLayoutCommands, paneCommands };
