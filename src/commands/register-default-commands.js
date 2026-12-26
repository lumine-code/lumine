const { ipcRenderer } = require("electron");
const Grim = require("@lumine-code/grim");
const { isSaveCancellationError } = require("../workspace/panes/pane");
const { scrollAfterFold } = require("../editor/operations/folding");

function settleSaveCommand(result) {
  return Promise.resolve(result).catch((error) => {
    if (!isSaveCancellationError(error)) throw error;
  });
}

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

function dockForPane(pane) {
  const container = pane.getContainer();
  return container?.workspace?.paneContainers[container.getLocation()];
}

function documentItemForCommand(workspace, event) {
  return event?.context
    ? event.context.documentItem
    : workspace.getCenter().getActivePane().getActiveItem();
}

function canSaveItem(item, saveAs = false) {
  if (!item || item.isDestroyed?.()) return false;
  if (saveAs) return typeof item.saveAs === "function";
  const uri = item.getURI?.() ?? item.getUri?.();
  return typeof item[uri == null ? "saveAs" : "save"] === "function";
}

function canCheckoutEditor(editor, repositories) {
  const filePath = editor.getPath();
  const repository = filePath && repositories.getForPath(filePath);
  if (!repository || repository.isDestroyed?.()) return false;
  const status = repository.getStatusSnapshot?.();
  if (status?.initialized && !status.head?.oid) return false;
  const entry = repository.getStatusEntry?.(filePath);
  // A clean tracked path has no status entry. Unsaved buffer edits can still
  // be discarded by Checkout HEAD, whose execution reloads that buffer.
  return !entry?.untracked && entry?.indexStatus !== "A";
}

const PANE_ITEM_COMMANDS = require("./pane-item-command-definitions");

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

