"use strict";

const dispatchInput = require("../../input/input-queue");
const cancelledComposition = Object.freeze({});

function guardPreview(model) {
  // An editor can become read-only while the candidate is visible. Allow
  // only its rollback in that case. Insertion checks input permission again.
  return model.captureTextMutationGuard({ bypassReadOnly: true });
}

function insert(model, kind, text, accented) {
  return model.dispatchTextInput({ kind, text }, () => {
    // macOS replaces the original character when choosing an accented variant.
    if (accented) model.selectLeft();
    model.applyOvertype();
    return model.insertText(text, { groupUndo: true });
  });
}

function finishComposition(view, text) {
  const composition = view.composition;
  view.composition = null;
  const { model } = composition;
  if (!model || model.isDestroyed()) return;
  // Undo the temporary previews in queue order, outside the settled input's
  // change observer. Only the final insertion belongs to that input.
  return dispatchInput(model, () => {
    if (!composition.current?.() || !model.revertToCheckpoint(composition.checkpoint)) return;
    if (text && view.props.model === model && view.isInputEnabled())
      return insert(model, "composition", text, composition.accented);
  });
}

module.exports = {
  didTextInput(view, event) {
    if (view.keyboardScroll.pin) view.scrollAnimator.finish();
    const ended = view.endedComposition;
    view.endedComposition = null;
    if (view.isInputEnabled()) {
      event.stopPropagation();

      // Prevent the default insertion into the hidden input for every
      // character, space included. The space exemption this branch used to
      // carry (a cancelled space fell back to the spacebar's page-scroll
      // action, while an un-cancelled one made the browser force-scroll the
      // scroll container to reveal the off-screen input — see
      // https://github.com/atom/atom/issues/16046) no longer reproduces on
      // Electron 43, verified with trusted `webContents.sendInputEvent`
      // input; see the hidden-input spec. Preventing space also keeps it
      // from scrolling scrollable ancestors outside the editor to reveal
      // the input, which no other character does.
      event.preventDefault();

      const accented = view.accentedCharacterMenuIsOpen;
      view.accentedCharacterMenuIsOpen = false;
      if (view.composition) finishComposition(view, event.data);
      else if (event.data && event.data !== ended)
        insert(view.props.model, "insert", event.data, accented);
    } else if (view.composition) finishComposition(view);
  },

  // We need to get clever to detect when the accented character menu is
  // opened on macOS. Usually, every keydown event that could cause input is
  // followed by a corresponding keypress. However, pressing and holding
  // long enough to open the accented character menu causes additional keydown
  // events to fire that aren't followed by their own keypress and textInput
  // events.
  //
  // Therefore, we assume the accented character menu has been deployed if,
  // before observing any keyup event, we observe events in the following
  // sequence:
  //
  // keydown(code: X), keypress, keydown(code: X)
  //
  // The code X must be the same in the keydown events that bracket the
  // keypress, meaning we're *holding* the _same_ key we initially pressed.
  // Got that?
  didKeydown(view, event) {
    view.keyboardScroll.keydown(event);
    view.endedComposition = null;
    if (view.composition === cancelledComposition && !event.isComposing) view.composition = null;
    // Stop dragging when user interacts with the keyboard. This prevents
    // unwanted selections in the case edits are performed while selecting text
    // at the same time. Modifier keys are exempt to preserve the ability to
    // add selections, shift-scroll horizontally while selecting.
    if (
      view.stopDragging &&
      event.key !== "Control" &&
      event.key !== "Alt" &&
      event.key !== "Meta" &&
      event.key !== "Shift"
    ) {
      view.stopDragging();
    }

    if (view.lastKeydownBeforeKeypress != null) {
      if (view.lastKeydownBeforeKeypress.code === event.code) {
        view.accentedCharacterMenuIsOpen = true;
      }

      view.lastKeydownBeforeKeypress = null;
    }

    view.lastKeydown = event;
  },

  didKeypress(view, _event) {
    view.lastKeydownBeforeKeypress = view.lastKeydown;

    // This cancels the accented character behavior if we type a key normally
    // with the menu open.
    view.accentedCharacterMenuIsOpen = false;
  },

  didKeyup(view, event) {
    view.keyboardScroll.keyup(event);
    if (view.lastKeydown?.code === event.code) view.lastKeydown = null;
    if (view.lastKeydownBeforeKeypress && view.lastKeydownBeforeKeypress.code === event.code) {
      view.lastKeydownBeforeKeypress = null;
    }
  },

  // Chromium can repeat the last compositionupdate immediately before
  // textInput. The final insertion may arrive on either side of compositionend.
  didCompositionStart(view) {
    if (view.keyboardScroll.pin) view.scrollAnimator.finish();
    view.endedComposition = null;
    // Workaround for Chromium not preventing composition events when
    // preventDefault is called on the keydown event that precipitated them.
    if (view.lastKeydown && view.lastKeydown.defaultPrevented) {
      view.getHiddenInput().disabled = true;
      process.nextTick(() => {
        // Disabling the hidden input makes it lose focus as well, so we have to
        // re-enable and re-focus it.
        view.getHiddenInput().disabled = false;
        view.getHiddenInput().focus({ preventScroll: true });
      });
      return;
    }

    if (view.composition) finishComposition(view);
    if (!view.isInputEnabled()) return;
    const { model } = view.props;
    const composition = { model, accented: view.accentedCharacterMenuIsOpen };
    view.composition = composition;
    // An earlier Enter may still be preparing indentation. Its changes must
    // be on the safe side of the checkpoint.
    dispatchInput(model, () => {
      if (composition.cancelled || view.props.model !== model || !view.isInputEnabled()) return;
      composition.checkpoint = model.createCheckpoint();
      if (composition.accented) model.selectLeft();
      composition.current = guardPreview(model);
    });
  },

  didCompositionUpdate(view, { data }) {
    const composition = view.composition;
    const model = composition?.model;
    if (!model || model !== view.props.model) return;
    dispatchInput(model, () => {
      if (
        composition.cancelled ||
        !composition.current?.() ||
        model !== view.props.model ||
        !view.isInputEnabled()
      )
        return;
      if (data === composition.preview) return;
      // These edits are temporary. Computing indentation for a preview can
      // put a worker round trip between a character and its replacement.
      const buffer = model.getBuffer();
      const limit = buffer.getTextRevision() + model.getCursorCount();
      const result = model.insertText(data, {
        select: true,
        autoDecreaseIndent: false,
        autoIndentNewline: false,
      });
      const record = (accepted) => {
        if (accepted === false || model.isDestroyed()) return;
        // A preview writes at most once per selection. Never adopt another
        // edit made by a synchronous observer into the rollback checkpoint.
        if (buffer.getTextRevision() > limit) return;
        composition.preview = data;
        composition.current = guardPreview(model);
      };
      return result?.then ? result.then(record) : record(result);
    });
  },

  didCompositionEnd(view, event) {
    event.target.value = "";
    if (!view.composition) return;
    // No textInput yet. Commit or cancel now and consume a matching echo
    // only until the next key or composition starts.
    view.endedComposition = event.data;
    view.accentedCharacterMenuIsOpen = false;
    finishComposition(view, view.isInputEnabled() ? event.data : null);
  },

  cancelComposition(view) {
    if (!view.composition?.model) return;
    view.composition.cancelled = true;
    finishComposition(view);
    // Ignore the old input's remaining native events even if the same model
    // returns. Keep no reference to the document while waiting for them.
    view.composition ??= cancelledComposition;
  },
};
