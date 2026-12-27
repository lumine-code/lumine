"use strict";

const { stopEventPropagation, stopEventPropagationAndGroupUndo } = require("./editor-listeners");

// These commands also apply to mini editors.
module.exports = function registerEditorCommands({ commandRegistry, notificationManager }) {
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
    stopEventPropagationAndGroupUndo(notificationManager, {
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
    stopEventPropagationAndGroupUndo(notificationManager, {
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
};
