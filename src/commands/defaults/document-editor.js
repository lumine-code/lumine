"use strict";

const { scrollAfterFold } = require("../../editor/operations/folding");
const { stopEventPropagation, stopEventPropagationAndGroupUndo } = require("./editor-listeners");

// A menu can retain the input through did-destroy and past component release.
// Query only the model that owns this element. getModel() would create one.
function currentEditor(element) {
  const editor = element.getModelIfCreated?.();
  return editor && !editor.isDestroyed() ? editor : null;
}

function hasFilePath() {
  return Boolean(currentEditor(this)?.getPath());
}

module.exports = function registerDocumentEditorCommands({
  commandRegistry,
  notificationManager,
  config,
  project,
  repositories,
  clipboard,
  workspace,
}) {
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
        isAvailable() {
          return Boolean(currentEditor(this));
        },
        checked: ({ currentTarget }) => currentEditor(currentTarget)?.isSoftWrapped() ?? false,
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
            typeof currentEditor(this)?.getBuffer().getLanguageMode().validateGrammarQueries ===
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
        isAvailable: hasFilePath,
        didDispatch: function () {
          return copyPathToClipboard(this, project, clipboard, false);
        },
      },
      "editor:copy-project-path": {
        description: "Copy this file's path relative to the project root.",
        isAvailable: hasFilePath,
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
    stopEventPropagationAndGroupUndo(notificationManager, {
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
          return canCheckoutEditor(currentEditor(this), repositories);
        },
        didDispatch: function () {
          return workspace.checkoutHeadRevision(this);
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

function canCheckoutEditor(editor, repositories) {
  const filePath = editor?.getPath();
  const repository = filePath && repositories.getForPath(filePath);
  if (!repository || repository.isDestroyed?.()) return false;
  const status = repository.getStatusSnapshot?.();
  if (status?.initialized && !status.head?.oid) return false;
  const entry = repository.getStatusEntry?.(filePath);
  // A clean tracked path has no status entry. Unsaved buffer edits can still
  // be discarded by Checkout HEAD, whose execution reloads that buffer.
  return !entry?.untracked && entry?.indexStatus !== "A";
}

function showCursorScope(descriptor, notificationManager) {
  return notificationManager.addInfo("Scopes at Cursor", {
    detail: descriptor.scopes.toString().split(",").join("\n"),
    dismissable: true,
  });
}

function showSyntaxTree(descriptor, notificationManager) {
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
}

function copyPathToClipboard(editor, project, clipboard, relative) {
  let filePath;
  if ((filePath = editor.getPath())) {
    if (relative) {
      filePath = project.relativize(filePath);
    }
    clipboard.write(filePath);
  }
}
