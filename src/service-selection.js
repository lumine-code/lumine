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
    return this.#entries.at(-1)?.service;
  }

  /**
   * @public
   * @status public
   *
   * Retain a service for the lifetime of this registration.
   * @param {*} service - The service delivered to the consumer.
   * @returns {Disposable} Removes this registration, including when another registration holds the same service.
   */
  add(service) {
    if (this.#disposed) return new Disposable();
    const entry = { service };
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
