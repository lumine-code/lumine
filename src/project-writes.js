// A write can outlive its editor and even its project registration. Keep
// pending operations until settlement, independently of the visible panes.
module.exports = class ProjectWrites {
  #pending = new Set();

  track(operation) {
    this.#pending.add(operation);
    return operation.finally(() => this.#pending.delete(operation));
  }

  get pending() {
    return this.#pending.size > 0;
  }

  async whenIdle() {
    // A hook or a replacement callback can start a second write.
    while (this.pending) await Promise.all(this.#pending);
  }
};
