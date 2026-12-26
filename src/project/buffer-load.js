"use strict";

const waitWithSignal = require("../base/wait-with-signal");

class BufferOpening {
  constructor(signal) {
    this.signal = signal;
  }

  release() {
    const load = this.load;
    this.load = null;
    load?.release();
  }
}

// The read belongs to all concurrent opens of the same path. An editor
// claims it until its factory has retained the buffer. Direct project reads
// own their result independently, even without an editor.
class BufferLoad {
  static #preparing = new WeakMap();

  #controller = new AbortController();
  #result = Promise.withResolvers();
  #opens = 0;
  #owned = false;
  #buffer;

  constructor(remove) {
    this.remove = remove;
  }

  get signal() {
    return this.#controller.signal;
  }

  static claimExisting(buffer, opening) {
    this.#preparing.get(buffer)?.#claim(opening);
    return Promise.resolve(buffer);
  }

  #claim(opening) {
    if (!(opening instanceof BufferOpening)) {
      this.#owned = true;
      return;
    }
    this.#opens++;
    opening.load = this;
  }

  join(opening) {
    this.#claim(opening);
    if (!(opening instanceof BufferOpening)) return this.#result.promise;
    return waitWithSignal(this.#result.promise, opening.signal, () => {
      // Detach the last reader before an abort listener can retry. If
      // publication has begun, the editor factory's finally owns cleanup.
      if (!this.#buffer) opening.release();
    });
  }

  // Register before grammar assignment and did-add-buffer observers can
  // synchronously start a second open of this buffer.
  preparing(buffer) {
    this.#buffer = buffer;
    if (!this.#owned) BufferLoad.#preparing.set(buffer, this);
  }

  resolve(buffer) {
    this.remove();
    this.#result.resolve(buffer);
  }

  reject(error) {
    this.remove();
    this.#result.reject(error);
  }

  cancel() {
    // A listener can immediately open the same path again.
    this.remove();
    this.#controller.abort();
  }

  release() {
    if (--this.#opens !== 0) return;
    const buffer = this.#buffer;
    if (buffer) BufferLoad.#preparing.delete(buffer);
    if (this.#owned) return;
    if (!buffer) {
      this.cancel();
    } else if (
      !buffer.isDestroyed() &&
      !buffer.isRetained() &&
      buffer.getFileState() === "unmodified"
    ) {
      buffer.destroy();
    }
  }
}

module.exports = { BufferLoad, BufferOpening };
