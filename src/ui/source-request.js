const { CompositeDisposable } = require("@lumine-code/event-kit");
const waitWithSignal = require("../base/wait-with-signal");

const unavailableSource = () => false;

function matchesPresentation(presentation) {
  if (!presentation) return true;
  const { item, pane, window } = presentation;
  return (
    !pane.isDestroyed() &&
    !window.isDestroyed() &&
    pane.getContainer()?.getWindow() === window &&
    pane.hasItem(item)
  );
}

/**
 * @public
 * @status extended
 *
 * Captures a document for one asynchronous operation. Pass `request.signal`
 * to providers, check `request.current()` before applying their results and
 * dispose the request in a `finally` block. Moving the cursor or focusing a
 * different editor does not invalidate this document.
 */
module.exports = class SourceRequest {
  #controller = new AbortController();
  #subscriptions = new CompositeDisposable();
  #matches;

  /**
   * @public
   * @status public
   *
   * Capture a source for a deferred action, such as a click on a suggestion.
   * The returned check does not subscribe to changes or retain the document text.
   * @param {TextEditor} editor - The editor that originated the action.
   * @param {Object} [presentation] - Optional `{ item, pane, window }` to check.
   * @returns {Function} A function returning true while the source matches.
   */
  static capture(editor, presentation = null) {
    if (editor.isDestroyed() || !matchesPresentation(presentation)) return unavailableSource;
    const buffer = editor.getBuffer();
    const revision = buffer.getTextRevision();
    // A cached action can outlive its subscriptions and a rename away and back.
    const pathRevision = buffer.getPathRevision();
    const mode = buffer.getLanguageMode();
    const grammar = editor.getGrammar();
    const path = editor.getPath();
    return () =>
      !editor.isDestroyed() &&
      editor.getBuffer() === buffer &&
      buffer.getTextRevision() === revision &&
      buffer.getPathRevision() === pathRevision &&
      buffer.getLanguageMode() === mode &&
      editor.getGrammar() === grammar &&
      editor.getPath() === path &&
      matchesPresentation(presentation);
  }

  /**
   * @public
   * @status public
   *
   * Capture the source before starting provider work.
   * @param {TextEditor} editor - The editor that originated the operation.
   * @param {CompositeDisposable} owner - Disposing the owner cancels the request.
   * @param {Object} [presentation] - Optional `{ item, pane, window }` to track when the operation is tied to a specific presentation. The item may host an embedded editor.
   */
  constructor(editor, owner, presentation = null) {
    this.editor = editor;
    this.owner = owner;
    this.presentation = presentation;
    this.signal = this.#controller.signal;
    this.#matches = SourceRequest.capture(editor, presentation);
    if (owner.disposed || this.#matches === unavailableSource) {
      this.dispose();
      return;
    }

    const buffer = editor.getBuffer();
    const cancel = () => this.dispose();
    this.#subscriptions.add(
      // Grammar changes also replace the language mode.
      buffer.onDidChangeLanguageMode(cancel),
      // Even edits that cancel out in one transaction advance the revision.
      buffer.onDidApplyChanges(cancel),
      editor.onDidChangePath(cancel),
      editor.onDidDestroy(cancel),
    );
    if (presentation) {
      const { item, pane, window } = presentation;
      this.#subscriptions.add(
        pane.onDidRemoveItem(({ item: removed }) => {
          if (removed === item) cancel();
        }),
        pane.onDidChangeWindow(cancel),
        pane.onWillDestroy(cancel),
        window.onWillDestroy(cancel),
      );
    }
    owner.add(this);
  }

  /**
   * @public
   * @status public
   *
   * Check a completed result against its original document after releasing the request.
   * @returns {Boolean} Whether the document and its optional presentation match.
   */
  matchesSource() {
    return this.#matches();
  }

  /**
   * @public
   * @status public
   *
   * Check before publishing a result or continuing after an asynchronous step.
   * @returns {Boolean} Whether the request is live and its source and presentation still match.
   */
  current() {
    return !this.signal.aborted && !this.owner.disposed && this.matchesSource();
  }

  /**
   * @public
   * @status public
   *
   * Stop waiting even when a provider ignores cancellation.
   * @param {*} value - A provider value or promise.
   * @returns {Promise} The provider result or `null` on cancellation. Live provider errors propagate.
   */
  wait(value) {
    return waitWithSignal(value, this.signal, () => null);
  }

  /**
   * @public
   * @status public
   *
   * Cancel outstanding work and release all source subscriptions.
   */
  dispose() {
    if (this.signal.aborted) return;
    this.owner.remove(this);
    this.#subscriptions.dispose();
    this.#controller.abort();
  }
};
