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
  #onDidChange;
  #announced;

  /**
   * @public
   * @status public
   *
   * Create a selection for one consumer lifetime.
   * @param {Object} [options] - Selection options.
   * @param {Function} [options.onDidChange] - Called synchronously with the new service or `undefined` when the selected value changes. Repeated registrations of the same value are silent. Throwing during addition rolls back that registration. Disposing the selection stops notifications.
   */
  constructor({ onDidChange } = {}) {
    if (onDidChange !== undefined && typeof onDidChange !== "function")
      throw new TypeError("onDidChange must be a function");
    this.#onDidChange = onDidChange;
  }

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
    // Keep only an identity in the returned lease. A lease held beyond the
    // selection's lifetime must not retain its service or delivery.
    const token = Symbol();
    this.#entries.push({ token, service, delivery });
    try {
      this.#notify();
    } catch (error) {
      // The callback may itself have installed a newer registration.
      this.#remove(token);
      this.#announced = this.current;
      throw error;
    }
    return new Disposable(() => {
      if (this.#remove(token)) this.#notify();
    });
  }

  #remove(token) {
    const index = this.#entries.findIndex((entry) => entry.token === token);
    if (index === -1) return false;
    this.#entries.splice(index, 1);
    return true;
  }

  #notify() {
    const notify = this.#onDidChange;
    if (!notify) return;
    // ServiceHub retires a delivery before calling its cleanup, so reading
    // current twice around removal would miss the transition to the fallback.
    const value = this.current;
    if (Object.is(value, this.#announced)) return;
    this.#announced = value;
    notify(value);
  }

  /**
   * @public
   * @status public
   *
   * Release the live registrations and retire this selection permanently.
   */
  dispose() {
    this.#disposed = true;
    this.#onDidChange = undefined;
    this.#announced = undefined;
    this.#entries.length = 0;
  }
};
