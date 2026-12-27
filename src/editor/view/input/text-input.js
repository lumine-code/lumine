"use strict";

module.exports = {
  didTextInput(view, event) {
    if (view.keyboardScroll.pin) view.scrollAnimator.finish();
    const kind = view.compositionCheckpoint ? "composition" : "insert";
    if (view.compositionCheckpoint) {
      view.props.model.revertToCheckpoint(view.compositionCheckpoint);
      view.compositionCheckpoint = null;
    }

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

      // If the input event is fired while the accented character menu is open it
      // means that the user has chosen one of the accented alternatives. Thus, we
      // will replace the original non accented character with the selected
      // alternative.
      if (view.accentedCharacterMenuIsOpen) {
        view.props.model.commitSelectionPreview();
        view.props.model.selectLeft();
      }

      // In overtype mode, expand empty selections over the following character
      // so the typed text overwrites it instead of being inserted before it.
      const model = view.props.model;
      const text = event.data;
      model.dispatchTextInput({ kind, text }, () => {
        model.applyOvertype();
        return model.insertText(text, { groupUndo: true });
      });
    }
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
    if (view.lastKeydownBeforeKeypress && view.lastKeydownBeforeKeypress.code === event.code) {
      view.lastKeydownBeforeKeypress = null;
    }
  },

  // The IME composition events work like this:
  //
  // User types 's', chromium pops up the completion helper
  //   1. compositionstart fired
  //   2. compositionupdate fired; event.data == 's'
  // User hits arrow keys to move around in completion helper
  //   3. compositionupdate fired; event.data == 's' for each arry key press
  // User escape to cancel OR User chooses a completion
  //   4. compositionend fired
  //   5. textInput fired; event.data == the completion string
  didCompositionStart(view) {
    if (view.keyboardScroll.pin) view.scrollAnimator.finish();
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

    view.props.model.commitSelectionPreview();
    view.compositionCheckpoint = view.props.model.createCheckpoint();
    if (view.accentedCharacterMenuIsOpen) {
      view.props.model.selectLeft();
    }
  },

  didCompositionUpdate(view, event) {
    require("../../input/input-queue")(view.props.model, () =>
      view.props.model.insertText(event.data, { select: true }),
    );
  },

  didCompositionEnd(view, event) {
    event.target.value = "";
  },
};
