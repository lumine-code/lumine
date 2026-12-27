"use strict";

// Each split has independent input ordering. Create state lazily, including
// for embedded command targets that provide only a subset of TextEditor.
const lifecycles = new WeakMap();
const aborted = () =>
  Object.assign(new Error("Prepared indentation edit was cancelled"), { name: "AbortError" });

class InputLifecycle {
  version = 0;
  activeVersion = null;
  textInput = null;
  command = null;
  publishing = false;
  indentationDepth = 0;
  transactionIndentation = null;
  #observers;
  #queue;
  #preparation;

  notifyInput() {
    if (this.activeVersion != null) return this.activeVersion;
    const version = ++this.version;
    if (this.#observers) for (const notify of this.#observers) notify();
    return version;
  }

  withInput(version, operation) {
    const previous = this.activeVersion;
    this.activeVersion = version;
    try {
      return operation();
    } finally {
      this.activeVersion = previous;
    }
  }

  observeInput(callback) {
    (this.#observers ??= new Set()).add(callback);
    return { dispose: () => this.#observers.delete(callback) };
  }

  get pendingCommand() {
    return this.activeVersion == null ? this.command?.task : null;
  }

  get pendingPreparation() {
    return this.#queue?.tail;
  }

  get preparing() {
    return Boolean(this.#queue && !this.#queue.cancelled);
  }

  get hasPendingIndentation() {
    return Boolean(this.transactionIndentation || this.indentations?.size || this.preparing);
  }

  trackIndentation(promise) {
    const pending = (this.indentations ??= new Set());
    const tracked = promise.finally(() => pending.delete(tracked));
    pending.add(tracked);
    tracked.catch(() => {});
    return tracked;
  }

  indentationTasks() {
    const tasks = [...(this.indentations ?? [])];
    if (this.transactionIndentation) tasks.push(this.transactionIndentation);
    return tasks;
  }

  withAutomaticIndentation(callback) {
    this.indentationDepth++;
    try {
      return callback();
    } finally {
      this.indentationDepth--;
    }
  }

  // An input can synchronously queue another edit. Reserve the tail before
  // starting the first draft and retire only the queue that owns that tail.
  enqueuePreparation(start) {
    let queue = this.#queue;
    let task;
    if (!queue || queue.cancelled) {
      const { promise, resolve, reject } = Promise.withResolvers();
      task = promise;
      this.#queue = queue = { cancelled: false, tail: task };
      try {
        Promise.resolve(start(queue)).then(resolve, reject);
      } catch (error) {
        reject(error);
      }
    } else {
      task = queue.tail.then(
        () => (queue.cancelled ? false : start(queue)),
        () => false,
      );
      queue.tail = task;
    }
    return task.finally(() => {
      if (this.#queue === queue && queue.tail === task) this.#queue = null;
    });
  }

  beginPreparation() {
    this.#preparation?.abort(aborted());
    this.#preparation = new AbortController();
    return this.#preparation;
  }

  finishPreparation(controller) {
    if (this.#preparation === controller) this.#preparation = null;
    controller.abort(aborted());
  }

  cancelPreparation() {
    if (this.#queue) this.#queue.cancelled = true;
    this.#preparation?.abort(aborted());
  }
}

function inputFor(editor) {
  let state = lifecycles.get(editor);
  if (!state) {
    state = new InputLifecycle();
    lifecycles.set(editor, state);
  }
  return state;
}

module.exports = { inputFor, aborted };
