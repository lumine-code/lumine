"use strict";

// PRIMARY updates happen on every selection gesture, without an explicit Copy
// command. Bound their materialization and IPC cost to one Mi UTF-16 units.
const MAX_SELECTION_CLIPBOARD_LENGTH = 1024 * 1024;

function isPromise(value) {
  return value != null && typeof value.then === "function";
}

module.exports = {
  copySelectedText(view) {
    return view.performClipboardOperation("copy", false);
  },

  copyOnlySelectedText(view) {
    return view.performClipboardOperation("copy", true);
  },

  cutSelectedText(view) {
    return view.performClipboardOperation("cut", false);
  },

  pasteText(view, options = {}, commandEvent = null) {
    if (
      commandEvent?.originalEvent?.type === "keydown" &&
      typeof commandEvent.abortKeyBinding === "function"
    ) {
      const nativeOperation = { options };
      view.pendingNativePasteOperation = nativeOperation;
      commandEvent.abortKeyBinding();
      setTimeout(() => {
        if (view.pendingNativePasteOperation === nativeOperation) {
          view.pendingNativePasteOperation = null;
        }
      }, 0);
      return;
    }

    // Renderer-initiated `execCommand("paste")` never fires a ClipboardEvent
    // (Chromium reserves paste for native keystrokes and menu actions), so a
    // paste command that did not arrive as a keystroke reads the clipboard
    // directly. Metadata copied in another window is unavailable here.
    const { skipPasteProviders, ...editorOptions } = options;
    const model = view.props.model;
    return model.dispatchTextInput({ kind: "paste" }, () => {
      const publish = require("../../input/input-queue").capturePublication(model);
      const isCurrent = model.captureTextMutationGuard(editorOptions);
      return model.transact(model.getUndoGroupingInterval(), () => {
        const handledByProvider =
          !skipPasteProviders &&
          view.handlePasteProviders({
            clipboard: model.constructor.clipboard,
            options: editorOptions,
          });
        const pasteDefault = (handled) =>
          handled || (isCurrent() && publish(() => model.pasteText(editorOptions)));
        return isPromise(handledByProvider)
          ? handledByProvider.then(pasteDefault)
          : pasteDefault(handledByProvider);
      });
    });
  },

  handlePasteProviders(view, { clipboard, clipboardData = null, options = {} }) {
    const { model } = view.props;
    const registry = model.constructor.pasteProviderRegistry;
    if (!registry) return false;

    return registry.handlePaste({
      target: { type: "text-editor", editor: model },
      clipboard,
      clipboardData,
      options,
    });
  },

  performClipboardOperation(view, type, onlySelectedText) {
    const operation = { type, onlySelectedText, handled: false };
    view.pendingClipboardOperation = operation;

    try {
      view.getHiddenInput().focus({ preventScroll: true });
      const { ownerDocument } = view.element;
      if (typeof ownerDocument.execCommand === "function") ownerDocument.execCommand(type);
    } catch {
      // Fall through to the existing direct clipboard implementation below.
    } finally {
      view.pendingClipboardOperation = null;
    }

    if (!operation.handled) {
      if (type === "cut") {
        return view.props.model.cutSelectedText();
      } else if (onlySelectedText) {
        return view.props.model.copyOnlySelectedText();
      } else {
        return view.props.model.copySelectedText();
      }
    }
  },

  didCopy(view, event) {
    view.writeClipboardEvent(event, false);
  },

  didCut(view, event) {
    view.writeClipboardEvent(event, true);
  },

  writeClipboardEvent(view, event, isCut) {
    if (!event.clipboardData) return;

    const clipboard = view.props.model.constructor.clipboard.createDataTransferClipboard(
      event.clipboardData,
    );
    const operation = view.pendingClipboardOperation;

    const result = require("../../input/settle-editor-command")(
      () => {
        if (isCut) return view.props.model.cutSelectedText({ clipboard });
        if (operation?.onlySelectedText) return view.props.model.copyOnlySelectedText(clipboard);
        return view.props.model.copySelectedText(clipboard);
      },
      lumine.notifications,
      isCut ? "core:cut" : "core:copy",
    );

    const matchesPendingOperation = operation && operation.type === (isCut ? "cut" : "copy");
    if (clipboard.didWrite() || matchesPendingOperation || result === false || isPromise(result)) {
      event.preventDefault();
      if (matchesPendingOperation) operation.handled = true;
    }
    return result;
  },

  didPaste(view, event) {
    const nativeOperation = view.pendingNativePasteOperation;
    view.pendingNativePasteOperation = null;
    if (event.clipboardData && (view.getPlatform() !== "linux" || nativeOperation)) {
      const clipboard = view.props.model.constructor.clipboard.createDataTransferClipboard(
        event.clipboardData,
      );
      const options = nativeOperation?.options || {};
      const { skipPasteProviders, ...editorOptions } = options;
      const model = view.props.model;
      model.commitSelectionPreview();
      const isCurrent = model.captureTextMutationGuard(editorOptions);
      const handledByProvider =
        !skipPasteProviders &&
        view.handlePasteProviders({
          clipboard,
          clipboardData: event.clipboardData,
          options: editorOptions,
        });
      event.preventDefault();
      const pasteDefault = (handled) => {
        if (!handled && isCurrent()) {
          return model.dispatchTextInput(
            { kind: "paste" },
            () => isCurrent() && model.pasteText({ ...editorOptions, clipboard }),
          );
        }
      };
      if (isPromise(handledByProvider)) handledByProvider.then(pasteDefault);
      else pasteDefault(handledByProvider);
    } else if (view.getPlatform() === "linux") {
      // Chromium translates a middle-button mouse click into a mousedown and a
      // paste event on Linux. Preserve Lumine's existing suppression unless the
      // paste event was explicitly requested by the editor command above.
      event.preventDefault();
    }
  },

  didChangeSelectionRange(view, event) {
    const { model } = view.props;
    if (view.keyboardScroll.pin && !view.keyboardScroll.direction) view.scrollAnimator.cancel();

    if (view.getPlatform() === "linux") {
      // Buffer edits move selections to follow their text; they are not a new
      // selection gesture and must not replace the user's PRIMARY clipboard.
      if (event?.textChanged || event?.origin === "reload") return;

      if (view.selectionClipboardImmediateId) {
        clearImmediate(view.selectionClipboardImmediateId);
        view.selectionClipboardImmediateId = null;
      }

      // Match getSelectedText's last-selection contract. Cancel an older
      // pending gesture even when the new selection cannot be copied cheaply.
      const range = model.getSelectedBufferRange();
      if (range.isEmpty()) return;
      if (model.getBuffer().getTextLengthInRange(range) > MAX_SELECTION_CLIPBOARD_LENGTH) return;

      // Capture the selection gesture's text now. A reload can arrive before
      // the deferred write without changing what the user selected.
      const selectedText = model.getSelectedText();

      view.selectionClipboardImmediateId = setImmediate(() => {
        view.selectionClipboardImmediateId = null;

        if (model.isDestroyed()) return;

        if (selectedText) {
          // Fire and forget: a selection change must not wait for a
          // main-process round trip while the user is dragging.
          const didWrite = model.constructor.clipboard.writeSelectionText(selectedText);
          if (isPromise(didWrite)) didWrite.catch(() => {});
        }
      });
    }
  },
};