module.exports = function ({
  commandRegistry,
  commandInstaller,
  config,
  notificationManager,
  project,
  repositories,
  clipboard,
}) {
  commandRegistry.add(
    "lumine-workspace",
    {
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
      "application:open": function () {
        var defaultPath, ref, ref1, ref2;
        defaultPath =
          (ref =
            (ref1 = lumine.workspace.getActiveTextEditor()) != null ? ref1.getPath() : void 0) !=
          null
            ? ref
            : (ref2 = lumine.project.getPaths()) != null
              ? ref2[0]
              : void 0;
        return ipcRenderer.send("open-chosen-any", defaultPath);
      },
      "application:open-file": function () {
        var defaultPath, ref, ref1, ref2;
        defaultPath =
          (ref =
            (ref1 = lumine.workspace.getActiveTextEditor()) != null ? ref1.getPath() : void 0) !=
          null
            ? ref
            : (ref2 = lumine.project.getPaths()) != null
              ? ref2[0]
              : void 0;
        return ipcRenderer.send("open-chosen-file", defaultPath);
      },
      "application:open-folder": function () {
        var defaultPath, ref, ref1, ref2;
        defaultPath =
          (ref =
            (ref1 = lumine.workspace.getActiveTextEditor()) != null ? ref1.getPath() : void 0) !=
          null
            ? ref
            : (ref2 = lumine.project.getPaths()) != null
              ? ref2[0]
              : void 0;
        return ipcRenderer.send("open-chosen-folder", defaultPath);
      },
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
      "application:add-project-folder": function () {
        return lumine.addProjectFolder();
      },
      "git:update-repositories": {
        description: "Look for Git repositories again and reread what each one holds.",
        isAvailable: () =>
          project.getPaths().length > 0 || repositories.getRepositories().length > 0,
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
    },
    false,
  );
  if (process.platform === "darwin") {
    commandRegistry.add(
      "lumine-workspace",
      {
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
      },
      false,
    );
  }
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
  commandRegistry.add(
    "lumine-pane",
    {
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
    },
    false,
  );
  commandRegistry.add(
    "lumine-text-editor",
    stopEventPropagation(notificationManager, {
      "core:move-left": function () {
        return this.moveLeft();
      },
      "core:move-right": function () {
        return this.moveRight();
      },
      "core:select-left": function () {
        return this.selectLeft();
      },
      "core:select-right": function () {
        return this.selectRight();
      },
      "core:select-up": function () {
        return this.selectUp();
      },
      "core:select-down": function () {
        return this.selectDown();
      },
      "core:select-all": function () {
        return this.selectAll();
      },
      "editor:select-word": function () {
        return this.selectWordsContainingCursors();
      },
      "editor:select-subword": {
        description: "Select the camelCase or snake_case part under each cursor.",
        didDispatch: function () {
          return this.selectSubwordsContainingCursors();
        },
      },
      "editor:consolidate-selections": {
        description: "Drop every selection but the one added most recently.",
        didDispatch: function (event) {
          if (!this.consolidateSelections()) {
            return event.abortKeyBinding();
          }
        },
      },
      "editor:move-to-beginning-of-next-paragraph": function () {
        return this.moveToBeginningOfNextParagraph();
      },
      "editor:move-to-beginning-of-previous-paragraph": function () {
        return this.moveToBeginningOfPreviousParagraph();
      },
      "editor:move-to-beginning-of-screen-line": {
        description: "Move to the start of the wrapped row, not of the whole line.",
        didDispatch: function () {
          return this.moveToBeginningOfScreenLine();
        },
      },
      "editor:move-to-beginning-of-line": function () {
        return this.moveToBeginningOfLine();
      },
      "editor:move-to-end-of-screen-line": {
        description: "Move to the end of the wrapped row, not of the whole line.",
        didDispatch: function () {
          return this.moveToEndOfScreenLine();
        },
      },
      "editor:move-to-end-of-line": function () {
        return this.moveToEndOfLine();
      },
      "editor:move-to-first-character-of-line": {
        description: "Move to the first character of the line past its indentation.",
        didDispatch: function () {
          return this.moveToFirstCharacterOfLine();
        },
      },
      "editor:move-to-beginning-of-word": function () {
        return this.moveToBeginningOfWord();
      },
      "editor:move-to-end-of-word": function () {
        return this.moveToEndOfWord();
      },
      "editor:move-to-beginning-of-next-word": function () {
        return this.moveToBeginningOfNextWord();
      },
      "editor:move-to-previous-word-boundary": function () {
        return this.moveToPreviousWordBoundary();
      },
      "editor:move-to-next-word-boundary": function () {
        return this.moveToNextWordBoundary();
      },
      "editor:move-to-previous-subword-boundary": function () {
        return this.moveToPreviousSubwordBoundary();
      },
      "editor:move-to-next-subword-boundary": function () {
        return this.moveToNextSubwordBoundary();
      },
      "editor:select-to-beginning-of-next-paragraph": function () {
        return this.selectToBeginningOfNextParagraph();
      },
      "editor:select-to-beginning-of-previous-paragraph": function () {
        return this.selectToBeginningOfPreviousParagraph();
      },
      "editor:select-to-end-of-line": function () {
        return this.selectToEndOfLine();
      },
      "editor:select-to-beginning-of-line": function () {
        return this.selectToBeginningOfLine();
      },
      "editor:select-to-end-of-word": function () {
        return this.selectToEndOfWord();
      },
      "editor:select-to-beginning-of-word": function () {
        return this.selectToBeginningOfWord();
      },
      "editor:select-to-beginning-of-next-word": function () {
        return this.selectToBeginningOfNextWord();
      },
      "editor:select-to-next-word-boundary": function () {
        return this.selectToNextWordBoundary();
      },
      "editor:select-to-previous-word-boundary": function () {
        return this.selectToPreviousWordBoundary();
      },
      "editor:select-to-next-subword-boundary": function () {
        return this.selectToNextSubwordBoundary();
      },
      "editor:select-to-previous-subword-boundary": function () {
        return this.selectToPreviousSubwordBoundary();
      },
      "editor:select-to-first-character-of-line": function () {
        return this.selectToFirstCharacterOfLine();
      },
      "editor:select-line": function () {
        return this.selectLinesContainingCursors();
      },
      "editor:select-larger-syntax-node": {
        description: "Grow the selection to the enclosing node of the syntax tree.",
        didDispatch: function () {
          return this.selectLargerSyntaxNode();
        },
      },
      "editor:select-smaller-syntax-node": {
        description: "Shrink the selection back towards the node it grew from.",
        didDispatch: function () {
          return this.selectSmallerSyntaxNode();
        },
      },
    }),
    false,
  );
  commandRegistry.add(
    "lumine-text-editor:not([readonly])",
    stopEventPropagation(notificationManager, {
      "core:undo": function () {
        return this.undo();
      },
      "core:redo": function () {
        return this.redo();
      },
    }),
    false,
  );
  commandRegistry.add(
    "lumine-text-editor",
    stopEventPropagationAndGroupUndo(config, notificationManager, {
      "core:copy": {
        description: "Copy the selection, or the whole line when nothing is selected.",
        didDispatch: function () {
          return this.getElement().copySelectedText();
        },
      },
      "editor:copy-selection": {
        description: "Copy the selection alone, never the whole line when nothing is selected.",
        didDispatch: function () {
          return this.getElement().copyOnlySelectedText();
        },
      },
    }),
    false,
  );
  commandRegistry.add(
    "lumine-text-editor:not([readonly])",
    stopEventPropagationAndGroupUndo(config, notificationManager, {
      "core:backspace": function () {
        return this.backspace();
      },
      "core:delete": function () {
        return this.delete();
      },
      "core:cut": {
        description: "Cut the selection, or the whole line when nothing is selected.",
        didDispatch: function () {
          return this.getElement().cutSelectedText();
        },
      },
      "core:paste": function (event) {
        return this.getElement().pasteText(undefined, event);
      },
      "editor:paste-without-reformatting": {
        description: "Paste as it is, with no re-indenting and no line-ending fix.",
        didDispatch: function (event) {
          return this.getElement().pasteText(
            {
              normalizeLineEndings: false,
              autoIndent: false,
              preserveTrailingLineIndentation: true,
              skipPasteProviders: true,
            },
            event,
          );
        },
      },
      "editor:delete-to-previous-word-boundary": function () {
        return this.deleteToPreviousWordBoundary();
      },
      "editor:delete-to-next-word-boundary": function () {
        return this.deleteToNextWordBoundary();
      },
      "editor:delete-to-beginning-of-word": function () {
        return this.deleteToBeginningOfWord();
      },
      "editor:delete-to-beginning-of-line": function () {
        return this.deleteToBeginningOfLine();
      },
      "editor:delete-to-end-of-line": function () {
        return this.deleteToEndOfLine();
      },
      "editor:delete-to-end-of-word": function () {
        return this.deleteToEndOfWord();
      },
      "editor:delete-to-beginning-of-subword": function () {
        return this.deleteToBeginningOfSubword();
      },
      "editor:delete-to-end-of-subword": function () {
        return this.deleteToEndOfSubword();
      },
      "editor:delete-line": function () {
        return this.deleteLine();
      },
      "editor:cut-to-end-of-line": {
        description: "Cut to the end of the wrapped row, not of the whole line.",
        didDispatch: function () {
          return this.cutToEndOfLine();
        },
      },
      "editor:cut-to-end-of-buffer-line": {
        description: "Cut to the end of the whole line, however it is wrapped.",
        didDispatch: function () {
          return this.cutToEndOfBufferLine();
        },
      },
      "editor:transpose": {
        description: "Swap the two characters around each cursor.",
        didDispatch: function () {
          return this.transpose();
        },
      },
      "editor:upper-case": function () {
        return this.upperCase();
      },
      "editor:lower-case": function () {
        return this.lowerCase();
      },
    }),
    false,
  );
  commandRegistry.add(
    "lumine-text-editor:not([mini])",
    stopEventPropagation(notificationManager, {
      "core:move-up": function (event) {
        return this.component.keyboardScroll.moveCursorVertically(-1, event.originalEvent);
      },
      "core:move-down": function (event) {
        return this.component.keyboardScroll.moveCursorVertically(1, event.originalEvent);
      },
      "core:move-to-top": function () {
        return this.moveToTop();
      },
      "core:move-to-bottom": function () {
        return this.moveToBottom();
      },
      "core:page-up": function () {
        return this.pageUp();
      },
      "core:page-down": function () {
        return this.pageDown();
      },
      "core:select-to-top": function () {
        return this.selectToTop();
      },
      "core:select-to-bottom": function () {
        return this.selectToBottom();
      },
      "core:select-page-up": function () {
        return this.selectPageUp();
      },
      "core:select-page-down": function () {
        return this.selectPageDown();
      },
      "editor:add-selection-below": function () {
        return this.addSelectionBelow();
      },
      "editor:add-selection-above": function () {
        return this.addSelectionAbove();
      },
      "editor:split-selections-into-lines": {
        description: "Break each multi-line selection into one selection per line.",
        didDispatch: function () {
          return this.splitSelectionsIntoLines();
        },
      },
      "editor:toggle-soft-tabs": {
        description: "Switch between indenting with spaces and with tab characters.",
        didDispatch: function () {
          return this.toggleSoftTabs();
        },
      },
      "editor:toggle-soft-wrap": {
        checked: ({ currentTarget }) => currentTarget.getModel().isSoftWrapped(),
        didDispatch: function () {
          return this.toggleSoftWrapped();
        },
      },
      "editor:fold-all": function () {
        return this.foldAll();
      },
      "editor:unfold-all": function () {
        return this.unfoldAll();
      },
      "editor:fold-current-row": function () {
        return scrollAfterFold(this, this.foldCurrentRow());
      },
      "editor:unfold-current-row": function () {
        if (this.unfoldCurrentRow().length) return this.scrollToCursorPosition();
      },
      "editor:fold-selection": function () {
        return this.foldSelectedLines();
      },
      "editor:fold-at-indent-level-1": function () {
        return scrollAfterFold(this, this.foldAllAtIndentLevel(0));
      },
      "editor:fold-at-indent-level-2": function () {
        return scrollAfterFold(this, this.foldAllAtIndentLevel(1));
      },
      "editor:fold-at-indent-level-3": function () {
        return scrollAfterFold(this, this.foldAllAtIndentLevel(2));
      },
      "editor:fold-at-indent-level-4": function () {
        return scrollAfterFold(this, this.foldAllAtIndentLevel(3));
      },
      "editor:fold-at-indent-level-5": function () {
        return scrollAfterFold(this, this.foldAllAtIndentLevel(4));
      },
      "editor:fold-at-indent-level-6": function () {
        return scrollAfterFold(this, this.foldAllAtIndentLevel(5));
      },
      "editor:fold-at-indent-level-7": function () {
        return scrollAfterFold(this, this.foldAllAtIndentLevel(6));
      },
      "editor:fold-at-indent-level-8": function () {
        return scrollAfterFold(this, this.foldAllAtIndentLevel(7));
      },
      "editor:fold-at-indent-level-9": function () {
        return scrollAfterFold(this, this.foldAllAtIndentLevel(8));
      },
      "editor:log-cursor-scope": {
        description: "Show the grammar scopes that apply at the cursor.",
        didDispatch: function () {
          if (this.getBuffer().getLanguageMode().asynchronousSyntax)
            return this.getScopeDescriptorsForBufferPositions([
              this.getCursorBufferPosition(),
            ]).then((scopes) => scopes && showCursorScope(scopes[0], notificationManager));
          return showCursorScope(this.getCursorScope(), notificationManager);
        },
      },
      "editor:validate-grammar-queries": {
        description: "Report the errors in this Tree-sitter grammar's own queries.",
        isAvailable() {
          return (
            typeof this.getModel().getBuffer().getLanguageMode().validateGrammarQueries ===
            "function"
          );
        },
        didDispatch: function () {
          let languageMode = this.getBuffer().getLanguageMode();
          if (typeof languageMode.validateGrammarQueries !== "function") {
            notificationManager.addInfo("This buffer does not use a Tree-sitter grammar.");
            return;
          }
          return languageMode.validateGrammarQueries();
        },
      },
      "editor:log-cursor-syntax-tree-scope": {
        description: "Show the syntax tree nodes that contain the cursor.",
        didDispatch: function () {
          return showSyntaxTree(this.getCursorSyntaxTreeScope(), notificationManager);
        },
      },
      "editor:copy-path": {
        description: "Copy this file's full path from the filesystem root.",
        isAvailable() {
          return Boolean(this.getModel().getPath());
        },
        didDispatch: function () {
          return copyPathToClipboard(this, project, clipboard, false);
        },
      },
      "editor:copy-project-path": {
        description: "Copy this file's path relative to the project root.",
        isAvailable() {
          return Boolean(this.getModel().getPath());
        },
        didDispatch: function () {
          return copyPathToClipboard(this, project, clipboard, true);
        },
      },
      "editor:toggle-line-numbers": function () {
        return config.set("editor.showLineNumbers", !config.get("editor.showLineNumbers"));
      },
      "editor:scroll-to-cursor": function () {
        return this.scrollToCursorPosition();
      },
      "editor:scroll-to-zone": {
        description: "Reveal the cursor using the configured navigation scroll zone.",
        didDispatch: function () {
          return this.scrollToZone();
        },
      },
      "editor:scroll-up": {
        description: "Scroll up one step without moving the cursor in the document.",
        didDispatch: function (event) {
          return this.component.keyboardScroll.scrollByPage(-1, event.originalEvent);
        },
      },
      "editor:scroll-down": {
        description: "Scroll down one step without moving the cursor in the document.",
        didDispatch: function (event) {
          return this.component.keyboardScroll.scrollByPage(1, event.originalEvent);
        },
      },
      "editor:scroll-up-precisely": {
        description: "Scroll up a quarter of the normal step without moving the cursor.",
        didDispatch: function (event) {
          return this.component.keyboardScroll.scrollByPage(-1, event.originalEvent, {
            precise: true,
          });
        },
      },
      "editor:scroll-down-precisely": {
        description: "Scroll down a quarter of the normal step without moving the cursor.",
        didDispatch: function (event) {
          return this.component.keyboardScroll.scrollByPage(1, event.originalEvent, {
            precise: true,
          });
        },
      },
    }),
    false,
  );
  return commandRegistry.add(
    "lumine-text-editor:not([mini]):not([readonly])",
    stopEventPropagationAndGroupUndo(config, notificationManager, {
      "editor:indent": {
        description: "Indent at the cursor, as pressing Tab does.",
        didDispatch: function () {
          return this.indent();
        },
      },
      "editor:auto-indent": {
        description: "Re-indent the selected rows to the grammar's own rules.",
        didDispatch: function () {
          return this.autoIndentSelectedRows();
        },
      },
      "editor:indent-selected-rows": {
        description: "Indent every selected row by one level.",
        didDispatch: function () {
          return this.indentSelectedRows();
        },
      },
      "editor:outdent-selected-rows": function () {
        return this.outdentSelectedRows();
      },
      "editor:newline": function () {
        return this.insertNewline({ groupUndo: true });
      },
      "editor:newline-below": function () {
        return this.insertNewlineBelow({ groupUndo: true });
      },
      "editor:newline-above": function () {
        return this.insertNewlineAbove({ groupUndo: true });
      },
      "editor:toggle-line-comments": function () {
        return this.toggleLineCommentsInSelection();
      },
      "editor:checkout-head-revision": {
        description: "Discard this file's changes and restore it from Git HEAD.",
        isAvailable() {
          return canCheckoutEditor(this.getModel(), repositories);
        },
        didDispatch: function () {
          return lumine.workspace.checkoutHeadRevision(this);
        },
      },
      "editor:move-line-up": function () {
        return this.moveLineUp();
      },
      "editor:move-line-down": function () {
        return this.moveLineDown();
      },
      "editor:move-selection-left": {
        description: "Shift the selected text one column left, taking the selection.",
        didDispatch: function () {
          return this.moveSelectionLeft();
        },
      },
      "editor:move-selection-right": {
        description: "Shift the selected text one column right, taking the selection.",
        didDispatch: function () {
          return this.moveSelectionRight();
        },
      },
      "editor:duplicate-lines": function () {
        return this.duplicateLines();
      },
      "editor:join-lines": function () {
        return this.joinLines();
      },
      "editor:delete-to-next-line-content": {
        description: "Delete forward to the first character of the next line.",
        didDispatch: function () {
          return this.deleteToNextLineContent();
        },
      },
      "editor:collapse-blank-lines": {
        description: "Reduce every run of blank lines in the file to a single one.",
        didDispatch: function () {
          return this.collapseBlankLines();
        },
      },
      "editor:collapse-content-spaces": {
        description: "Reduce runs of spaces to one, leaving the indentation alone.",
        didDispatch: function () {
          return this.collapseContentSpaces();
        },
      },
    }),
    false,
  );
};

// Puts a listener back together around a handler of the wrapper's own making,
// keeping whatever else it carried. A listener is either a bare handler or a
// descriptor whose `didDispatch` is the handler and whose remaining keys —
// `description` above all — are the metadata `extractDescriptor` keeps and the
// palette shows. Both wrappers below substitute the handler, so each has to
// carry those keys across itself: returning a bare function would drop every
// one of them, and writing a descriptor into a map that reached an unwrapped
// wrapper would leave it calling `.call` on an object.
const rewrapCommandListener = function (listener, wrap) {
  const didDispatch = typeof listener === "function" ? listener : listener.didDispatch;
  const wrapped = wrap(didDispatch);
  return typeof listener === "function" ? wrapped : { ...listener, didDispatch: wrapped };
};

var stopEventPropagation = function (notificationManager, commandListeners) {
  const newCommandListeners = {};
  for (let commandName in commandListeners) {
    const newline = /^editor:newline(?:-above|-below)?$/.test(commandName);
    const scrollPage = /^editor:scroll-(?:up|down)(?:-precisely)?$/.test(commandName);
    const keyboardScroll =
      scrollPage || commandName === "core:move-up" || commandName === "core:move-down";
    const scrollbarNavigation =
      scrollPage ||
      /^(?:core:(?:move-|select-|page-)|editor:(?:move-|select-|add-selection-))/.test(
        commandName,
      ) ||
      /^editor:scroll-(?:to-cursor|to-zone)$/.test(commandName);
    newCommandListeners[commandName] = rewrapCommandListener(
      commandListeners[commandName],
      (didDispatch) =>
        function (event) {
          event.stopPropagation();
          if (scrollbarNavigation) this.getComponent?.()?.revealScrollbars();
          return require("../editor/settle-editor-command")(
            () => {
              const model = this.getModel();
              const component = model.component;
              if (scrollPage)
                component?.keyboardScroll.claimPageKey(event.originalEvent, commandName);
              const scrollVersion = keyboardScroll && component?.keyboardScroll.inputVersion;
              const operation = () => {
                // A queued command belongs to the original view and model.
                if (
                  keyboardScroll &&
                  (!component ||
                    model.component !== component ||
                    component.props.model !== model ||
                    component.keyboardScroll.inputVersion !== scrollVersion)
                )
                  return;
                return didDispatch.call(model, event);
              };
              return newline
                ? model.dispatchTextInput({ kind: "insert", text: "\n" }, operation)
                : require("../editor/input-queue")(model, operation);
            },
            notificationManager,
            commandName,
          );
        },
    );
  }
  return newCommandListeners;
};

var stopEventPropagationAndGroupUndo = function (config, notificationManager, commandListeners) {
  const newCommandListeners = {};
  for (let commandName in commandListeners) {
    const paste =
      commandName === "core:paste" || commandName === "editor:paste-without-reformatting";
    const remove = /^(?:core:(?:backspace|delete)$|editor:delete-)/.test(commandName);
    newCommandListeners[commandName] = rewrapCommandListener(
      commandListeners[commandName],
      (didDispatch) =>
        function (event) {
          event.stopPropagation();
          const model = this.getModel();
          return require("../editor/settle-editor-command")(
            () => {
              if (paste) return didDispatch.call(model, event);
              const operation = () =>
                model.transact(model.getUndoGroupingInterval(), () =>
                  didDispatch.call(model, event),
                );
              return remove
                ? model.dispatchTextInput({ kind: "delete" }, operation)
                : require("../editor/input-queue")(model, operation);
            },
            notificationManager,
            commandName,
          );
        },
    );
  }
  return newCommandListeners;
};

var showCursorScope = function (descriptor, notificationManager) {
  return notificationManager.addInfo("Scopes at Cursor", {
    detail: descriptor.scopes.toString().split(",").join("\n"),
    dismissable: true,
  });
};

var showSyntaxTree = function (descriptor, notificationManager) {
  if (descriptor?.then)
    return descriptor.then(
      (value) => showSyntaxTree(value, notificationManager),
      (error) => {
        if (error.name !== "AbortError") throw error;
      },
    );
  return notificationManager.addInfo("Syntax tree at Cursor", {
    detail: descriptor.scopes.toString().split(",").join("\n"),
    dismissable: true,
  });
};

var copyPathToClipboard = function (editor, project, clipboard, relative) {
  let filePath;
  if ((filePath = editor.getPath())) {
    if (relative) {
      filePath = project.relativize(filePath);
    }
    clipboard.write(filePath);
  }
};
