const { CompositeDisposable } = require("@lumine-code/event-kit");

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
  #cancelled = Promise.withResolvers();
  #subscriptions = new CompositeDisposable();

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
    if (owner.disposed || editor.isDestroyed() || !this.#matchesPresentation()) {
      this.dispose();
      return;
    }

    const buffer = editor.getBuffer();
    this.buffer = buffer;
    this.mode = buffer.getLanguageMode();
    this.revision = buffer.getTextRevision();
    this.grammar = editor.getGrammar();
    this.path = editor.getPath();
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

  #matchesPresentation() {
    if (!this.presentation) return true;
    const { item, pane, window } = this.presentation;
    return (
      !pane.isDestroyed() &&
      !window.isDestroyed() &&
      pane.getContainer()?.getWindow() === window &&
      pane.hasItem(item)
    );
  }

  /**
   * @public
   * @status public
   *
   * Check a completed result against its original document even after disposing the request.
   * @returns {Boolean} Whether the owner, source revision and presentation still match.
   */
  matchesSource() {
    const { editor, buffer } = this;
    return (
      !this.owner.disposed &&
      !editor.isDestroyed() &&
      editor.getBuffer() === buffer &&
      buffer.getTextRevision() === this.revision &&
      buffer.getLanguageMode() === this.mode &&
      editor.getGrammar() === this.grammar &&
      editor.getPath() === this.path &&
      this.#matchesPresentation()
    );
  }

  /**
   * @public
   * @status public
   *
   * Check before publishing a result or continuing after an asynchronous step.
   * @returns {Boolean} Whether the request is live and its source still matches.
   */
  current() {
    return !this.signal.aborted && this.matchesSource();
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
    return Promise.race([this.#cancelled.promise, value]);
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
    this.#cancelled.resolve(null);
    this.#controller.abort();
  }
};
