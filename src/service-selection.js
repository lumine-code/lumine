const { Disposable } = require("@lumine-code/event-kit");

/**
 * @public
 * @status extended
 *
 * Selects the most recently registered service from the live registrations in
 * one owner's lifetime. Register each service in its consume callback and read
 * the current service when starting an operation. The operation owns any
 * service it has already captured.
 */
module.exports = class ServiceSelection {
  #entries = [];
  #disposed = false;

  /**
   * @public
   * @status public
   *
   * The most recently added live service, or `undefined` when empty.
   */
  get current() {
    for (let index = this.#entries.length - 1; index >= 0; index--) {
      const { service, delivery } = this.#entries[index];
      if (!delivery || delivery.live) return service;
    }
    return undefined;
  }

  /**
   * @public
   * @status public
   *
   * Retain a service for the lifetime of this registration.
   * @param {*} service - The service delivered to the consumer.
   * @param {Object} [delivery] - The optional second argument from ServiceHub. When it retires, the selection skips this registration immediately.
   * @returns {Disposable} Removes this registration, including when another registration holds the same service.
   */
  add(service, delivery) {
    if (this.#disposed || (delivery && !delivery.live)) return new Disposable();
    const entry = { service, delivery };
    this.#entries.push(entry);
    return new Disposable(() => {
      const index = this.#entries.indexOf(entry);
      if (index !== -1) this.#entries.splice(index, 1);
    });
  }

  /**
   * @public
   * @status public
   *
   * Release the live registrations and retire this selection permanently.
   */
  dispose() {
    this.#disposed = true;
    this.#entries.length = 0;
  }
};
