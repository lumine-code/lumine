const { Disposable } = require("@lumine-code/event-kit");

// Each index observes a buffer once, for as long as it owns the buffer or
// any of its views. Custom files can silently change path during an async
// setPath. Only those moves need a fresh read before an indexed lookup.
module.exports = class BufferPathObserver {
  #moving = new Set();

  observe(buffer, update) {
    const subscription = buffer.onDidUpdatePath((path) => {
      if (buffer.relocatingFile) this.#moving.add(buffer);
      else this.#moving.delete(buffer);
      update(path);
    });
    // An editor can join the index after a move has started.
    if (buffer.relocatingFile) this.#moving.add(buffer);
    return new Disposable(() => {
      subscription.dispose();
      this.#moving.delete(buffer);
    });
  }

  refresh() {
    for (const buffer of this.#moving) buffer.updatePathIndex();
  }
};
